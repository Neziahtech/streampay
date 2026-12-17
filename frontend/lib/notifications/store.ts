import { randomBytes } from "node:crypto";
import type {
  Subscription,
  SubscriptionStatus,
  StreamEvent,
  NotificationChannelType,
  SubscriptionConfig,
  StreamEventType,
  NotificationDigestOption,
  QuietHoursConfig,
} from "./types";
import {
  DEFAULT_DIGEST_HOUR_LOCAL,
  canonicalizeTimeZone,
  computeNextDigestAt,
  type DigestSchedule,
} from "./digest-schedule.ts";

export interface CreateSubscriptionInput {
  address: string;
  channel: NotificationChannelType;
  config: SubscriptionConfig;
  eventTypes: StreamEventType[];
  digest?: NotificationDigestOption;
  destinationVerified?: boolean;
  quietHours?: QuietHoursConfig;
  /** IANA zone; opts the subscription into timezone-aware digest scheduling. */
  timeZone?: string;
  /** Local hour (0-23) for `daily_digest`; defaults to DEFAULT_DIGEST_HOUR_LOCAL. */
  digestHourLocal?: number;
}

export function getDestinationKey(
  channel: NotificationChannelType,
  config: SubscriptionConfig
): string | null {
  switch (channel) {
    case "sms":
      return config.sms?.phoneNumber ? `sms:${config.sms.phoneNumber.trim()}` : null;
    case "web_push":
      return config.web_push?.endpoint ? `web_push:${config.web_push.endpoint.trim()}` : null;
    case "email":
      return config.email?.email ? `email:${config.email.email.trim().toLowerCase()}` : null;
    case "telegram":
      return config.telegram?.chatId ? `telegram:${config.telegram.chatId.trim()}` : null;
    case "webhook":
      return config.webhook?.url ? `webhook:${config.webhook.url.trim()}` : null;
  }
}

export interface DigestScheduleUpdate {
  digest?: NotificationDigestOption;
  /** `null` removes the time zone and restores the pre-#875 behaviour. */
  timeZone?: string | null;
  digestHourLocal?: number;
}

const toSeconds = (ms: number): number => Math.floor(ms / 1000);

/**
 * The digest schedule a subscription follows, or `null` when its events are
 * dispatched as they arrive. Only email subscriptions that carry a time zone
 * and a non-instant digest are scheduled; everything else (including every
 * subscription created before #875) keeps the original per-event behaviour.
 */
export function digestScheduleOf(
  sub: Pick<Subscription, "channel" | "digest" | "timeZone" | "digestHourLocal">
): DigestSchedule | null {
  if (sub.channel !== "email" || sub.digest === "instant" || !sub.timeZone) return null;
  return {
    digest: sub.digest,
    timeZone: sub.timeZone,
    digestHourLocal: sub.digestHourLocal ?? DEFAULT_DIGEST_HOUR_LOCAL,
  };
}

export class SubscriptionStore {
  private subscriptions = new Map<string, Subscription>();
  private disabledDestinations = new Map<string, string>();
  private deliveredIdempotencyKeys = new Set<string>();
  private digestQueue = new Map<string, StreamEvent[]>();
  private pendingDigestEvents = new Map<string, StreamEvent[]>();

  /**
   * Adds a new verified subscription for a Stellar address.
   */
  async addSubscription(
    input: CreateSubscriptionInput,
    nowMs: number = Date.now()
  ): Promise<Subscription> {
    const destKey = getDestinationKey(input.channel, input.config);
    if (destKey && this.disabledDestinations.has(destKey)) {
      throw new Error(
        `Destination is permanently unsubscribed (${this.disabledDestinations.get(destKey)}).`
      );
    }

    const id = `sub_${randomBytes(12).toString("hex")}`;
    const now = toSeconds(nowMs);

    let timeZone: string | undefined;
    if (input.timeZone !== undefined) {
      const canonical = canonicalizeTimeZone(input.timeZone);
      if (!canonical) throw new RangeError(`Invalid IANA time zone: ${String(input.timeZone)}`);
      timeZone = canonical;
    }

    const subscription: Subscription = {
      id,
      address: input.address,
      channel: input.channel,
      config: input.config,
      eventTypes: input.eventTypes.length > 0 ? input.eventTypes : ["claim", "liveness", "cancel"],
      digest: input.digest ?? "instant",
      status: "active",
      verifiedAt: now,
      destinationVerified:
        input.destinationVerified ??
        (input.channel !== "sms" && input.channel !== "web_push"),
      quietHours: input.quietHours,
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
    };

    if (timeZone) {
      subscription.timeZone = timeZone;
      subscription.digestHourLocal = input.digestHourLocal ?? DEFAULT_DIGEST_HOUR_LOCAL;
      const schedule = digestScheduleOf(subscription);
      if (schedule) subscription.nextDigestAt = toSeconds(computeNextDigestAt(nowMs, schedule));
    }

    this.subscriptions.set(id, subscription);
    return subscription;
  }

  /**
   * Changes a subscription's digest cadence, time zone or hour. The next fire
   * is recomputed in the new zone, skipping any period already served, so a
   * change mid-window neither duplicates nor drops the current period's digest
   * (buffered events stay queued for the next fire).
   */
  async updateDigestSchedule(
    id: string,
    address: string,
    update: DigestScheduleUpdate,
    nowMs: number = Date.now()
  ): Promise<Subscription | null> {
    const sub = this.subscriptions.get(id);
    if (!sub || sub.address !== address) return null;

    if (update.timeZone !== undefined && update.timeZone !== null) {
      const canonical = canonicalizeTimeZone(update.timeZone);
      if (!canonical) throw new RangeError(`Invalid IANA time zone: ${String(update.timeZone)}`);
      sub.timeZone = canonical;
      sub.digestHourLocal = sub.digestHourLocal ?? DEFAULT_DIGEST_HOUR_LOCAL;
    } else if (update.timeZone === null) {
      sub.timeZone = undefined;
      sub.digestHourLocal = undefined;
    }
    if (update.digest !== undefined) sub.digest = update.digest;
    if (update.digestHourLocal !== undefined && sub.timeZone) {
      sub.digestHourLocal = update.digestHourLocal;
    }

    const schedule = digestScheduleOf(sub);
    if (schedule) {
      const served = sub.lastDigestPeriodAt === undefined ? undefined : sub.lastDigestPeriodAt * 1000;
      sub.nextDigestAt = toSeconds(computeNextDigestAt(nowMs, schedule, served));
    } else {
      sub.nextDigestAt = undefined;
    }
    sub.updatedAt = toSeconds(nowMs);
    return { ...sub };
  }

  /** Buffers an event for a scheduled digest (deduplicated by event id). */
  async enqueueDigestEvent(subscriptionId: string, event: StreamEvent): Promise<void> {
    const queue = this.pendingDigestEvents.get(subscriptionId) ?? [];
    if (!queue.some((e) => e.id === event.id)) queue.push(event);
    this.pendingDigestEvents.set(subscriptionId, queue);
  }

  /** Removes and returns every buffered digest event for a subscription. */
  async takeDigestEvents(subscriptionId: string): Promise<StreamEvent[]> {
    const queue = this.pendingDigestEvents.get(subscriptionId) ?? [];
    this.pendingDigestEvents.delete(subscriptionId);
    return queue;
  }

  /** Puts events back at the front of the buffer after a failed digest delivery. */
  async restoreDigestEvents(subscriptionId: string, events: StreamEvent[]): Promise<void> {
    const queue = this.pendingDigestEvents.get(subscriptionId) ?? [];
    const merged = [...events, ...queue.filter((e) => !events.some((x) => x.id === e.id))];
    if (merged.length > 0) this.pendingDigestEvents.set(subscriptionId, merged);
  }

  async pendingDigestCount(subscriptionId: string): Promise<number> {
    return this.pendingDigestEvents.get(subscriptionId)?.length ?? 0;
  }

  /** Active scheduled-digest subscriptions whose next fire is at or before `nowMs`. */
  async findDueDigestSubscriptions(nowMs: number = Date.now()): Promise<Subscription[]> {
    const due: Subscription[] = [];
    for (const sub of this.subscriptions.values()) {
      if (
        sub.status === "active" &&
        digestScheduleOf(sub) !== null &&
        sub.nextDigestAt !== undefined &&
        sub.nextDigestAt * 1000 <= nowMs
      ) {
        due.push({ ...sub });
      }
    }
    return due;
  }

  /**
   * Records that the period whose scheduled fire time is `periodAtMs` has been
   * served, and schedules the next fire strictly after `nowMs` in a later
   * period. Advancing from `nowMs` (not from the missed fire time) is what turns
   * a backlog after downtime into a single digest instead of a burst.
   */
  async markDigestServed(
    subscriptionId: string,
    periodAtMs: number,
    nowMs: number = Date.now()
  ): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;
    const schedule = digestScheduleOf(sub);
    sub.lastDigestPeriodAt = toSeconds(periodAtMs);
    sub.nextDigestAt = schedule
      ? toSeconds(computeNextDigestAt(Math.max(nowMs, periodAtMs), schedule, periodAtMs))
      : undefined;
    sub.updatedAt = toSeconds(nowMs);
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
   * Removes a subscription, verifying that the caller address owns it.
   */
  async removeSubscription(id: string, address: string): Promise<boolean> {
    const sub = this.subscriptions.get(id);
    if (!sub || sub.address !== address) return false;
    this.pendingDigestEvents.delete(id);
    this.digestQueue.delete(id);
    return this.subscriptions.delete(id);
  }

  /**
   * Updates subscription status (e.g. user manually pauses or reactivates).
   */
  async updateStatus(
    id: string,
    address: string,
    status: SubscriptionStatus
  ): Promise<Subscription | null> {
    const sub = this.subscriptions.get(id);
    if (!sub || sub.address !== address) return null;

    sub.status = status;
    sub.updatedAt = Math.floor(Date.now() / 1000);
    if (status === "active") {
      sub.consecutiveFailures = 0;
      sub.bounceReason = undefined;
    }
    return { ...sub };
  }

  /**
   * Permanently disables a destination (e.g. SMS STOP or Web Push 410 Gone)
   * across replays and future re-subscriptions.
   */
  async permanentlyDisableDestination(
    subscriptionId: string,
    reason: string
  ): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;
    const now = Math.floor(Date.now() / 1000);
    sub.status = "unsubscribed";
    sub.unsubscribedAt = now;
    sub.unsubscribeReason = reason;
    sub.bounceReason = reason;
    sub.updatedAt = now;

    const destKey = getDestinationKey(sub.channel, sub.config);
    if (destKey) {
      this.disabledDestinations.set(destKey, reason);
    }
    this.digestQueue.delete(subscriptionId);
    this.pendingDigestEvents.delete(subscriptionId);
  }

  async unsubscribeByDestination(
    channel: NotificationChannelType,
    destination: string,
    reason = "User requested STOP/unsubscribe",
    ownerAddress?: string
  ): Promise<number> {
    const normalized =
      channel === "email" ? destination.trim().toLowerCase() : destination.trim();
    const destKey = `${channel}:${normalized}`;
    let count = 0;
    const now = Math.floor(Date.now() / 1000);
    for (const sub of this.subscriptions.values()) {
      // When an owner is given (authenticated API path), only that owner's
      // subscriptions are touched; a bare destination can no longer
      // unsubscribe other people's subscriptions.
      if (ownerAddress !== undefined && sub.address !== ownerAddress) continue;
      if (getDestinationKey(sub.channel, sub.config) === destKey) {
        sub.status = "unsubscribed";
        sub.unsubscribedAt = now;
        sub.unsubscribeReason = reason;
        sub.updatedAt = now;
        this.digestQueue.delete(sub.id);
        this.pendingDigestEvents.delete(sub.id);
        count++;
      }
    }
    // Permanently disable the destination only when it actually belonged
    // to a subscription we unsubscribed (or on the unscoped carrier-STOP
    // path), so an authenticated caller cannot block a stranger's number.
    if (ownerAddress === undefined || count > 0) {
      this.disabledDestinations.set(destKey, reason);
    }
    return count;
  }

  isDestinationDisabled(
    channel: NotificationChannelType,
    config: SubscriptionConfig
  ): boolean {
    const destKey = getDestinationKey(channel, config);
    return destKey ? this.disabledDestinations.has(destKey) : false;
  }

  hasDeliveredIdempotencyKey(idempotencyKey: string): boolean {
    return this.deliveredIdempotencyKeys.has(idempotencyKey);
  }

  markIdempotencyKeyDelivered(idempotencyKey: string): void {
    this.deliveredIdempotencyKeys.add(idempotencyKey);
  }

  enqueueDigestItem(subscriptionId: string, event: StreamEvent): void {
    const queue = this.digestQueue.get(subscriptionId) ?? [];
    if (!queue.some((e) => e.id === event.id)) {
      queue.push(event);
      this.digestQueue.set(subscriptionId, queue);
    }
  }

  getDigestQueue(subscriptionId: string): StreamEvent[] {
    return [...(this.digestQueue.get(subscriptionId) ?? [])];
  }

  drainDigestQueue(subscriptionId: string): StreamEvent[] {
    const items = this.digestQueue.get(subscriptionId) ?? [];
    this.digestQueue.delete(subscriptionId);
    return items;
  }

  async updatePreferences(
    id: string,
    address: string,
    prefs: {
      eventTypes?: StreamEventType[];
      digest?: NotificationDigestOption;
      quietHours?: QuietHoursConfig;
      destinationVerified?: boolean;
    }
  ): Promise<Subscription | null> {
    const sub = this.subscriptions.get(id);
    if (!sub || sub.address !== address) return null;
    if (prefs.eventTypes) sub.eventTypes = prefs.eventTypes;
    if (prefs.digest) sub.digest = prefs.digest;
    if (prefs.quietHours !== undefined) sub.quietHours = prefs.quietHours;
    if (prefs.destinationVerified !== undefined) {
      sub.destinationVerified = prefs.destinationVerified;
    }
    sub.updatedAt = Math.floor(Date.now() / 1000);
    return { ...sub };
  }

  /**
   * Resets all subscriptions in memory (primarily for unit/integration tests).
   */
  clear(): void {
    this.subscriptions.clear();
    this.disabledDestinations.clear();
    this.deliveredIdempotencyKeys.clear();
    this.digestQueue.clear();
    this.pendingDigestEvents.clear();
  }
}

// Global singleton instance for runtime state
export const defaultSubscriptionStore = new SubscriptionStore();
