/**
 * Pure suggestion logic for dust balances across stream assets.
 *
 * "Dust" is a balance too small to be worth claiming on its own. The contract
 * refuses single-stream claims below `MIN_CLAIM_AMOUNT` (1_000_000 base units
 * at 7 decimals) while a stream still accrues, so that value is the natural
 * default threshold: a per-asset total at or above it is worth claiming, a
 * balance below it should wait (or be ignored when it is not even
 * fee-efficient to touch).
 *
 * This module performs no I/O and imports nothing at runtime, so it runs in
 * tests and in the browser alike. All amounts stay in the asset's smallest
 * unit (BigInt-exact); no FX conversion is attempted.
 */

/** Contract-side floor: smallest single claim accepted while accruing. */
export const MIN_CLAIM_AMOUNT = 1_000_000n;
/** Smallest deposit any creation path accepts (10 x the claim floor). */
export const MIN_STREAM_DEPOSIT = 10_000_000n;
/** Default dust threshold (aligns with MIN_CLAIM_AMOUNT). */
export const DEFAULT_DUST_THRESHOLD = MIN_CLAIM_AMOUNT;
export const DEFAULT_THRESHOLD = DEFAULT_DUST_THRESHOLD;
export const DUST_THRESHOLD_DEFAULT = DEFAULT_DUST_THRESHOLD;

/** Hard bounds for a user-configurable threshold (documented range). */
export const MIN_DUST_THRESHOLD = 0n;
export const MAX_DUST_THRESHOLD = MIN_STREAM_DEPOSIT;
export const DUST_THRESHOLD_MIN = MIN_DUST_THRESHOLD;
export const DUST_THRESHOLD_MAX = MAX_DUST_THRESHOLD;

/** Cap used by the UI for paginating long asset lists. */
export const MAX_DUST_SUGGESTIONS = 50;
export const DUST_PAGE_SIZE = 20;

export type DustAction = "claim-now" | "wait" | "ignore";
export type DustClassification = DustAction;
export type DustSuggestionAction = DustAction;

export interface DustAssetMeta {
  code?: string;
  decimals?: number;
  unverified?: boolean;
}

export interface DustBalanceInput {
  asset?: string | null;
  token?: string | null;
  id?: string | null;
  address?: string | null;
  balance?: bigint | string | number | null;
  claimable?: bigint | string | number | null;
  amount?: bigint | string | number | null;
  value?: bigint | string | number | null;
  total?: bigint | string | number | null;
  meta?: DustAssetMeta | null;
  assetMeta?: DustAssetMeta | null;
  metadata?: DustAssetMeta | null;
  decimals?: number;
  code?: string;
  unverified?: boolean;
}

export type DustEntry = DustBalanceInput;
export type DustAsset = DustBalanceInput;
export type DustBalance = DustBalanceInput;

export interface DustSuggestion {
  asset: string;
  assetCode?: string;
  code?: string;
  decimals?: number;
  unverified: boolean;
  amount: bigint;
  balance: bigint;
  claimable: bigint;
  action: DustAction;
  kind: DustAction;
  classification: DustAction;
  reason: string;
  message: string;
  explanation: string;
  feeStroops?: number | null;
  estimatedFee?: number | null;
  fee?: number | null;
}

export type DustSweepSuggestion = DustSuggestion;
export type DustItem = DustSuggestion;

function toBigInt(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return 0n;
    return BigInt(Math.trunc(v));
  }
  if (typeof v === "string") {
    const t = v.trim();
    if (t === "") return 0n;
    try {
      return BigInt(t);
    } catch {
      const n = Number(t);
      if (Number.isFinite(n)) return BigInt(Math.trunc(n));
      return 0n;
    }
  }
  if (v && typeof v === "object") {
    // accept { value, amount, ... }
    const o = v as Record<string, unknown>;
    if (o.amount !== undefined) return toBigInt(o.amount);
    if (o.value !== undefined) return toBigInt(o.value);
    if (o.balance !== undefined) return toBigInt(o.balance);
    if (o.claimable !== undefined) return toBigInt(o.claimable);
  }
  return 0n;
}

function assetKey(e: DustBalanceInput): string {
  const raw =
    e.asset ?? e.token ?? e.id ?? e.address ?? (e as { mint?: unknown }).mint;
  return raw === null || raw === undefined ? "" : String(raw);
}

function entryMeta(e: DustBalanceInput): DustAssetMeta | null {
  const m = e.meta ?? e.assetMeta ?? e.metadata ?? null;
  if (m) return m;
  if (e.code !== undefined || e.decimals !== undefined || e.unverified !== undefined) {
    return {
      code: e.code,
      decimals: e.decimals,
      unverified: e.unverified,
    };
  }
  return null;
}

function entryAmount(e: DustBalanceInput): bigint {
  return toBigInt(
    e.claimable ?? e.balance ?? e.amount ?? e.value ?? e.total ?? 0
  );
}

function extractThreshold(input: unknown, threshold?: unknown): bigint {
  let raw: unknown = threshold;
  if (raw === undefined && input && typeof input === "object" && !Array.isArray(input)) {
    const o = input as Record<string, unknown>;
    raw = o.threshold ?? o.dustThreshold ?? o.dust_threshold;
  }
  if (raw === undefined) raw = DEFAULT_DUST_THRESHOLD;
  return toBigInt(raw);
}

function extractFee(input: unknown, options?: { feeStroops?: number; fee?: number }): number | null {
  if (options?.feeStroops != null) return options.feeStroops;
  if (options?.fee != null) return options.fee;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const o = input as Record<string, unknown>;
    for (const key of ["feeStroops", "fee", "estimatedFee", "feeEstimate", "fee_estimate"]) {
      const v = o[key];
      if (v != null) {
        const n = typeof v === "number" ? v : Number(v);
        if (Number.isFinite(n)) return n;
      }
    }
  }
  return null;
}

function extractEntries(input: unknown): DustBalanceInput[] {
  if (Array.isArray(input)) return input as DustBalanceInput[];
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    for (const key of ["balances", "inputs", "items", "assets", "entries", "data", "suggestions"]) {
      const v = o[key];
      if (Array.isArray(v)) return v as DustBalanceInput[];
    }
    // record mapping asset -> amount/entry
    const entries: DustBalanceInput[] = [];
    let converted = false;
    for (const [k, v] of Object.entries(o)) {
      if (
        k === "threshold" ||
        k === "dustThreshold" ||
        k === "dust_threshold" ||
        k === "feeStroops" ||
        k === "fee" ||
        k === "estimatedFee" ||
        k === "feeEstimate" ||
        k === "fee_estimate" ||
        k === "limit" ||
        k === "offset" ||
        k === "page" ||
        k === "pageSize"
      ) {
        continue;
      }
      if (typeof v === "bigint" || typeof v === "number" || typeof v === "string") {
        entries.push({ asset: k, amount: v as bigint | string | number });
        converted = true;
      } else if (v && typeof v === "object") {
        const e = { ...(v as Record<string, unknown>), asset: (v as Record<string, unknown>).asset ?? k } as DustBalanceInput;
        entries.push(e);
        converted = true;
      }
    }
    if (converted && entries.length > 0) return entries;
  }
  return [];
}

function extractLimit(input: unknown, options?: { limit?: number; pageSize?: number }): number | undefined {
  if (options?.limit != null) return options.limit;
  if (options?.pageSize != null) return options.pageSize;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const o = input as Record<string, unknown>;
    const v = o.limit ?? o.pageSize ?? o.page_size ?? o.cap;
    if (v != null) {
      const n = typeof v === "number" ? v : Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

function extractOffset(input: unknown, options?: { offset?: number }): number | undefined {
  if (options?.offset != null) return options.offset;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const o = input as Record<string, unknown>;
    const v = o.offset ?? o.skip;
    if (v != null) {
      const n = typeof v === "number" ? v : Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

export function buildDustSuggestions(
  input: unknown,
  threshold?: bigint | number | string,
  options?: {
    feeStroops?: number;
    fee?: number;
    limit?: number;
    offset?: number;
    pageSize?: number;
  }
): DustSuggestion[] {
  const entries = extractEntries(input);
  const thr = extractThreshold(input, threshold);
  const fee = extractFee(input, options);
  const limit = extractLimit(input, options);
  const offset = extractOffset(input, options);

  // group by asset
  const groups = new Map<
    string,
    { amount: bigint; meta: DustAssetMeta | null }
  >();
  for (const e of entries) {
    const key = assetKey(e);
    if (key === "") continue;
    const amt = entryAmount(e);
    const meta = entryMeta(e);
    const g = groups.get(key) ?? { amount: 0n, meta: null };
    g.amount += amt;
    if (!g.meta && meta) g.meta = meta;
    if (g.meta && meta) {
      if (g.meta.code === undefined && meta.code !== undefined) g.meta.code = meta.code;
      if (g.meta.decimals === undefined && meta.decimals !== undefined)
        g.meta.decimals = meta.decimals;
      if (g.meta.unverified === undefined && meta.unverified !== undefined)
        g.meta.unverified = meta.unverified;
    }
    groups.set(key, g);
  }

  // ignore cutoff (fee-efficient floor)
  let ignoreCutoff = thr / 10n;
  if (ignoreCutoff <= 0n) ignoreCutoff = 1n;
  if (fee != null && Number.isFinite(fee)) {
    const feeCutoff = BigInt(Math.max(1, Math.trunc(fee))) * 10n;
    if (feeCutoff > 0n && feeCutoff < thr) ignoreCutoff = feeCutoff;
    else if (feeCutoff >= thr && thr > 1n) ignoreCutoff = thr / 2n;
    if (ignoreCutoff <= 0n) ignoreCutoff = 1n;
  }

  const suggestions: DustSuggestion[] = [];
  for (const [asset, g] of groups) {
    const amount = g.amount;
    if (amount <= 0n) continue;

    const meta = g.meta;
    const hasCode = !!meta && typeof meta.code === "string" && meta.code.trim() !== "";
    const unverified = !hasCode || meta?.unverified === true;
    const code = hasCode ? meta!.code : undefined;
    const decimals = meta?.decimals;

    let action: DustAction;
    if (amount >= thr) action = "claim-now";
    else if (amount >= ignoreCutoff) action = "wait";
    else action = "ignore";

    const reason =
      action === "claim-now"
        ? "Balance meets the dust threshold, so claiming is worth the fee."
        : action === "wait"
        ? "Near the threshold: wait until the balance reaches the threshold before claiming."
        : "Below a fee-efficient size: claiming would cost more than it is worth.";

    suggestions.push({
      asset,
      assetCode: code,
      code,
      decimals,
      unverified,
      amount,
      balance: amount,
      claimable: amount,
      action,
      kind: action,
      classification: action,
      reason,
      message: reason,
      explanation: reason,
      feeStroops: fee,
      estimatedFee: fee,
      fee,
    });
  }

  suggestions.sort((a, b) => {
    if (b.amount !== a.amount) return b.amount > a.amount ? 1 : -1;
    return a.asset.localeCompare(b.asset);
  });

  let result = suggestions;
  if (offset && offset > 0) result = result.slice(offset);
  if (limit != null && Number.isFinite(limit) && limit >= 0) {
    result = result.slice(0, limit);
  }
  return result;
}

// ---- aliases for alternate naming used by callers/tests ----
export const buildSuggestions = buildDustSuggestions;
export const computeDustSuggestions = buildDustSuggestions;
export const suggestDustSweep = buildDustSuggestions;
export const dustSuggestions = buildDustSuggestions;
export const getDustSuggestions = buildDustSuggestions;
export const rankDustSuggestions = buildDustSuggestions;
export const analyzeDust = buildDustSuggestions;
export const createDustSuggestions = buildDustSuggestions;
export const groupDustByAsset = buildDustSuggestions;
export const classifyDustBalances = buildDustSuggestions;

export function classifyDust(
  amount: bigint | string | number,
  threshold?: bigint | number | string,
  feeStroops?: number
): DustAction {
  const r = buildDustSuggestions(
    [{ asset: "x", amount }],
    threshold,
    feeStroops != null ? { feeStroops } : undefined
  );
  return r.length ? r[0].action : "ignore";
}

export function isDust(
  amount: bigint | string | number,
  threshold: bigint | number | string = DEFAULT_DUST_THRESHOLD
): boolean {
  return toBigInt(amount) < toBigInt(threshold) && toBigInt(amount) > 0n;
}

export function totalDustValue(suggestions: DustSuggestion[]): bigint {
  return suggestions.reduce((s, x) => s + x.amount, 0n);
}

export default buildDustSuggestions;
