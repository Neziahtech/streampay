"use client";

import React, { useState } from "react";
import {
  checkSlippageAtSigning,
  confirmSlippagePreview,
  createSlippageGuard,
  DEFAULT_SLIPPAGE_TOLERANCE_BPS,
  updatePreviewedQuote,
  updateSlippageTolerance,
  type ConversionFlowType,
  type SigningCheckResult,
  type SlippageGuardState,
} from "../lib/fx-slippage";

export default function FxSlippageGuardPanel() {
  const [flowType, setFlowType] = useState<ConversionFlowType>("path_payment");
  const [sendAsset, setSendAsset] = useState("USDC");
  const [receiveAsset, setReceiveAsset] = useState("EURC");
  const [sendAmountInput, setSendAmountInput] = useState("1000000000"); // 100 USDC (7 decimals)
  const [previewReceiveInput, setPreviewReceiveInput] = useState("920000000"); // 92 EURC
  const [executableReceiveInput, setExecutableReceiveInput] = useState("915400000"); // 50 bps lower
  const [toleranceInput, setToleranceInput] = useState(DEFAULT_SLIPPAGE_TOLERANCE_BPS.toString());

  const [guard, setGuard] = useState<SlippageGuardState>(() =>
    createSlippageGuard({
      flowType: "path_payment",
      sendAsset: "USDC",
      receiveAsset: "EURC",
      sendAmount: 1_000_000_000n,
      previewedReceiveAmount: 920_000_000n,
      toleranceBps: DEFAULT_SLIPPAGE_TOLERANCE_BPS,
    })
  );
  const [checkResult, setCheckResult] = useState<SigningCheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  function parsePositiveBigInt(raw: string, label: string): bigint {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`${label} must be an unsigned integer.`);
    }
    const val = BigInt(trimmed);
    if (val <= 0n) {
      throw new Error(`${label} must be greater than 0.`);
    }
    return val;
  }

  function handleToleranceChange(nextVal: string) {
    setToleranceInput(nextVal);
    setCheckResult(null);
    setError(null);
    try {
      const trimmed = nextVal.trim();
      if (!/^\d+$/.test(trimmed)) {
        setError("Tolerance (bps) must be a non-negative integer.");
        return;
      }
      setGuard((prev) => updateSlippageTolerance(prev, BigInt(trimmed)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleRePreview() {
    setCheckResult(null);
    setError(null);
    try {
      const sendAmt = parsePositiveBigInt(sendAmountInput, "Send amount");
      const previewAmt = parsePositiveBigInt(previewReceiveInput, "Previewed receive amount");
      const tolBps = /^\d+$/.test(toleranceInput.trim())
        ? BigInt(toleranceInput.trim())
        : DEFAULT_SLIPPAGE_TOLERANCE_BPS;
      setGuard(
        createSlippageGuard({
          flowType,
          sendAsset: sendAsset.trim() || "USDC",
          receiveAsset: receiveAsset.trim() || "EURC",
          sendAmount: sendAmt,
          previewedReceiveAmount: previewAmt,
          toleranceBps: tolBps,
        })
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleAcceptFreshRate() {
    setCheckResult(null);
    setError(null);
    try {
      const freshAmt = parsePositiveBigInt(executableReceiveInput, "Executable receive amount");
      setPreviewReceiveInput(freshAmt.toString());
      setGuard((prev) => updatePreviewedQuote(prev, freshAmt));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleConfirmBounds() {
    setError(null);
    setCheckResult(null);
    setGuard((prev) => confirmSlippagePreview(prev));
  }

  function handleSimulateSigning() {
    setError(null);
    try {
      const execAmt = parsePositiveBigInt(executableReceiveInput, "Executable receive amount");
      const res = checkSlippageAtSigning(guard, execAmt);
      setCheckResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <section
      className="card"
      aria-labelledby="fx-slippage-title"
      style={{ marginTop: "2rem" }}
    >
      <h2 id="fx-slippage-title">FX Slippage Guard Simulator (#801)</h2>
      <p className="muted">
        Client-side BigInt tolerance bounds and signing-time quote re-check for path-payment and
        SEP-38 flows. Enforces user bounds and on-chain <code>minReceived</code> — not a price
        guarantee.
      </p>

      <div className="row" style={{ gap: "0.75rem", flexWrap: "wrap", marginTop: "1rem" }}>
        <label>
          Flow type
          <select
            value={flowType}
            onChange={(e) => {
              const next = e.target.value as ConversionFlowType;
              setFlowType(next);
              setGuard((prev) => ({ ...prev, flowType: next, confirmed: false }));
              setCheckResult(null);
            }}
          >
            <option value="path_payment">Path payment</option>
            <option value="sep38_quote">SEP-38 quote</option>
          </select>
        </label>

        <label>
          Send asset
          <input value={sendAsset} onChange={(e) => setSendAsset(e.target.value)} />
        </label>

        <label>
          Receive asset
          <input value={receiveAsset} onChange={(e) => setReceiveAsset(e.target.value)} />
        </label>

        <label>
          Send amount (stroops)
          <input value={sendAmountInput} onChange={(e) => setSendAmountInput(e.target.value)} />
        </label>

        <label>
          Previewed receive (stroops)
          <input
            value={previewReceiveInput}
            onChange={(e) => setPreviewReceiveInput(e.target.value)}
          />
        </label>

        <label>
          Tolerance (bps, default 50 = 0.50%)
          <input
            value={toleranceInput}
            onChange={(e) => handleToleranceChange(e.target.value)}
          />
        </label>

        <label>
          Fresh executable quote at signing (stroops)
          <input
            value={executableReceiveInput}
            onChange={(e) => setExecutableReceiveInput(e.target.value)}
          />
        </label>
      </div>

      <div style={{ marginTop: "1rem", display: "flex", gap: "0.75rem", flexWrap: "wrap" }}>
        <button type="button" onClick={handleRePreview}>
          Load / Re-preview Quote
        </button>
        <button type="button" onClick={handleConfirmBounds}>
          {guard.confirmed ? "Bounds Confirmed ✓" : "Confirm Min-Received Bound"}
        </button>
        <button type="button" onClick={handleSimulateSigning}>
          Check at Signing
        </button>
      </div>

      <div style={{ marginTop: "1rem", fontSize: "0.9rem" }}>
        <strong>Derived on-chain min-received:</strong>{" "}
        <code>{guard.minReceived.toString()}</code> stroops (tolerance:{" "}
        <code>{guard.toleranceBps.toString()}</code> bps) —{" "}
        <span>{guard.confirmed ? "Confirmed" : "Needs confirmation"}</span>
      </div>

      {error && (
        <p role="alert" style={{ color: "var(--status-danger)", marginTop: "0.75rem" }}>
          {error}
        </p>
      )}

      {checkResult && (
        <div
          role={checkResult.allowed ? "status" : "alert"}
          style={{ marginTop: "1rem", padding: "0.75rem", border: "1px solid var(--border-control)", borderRadius: 6 }}
        >
          {checkResult.allowed ? (
            <p>
              <strong>Signing allowed.</strong> Unfavorable deviation:{" "}
              <code>{checkResult.unfavorableDeviationBps.toString()}</code> bps. Bound{" "}
              <code>minReceived={checkResult.minReceived.toString()}</code>.
            </p>
          ) : (
            <div>
              <p>
                <strong>Signing blocked ({checkResult.reason}):</strong> {checkResult.message}
              </p>
              {checkResult.requiresRePreview && (
                <button type="button" onClick={handleAcceptFreshRate} style={{ marginTop: "0.5rem" }}>
                  Re-preview with Fresh Quote ({executableReceiveInput})
                </button>
              )}
            </div>
          )}
          <details style={{ marginTop: "0.5rem" }}>
            <summary>Audit-friendly summary (no PII)</summary>
            <pre style={{ fontSize: "0.8rem", overflowX: "auto" }}>
              {JSON.stringify(checkResult.auditSummary, null, 2)}
            </pre>
          </details>
        </div>
      )}
    </section>
  );
}
