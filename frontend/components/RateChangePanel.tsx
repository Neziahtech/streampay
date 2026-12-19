"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { checkSalaryBands, isSubmitBlockedByBands, type SalaryBand } from "@/lib/stream-validation";
import { loadSalaryBands } from "@/lib/payroll/storage";
import { acceptStreamRateChange, proposeStreamRateChange, readPendingRateChange, type PendingRateChangeView, type TxSigner } from "@/lib/stellar";
import SalaryBandWarnings from "@/components/SalaryBandWarnings";

export default function RateChangePanel(props: {
  streamId: string; sender: string; recipient: string; address: string;
  assetCode: string; decimals: number; signer: TxSigner; onChanged: () => Promise<void>;
}) {
  const { streamId, sender, recipient, address, assetCode, decimals, signer, onChanged } = props;
  const [rate, setRate] = useState("");
  const [bands, setBands] = useState<SalaryBand[]>([]);
  const [role, setRole] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [pending, setPending] = useState<PendingRateChangeView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setBands(loadSalaryBands());
    let active = true;
    readPendingRateChange(streamId).then((value) => { if (active) setPending(value); })
      .catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { active = false; };
  }, [streamId]);

  const roleOptions = useMemo(() => [...new Set(
    bands.filter((band) => band.asset.trim().toUpperCase() === assetCode.toUpperCase()).map((band) => band.role)
  )], [bands, assetCode]);
  const activeRole = roleOptions.includes(role) ? role : (roleOptions[0] ?? "");
  const check = useMemo(() => {
    const value = rate.trim();
    if (!/^\d+$/.test(value) || BigInt(value || "0") <= 0n) return null;
    return checkSalaryBands({ asset: assetCode, decimals, ratePerSecond: BigInt(value), role: activeRole || undefined, bands });
  }, [rate, assetCode, decimals, activeRole, bands]);
  const canAccept = pending?.counterparty === address;
  const isProposer = pending?.proposedBy === address;

  async function refreshPending() { setPending(await readPendingRateChange(streamId)); }

  async function propose() {
    if (!/^\d+$/.test(rate.trim()) || BigInt(rate.trim() || "0") <= 0n) {
      setError("Enter a positive whole-number rate in the asset's smallest units per second."); return;
    }
    if (isSubmitBlockedByBands(check ? [check] : [], acknowledged)) {
      setError("Acknowledge the salary-band warning before proposing this rate."); return;
    }
    setBusy(true); setError(""); setMessage("");
    try {
      await proposeStreamRateChange(address, streamId, rate.trim(), signer);
      await refreshPending();
      setMessage("Rate proposal submitted. The other stream party must accept it before the rate changes.");
      setRate(""); setAcknowledged(false);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }

  async function accept() {
    setBusy(true); setError(""); setMessage("");
    try {
      await acceptStreamRateChange(address, streamId, signer);
      await refreshPending(); await onChanged();
      setMessage("Rate change accepted and applied.");
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }

  if (address !== sender && address !== recipient) return null;
  return (
    <section className="card" aria-labelledby={`rate-change-${streamId}`}>
      <h2 id={`rate-change-${streamId}`}>Change stream rate</h2>
      <p className="muted">Propose a new {assetCode} rate per second (smallest units). The rate changes only after the other party accepts. <Link href="/settings/salary-bands">Manage salary bands</Link>.</p>
      {pending ? (
        <>
          <p role="status">Pending proposal: <strong>{pending.amountPerSecond} base units/second</strong>. Expires {new Date(pending.expiresAt * 1000).toLocaleString()}.</p>
          {canAccept ? <button type="button" disabled={busy} onClick={accept}>{busy ? "Accepting…" : "Accept proposed rate"}</button>
            : <p className="muted">{isProposer ? "You proposed this rate. Waiting for the other party." : "A rate proposal is awaiting the other party."}</p>}
        </>
      ) : (
        <>
          <label htmlFor={`new-rate-${streamId}`}>New rate per second ({assetCode}, base units)</label>
          <input id={`new-rate-${streamId}`} inputMode="numeric" value={rate} onChange={(event) => {
            setRate(event.target.value); setAcknowledged(false); setError("");
          }} placeholder="e.g. 100" />
          {roleOptions.length > 0 && <>
            <label htmlFor={`rate-role-${streamId}`}>Salary band role / team</label>
            <select id={`rate-role-${streamId}`} value={activeRole} onChange={(event) => {
              setRole(event.target.value); setAcknowledged(false);
            }}>{roleOptions.map((option) => <option key={option} value={option}>{option}</option>)}</select>
          </>}
          {check && <SalaryBandWarnings rows={[{ check }]} acknowledged={acknowledged} onAcknowledgeChange={setAcknowledged} />}
          <button type="button" disabled={busy || !rate.trim()} onClick={propose}>{busy ? "Submitting…" : "Propose rate change"}</button>
        </>
      )}
      {message && <p className="ok" role="status">{message}</p>}
      {error && <p className="err" role="alert">{error}</p>}
    </section>
  );
}
