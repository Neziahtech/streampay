"use client";

/**
 * Payroll planning panel (#782 roster, #786 forecast, #796 portfolio,
 * #789 template clone). All computation is the pure lib modules; this
 * component only collects input and renders their verdicts. Nothing here
 * signs or submits a transaction: roster import produces a reviewed diff
 * and a draft run, forecasts are labelled projections, portfolio legs
 * stay blocked until real per-asset preflight data is supplied, and
 * template drafts show their override diff before any signing flow.
 */
import { useMemo, useState } from "react";
import {
  confirmDiffToDraftRun,
  loadRoster,
  parseRosterCsv,
  previewRosterImport,
  saveRoster,
  deleteRoster,
  type DraftPayrollRun,
  type RosterEmployee,
} from "@/lib/payroll-roster";
import { forecastPayroll, exportForecastCsv } from "@/lib/payroll-forecast";
import { planMultiAssetPortfolio } from "@/lib/multi-asset-portfolio";
import {
  cloneTemplate,
  diffTemplateDraft,
  lockedFields,
  withOverrides,
} from "@/lib/template-clone";

const ROSTER_PLACEHOLDER =
  "id,displayName,payoutAddress,assetId,salaryPerPeriod,periodSeconds,department,startDate,endDate,status";

export default function PayrollPlanningPanel() {
  const [csv, setCsv] = useState("");
  const [sensitiveConfirmed, setSensitiveConfirmed] = useState(false);
  const [draftRun, setDraftRun] = useState<DraftPayrollRun | null>(null);
  const [message, setMessage] = useState("");
  const [templateDeposit, setTemplateDeposit] = useState("");
  const [now] = useState(() => Math.floor(Date.now() / 1000));
  const [rosterVersion, setRosterVersion] = useState(0);

  const stored: RosterEmployee[] = useMemo(() => {
    try {
      void rosterVersion; // reload trigger after save/delete
      return typeof window === "undefined" ? [] : loadRoster(window.localStorage);
    } catch {
      return [];
    }
  }, [rosterVersion]);

  const preview = useMemo(
    () => (csv.trim() ? previewRosterImport(stored, parseRosterCsv(csv)) : null),
    [csv, stored]
  );

  const forecast = useMemo(() => {
    const active = (preview?.diff.added ?? []).concat(stored).filter(
      (e) => e.status === "active"
    );
    if (active.length === 0) return null;
    return forecastPayroll({
      asOf: now,
      horizonDays: 90,
      granularity: "weekly",
      streams: active.map((e) => ({
        id: e.id,
        assetId: e.assetId,
        deposit: (e.salaryPerPeriod * BigInt(90 * 86_400)) / BigInt(e.periodSeconds),
        startTime: now,
        endTime: now + 90 * 86_400,
        status: "Active",
        department: e.department,
      })),
    });
  }, [preview, stored, now]);

  const portfolio = useMemo(() => {
    if (!preview || preview.diff.added.length === 0) return null;
    const legs = preview.diff.added.map((e) => ({
      assetId: e.assetId,
      recipient: e.payoutAddress,
      deposit: e.salaryPerPeriod,
      durationSeconds: BigInt(e.periodSeconds),
    }));
    // No balance/trustline data is fetched here, so preflight is honestly
    // unverified and every leg blocks until a signing flow supplies it.
    const preflight = Object.fromEntries(
      legs.map((l) => [l.assetId, { assetAllowed: null, balance: null, trustline: null }])
    );
    return planMultiAssetPortfolio({
      label: "Roster payroll portfolio",
      legs,
      preflight,
      onLegFailure: "block-all",
      duplicateAsset: "reject",
    });
  }, [preview]);

  const template = useMemo(() => {
    const draft = cloneTemplate(
      {
        id: 1, version: 1, token: "native", durationSeconds: BigInt(30 * 86_400),
        cancelable: true, useOracle: false,
        minDeposit: 1_000n, maxDeposit: 10_000n, defaultDeposit: 5_000n,
      },
      { mode: "inherit" }
    );
    const deposit = /^\d+$/.test(templateDeposit.trim())
      ? BigInt(templateDeposit.trim())
      : undefined;
    const result = deposit === undefined ? null : withOverrides(draft, { deposit });
    return { draft: result?.draft ?? draft, errors: result?.errors ?? [] };
  }, [templateDeposit]);

  function confirmImport() {
    if (!preview) return;
    try {
      const run = confirmDiffToDraftRun(preview.diff, {
        confirmed: true,
        sensitiveConfirmed,
      });
      const next = stored
        .filter((e) => !preview.diff.removed.some((r) => r.id === e.id))
        .map((e) => preview.diff.changed.find((c) => c.id === e.id)?.employee ?? e)
        .concat(preview.diff.added);
      saveRoster(window.localStorage, next);
      setDraftRun(run);
      setRosterVersion((v) => v + 1);
      setMessage(
        `Draft run ${run.id} created with ${run.actions.length} action(s). ` +
          "No streams were created or cancelled; the run still needs approval/execution."
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <section className="card" aria-labelledby="payroll-planning-heading">
      <h2 id="payroll-planning-heading">Payroll planning</h2>
      <p className="muted">
        Roster import is diff-reviewed and stored only in this browser. Forecasts are
        projections, not commitments. Portfolio legs need verified per-asset
        balance/trustline preflight before signing.
      </p>

      <label htmlFor="roster-csv">Employee roster CSV</label>
      <textarea
        id="roster-csv"
        value={csv}
        onChange={(e) => setCsv(e.target.value)}
        placeholder={ROSTER_PLACEHOLDER}
        rows={5}
        style={{ width: "100%" }}
      />
      {preview && (
        <div>
          <p>
            Diff: {preview.diff.added.length} added, {preview.diff.changed.length}{" "}
            changed, {preview.diff.removed.length} removed,{" "}
            {preview.diff.unchanged.length} unchanged.
          </p>
          {preview.diff.errors.map((e, i) => (
            <p key={i} className="err" role="alert">
              Line {e.line} ({e.field}): {e.message}
            </p>
          ))}
          {preview.diff.requiresSensitiveConfirmation && (
            <label>
              <input
                type="checkbox"
                checked={sensitiveConfirmed}
                onChange={(e) => setSensitiveConfirmed(e.target.checked)}
              />{" "}
              I confirm the payout-address change(s) in this diff.
            </label>
          )}
          <div className="row">
            <button type="button" onClick={confirmImport} disabled={!preview.canConfirm}>
              Confirm diff → draft payroll run
            </button>
            <button
              type="button"
              onClick={() => {
                deleteRoster(window.localStorage);
                setRosterVersion((v) => v + 1);
                setMessage("Stored roster deleted from this browser.");
              }}
            >
              Delete stored roster
            </button>
          </div>
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {draftRun && (
        <p>Draft run {draftRun.id}: {draftRun.actions.length} planned action(s), awaiting approval.</p>
      )}

      {forecast && (
        <div>
          <h3>Employer cash-flow forecast (projection)</h3>
          <p className="muted">
            As of {new Date(forecast.asOf * 1000).toISOString()} ·{" "}
            {forecast.assumptions.join(" ")}
          </p>
          <ul>
            {forecast.byAsset.map((a) => (
              <li key={a.assetId}>
                {a.assetId}: obligation {a.totalObligation.toString()} smallest units
                over {forecast.horizonDays} days
                {a.runwayAt
                  ? `, funding runway ends ${new Date(a.runwayAt * 1000).toISOString()}`
                  : ", no shortfall in horizon at stated balance"}
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() => {
              const blob = new Blob([exportForecastCsv(forecast)], { type: "text/csv" });
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = "payroll-forecast.csv";
              a.click();
              URL.revokeObjectURL(url);
            }}
          >
            Export forecast CSV
          </button>
        </div>
      )}

      {portfolio && (
        <div>
          <h3>Multi-asset portfolio preflight</h3>
          <p>
            {portfolio.canProceed
              ? "All legs verified ready."
              : "Blocked: per-asset allowlist/balance/trustline preflight is unverified, so no leg can sign yet."}
          </p>
          <ul>
            {portfolio.legs.map((leg, i) => (
              <li key={i}>
                {leg.assetId}: {leg.status}
                {leg.errors.length > 0 &&
                  ` — ${leg.errors.map((e) => e.message).join("; ")}`}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <h3>Template clone override diff</h3>
        <label htmlFor="template-deposit">
          Deposit override (template bounds 1000–10000 smallest units)
        </label>
        <input
          id="template-deposit"
          inputMode="numeric"
          value={templateDeposit}
          onChange={(e) => setTemplateDeposit(e.target.value)}
        />
        {template.errors.map((e, i) => (
          <p key={i} className="err" role="alert">{e.message}</p>
        ))}
        <ul>
          {diffTemplateDraft(template.draft).entries.map((d) => (
            <li key={d.field}>
              {d.field}: {String(d.parentValue)} → {String(d.overrideValue)}
            </li>
          ))}
          {lockedFields(template.draft).map((f) => (
            <li key={f.field}>{f.explanation}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}
