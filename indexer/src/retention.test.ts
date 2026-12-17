import { describe, expect, it } from "vitest";
import { StreamStore } from "./store.js";
import {
  DEFAULT_RETENTION_CONFIG,
  MIN_RETENTION_DAYS,
  RetentionConfigError,
  RetentionManager,
  RetentionScheduler,
  validateRetentionConfig,
} from "./retention.js";

function isoDaysAgo(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

describe("RetentionManager (#807)", () => {
  it("validates retention config against documented minimums", () => {
    expect(() =>
      validateRetentionConfig({
        ...DEFAULT_RETENTION_CONFIG,
        telemetryDays: MIN_RETENTION_DAYS.telemetry - 1,
      })
    ).toThrow(RetentionConfigError);

    expect(() =>
      validateRetentionConfig({
        ...DEFAULT_RETENTION_CONFIG,
        webhookLogsDays: MIN_RETENTION_DAYS.webhook_logs - 1,
      })
    ).toThrow(RetentionConfigError);

    expect(() =>
      validateRetentionConfig({
        ...DEFAULT_RETENTION_CONFIG,
        notificationEndpointsDays: MIN_RETENTION_DAYS.notification_endpoints - 1,
      })
    ).toThrow(RetentionConfigError);

    expect(() =>
      validateRetentionConfig({
        ...DEFAULT_RETENTION_CONFIG,
        exportArtifactsDays: 0,
      })
    ).toThrow(RetentionConfigError);

    expect(() =>
      validateRetentionConfig({
        ...DEFAULT_RETENTION_CONFIG,
        telemetryDays: Number.NaN,
      })
    ).toThrow(RetentionConfigError);
  });

  it("dry-run reports exact counts and execution erases only expired records while leaving active streams untouched", () => {
    const store = new StreamStore(":memory:");
    const now = new Date("2026-12-17T12:00:00.000Z");

    // Seed active stream (must remain untouched)
    store.db
      .prepare(
        `INSERT INTO streams (stream_id, sender, recipient, token, deposit, withdrawn, start_time, end_time, cancelable, status, last_ledger, updated_at)
         VALUES ('stream-1', 'GSENDER111', 'GRECIP111', 'CTOKEN111', '1000', '0', '100', '200', 1, 'active', 100, ?)`
      )
      .run(isoDaysAgo(now, 120));

    // Expired telemetry event (40 days old > 30d default) vs fresh telemetry event (5 days old)
    store.db
      .prepare(
        `INSERT INTO events (id, stream_id, name, ledger, ledger_closed_at, tx_hash, trace_id, span_id, payload)
         VALUES ('ev-old', 'stream-1', 'stream_created', 100, ?, 'tx-old', 'trace-old', 'span-old', '{"amount":"1000"}')`
      )
      .run(isoDaysAgo(now, 40));
    store.db
      .prepare(
        `INSERT INTO events (id, stream_id, name, ledger, ledger_closed_at, tx_hash, trace_id, span_id, payload)
         VALUES ('ev-new', 'stream-1', 'stream_withdrawn', 105, ?, 'tx-new', 'trace-new', 'span-new', '{"amount":"100"}')`
      )
      .run(isoDaysAgo(now, 5));

    // Expired webhook delivery (completed, 100d old > 90d), pending old delivery (kept), fresh delivery (kept)
    store.db
      .prepare(
        `INSERT INTO webhook_deliveries (id, endpoint_id, event_id, stream_id, event_type, payload, status, next_retry_at, created_at)
         VALUES
           ('del-old', 'ep-1', 'ev-old', 'stream-1', 'stream_created', '{}', 'delivered', 0, ?),
           ('del-pending', 'ep-1', 'ev-old', 'stream-1', 'stream_created', '{}', 'pending', 0, ?),
           ('del-new', 'ep-1', 'ev-new', 'stream-1', 'stream_withdrawn', '{}', 'delivered', 0, ?)`
      )
      .run(isoDaysAgo(now, 100), isoDaysAgo(now, 100), isoDaysAgo(now, 10));

    // Expired DLQ entry (100d old)
    store.db
      .prepare(
        `INSERT INTO webhook_dead_letter (id, delivery_id, endpoint_id, event_id, stream_id, event_type, payload, attempts_count, last_error, created_at)
         VALUES ('dlq-old', 'del-x', 'ep-1', 'ev-old', 'stream-1', 'stream_created', '{}', 5, 'timeout', ?)`
      )
      .run(isoDaysAgo(now, 100));

    // Expired disabled endpoint (200d old > 180d) vs active old endpoint (kept)
    store.db
      .prepare(
        `INSERT INTO webhook_endpoints (id, url, secret, events, status, created_at, updated_at)
         VALUES
           ('ep-disabled-old', 'https://old.example.com/hook', 'sec1', '[]', 'disabled', ?, ?),
           ('ep-active-old', 'https://active.example.com/hook', 'sec2', '[]', 'active', ?, ?)`
      )
      .run(
        isoDaysAgo(now, 200),
        isoDaysAgo(now, 200),
        isoDaysAgo(now, 200),
        isoDaysAgo(now, 200)
      );

    // Expired export artifact (45d old > 30d) vs fresh artifact (5d old)
    store.retention.registerExportArtifact({
      id: "exp-old",
      format: "json",
      createdAt: isoDaysAgo(now, 45),
    });
    store.retention.registerExportArtifact({
      id: "exp-new",
      format: "csv",
      createdAt: isoDaysAgo(now, 5),
    });

    // 1. Dry run reports exact counts without mutating
    const dryReport = store.retention.run({ dryRun: true, now });
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.counts).toEqual({
      telemetry: 1,
      webhook_logs: 2, // del-old + dlq-old
      notification_endpoints: 1, // ep-disabled-old
      export_artifacts: 1, // exp-old
    });
    expect(dryReport.totalAffected).toBe(5);
    expect(store.retention.getAuditLog()).toHaveLength(0);

    // 2. Execution erases/redacts only expired records
    const execReport = store.retention.run({ dryRun: false, now });
    expect(execReport.dryRun).toBe(false);
    expect(execReport.counts).toEqual(dryReport.counts);
    expect(execReport.totalAffected).toBe(5);

    // Telemetry redacted, but stream event payload and active stream remain intact
    const oldEvent = store.db
      .prepare("SELECT trace_id, span_id, payload FROM events WHERE id = 'ev-old'")
      .get() as { trace_id: string | null; span_id: string | null; payload: string };
    expect(oldEvent.trace_id).toBeNull();
    expect(oldEvent.span_id).toBeNull();
    expect(oldEvent.payload).toBe('{"amount":"1000"}');

    const newEvent = store.db
      .prepare("SELECT trace_id, span_id FROM events WHERE id = 'ev-new'")
      .get() as { trace_id: string | null; span_id: string | null };
    expect(newEvent.trace_id).toBe("trace-new");
    expect(newEvent.span_id).toBe("span-new");

    const activeStream = store.db
      .prepare("SELECT status FROM streams WHERE stream_id = 'stream-1'")
      .get() as { status: string };
    expect(activeStream.status).toBe("active");

    // Active endpoint & pending delivery untouched
    const remainingEndpoints = store.db
      .prepare("SELECT id FROM webhook_endpoints")
      .all() as Array<{ id: string }>;
    expect(remainingEndpoints.map((r) => r.id)).toEqual(["ep-active-old"]);

    const remainingDeliveries = store.db
      .prepare("SELECT id FROM webhook_deliveries ORDER BY id")
      .all() as Array<{ id: string }>;
    expect(remainingDeliveries.map((r) => r.id)).toEqual(["del-new", "del-pending"]);

    // Audit log has counts only
    const audit = store.retention.getAuditLog();
    expect(audit).toHaveLength(1);
    expect(audit[0].counts).toEqual(execReport.counts);
    expect(JSON.stringify(audit[0])).not.toContain("old.example.com");

    // 3. Re-running job is a no-op
    const rerunReport = store.retention.run({ dryRun: false, now });
    expect(rerunReport.totalAffected).toBe(0);
    expect(rerunReport.counts).toEqual({
      telemetry: 0,
      webhook_logs: 0,
      notification_endpoints: 0,
      export_artifacts: 0,
    });
  });

  it("supports scheduler start and stop", () => {
    const store = new StreamStore(":memory:");
    const scheduler = new RetentionScheduler(store.retention);
    scheduler.start(60_000);
    scheduler.stop();
    expect(store.retention.getOperatorReport().onchainImmutabilityNotice).toContain("immutable");
  });
});
