/**
 * Signed, hash-chained audit log export (issue #803).
 *
 * An export bundle is a page of journalled events — governance actions
 * (policy/template/oracle changes) and stream lifecycle events from both the
 * core and admin contracts — in deterministic order, each record carrying the
 * hash of the previous one, plus a manifest (range, counts, chain head,
 * coverage warnings) signed with the operator's Ed25519 key. An external
 * auditor verifies the bundle offline with `verify-cli.ts`: no indexer, no
 * network, only the bundle and the operator public key they pinned out of
 * band. Tampering with any record, reordering, dropping or inserting one
 * breaks the chain; tampering with the manifest breaks the signature.
 *
 * Trust model, stated plainly (cf. docs/ATTESTATION.md): the signature proves
 * the bundle is what the holder of the operator key exported, and the chain
 * proves the records in it are internally consistent and complete *as
 * exported*. Neither proves the indexer saw every onchain event — that is
 * what the coverage section is for. Gaps the indexer knows about (a range
 * starting before its certified history, ending past its indexed tip,
 * records journalled before contract ids were persisted) are reported as
 * explicit warnings in the signed manifest, never silently omitted. The
 * auditor's remaining check is against the chain itself: every record names
 * its ledger, transaction hash and contract id, so any record can be
 * re-derived from Soroban RPC `getEvents`.
 *
 * Redaction (docs/PRIVACY.md): an audit export is the opposite surface from
 * telemetry. Public onchain identifiers — addresses, contract ids, tx
 * hashes, amounts — are exported in full, because verifying against the
 * chain is the point. What never leaves is offchain telemetry/PII that may
 * have ridden along in a payload: trace/span ids, IPs, emails, user agents
 * and similar keys are stripped recursively before hashing, so the exported
 * record is exactly the record the chain commits to.
 */
import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";

export const AUDIT_SCHEMA = "streampay.audit-export/v1";
export const AUDIT_RECORD_PREFIX = "STREAMPAY_AUDIT_RECORD_V1\0";
export const AUDIT_MANIFEST_PREFIX = "STREAMPAY_AUDIT_MANIFEST_V1\0";
export const AUDIT_GENESIS_PREFIX = "STREAMPAY_AUDIT_GENESIS_V1\0";

/** Hash every chain starts from; the first record's `prevHash`. */
export const AUDIT_GENESIS_HASH = createHash("sha256").update(AUDIT_GENESIS_PREFIX).digest("hex");

export type AuditCategory = "governance" | "policy" | "template" | "oracle" | "stream" | "other";

/**
 * Event-name → audit category. Governance/policy/template/oracle are the
 * administrative trail issue #803 names; everything else the journal holds is
 * stream lifecycle or `other`, and is exported too — an export that silently
 * filtered the journal could not reconcile its counts to the indexer.
 */
const CATEGORY_BY_NAME: Record<string, AuditCategory> = {
  governance_action_proposed: "governance",
  governance_action_signed: "governance",
  governance_action_executed: "governance",
  governance_action_vetoed: "governance",
  governance_signers_set: "governance",
  contract_frozen_state_changed: "governance",
  contract_upgraded: "governance",
  upgrade_proposed: "governance",
  upgrade_cancelled: "governance",
  fee_withdrawn: "governance",
  policy_initialized: "policy",
  policy_asset_queued: "policy",
  policy_asset_executed: "policy",
  policy_handoff_proposed: "policy",
  policy_handoff_accepted: "policy",
  policy_handoff_cancelled: "policy",
  stream_policy_set: "policy",
  template_approved: "template",
  template_instantiated: "template",
  oracle_config_updated: "oracle",
  oracle_time_reported: "oracle",
  oracle_stale_fallback: "oracle",
};

export function auditCategory(name: string): AuditCategory {
  return CATEGORY_BY_NAME[name] ?? (name.startsWith("stream") || name === "withdrawn" ? "stream" : "other");
}

/**
 * Governance/policy/template/oracle event names the ingester must subscribe
 * to for the audit trail to exist at all. Before #803 the topic filters named
 * only stream lifecycle events, so governance traffic from either contract
 * was never journalled.
 */
export const AUDIT_GOVERNANCE_EVENT_NAMES = Object.keys(CATEGORY_BY_NAME).sort();

/** One journal row, as the store hands it to the exporter. */
export interface AuditSourceEvent {
  id: string;
  name: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string | null;
  contractId: string | null;
  streamId: string | null;
  data: Record<string, unknown>;
}

export interface AuditRecord {
  /** Position in the full range export, 0-based; pages continue the count. */
  seq: number;
  id: string;
  name: string;
  category: AuditCategory;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string | null;
  contractId: string | null;
  streamId: string | null;
  data: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface AuditCoverage {
  /** First ledger present in the journal, or null when it is empty. */
  journalFloorLedger: number | null;
  /** Ledger from which the indexer certifies complete event history, if known. */
  completeHistoryStartLedger: number | null;
  /** Highest ledger the ingester reports having processed, if known. */
  indexedThroughLedger: number | null;
  /** Explicit coverage warnings; empty means none were detected. */
  warnings: string[];
}

export interface AuditManifest {
  schema: typeof AUDIT_SCHEMA;
  /** ISO timestamp of the export; informational, covered by the signature. */
  exportedAt: string;
  networkPassphrase: string | null;
  /** Contracts the operator declares this indexer governs (core + admin). */
  contractIds: string[];
  range: { fromLedger: number; toLedger: number };
  ordering: string;
  counts: {
    /** Journal rows in the full requested range — reconciles to the indexer. */
    totalInRange: number;
    /** Records in this page. */
    returned: number;
    /** Duplicate source rows dropped before chaining (reorg/redelivery). */
    duplicatesDropped: number;
    byCategory: Record<string, number>;
    byName: Record<string, number>;
  };
  /** Seq of the first record in this page (0 for the first page). */
  firstSeq: number;
  /** Hash the first record chains from (genesis, or the previous page head). */
  prevChainHead: string;
  /** Hash of the last record in this page; genesis when the page is empty. */
  chainHead: string;
  /** True when this page reaches the end of the range. */
  complete: boolean;
  /** Opaque cursor for the next page, or null when complete. */
  nextCursor: string | null;
  coverage: AuditCoverage;
  signerPublicKey: string;
  /** Base64 Ed25519 signature over the manifest digest (see below). */
  signature: string;
}

export interface AuditBundle {
  manifest: AuditManifest;
  records: AuditRecord[];
}

/** Resumption state carried between pages; opaque to clients. */
export interface AuditCursor {
  fromLedger: number;
  toLedger: number;
  afterLedger: number;
  afterId: string;
  seq: number;
  prevHash: string;
}

export function encodeAuditCursor(cursor: AuditCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeAuditCursor(raw: string): AuditCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new Error("cursor is not a valid audit export cursor");
  }
  const c = parsed as Partial<AuditCursor>;
  if (
    !Number.isInteger(c.fromLedger) || !Number.isInteger(c.toLedger) ||
    !Number.isInteger(c.afterLedger) || typeof c.afterId !== "string" ||
    !Number.isInteger(c.seq) || typeof c.prevHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(c.prevHash)
  ) {
    throw new Error("cursor is not a valid audit export cursor");
  }
  return c as AuditCursor;
}

/**
 * Canonical JSON: object keys sorted recursively, bigints as decimal
 * strings, `undefined` dropped. The hash chain and the manifest signature
 * commit to these bytes, so exporter and offline verifier must produce them
 * identically from the same logical value.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("cannot canonicalize a non-finite number");
    return JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item ?? null)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  throw new Error(`cannot canonicalize ${typeof value}`);
}

/** Payload keys that are telemetry/PII, never onchain data (docs/PRIVACY.md). */
const REDACTED_KEYS = new Set([
  "trace_id", "traceid", "span_id", "spanid", "parent_span_id",
  "ip", "ip_address", "remote_address", "email", "user_agent", "useragent",
  "telegram_id", "chat_id", "session_id", "request_id", "api_key", "authorization",
]);

const EMAIL_VALUE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const IPV4_VALUE = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Strip telemetry/PII from an event payload before it is hashed or exported.
 * Public onchain identifiers pass through untouched; a value that is itself
 * an email or IPv4 address is dropped whatever key it rode in under.
 */
export function redactAuditData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactAuditData);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (REDACTED_KEYS.has(key.toLowerCase())) continue;
      out[key] = redactAuditData(v);
    }
    return out;
  }
  if (typeof value === "string" && (EMAIL_VALUE.test(value) || IPV4_VALUE.test(value))) return null;
  return value;
}

function recordHash(record: Omit<AuditRecord, "hash">): string {
  return createHash("sha256")
    .update(AUDIT_RECORD_PREFIX)
    .update(canonicalJson(record))
    .digest("hex");
}

/** Digest the operator signs: domain-separated hash of the unsigned manifest. */
export function auditManifestDigest(manifest: Omit<AuditManifest, "signature" | "signerPublicKey">): Buffer {
  return createHash("sha256")
    .update(AUDIT_MANIFEST_PREFIX)
    .update(canonicalJson(manifest))
    .digest();
}

export interface BuildAuditBundleOptions {
  fromLedger: number;
  toLedger: number;
  /** Page of source rows, already range-filtered; sorted and deduped here. */
  events: AuditSourceEvent[];
  /** Journal rows in the full range (for count reconciliation). */
  totalInRange: number;
  /** True when more rows remain after this page. */
  hasMore: boolean;
  /** Cursor this page resumed from, if any. */
  cursor?: AuditCursor;
  coverage: Omit<AuditCoverage, "warnings">;
  signer: Keypair;
  networkPassphrase?: string | null;
  contractIds?: string[];
  exportedAt?: string;
}

/**
 * Build one signed export page. Source rows are deduplicated by event id
 * (reorg/redelivery duplicates are counted and reported, never chained
 * twice) and ordered deterministically by (ledger, event id) — the RPC
 * event id encodes transaction/event position within its ledger.
 */
export function buildAuditBundle(options: BuildAuditBundleOptions): AuditBundle {
  const { fromLedger, toLedger } = options;
  if (!Number.isInteger(fromLedger) || !Number.isInteger(toLedger) || fromLedger < 0 || toLedger < fromLedger) {
    throw new Error("audit export range must be integers with 0 <= fromLedger <= toLedger");
  }
  if (options.cursor && (options.cursor.fromLedger !== fromLedger || options.cursor.toLedger !== toLedger)) {
    throw new Error("cursor was issued for a different audit export range");
  }

  const sorted = [...options.events].sort(
    (a, b) => a.ledger - b.ledger || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const seen = new Set<string>();
  const unique: AuditSourceEvent[] = [];
  let duplicatesDropped = 0;
  for (const event of sorted) {
    if (seen.has(event.id)) {
      duplicatesDropped += 1;
      continue;
    }
    seen.add(event.id);
    unique.push(event);
  }

  const firstSeq = options.cursor?.seq ?? 0;
  let prevHash = options.cursor?.prevHash ?? AUDIT_GENESIS_HASH;
  const prevChainHead = prevHash;
  const records: AuditRecord[] = unique.map((event, index) => {
    const unsigned: Omit<AuditRecord, "hash"> = {
      seq: firstSeq + index,
      id: event.id,
      name: event.name,
      category: auditCategory(event.name),
      ledger: event.ledger,
      ledgerClosedAt: event.ledgerClosedAt,
      txHash: event.txHash,
      contractId: event.contractId,
      streamId: event.streamId,
      data: redactAuditData(event.data) as Record<string, unknown>,
      prevHash,
    };
    const hash = recordHash(unsigned);
    prevHash = hash;
    return { ...unsigned, hash };
  });

  const byCategory: Record<string, number> = {};
  const byName: Record<string, number> = {};
  for (const record of records) {
    byCategory[record.category] = (byCategory[record.category] ?? 0) + 1;
    byName[record.name] = (byName[record.name] ?? 0) + 1;
  }

  const warnings: string[] = [];
  const { journalFloorLedger, completeHistoryStartLedger, indexedThroughLedger } = options.coverage;
  const certifiedFrom = completeHistoryStartLedger ?? journalFloorLedger;
  if (certifiedFrom === null) {
    warnings.push("journal is empty: no coverage can be certified for this range");
  } else if (fromLedger < certifiedFrom) {
    warnings.push(
      completeHistoryStartLedger !== null
        ? `coverage gap: range starts at ledger ${fromLedger}, before the indexer's certified complete history start ${certifiedFrom}; events in [${fromLedger}, ${certifiedFrom - 1}] may be missing`
        : `coverage unverified: range starts at ledger ${fromLedger}, before the first journalled event at ${certifiedFrom}, and no certified history start is recorded; earlier events may be missing`,
    );
  }
  if (indexedThroughLedger === null) {
    warnings.push("coverage unverified: the indexer reports no indexed-through ledger, so the end of this range cannot be certified complete");
  } else if (toLedger > indexedThroughLedger) {
    warnings.push(
      `coverage gap: range ends at ledger ${toLedger}, past the indexer's indexed-through ledger ${indexedThroughLedger}; events in [${indexedThroughLedger + 1}, ${toLedger}] are not yet indexed`,
    );
  }
  const missingContractId = records.filter((r) => r.contractId === null).length;
  if (missingContractId > 0) {
    warnings.push(
      `${missingContractId} record(s) carry no contract id (journalled before contract ids were persisted); their emitting contract cannot be confirmed from the export alone`,
    );
  }
  if (duplicatesDropped > 0) {
    warnings.push(`${duplicatesDropped} duplicate source row(s) dropped before chaining (reorg/redelivery)`);
  }

  const last = records[records.length - 1];
  const complete = !options.hasMore;
  const unsignedManifest: Omit<AuditManifest, "signature" | "signerPublicKey"> = {
    schema: AUDIT_SCHEMA,
    exportedAt: options.exportedAt ?? new Date().toISOString(),
    networkPassphrase: options.networkPassphrase ?? null,
    contractIds: options.contractIds ?? [],
    range: { fromLedger, toLedger },
    ordering: "ledger ASC, event id ASC (RPC event id encodes transaction/event position within the ledger)",
    counts: {
      totalInRange: options.totalInRange,
      returned: records.length,
      duplicatesDropped,
      byCategory,
      byName,
    },
    firstSeq,
    prevChainHead,
    chainHead: last?.hash ?? prevChainHead,
    complete,
    nextCursor:
      complete || !last
        ? null
        : encodeAuditCursor({
            fromLedger,
            toLedger,
            afterLedger: last.ledger,
            afterId: last.id,
            seq: last.seq + 1,
            prevHash: last.hash,
          }),
    coverage: { ...options.coverage, warnings },
  };
  const signature = options.signer.sign(auditManifestDigest(unsignedManifest));
  return {
    manifest: {
      ...unsignedManifest,
      signerPublicKey: options.signer.publicKey(),
      signature: Buffer.from(signature).toString("base64"),
    },
    records,
  };
}

export interface AuditVerification {
  ok: boolean;
  /** Named failures; empty when `ok`. */
  errors: string[];
  /** Coverage warnings carried by the (signature-verified) manifest. */
  warnings: string[];
  recordCount: number;
  chainHead: string | null;
}

/**
 * Verify a bundle offline: manifest signature against the pinned operator
 * key (or the key named in the manifest when none is pinned — weaker, and
 * reported), then every record hash, the chain linkage, sequence continuity,
 * ordering, and the manifest counts. Any tampering names its failure.
 */
export function verifyAuditBundle(
  bundle: AuditBundle,
  options: { pinnedPublicKey?: string } = {},
): AuditVerification {
  const errors: string[] = [];
  const { manifest, records } = bundle;
  if (!manifest || manifest.schema !== AUDIT_SCHEMA) {
    return { ok: false, errors: [`manifest schema is not ${AUDIT_SCHEMA}`], warnings: [], recordCount: 0, chainHead: null };
  }
  if (!Array.isArray(records)) {
    return { ok: false, errors: ["bundle records is not an array"], warnings: [], recordCount: 0, chainHead: null };
  }

  const { signature, signerPublicKey, ...unsigned } = manifest;
  const verifyKey = options.pinnedPublicKey ?? signerPublicKey;
  if (options.pinnedPublicKey && options.pinnedPublicKey !== signerPublicKey) {
    errors.push(`manifest signer ${signerPublicKey} does not match the pinned operator key ${options.pinnedPublicKey}`);
  }
  try {
    const valid = Keypair.fromPublicKey(verifyKey).verify(
      auditManifestDigest(unsigned),
      Buffer.from(signature, "base64"),
    );
    if (!valid) errors.push("manifest signature does not verify");
  } catch (err) {
    errors.push(`manifest signature cannot be checked: ${err instanceof Error ? err.message : String(err)}`);
  }

  let prevHash = manifest.prevChainHead;
  const byCategory: Record<string, number> = {};
  const byName: Record<string, number> = {};
  records.forEach((record, index) => {
    const label = `record seq ${record.seq} (${record.id})`;
    if (record.seq !== manifest.firstSeq + index) {
      errors.push(`${label}: sequence gap, expected seq ${manifest.firstSeq + index}`);
    }
    if (record.prevHash !== prevHash) {
      errors.push(`${label}: prevHash does not match the previous record hash (chain broken)`);
    }
    const { hash, ...unsignedRecord } = record;
    if (recordHash(unsignedRecord) !== hash) {
      errors.push(`${label}: hash does not match record contents (tampered)`);
    }
    if (record.ledger < manifest.range.fromLedger || record.ledger > manifest.range.toLedger) {
      errors.push(`${label}: ledger ${record.ledger} is outside the manifest range`);
    }
    if (index > 0) {
      const prev = records[index - 1];
      if (record.ledger < prev.ledger || (record.ledger === prev.ledger && record.id <= prev.id)) {
        errors.push(`${label}: out of deterministic (ledger, id) order`);
      }
    }
    byCategory[record.category] = (byCategory[record.category] ?? 0) + 1;
    byName[record.name] = (byName[record.name] ?? 0) + 1;
    prevHash = hash;
  });

  const chainHead = records.length > 0 ? records[records.length - 1].hash : manifest.prevChainHead;
  if (manifest.chainHead !== chainHead) {
    errors.push("manifest chainHead does not match the last record hash");
  }
  if (manifest.counts.returned !== records.length) {
    errors.push(`manifest counts.returned ${manifest.counts.returned} != ${records.length} records present`);
  }
  if (canonicalJson(manifest.counts.byCategory) !== canonicalJson(byCategory)) {
    errors.push("manifest counts.byCategory does not reconcile to the records present");
  }
  if (canonicalJson(manifest.counts.byName) !== canonicalJson(byName)) {
    errors.push("manifest counts.byName does not reconcile to the records present");
  }
  if (manifest.complete && manifest.firstSeq + records.length !== manifest.counts.totalInRange) {
    errors.push(
      `complete export holds ${manifest.firstSeq + records.length} records but manifest counts.totalInRange is ${manifest.counts.totalInRange}`,
    );
  }
  if (!manifest.complete && !manifest.nextCursor) {
    errors.push("manifest is incomplete but carries no nextCursor to resume from");
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings: manifest.coverage?.warnings ?? [],
    recordCount: records.length,
    chainHead,
  };
}

// ── CSV form ────────────────────────────────────────────────────────────────
// The CSV carries the same records (data as canonical JSON in one column);
// the manifest travels separately as JSON and is verified identically.

export const AUDIT_CSV_COLUMNS = [
  "seq", "id", "name", "category", "ledger", "ledger_closed_at", "tx_hash",
  "contract_id", "stream_id", "data", "prev_hash", "hash",
] as const;

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function auditRecordsToCsv(records: AuditRecord[]): string {
  const lines = [AUDIT_CSV_COLUMNS.join(",")];
  for (const r of records) {
    lines.push(
      [
        String(r.seq), r.id, r.name, r.category, String(r.ledger), r.ledgerClosedAt,
        r.txHash ?? "", r.contractId ?? "", r.streamId ?? "",
        canonicalJson(r.data), r.prevHash, r.hash,
      ].map(csvCell).join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Minimal RFC 4180 reader, enough for files `auditRecordsToCsv` produces. */
export function parseAuditCsv(text: string): AuditRecord[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) { row.push(cell); rows.push(row); }

  const [header, ...body] = rows;
  if (!header || header.join(",") !== AUDIT_CSV_COLUMNS.join(",")) {
    throw new Error(`CSV header is not the audit export header (${AUDIT_CSV_COLUMNS.join(",")})`);
  }
  return body.map((cells) => {
    if (cells.length !== AUDIT_CSV_COLUMNS.length) {
      throw new Error(`CSV row has ${cells.length} cells, expected ${AUDIT_CSV_COLUMNS.length}`);
    }
    const [seq, id, name, category, ledger, ledgerClosedAt, txHash, contractId, streamId, data, prevHash, hash] = cells;
    return {
      seq: Number(seq),
      id,
      name,
      category: category as AuditCategory,
      ledger: Number(ledger),
      ledgerClosedAt,
      txHash: txHash === "" ? null : txHash,
      contractId: contractId === "" ? null : contractId,
      streamId: streamId === "" ? null : streamId,
      data: JSON.parse(data) as Record<string, unknown>,
      prevHash,
      hash,
    };
  });
}
