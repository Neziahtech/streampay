"use client";

import { useEffect, useMemo, useState } from "react";
import { isNativeXlm, type StreamView } from "@/lib/stellar";
import { fetchAssetMeta, getCachedAssetMeta } from "@/lib/stellar";
import { formatAmount } from "@/lib/format";
import {
  buildDustSuggestions,
  DEFAULT_DUST_THRESHOLD,
  type DustSuggestion,
} from "@/lib/dust-sweep";
import {
  isDustDismissed,
  dismissDustSuggestion,
  clearDustDismissal,
  snoozeDustSuggestion,
} from "@/lib/storage";
import { useWallet } from "@/lib/wallet-context";

const SNOOZE_OPTIONS: { label: string; ms: number }[] = [
  { label: "1 day", ms: 24 * 60 * 60 * 1000 },
  { label: "7 days", ms: 7 * 24 * 60 * 60 * 1000 },
  { label: "30 days", ms: 30 * 24 * 60 * 60 * 1000 },
];

export default function DustSweepPanel({
  streams,
  address,
  onClaimAsset,
  feeStroops,
}: {
  streams: StreamView[];
  address: string | null;
  onClaimAsset?: (token: string, streamId: string) => void;
  feeStroops?: number;
}) {
  const { address: walletAddress } = useWallet();
  const acct = address ?? walletAddress ?? null;

  const [threshold, setThreshold] = useState<number>(Number(DEFAULT_DUST_THRESHOLD));
  const [suggestions, setSuggestions] = useState<DustSuggestion[]>([]);
  const [loading, setLoading] = useState(false);
  const [dismissedTick, setDismissedTick] = useState(0);
  const [assetCodes, setAssetCodes] = useState<Record<string, string>>({});

  // recipient streams only
  const recipientStreams = useMemo(
    () => streams.filter((s) => !acct || s.recipient === acct),
    [streams, acct]
  );

  useEffect(() => {
    if (!acct) {
      const t = setTimeout(() => setSuggestions([]), 0);
      return () => clearTimeout(t);
    }
    let cancelled = false;
    // Defer state updates out of the effect body to satisfy react-hooks lint rule.
    const start = () => {
      if (cancelled) return;
      setLoading(true);
    };
    setTimeout(start, 0);
    (async () => {
      await new Promise((r) => setTimeout(r, 0));
      if (cancelled) return;
      setLoading(true);
      // fetch available per stream
      const byAsset: Record<string, bigint> = {};
      const representative: Record<string, string> = {};
      await Promise.all(
        recipientStreams.map(async (s) => {
          try {
            const { readAvailable } = await import("@/lib/stellar");
            const avail = await readAvailable(s.id);
            if (avail > 0n) {
              byAsset[s.token] = (byAsset[s.token] ?? 0n) + avail;
              if (!representative[s.token]) representative[s.token] = s.id;
            }
          } catch {
            // ignore
          }
        })
      );
      if (cancelled) return;

      // fetch asset meta (best effort)
      const codes: Record<string, string> = {};
      await Promise.all(
        Object.keys(byAsset).map(async (token) => {
          const cached = getCachedAssetMeta(token);
          if (cached) {
            codes[token] = cached.code;
            return;
          }
          try {
            const meta = await fetchAssetMeta(token);
            codes[token] = meta.code;
          } catch {
            codes[token] = "";
          }
        })
      );
      if (cancelled) return;
      setAssetCodes(codes);

      const inputs = Object.entries(byAsset).map(([token, amount]) => {
        const meta = getCachedAssetMeta(token);
        return {
          asset: token,
          amount,
          meta: meta
            ? { code: meta.code, decimals: meta.decimals, unverified: false }
            : codes[token]
            ? { code: codes[token], decimals: 7, unverified: false }
            : { code: undefined, decimals: 7, unverified: true },
        };
      });

      const built = buildDustSuggestions(inputs, threshold, {
        feeStroops: feeStroops,
      });
      // filter dismissed
      const visible = built.filter(
        (sg) => !isDustDismissed(acct, sg.asset)
      );
      setSuggestions(visible);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [recipientStreams, acct, threshold, feeStroops, dismissedTick]);

  if (!acct) {
    return null; // disconnected: no stale data
  }

  return (
    <section className="card">
      <h2>Dust suggestions</h2>
      <p className="muted">
        Tiny residual balances across your stream assets. Suggestions only —
        nothing is moved automatically.
      </p>
      <div className="row">
        <label htmlFor="dust-threshold">Dust threshold (smallest units)</label>
        <input
          id="dust-threshold"
          type="number"
          min={0}
          value={threshold}
          onChange={(e) => setThreshold(Number(e.target.value) || 0)}
        />
      </div>
      {loading && <p className="muted">Loading balances…</p>}
      {!loading && suggestions.length === 0 && (
        <p className="muted">No dust balances found.</p>
      )}
      {!loading && suggestions.length > 0 && (
        <ul>
          {suggestions.map((sg) => {
            const code = sg.code || assetCodes[sg.asset] || (isNativeXlm(sg.asset) ? "XLM" : "");
            const decimals = sg.decimals ?? (isNativeXlm(sg.asset) ? 7 : 7);
            const label = code
              ? `${formatAmount(sg.amount, decimals)} ${code}`
              : `${sg.amount.toString()} (unverified)`;
            const repStream = recipientStreams.find((s) => s.token === sg.asset)?.id;
            return (
              <li key={sg.asset} style={{ marginBottom: "0.5rem" }}>
                <div>
                  <strong>{label}</strong>
                  {sg.unverified && (
                    <span className="muted"> · unverified asset</span>
                  )}
                </div>
                <div className="muted">{sg.reason}</div>
                {sg.estimatedFee != null && (
                  <div className="muted">
                    Estimated claim fee: {sg.estimatedFee} stroops
                  </div>
                )}
                <div className="row">
                  {onClaimAsset && repStream && (
                    <button
                      type="button"
                      onClick={() => onClaimAsset(sg.asset, repStream)}
                    >
                      Claim
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      dismissDustSuggestion(acct, sg.asset, 24 * 60 * 60 * 1000);
                      setDismissedTick((x) => x + 1);
                    }}
                  >
                    Dismiss
                  </button>
                  <select
                    aria-label="Snooze period"
                    onChange={(e) => {
                      const ms = Number(e.target.value);
                      if (ms > 0) {
                        snoozeDustSuggestion(acct, sg.asset, Date.now() + ms);
                        setDismissedTick((x) => x + 1);
                      }
                    }}
                    defaultValue=""
                  >
                    <option value="" disabled>
                      Snooze…
                    </option>
                    {SNOOZE_OPTIONS.map((o) => (
                      <option key={o.label} value={o.ms}>
                        {o.label}
                      </option>
                    ))}
                    <option value={String(Number.MAX_SAFE_INTEGER)}>Forever</option>
                  </select>
                  {isDustDismissed(acct, sg.asset) && (
                    <button
                      type="button"
                      onClick={() => {
                        clearDustDismissal(acct, sg.asset);
                        setDismissedTick((x) => x + 1);
                      }}
                    >
                      Restore
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <p className="muted" style={{ fontSize: "0.8rem" }}>
        Clicking Claim uses the existing claim flow and requires wallet signing.
      </p>
    </section>
  );
}
