"use client";

/**
 * Inline banner for one saved cash-out preference (issue #846). Shows old vs
 * new anchor terms with "Keep" / "Update snapshot" actions. Advisory only: it
 * never blocks a cash-out, and the live quote at confirmation is authoritative.
 */

import {
  effectiveFee,
  feeShape,
  formatTermAmount,
  type AnchorTerms,
  type CashOutPreference,
  type PreferenceCheck,
  type TermsAlert,
} from "@/lib/offramp/preference-terms";

function alertText(a: TermsAlert, asset: string): string {
  switch (a.kind) {
    case "fee-increase":
      return `Fee at your usual amount rose from ${formatTermAmount(a.oldFee)} to ${formatTermAmount(a.newFee)} ${asset}.`;
    case "max-below-typical":
      return `Maximum cash-out dropped from ${formatTermAmount(a.oldMax)} to ${formatTermAmount(a.newMax)} ${asset}, below your usual amount.`;
    case "min-above-typical":
      return `Minimum cash-out rose from ${formatTermAmount(a.oldMin)} to ${formatTermAmount(a.newMin)} ${asset}, above your usual amount.`;
  }
}

export function summarizeAlerts(
  alerts: TermsAlert[],
  asset: string
): string {
  return alerts.map((a) => alertText(a, asset)).join(" ");
}

export interface CashOutPreferenceCardProps {
  preference: CashOutPreference;
  check: PreferenceCheck | "loading";
  onKeep: () => void;
  onUpdateSnapshot: (terms: AnchorTerms) => void;
}

export default function CashOutPreferenceCard({
  preference,
  check,
  onKeep,
  onUpdateSnapshot,
}: CashOutPreferenceCardProps) {
  const { anchorId, asset, typicalAmount, snapshot } = preference;
  const heading = `${asset} via ${anchorId}`;

  return (
    <section aria-label={`Cash-out preference ${heading}`} data-testid="cashout-pref">
      <h3>{heading}</h3>
      <p>
        Usual amount: {formatTermAmount(typicalAmount)} {asset}
        {snapshot
          ? ` · fee ${formatTermAmount(effectiveFee(snapshot, typicalAmount))} ${asset}, limits ${formatTermAmount(snapshot.minAmount)}–${formatTermAmount(snapshot.maxAmount)}`
          : ""}
      </p>

      {check === "loading" ? (
        <p role="status">Checking current terms…</p>
      ) : check.status === "unverified" ? (
        <p role="status" data-testid="cashout-unverified">
          Couldn&apos;t verify current terms. Your saved terms are unchanged.
        </p>
      ) : check.status === "delisted" ? (
        <p role="alert" data-testid="cashout-delisted">
          {asset} is no longer available from {anchorId}. You can still try a cash-out; the live quote decides.
        </p>
      ) : check.status === "changed" && snapshot ? (
        <div role="alert" data-testid="cashout-alert">
          <p>{summarizeAlerts(check.diff.alerts, asset)}</p>
          {check.diff.representationChanged && (
            <p>
              The anchor changed how it charges fees ({feeShape(snapshot)} → {feeShape(check.current)}), so
              we compare the effective fee at your usual amount.
            </p>
          )}
          <p>This is only a heads-up: you can still cash out, and the live quote at confirmation is what applies.</p>
          <button type="button" onClick={onKeep}>
            Keep
          </button>{" "}
          <button type="button" onClick={() => onUpdateSnapshot(check.current)}>
            Update snapshot
          </button>
        </div>
      ) : null}
    </section>
  );
}
