"use client";

import { useEffect, useMemo, useState } from "react";
import {
  NETWORK_LABEL,
  RPC_URL,
  fetchAssetMeta,
  getCachedAssetMeta,
  isNativeXlm,
  readAvailable,
  type StreamView,
} from "@/lib/stellar";
import { feeAt, type FeeSnapshot } from "@/lib/fee-stats";
import { FeeObserver } from "@/lib/fee-observer";
import { formatAmount } from "@/lib/format";
import {
  buildDustSuggestions,
  clampDustThreshold,
  DEFAULT_DUST_THRESHOLD,
  DUST_PAGE_SIZE,
  groupDustSuggestionsByAsset,
  MAX_DUST_SUGGESTIONS,
  MAX_DUST_THRESHOLD,
  MIN_DUST_THRESHOLD,
  type DustSuggestion,
} from "@/lib/dust-sweep";
import {
  dismissDustSuggestion,
  isDustDismissed,
  snoozeDustSuggestion,
} from "@/lib/storage";
import { useWallet } from "@/lib/wallet-context";

const SNOOZE_OPTIONS: { label: string; ms: number }[] = [
  { label: "1 day", ms: 24 * 60 * 60 * 1000 },
  { label: "7 days", ms: 7 * 24 * 60 * 60 * 1000 },
  { label: "30 days", ms: 30 * 24 * 60 * 60 * 1000 },
];
const FOREVER = "forever";

export default function DustSweepPanel({
  streams,
  address,
  onClaim,
  feeStroops,
}: {
  streams: StreamView[];
  address: string | null;
  /** Called with the real stream id and exact claimable amount. */
  onClaim?: (streamId: string, amount: bigint) => void | Promise<void>;
  /** Optional fee override (stroops); omitted uses live fee stats. */
  feeStroops?: number | null;
}) {
  const { address: walletAddress } = useWallet();
  const acct = address ?? walletAddress ?? null;
  const scope = acct ? `${NETWORK_LABEL}:${acct}` : null;

  const [thresholdInput, setThresholdInput] = useState(
    DEFAULT_DUST_THRESHOLD.toString()
  );
  const [result, setResult] = useState<{
    scope: string;
    items: DustSuggestion[];
    capped: boolean;
  }>({ scope: "", items: [], capped: false });
  const [page, setPage] = useState(0);
  const [dismissedTick, setDismissedTick] = useState(0);
  const [feeState, setFeeState] = useState<{
    scope: string;
    stroops: number | null;
  }>({ scope: "", stroops: null });

  const threshold = useMemo(() => {
    const trimmed = thresholdInput.trim();
    if (trimmed === "") return DEFAULT_DUST_THRESHOLD;
    try {
      return clampDustThreshold(BigInt(trimmed));
    } catch {
      return DEFAULT_DUST_THRESHOLD;
    }
  }, [thresholdInput]);

  // Recipient streams only, scoped to the connected account.
  const recipientStreams = useMemo(
    () => (acct ? streams.filter((s) => s.recipient === acct) : []),
    [streams, acct]
  );

  useEffect(() => {
    if (!acct || !scope) return;
    const observer = new FeeObserver({
      rpcUrl: RPC_URL,
      onSnapshot: (snapshot: FeeSnapshot) => {
        setFeeState({
          scope,
          stroops: feeAt(snapshot.soroban, "p50"),
        });
      },
      onError: () => setFeeState({ scope, stroops: null }),
    });
    observer.start();
    return () => observer.stop();
  }, [acct, scope]);

  const observedFee = scope && feeState.scope === scope ? feeState.stroops : null;
  const effectiveFee = feeStroops !== undefined ? feeStroops : observedFee;

  useEffect(() => {
    if (!acct || !scope) return;
    let cancelled = false;

    const run = async () => {
      // Keep the first state update after an await boundary.
      await Promise.resolve();
      if (cancelled) return;

      const balances = await Promise.all(
        recipientStreams.map(async (stream) => {
          try {
            return { stream, amount: await readAvailable(stream.id) };
          } catch {
            return null;
          }
        })
      );
      if (cancelled) return;

      const held = balances.filter(
        (entry): entry is { stream: StreamView; amount: bigint } =>
          entry !== null && entry.amount > 0n
      );
      const tokens = [...new Set(held.map((entry) => entry.stream.token))];
      const metas = new Map<
        string,
        { code: string; decimals: number } | null
      >();
      await Promise.all(
        tokens.map(async (token) => {
          const cached = getCachedAssetMeta(token);
          if (cached) {
            metas.set(token, cached);
            return;
          }
          try {
            metas.set(token, await fetchAssetMeta(token));
          } catch {
            metas.set(token, null);
          }
        })
      );
      if (cancelled) return;

      const entries = held.map(({ stream, amount }) => {
        const meta = metas.get(stream.token) ?? null;
        return {
          streamId: stream.id,
          asset: stream.token,
          amount,
          meta: meta
            ? { code: meta.code, decimals: meta.decimals, unverified: false }
            : null,
        };
      });

      const built = buildDustSuggestions(entries, threshold, {
        feeStroops: effectiveFee,
      });
      const visible = built.filter(
        (suggestion) => !isDustDismissed(acct, suggestion.asset)
      );
      if (cancelled) return;
      setResult({
        scope,
        items: visible,
        capped: entries.length > MAX_DUST_SUGGESTIONS,
      });
      setPage(0);
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [
    recipientStreams,
    acct,
    scope,
    threshold,
    effectiveFee,
    dismissedTick,
  ]);

  const current = scope && result.scope === scope ? result : null;
  const suggestions = useMemo(() => current?.items ?? [], [current]);
  const capped = current?.capped ?? false;
  const loading = Boolean(acct) && current === null;

  const groups = useMemo(
    () => groupDustSuggestionsByAsset(suggestions),
    [suggestions]
  );
  const totalPages = Math.max(1, Math.ceil(groups.length / DUST_PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageGroups = groups.slice(
    safePage * DUST_PAGE_SIZE,
    (safePage + 1) * DUST_PAGE_SIZE
  );

  if (!acct) {
    return null; // disconnected: no stale data
  }

  return (
    <section className="card" aria-labelledby="dust-suggestions-heading">
      <h2 id="dust-suggestions-heading">{/* i18n-ignore: concise feature heading pending catalog entry */}Dust suggestions</h2>
      <p className="muted">
        {/* i18n-ignore: explanatory safety copy for this new feature */}Tiny residual balances across your stream assets. Suggestions only —
        nothing is moved automatically.
      </p>
      <div className="row">
        <label htmlFor="dust-threshold">{/* i18n-ignore: technical unit label */}Dust threshold (base units)</label>
        <input
          id="dust-threshold"
          type="number"
          min={Number(MIN_DUST_THRESHOLD)}
          max={Number(MAX_DUST_THRESHOLD)}
          step={1}
          value={thresholdInput}
          onChange={(e) => setThresholdInput(e.target.value)}
          onBlur={() => setThresholdInput(threshold.toString())}
        />
      </div>
      <p className="muted" style={{ fontSize: "0.8rem" }}>
        {/* i18n-ignore: technical range explanation */}Allowed range: {MIN_DUST_THRESHOLD.toString()} to{" "}
        {MAX_DUST_THRESHOLD.toString()} base units (documented claim floor to
        minimum stream deposit).
      </p>

      {loading && <p className="muted">{/* i18n-ignore: transient loading status */}Loading balances…</p>}
      {!loading && suggestions.length === 0 && (
        <p className="muted">{/* i18n-ignore: empty state */}No dust balances found.</p>
      )}
      {!loading && suggestions.length > 0 && (
        <>
          {capped && (
            <p className="muted">
              {/* i18n-ignore: capped result explanation */}Showing the top {suggestions.length} suggestions (capped at{" "}
              {MAX_DUST_SUGGESTIONS}).
            </p>
          )}
          {pageGroups.map((group) => {
            const code =
              group.code || (isNativeXlm(group.asset) ? "XLM" : "");
            const heading = code || "Unverified asset";
            return (
              <div key={group.asset} style={{ marginBottom: "0.75rem" }}>
                <h3>
                  {heading}{" "}
                  <span className="muted">
                    {/* i18n-ignore: aggregate label */}total{" "}
                    {code
                      ? `${formatAmount(group.total, group.decimals ?? 7)} ${code}`
                      : `${group.total.toString()} base units`}
                  </span>
                </h3>
                <ul>
                  {group.suggestions.map((suggestion) => {
                    const rowCode =
                      suggestion.code ||
                      (isNativeXlm(suggestion.asset) ? "XLM" : "");
                    const label = rowCode
                      ? `${formatAmount(
                          suggestion.amount,
                          suggestion.decimals ?? 7
                        )} ${rowCode}`
                      : `${suggestion.amount.toString()} (unverified)`;
                    return (
                      <li
                        key={suggestion.streamId || suggestion.asset}
                        style={{ marginBottom: "0.5rem" }}
                      >
                        <div>
                          <strong>{label}</strong>
                          {suggestion.streamId && (
                            <span className="muted">
                              {" "}
                              {/* i18n-ignore: stream identifier label */}· stream #{suggestion.streamId}
                            </span>
                          )}
                          {suggestion.unverified && (
                            <span className="muted">{/* i18n-ignore: asset verification status */} · unverified asset</span>
                          )}
                        </div>
                        <div className="muted">{suggestion.reason}</div>
                        {suggestion.estimatedFee !== null && (
                          <div className="muted">
                            {/* i18n-ignore: technical fee label */}Estimated fee: {suggestion.estimatedFee} stroops
                          </div>
                        )}
                        <div className="row">
                          {onClaim &&
                            suggestion.action === "claim-now" &&
                            suggestion.streamId && (
                              <button
                                type="button"
                                onClick={() =>
                                  onClaim(
                                    suggestion.streamId,
                                    suggestion.amount
                                  )
                                }
                                aria-label={`Claim ${label} from stream #${suggestion.streamId}`}
                              >
                                {/* i18n-ignore: action label */}Claim
                              </button>
                            )}
                          <button
                            type="button"
                            onClick={() => {
                              dismissDustSuggestion(
                                acct,
                                suggestion.asset,
                                24 * 60 * 60 * 1000
                              );
                              setDismissedTick((x) => x + 1);
                            }}
                          >
                            {/* i18n-ignore: action label */}Dismiss
                          </button>
                          <select
                            aria-label={`Snooze suggestion for ${label}`}
                            onChange={(e) => {
                              const value = e.target.value;
                              if (!value) return;
                              const until =
                                value === FOREVER
                                  ? Number.MAX_SAFE_INTEGER
                                  : Date.now() + Number(value);
                              snoozeDustSuggestion(acct, suggestion.asset, until);
                              setDismissedTick((x) => x + 1);
                            }}
                            defaultValue=""
                          >
                            <option value="" disabled>
                              {/* i18n-ignore: select placeholder */}Snooze…
                            </option>
                            {SNOOZE_OPTIONS.map((option) => (
                              <option key={option.label} value={option.ms}>
                                {option.label}
                              </option>
                            ))}
                            <option value={FOREVER}>{/* i18n-ignore: select option */}Forever</option>
                          </select>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
          {totalPages > 1 && (
            <div className="row">
              <button
                type="button"
                disabled={safePage === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
              >
                {/* i18n-ignore: pagination action */}Previous page
              </button>
              <span className="muted">
                {/* i18n-ignore: pagination status */}Page {safePage + 1} of {totalPages}
              </span>
              <button
                type="button"
                disabled={safePage >= totalPages - 1}
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              >
                {/* i18n-ignore: pagination action */}Next page
              </button>
            </div>
          )}
        </>
      )}
      <p className="muted" style={{ fontSize: "0.8rem" }}>
        {/* i18n-ignore: transaction safety explanation */}Claiming uses the existing withdrawal flow for the exact stream and
        amount shown. It requires an explicit wallet signature.
      </p>
    </section>
  );
}
