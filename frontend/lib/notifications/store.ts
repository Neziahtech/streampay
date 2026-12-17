import { randomBytes } from "node:crypto";
import type {
  Subscription,
  SubscriptionStatus,
  StreamEvent,
  NotificationChannelType,
  SubscriptionConfig,
  StreamEventType,
  NotificationDigestOption,
  NotificationAuditEntry,
  AuditFieldChange,
  AuditContext,
  AuditHistoryPage,
  AuditActionType,
  AuditSource,
  AuditActorProofType,
} from "./types.ts";
import { sanitizeWebhookUrl, sanitizeTelegramChatId } from "../privacy.ts";

/**
 * Bounded retention cap for per-address notification preference audit history.
 * When exceeded, the oldest entries are pruned and the pruned count is tracked.
 */
export const AUDIT_RETENTION_CAP_PER_ADDRESS = 200;
export const REJECTED_RETENTION_CAP_PER_ADDRESS = 50;

export interface CreateSubscriptionInput {
  address: string;
  channel: NotificationChannelType;
  config: SubscriptionConfig;
  eventTypes: StreamEventType[];
  digest?: NotificationDigestOption;
}

export interface UpdateSubscriptionInput {
  channel?: NotificationChannelType;
  config?: SubscriptionConfig;
  webhookSecret?: string;
  eventTypes?: StreamEventType[];
  digest?: NotificationDigestOption;
  status?: SubscriptionStatus;
}

export interface SubscriptionStoreOptions {
  maxAuditEntriesPerAddress?: number;
}

/**
 * Masks an email address by redacting the local-part beyond the first 1-2
 * characters so preference history remains distinguishable without exposing PII.
 * e.g. "alice@example.com" -> "al***@example.com"
 */
export function maskEmailLocalPart(email?: string | null): string {
  if (!email || !email.includes("@")) return "unknown";
  const atIndex = email.indexOf("@");
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  if (!domain) return "unknown";
  if (local.length <= 1) return `*@${domain}`;
  if (local.length === 2) return `${local[0]}*@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

/**
 * Produces a redacted destination string for audit logs and UI timelines.
 * Never exposes email local-parts in full, webhook secrets/paths, or full chat IDs.
 */
export function maskDestination(
  channel: NotificationChannelType,
  config?: SubscriptionConfig
): string | undefined {
  if (!config) return undefined;
  if (channel === "email") {
    return maskEmailLocalPart(config.email?.email);
  }
  if (channel === "webhook") {
    return sanitizeWebhookUrl(config.webhook?.url);
  }
  if (channel === "telegram") {
    return sanitizeTelegramChatId(config.telegram?.chatId);
  }
  return undefined;
}

function getRawDestination(
  channel: NotificationChannelType,
  config?: SubscriptionConfig
): string {
  if (!config) return "";
  if (channel === "email") return config.email?.email ?? "";
  if (channel === "webhook") return config.webhook?.url ?? "";
  if (channel === "telegram") return config.telegram?.chatId ?? "";
  return "";
}

function freezeAuditEntry(entry: NotificationAuditEntry): NotificationAuditEntry {
  const frozenChanges = Object.freeze(
    entry.changes.map((c) =>
      Object.freeze({
        field: c.field,
        before: Array.isArray(c.before) ? Object.freeze([...c.before]) : c.before,
        after: Array.isArray(c.after) ? Object.freeze([...c.after]) : c.after,
      })
    )
  );
  return Object.freeze({
    ...entry,
    changes: frozenChanges,
  });
}

function normalizeEventTypes(types: StreamEventType[]): StreamEventType[] {
  return [...new Set(types)].sort();
}

export class SubscriptionStore {
  private subscriptions = new Map<string, Subscription>();
  private auditHistory = new Map<string, NotificationAuditEntry[]>();
  private rejectedHistory = new Map<string, NotificationAuditEntry[]>();
  private auditSequence = new Map<string, number>();
  private prunedAuditCounts = new Map<string, number>();
  private addressLocks = new Map<string, Promise<unknown>>();
  private readonly maxAuditEntriesPerAddress: number;

  constructor(options: SubscriptionStoreOptions = {}) {
    this.maxAuditEntriesPerAddress =
      options.maxAuditEntriesPerAddress ?? AUDIT_RETENTION_CAP_PER_ADDRESS;
  }

  /**
   * Serializes async operations per address so concurrent updates produce
   * strictly monotonic audit sequence numbers and consistent before/after diffs.
   */
  private withAddressLock<T>(address: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.addressLocks.get(address) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.addressLocks.set(address, tail);
    return next;
  }

  private appendAuditEntry(
    address: string,
    params: Omit<NotificationAuditEntry, "id" | "sequence" | "address" | "timestamp">
  ): NotificationAuditEntry {
    const nextSeq = (this.auditSequence.get(address) ?? 0) + 1;
    this.auditSequence.set(address, nextSeq);

    const entry = freezeAuditEntry({
      id: `aud_${randomBytes(12).toString("hex")}`,
      sequence: nextSeq,
      address,
      timestamp: Math.floor(Date.now() / 1000),
      ...params,
    });

    const list = this.auditHistory.get(address) ?? [];
    list.push(entry);

    if (list.length > this.maxAuditEntriesPerAddress) {
      const overflow = list.length - this.maxAuditEntriesPerAddress;
      list.splice(0, overflow);
      this.prunedAuditCounts.set(
        address,
        (this.prunedAuditCounts.get(address) ?? 0) + overflow
      );
    }

    this.auditHistory.set(address, list);
    return entry;
  }

  private appendRejectedEntry(
    address: string,
    params: Omit<NotificationAuditEntry, "id" | "sequence" | "address" | "timestamp">
  ): NotificationAuditEntry {
    const nextSeq = (this.auditSequence.get(address) ?? 0) + 1;
    this.auditSequence.set(address, nextSeq);

    const entry = freezeAuditEntry({
      id: `aud_${randomBytes(12).toString("hex")}`,
      sequence: nextSeq,
      address,
      timestamp: Math.floor(Date.now() / 1000),
      ...params,
    });

    const list = this.rejectedHistory.get(address) ?? [];
    list.push(entry);
    if (list.length > REJECTED_RETENTION_CAP_PER_ADDRESS) {
      list.splice(0, list.length - REJECTED_RETENTION_CAP_PER_ADDRESS);
    }
    this.rejectedHistory.set(address, list);
    return entry;
  }

  /**
   * Adds a new verified subscription for a Stellar address and appends an audit entry.
   */
  async addSubscription(
    input: CreateSubscriptionInput,
    auditContext: AuditContext = {}
  ): Promise<Subscription> {
    return this.withAddressLock(input.address, async () => {
      const id = `sub_${randomBytes(12).toString("hex")}`;
      const now = Math.floor(Date.now() / 1000);

      const subscription: Subscription = {
        id,
        address: input.address,
        channel: input.channel,
        config: input.config,
        eventTypes:
          input.eventTypes.length > 0 ? [...input.eventTypes] : ["claim", "liveness", "cancel"],
        digest: input.digest ?? "instant",
        status: "active",
        verifiedAt: now,
        consecutiveFailures: 0,
        createdAt: now,
        updatedAt: now,
      };

      this.subscriptions.set(id, subscription);

      const destinationMasked = maskDestination(subscription.channel, subscription.config);
      this.appendAuditEntry(input.address, {
        subscriptionId: id,
        action: "subscribe",
        outcome: "applied",
        actorProofType: auditContext.actorProofType ?? "signature_challenge",
        source: auditContext.source ?? "API",
        destinationMasked,
        changes: [
          { field: "channel", before: null, after: subscription.channel },
          { field: "destination", before: null, after: destinationMasked ?? null },
          { field: "eventTypes", before: null, after: [...subscription.eventTypes] },
          { field: "digest", before: null, after: subscription.digest },
          { field: "status", before: null, after: subscription.status },
        ],
        reason: auditContext.reason,
      });

      return { ...subscription };
    });
  }

  /**
   * Updates an existing subscription owned by `address` and appends an audit entry
   * with masked before/after diffs (or a `no_op` entry if nothing changed).
   */
  async updateSubscription(
    id: string,
    address: string,
    patch: UpdateSubscriptionInput,
    auditContext: AuditContext = {}
  ): Promise<Subscription | null> {
    return this.withAddressLock(address, async () => {
      const sub = this.subscriptions.get(id);
      if (!sub || sub.address !== address) return null;

      const changes: AuditFieldChange[] = [];
      const nextChannel = patch.channel ?? sub.channel;
      let nextConfig: SubscriptionConfig = patch.config ?? sub.config;

      if (nextChannel === "webhook") {
        const mergedWebhook = {
          ...(sub.config.webhook ?? { url: "", secret: "" }),
          ...(patch.config?.webhook ?? {}),
          ...(patch.webhookSecret !== undefined ? { secret: patch.webhookSecret } : {}),
        };
        if (patch.config !== undefined || patch.webhookSecret !== undefined) {
          nextConfig = {
            ...nextConfig,
            webhook: mergedWebhook,
          };
        }
      }

      if (patch.channel !== undefined && patch.channel !== sub.channel) {
        changes.push({
          field: "channel",
          before: sub.channel,
          after: patch.channel,
        });
      }

      const prevRawDest = getRawDestination(sub.channel, sub.config);
      const nextRawDest = getRawDestination(nextChannel, nextConfig);
      if (
        (patch.config !== undefined || patch.channel !== undefined) &&
        prevRawDest !== nextRawDest
      ) {
        changes.push({
          field: "destination",
          before: maskDestination(sub.channel, sub.config) ?? null,
          after: maskDestination(nextChannel, nextConfig) ?? null,
        });
      }

      if (nextChannel === "webhook") {
        const prevSecret = sub.channel === "webhook" ? (sub.config.webhook?.secret ?? "") : "";
        const nextSecret = nextConfig.webhook?.secret ?? "";
        if (
          (patch.webhookSecret !== undefined || patch.config?.webhook?.secret !== undefined) &&
          prevSecret !== nextSecret
        ) {
          changes.push({
            field: "webhookSecret",
            before: prevSecret ? "[REDACTED]" : null,
            after: nextSecret ? "[REDACTED]" : null,
          });
        }
      }

      if (patch.eventTypes !== undefined) {
        const prevNorm = normalizeEventTypes(sub.eventTypes);
        const nextNorm = normalizeEventTypes(patch.eventTypes);
        if (
          prevNorm.length !== nextNorm.length ||
          prevNorm.some((v, idx) => v !== nextNorm[idx])
        ) {
          changes.push({
            field: "eventTypes",
            before: [...sub.eventTypes],
            after: [...patch.eventTypes],
          });
        }
      }

      if (patch.digest !== undefined && patch.digest !== sub.digest) {
        changes.push({
          field: "digest",
          before: sub.digest,
          after: patch.digest,
        });
      }

      if (patch.status !== undefined && patch.status !== sub.status) {
        changes.push({
          field: "status",
          before: sub.status,
          after: patch.status,
        });
      }

      const destinationMasked = maskDestination(nextChannel, nextConfig);

      if (changes.length === 0) {
        this.appendAuditEntry(address, {
          subscriptionId: id,
          action: "update",
          outcome: "no_op",
          actorProofType: auditContext.actorProofType ?? "signature_challenge",
          source: auditContext.source ?? "API",
          destinationMasked,
          changes: [],
          reason: auditContext.reason ?? "No preference fields changed.",
        });
        return { ...sub };
      }

      sub.channel = nextChannel;
      sub.config = nextConfig;
      if (patch.eventTypes !== undefined) {
        sub.eventTypes = [...patch.eventTypes];
      }
      if (patch.digest !== undefined) {
        sub.digest = patch.digest;
      }
      if (patch.status !== undefined) {
        sub.status = patch.status;
        if (patch.status === "active") {
          sub.consecutiveFailures = 0;
          sub.bounceReason = undefined;
        }
      }
      sub.updatedAt = Math.floor(Date.now() / 1000);

      const action: AuditActionType =
        changes.length === 1 && changes[0].field === "status"
          ? "status_change"
          : "update";

      this.appendAuditEntry(address, {
        subscriptionId: id,
        action,
        outcome: "applied",
        actorProofType: auditContext.actorProofType ?? "signature_challenge",
        source: auditContext.source ?? "API",
        destinationMasked,
        changes,
        reason: auditContext.reason,
      });

      return { ...sub };
    });
  }

  /**
   * Lists all subscriptions registered by a given address.
   */
  async getSubscriptionsForAddress(address: string): Promise<Subscription[]> {
    const results: Subscription[] = [];
    for (const sub of this.subscriptions.values()) {
      if (sub.address === address) {
        results.push({ ...sub });
      }
    }
    return results.sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Finds all active subscriptions that match a given stream event.
   */
  async findSubscriptionsForEvent(event: StreamEvent): Promise<Subscription[]> {
    const matched: Subscription[] = [];
    for (const sub of this.subscriptions.values()) {
      if (
        sub.address === event.address &&
        sub.status === "active" &&
        sub.eventTypes.includes(event.type)
      ) {
        matched.push({ ...sub });
      }
    }
    return matched;
  }

  /**
   * Updates delivery success status, resetting failure counters.
   */
  async recordDeliverySuccess(subscriptionId: string): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;

    sub.consecutiveFailures = 0;
    sub.lastDeliveredAt = Math.floor(Date.now() / 1000);
    sub.updatedAt = Math.floor(Date.now() / 1000);
  }

  /**
   * Records a failed delivery attempt. Automatically marks subscription as
   * 'bounced' if an email hard bounces, or 'paused' after 5 consecutive failures.
   */
  async recordDeliveryFailure(
    subscriptionId: string,
    opts: { isBounce?: boolean; reason?: string } = {}
  ): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;

    sub.consecutiveFailures += 1;
    sub.updatedAt = Math.floor(Date.now() / 1000);

    if (opts.isBounce) {
      sub.status = "bounced";
      sub.bounceReason = opts.reason || "Hard bounce detected by delivery provider.";
    } else if (sub.consecutiveFailures >= 5) {
      sub.status = "paused";
      sub.bounceReason = opts.reason || "Paused after 5 consecutive delivery failures.";
    }
  }

  /**
   * Removes a subscription, verifying that the caller address owns it,
   * and appends an unsubscribe audit entry.
   */
  async removeSubscription(
    id: string,
    address: string,
    auditContext: AuditContext = {}
  ): Promise<boolean> {
    return this.withAddressLock(address, async () => {
      const sub = this.subscriptions.get(id);
      if (!sub || sub.address !== address) return false;
      const deleted = this.subscriptions.delete(id);
      if (!deleted) return false;

      const destinationMasked = maskDestination(sub.channel, sub.config);
      this.appendAuditEntry(address, {
        subscriptionId: id,
        action: "unsubscribe",
        outcome: "applied",
        actorProofType: auditContext.actorProofType ?? "signature_challenge",
        source: auditContext.source ?? "API",
        destinationMasked,
        changes: [
          { field: "channel", before: sub.channel, after: null },
          { field: "destination", before: destinationMasked ?? null, after: null },
          { field: "status", before: sub.status, after: "removed" },
        ],
        reason: auditContext.reason,
      });

      return true;
    });
  }

  /**
   * Updates subscription status (e.g. user manually pauses or reactivates).
   */
  async updateStatus(
    id: string,
    address: string,
    status: SubscriptionStatus,
    auditContext: AuditContext = {}
  ): Promise<Subscription | null> {
    return this.updateSubscription(id, address, { status }, auditContext);
  }

  /**
   * Appends a rejected / unauthenticated attempt entry into a separate bounded
   * buffer so unauthenticated flooding can never erase or roll over authenticated
   * preference change history.
   */
  async recordRejectedAttempt(input: {
    address: string;
    action: AuditActionType;
    subscriptionId?: string;
    source?: AuditSource;
    actorProofType?: AuditActorProofType;
    reason: string;
  }): Promise<NotificationAuditEntry> {
    return this.withAddressLock(input.address, async () => {
      return this.appendRejectedEntry(input.address, {
        subscriptionId: input.subscriptionId,
        action: input.action,
        outcome: "rejected",
        actorProofType: input.actorProofType ?? "none",
        source: input.source ?? "API",
        changes: [],
        reason: input.reason,
      });
    });
  }

  /**
   * Returns append-only audit history for a single address, newest-first and paginated.
   * Returned entries are frozen snapshots; the store exposes no update or delete path.
   */
  async getAuditHistory(
    address: string,
    options: { page?: number; pageSize?: number } = {}
  ): Promise<AuditHistoryPage> {
    const rawPage = Number.isFinite(options.page) ? Math.floor(options.page!) : 1;
    const rawPageSize = Number.isFinite(options.pageSize)
      ? Math.floor(options.pageSize!)
      : 20;
    const page = Math.max(1, rawPage);
    const pageSize = Math.min(100, Math.max(1, rawPageSize));

    const authEntries = this.auditHistory.get(address) ?? [];
    const rejectedEntries = this.rejectedHistory.get(address) ?? [];
    const newestFirst = [...authEntries, ...rejectedEntries].sort(
      (a, b) => b.sequence - a.sequence
    );
    const total = newestFirst.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const offset = (page - 1) * pageSize;

    const entries = newestFirst.slice(offset, offset + pageSize).map(freezeAuditEntry);

    return {
      entries,
      total,
      page,
      pageSize,
      totalPages,
      hasMore: offset + entries.length < total,
      prunedCount: this.prunedAuditCounts.get(address) ?? 0,
    };
  }

  /**
   * Resets all subscriptions and audit history in memory (primarily for unit/integration tests).
   */
  clear(): void {
    this.subscriptions.clear();
    this.auditHistory.clear();
    this.rejectedHistory.clear();
    this.auditSequence.clear();
    this.prunedAuditCounts.clear();
    this.addressLocks.clear();
  }
}

// Global singleton instance for runtime state
export const defaultSubscriptionStore = new SubscriptionStore();
