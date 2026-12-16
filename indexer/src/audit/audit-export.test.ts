/**
 * Audit log export tests (issue #803): fixture export verifies offline,
 * tampering breaks the chain, counts reconcile to the journal, coverage
 * gaps warn explicitly, pagination resumes the chain, CSV round-trips, and
 * telemetry/PII never leaves in a record.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import { Keypair, Networks } from "@stellar/stellar-sdk";

import { StreamStore } from "../store.js";
import { createApp } from "../index.js";
import type { DecodedEvent } from "../types.js";
import {
  AUDIT_GENESIS_HASH,
  auditRecordsToCsv,
  buildAuditBundle,
  decodeAuditCursor,
  parseAuditCsv,
  verifyAuditBundle,
  type AuditBundle,
} from "./audit-export.js";

const CORE = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMDR4";
const ADMIN = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBK36U";
const signer = Keypair.random();

function event(partial: Partial<DecodedEvent> & Pick<DecodedEvent, "id" | "name" | "ledger">): DecodedEvent {
  return {
    pagingToken: String(partial.ledger),
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    contractId: CORE,
    streamId: null,
    data: {},
    txHash: `tx-${partial.id}`,
    ...partial,
  };
}

/** Journal spanning governance (both contracts), policy, template, oracle, stream. */
function fixtureStore(): StreamStore {
  const store = new StreamStore(":memory:");
  const events: DecodedEvent[] = [
    event({ id: "0000000100-00001", name: "stream_created", ledger: 100, streamId: "1",
      data: { sender: "Gsender", recipient: "Grecipient", token: "Ctoken", deposit: "1000" } }),
    event({ id: "0000000101-00001", name: "governance_action_proposed", ledger: 101,
      data: { proposed_by: "Ggovernor", executable_at: "200" } }),
    event({ id: "0000000101-00002", name: "policy_asset_queued", ledger: 101, contractId: ADMIN,
      data: { asset: "Ctoken", allowed: true, executable_after: "150" } }),
    event({ id: "0000000102-00001", name: "template_approved", ledger: 102,
      data: { version: 2, token: "Ctoken", duration: "3600" } }),
    event({ id: "0000000103-00001", name: "oracle_config_updated", ledger: 103, contractId: ADMIN,
      data: { threshold: 2, max_stale_seconds: "600" } }),
    event({ id: "0000000104-00001", name: "governance_action_executed", ledger: 104,
      data: { executed_by: "Ggovernor" } }),
    event({ id: "0000000105-00001", name: "withdrawn", ledger: 105, streamId: "1",
      data: { recipient: "Grecipient", amount: "100", withdrawn_total: "100" } }),
  ];
  store.ingestPage(events, "105", 105);
  store.setState("complete_event_history_start_ledger", "100");
  return store;
}

function exportRange(store: StreamStore, from: number, to: number, limit = 1000): AuditBundle {
  const page = store.auditEventsPage(from, to, limit);
  return buildAuditBundle({
    fromLedger: from,
    toLedger: to,
    events: page.events,
    totalInRange: store.auditEventCount(from, to),
    hasMore: page.hasMore,
    coverage: store.auditCoverage(),
    signer,
    networkPassphrase: Networks.TESTNET,
    contractIds: [CORE, ADMIN],
    exportedAt: "2026-01-02T00:00:00Z",
  });
}

describe("audit log export (#803)", () => {
  it("fixture export verifies offline and reconciles counts to the journal", () => {
    const store = fixtureStore();
    try {
      const bundle = exportRange(store, 100, 105);
      assert.equal(bundle.records.length, 7);
      assert.equal(bundle.manifest.counts.totalInRange, store.auditEventCount(100, 105));
      assert.equal(bundle.manifest.counts.byCategory.governance, 2);
      assert.equal(bundle.manifest.counts.byCategory.policy, 1);
      assert.equal(bundle.manifest.counts.byCategory.template, 1);
      assert.equal(bundle.manifest.counts.byCategory.oracle, 1);
      assert.equal(bundle.manifest.counts.byCategory.stream, 2);
      // Governance from both contracts is present and attributed.
      const contracts = new Set(bundle.records.map((r) => r.contractId));
      assert.deepEqual([...contracts].sort(), [CORE, ADMIN].sort());
      assert.equal(bundle.records[0].prevHash, AUDIT_GENESIS_HASH);
      assert.equal(bundle.manifest.chainHead, bundle.records.at(-1)!.hash);
      assert.equal(bundle.manifest.complete, true);
      assert.deepEqual(bundle.manifest.coverage.warnings, []);

      const result = verifyAuditBundle(bundle, { pinnedPublicKey: signer.publicKey() });
      assert.deepEqual(result.errors, []);
      assert.equal(result.ok, true);
    } finally {
      store.close();
    }
  });

  it("tampering any record, the manifest, or the order breaks verification", () => {
    const store = fixtureStore();
    try {
      const bundle = exportRange(store, 100, 105);
      const clone = (): AuditBundle => JSON.parse(JSON.stringify(bundle)) as AuditBundle;

      const tamperedData = clone();
      (tamperedData.records[1].data as Record<string, unknown>).proposed_by = "Gattacker";
      assert.equal(verifyAuditBundle(tamperedData).ok, false);
      assert.match(verifyAuditBundle(tamperedData).errors.join("\n"), /tampered/);

      const dropped = clone();
      dropped.records.splice(2, 1);
      assert.equal(verifyAuditBundle(dropped).ok, false);

      const reordered = clone();
      [reordered.records[1], reordered.records[2]] = [reordered.records[2], reordered.records[1]];
      assert.equal(verifyAuditBundle(reordered).ok, false);

      const tamperedManifest = clone();
      tamperedManifest.manifest.counts.totalInRange = 999;
      const manifestResult = verifyAuditBundle(tamperedManifest);
      assert.equal(manifestResult.ok, false);
      assert.match(manifestResult.errors.join("\n"), /signature/);

      const wrongKey = verifyAuditBundle(clone(), { pinnedPublicKey: Keypair.random().publicKey() });
      assert.equal(wrongKey.ok, false);
      assert.match(wrongKey.errors.join("\n"), /pinned/);
    } finally {
      store.close();
    }
  });

  it("gap fixture produces explicit coverage warnings in the signed manifest", () => {
    const store = fixtureStore();
    try {
      // Range starts before certified history (100) and ends past the
      // indexed-through ledger (105): both gaps must be named, not omitted.
      const bundle = exportRange(store, 90, 120);
      const warnings = bundle.manifest.coverage.warnings.join("\n");
      assert.match(warnings, /coverage gap: range starts at ledger 90/);
      assert.match(warnings, /coverage gap: range ends at ledger 120/);
      // The bundle itself is still authentic — warnings are not failures.
      const result = verifyAuditBundle(bundle, { pinnedPublicKey: signer.publicKey() });
      assert.equal(result.ok, true);
      assert.equal(result.warnings.length, 2);
    } finally {
      store.close();
    }
  });

  it("pagination resumes the chain and the final page reconciles the total", () => {
    const store = fixtureStore();
    try {
      const first = exportRange(store, 100, 105, 3);
      assert.equal(first.records.length, 3);
      assert.equal(first.manifest.complete, false);
      assert.ok(first.manifest.nextCursor);
      assert.equal(verifyAuditBundle(first).ok, true);

      const cursor = decodeAuditCursor(first.manifest.nextCursor!);
      const page = store.auditEventsPage(100, 105, 1000, cursor);
      const second = buildAuditBundle({
        fromLedger: 100,
        toLedger: 105,
        events: page.events,
        totalInRange: store.auditEventCount(100, 105),
        hasMore: page.hasMore,
        cursor,
        coverage: store.auditCoverage(),
        signer,
        exportedAt: "2026-01-02T00:00:00Z",
      });
      assert.equal(second.records.length, 4);
      assert.equal(second.records[0].seq, 3);
      assert.equal(second.records[0].prevHash, first.manifest.chainHead);
      assert.equal(second.manifest.complete, true);
      assert.equal(verifyAuditBundle(second).ok, true);

      // A cursor replayed against a different range is refused.
      assert.throws(
        () => buildAuditBundle({
          fromLedger: 100, toLedger: 104, events: [], totalInRange: 0,
          hasMore: false, cursor, coverage: store.auditCoverage(), signer,
        }),
        /different audit export range/,
      );
    } finally {
      store.close();
    }
  });

  it("duplicate source rows are dropped, counted and warned about", () => {
    const store = fixtureStore();
    try {
      const page = store.auditEventsPage(100, 105, 1000);
      const withDuplicate = [...page.events, page.events[1]];
      const bundle = buildAuditBundle({
        fromLedger: 100, toLedger: 105, events: withDuplicate,
        totalInRange: 7, hasMore: false,
        coverage: store.auditCoverage(), signer,
        exportedAt: "2026-01-02T00:00:00Z",
      });
      assert.equal(bundle.records.length, 7);
      assert.equal(bundle.manifest.counts.duplicatesDropped, 1);
      assert.match(bundle.manifest.coverage.warnings.join("\n"), /duplicate/);
      assert.equal(verifyAuditBundle(bundle).ok, true);
    } finally {
      store.close();
    }
  });

  it("CSV round-trips and verifies against the same manifest", () => {
    const store = fixtureStore();
    try {
      const bundle = exportRange(store, 100, 105);
      const csv = auditRecordsToCsv(bundle.records);
      const parsed = parseAuditCsv(csv);
      assert.deepEqual(parsed, bundle.records);
      const result = verifyAuditBundle(
        { manifest: bundle.manifest, records: parsed },
        { pinnedPublicKey: signer.publicKey() },
      );
      assert.equal(result.ok, true);

      const tampered = csv.replace("Ggovernor", "Gattacker");
      assert.equal(
        verifyAuditBundle({ manifest: bundle.manifest, records: parseAuditCsv(tampered) }).ok,
        false,
      );
    } finally {
      store.close();
    }
  });

  it("telemetry and PII never leave in a record; onchain identifiers stay whole", () => {
    const store = new StreamStore(":memory:");
    try {
      store.ingest(event({
        id: "0000000200-00001", name: "governance_action_proposed", ledger: 200,
        data: {
          proposed_by: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M",
          trace_id: "abc123", spanId: "def456", ip: "203.0.113.7",
          contact: "auditor@example.com",
          nested: { email: "ops@example.com", note: "203.0.113.9" },
        },
      }));
      store.setState("lastLedger", "200");
      store.setState("complete_event_history_start_ledger", "200");
      const bundle = exportRange(store, 200, 200);
      const data = bundle.records[0].data as Record<string, unknown>;
      assert.equal(data.proposed_by, "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M");
      assert.equal("trace_id" in data, false);
      assert.equal("spanId" in data, false);
      assert.equal("ip" in data, false);
      assert.equal(data.contact, null);
      assert.deepEqual(data.nested, { note: null });
      assert.equal(verifyAuditBundle(bundle).ok, true);
    } finally {
      store.close();
    }
  });

  it("endpoint serves json/csv/manifest, paginates, and 503s unconfigured", async () => {
    const store = fixtureStore();
    const configured = createApp(
      store, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined,
      { signer, networkPassphrase: Networks.TESTNET, contractIds: [CORE, ADMIN] },
    );
    const unconfigured = createApp(store);
    const servers = [configured, unconfigured].map((app) => http.createServer(app));
    try {
      const bases: string[] = [];
      for (const server of servers) {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        bases.push(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
      }
      const get = async (url: string) => {
        const res = await fetch(url);
        return { status: res.status, headers: res.headers, text: await res.text() };
      };

      const json = await get(`${bases[0]}/api/audit/export?fromLedger=100&toLedger=105&limit=3`);
      assert.equal(json.status, 200);
      const firstPage = JSON.parse(json.text) as AuditBundle;
      assert.equal(firstPage.records.length, 3);
      assert.equal(verifyAuditBundle(firstPage).ok, true);

      const resumed = await get(
        `${bases[0]}/api/audit/export?fromLedger=100&toLedger=105&cursor=${encodeURIComponent(firstPage.manifest.nextCursor!)}`,
      );
      const secondPage = JSON.parse(resumed.text) as AuditBundle;
      assert.equal(secondPage.records.length, 4);
      assert.equal(secondPage.records[0].prevHash, firstPage.manifest.chainHead);
      assert.equal(verifyAuditBundle(secondPage).ok, true);

      const csv = await get(`${bases[0]}/api/audit/export?fromLedger=100&toLedger=105&format=csv`);
      assert.equal(csv.status, 200);
      assert.match(csv.headers.get("content-type") ?? "", /text\/csv/);
      assert.equal(csv.headers.get("x-audit-chain-head"), secondPage.manifest.chainHead);

      const manifestOnly = await get(`${bases[0]}/api/audit/export?fromLedger=100&toLedger=105&format=manifest`);
      assert.equal(JSON.parse(manifestOnly.text).chainHead, secondPage.manifest.chainHead);

      const badRange = await get(`${bases[0]}/api/audit/export?fromLedger=105&toLedger=100`);
      assert.equal(badRange.status, 400);
      const badCursor = await get(`${bases[0]}/api/audit/export?fromLedger=100&toLedger=105&cursor=nope`);
      assert.equal(badCursor.status, 400);

      const disabled = await get(`${bases[1]}/api/audit/export?fromLedger=100&toLedger=105`);
      assert.equal(disabled.status, 503);
    } finally {
      for (const server of servers) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      store.close();
    }
  });
});
