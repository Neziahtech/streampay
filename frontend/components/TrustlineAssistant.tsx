"use client";

/**
 * Guided trustline setup (issue #865). Detects a missing / unauthorized /
 * too-small trustline for a classic stream asset on the connected account,
 * explains it in plain language, and (for a missing trustline only) walks the
 * user through signing a `changeTrust` in their own wallet. The app never
 * holds keys or funds, and never retries the original stream/claim for you.
 */

import { useCallback, useEffect, useReducer, useRef } from "react";
import { useWallet } from "@/lib/wallet-context";
import { findNetworkMismatch, networkDisplayName, APP_NETWORK_LABEL } from "@/lib/network";
import {
  INITIAL_PHASE,
  checkTrustline,
  reduce,
  runTrustlineSetup,
  type AssistantDeps,
  type PollOptions,
  type Phase,
} from "@/lib/trustline-assistant";
import { defaultDeps } from "@/lib/trustline-chain";
import { formatAmount } from "@/lib/format";
import type { TrustlineStatus } from "@/lib/trustline";

export interface TrustlineAssistantProps {
  /** Stream asset: a token contract id (C…) or the native sentinel. */
  token: string;
  /** Connected account that must hold the trustline. */
  address: string;
  /** Wallet's network passphrase, for the wrong-network guard. */
  walletNetwork: string | null;
  /** Signs through the existing wallet plumbing (`useWallet().signTransaction`). */
  sign: (xdr: string) => Promise<string>;
  /** What the user was doing, e.g. "claim" or "create the stream". */
  actionLabel: string;
  /** Expected incoming amount in stroops, for the limit check. */
  expectedStroops?: bigint | null;
  deps?: AssistantDeps;
  poll?: PollOptions;
}

const WHY =
  "A trustline is your account's opt-in to hold this asset. Only the account owner can create it, " +
  "so you'll approve it in your own wallet. Each trustline reserves 0.5 XLM on your account " +
  "(returned if you later remove it).";

function Guidance({ children, role = "status" }: { children: React.ReactNode; role?: "status" | "alert" }) {
  return (
    <section className="card" role={role} aria-label="Trustline setup" data-testid="trustline-assistant">
      <h3>Trustline needed</h3>
      {children}
    </section>
  );
}

export default function TrustlineAssistant({
  token,
  address,
  walletNetwork,
  sign,
  actionLabel,
  expectedStroops = null,
  deps = defaultDeps,
  poll,
}: TrustlineAssistantProps) {
  const [phase, dispatch] = useReducer(reduce, INITIAL_PHASE as Phase);
  // Refs (synced in an effect) keep the focus handler and live-updating
  // amounts from re-triggering network reads.
  const phaseRef = useRef(phase);
  const expectedRef = useRef(expectedStroops);
  useEffect(() => {
    phaseRef.current = phase;
    expectedRef.current = expectedStroops;
  }, [phase, expectedStroops]);
  const onWrongNetwork = findNetworkMismatch({ networkPassphrase: walletNetwork ?? undefined }) !== null;

  const recheck = useCallback(async () => {
    const status = await checkTrustline(deps, { token, address, expectedStroops: expectedRef.current });
    dispatch({ type: "CHECK_DONE", status, onWrongNetwork });
  }, [deps, token, address, onWrongNetwork]);

  useEffect(() => {
    void recheck();
  }, [recheck]);

  // Picks up a trustline created elsewhere while this is open.
  useEffect(() => {
    const onFocus = () => {
      const k = phaseRef.current.kind;
      if (k === "status" || k === "wrong-network" || k === "still-pending" || k === "failed" || k === "rejected") {
        void recheck();
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [recheck]);

  const startSetup = (status: Extract<TrustlineStatus, { kind: "missing" }>) =>
    void runTrustlineSetup(deps, { token, address, expectedStroops: expectedRef.current, status, sign, dispatch, poll });

  const recheckButton = (label = "Re-check") => (
    <button type="button" onClick={() => { dispatch({ type: "CHECK_START" }); void recheck(); }}>
      {label}
    </button>
  );

  switch (phase.kind) {
    case "checking":
      return null;
    case "wrong-network":
      return (
        <Guidance role="alert">
          <p>
            Your wallet is on a different network. Switch it to {networkDisplayName(APP_NETWORK_LABEL)}, then
            re-check. Nothing was sent.
          </p>
          {recheckButton()}
        </Guidance>
      );
    case "awaiting-signature":
      return <Guidance><p>Approve the trustline in your wallet…</p></Guidance>;
    case "submitting":
    case "confirming":
      return <Guidance><p>Submitted. Waiting for the network to confirm the trustline…</p></Guidance>;
    case "still-pending":
      return (
        <Guidance>
          <p>
            The trustline was submitted but isn&apos;t visible yet. It may still land. Re-check in a moment; don&apos;t
            sign a second one.
          </p>
          {recheckButton()}
        </Guidance>
      );
    case "rejected":
      return (
        <Guidance>
          <p>You declined in your wallet, so nothing changed. You can go back to the form or try again.</p>
          {recheckButton("Try again")}
        </Guidance>
      );
    case "failed":
      return (
        <Guidance role="alert">
          <p>The trustline wasn&apos;t created: {phase.message}</p>
          {recheckButton("Try again")}
        </Guidance>
      );
    case "confirmed":
      return phase.status.kind === "unauthorized" ? (
        <Guidance role="alert">
          <p>
            The trustline exists, but {phase.status.code}&apos;s issuer must authorize it before you can receive this
            asset. Only the issuer can do that; ask them. Nothing was retried.
          </p>
          {recheckButton()}
        </Guidance>
      ) : (
        <Guidance>
          <p data-testid="trustline-ready">
            Trustline ready. Nothing was retried automatically: {actionLabel} again when you&apos;re ready.
          </p>
        </Guidance>
      );
    case "status":
      break;
  }

  const s = phase.status;
  switch (s.kind) {
    case "account-unfunded":
      return (
        <Guidance role="alert">
          <p>
            Your account isn&apos;t funded on this network yet, so it can&apos;t hold {s.code}. Send it some XLM first (it
            needs at least 1 XLM), then re-check.
          </p>
          {recheckButton()}
        </Guidance>
      );
    case "missing":
      return (
        <Guidance>
          <p>
            Your account has no trustline for <strong>{s.code}</strong>, so {actionLabel} will fail. {WHY}
          </p>
          {s.issuerAuthRequired && (
            <p>
              {s.code}&apos;s issuer also requires authorization: after you create the trustline, the issuer must approve it
              before you can receive anything.
            </p>
          )}
          <p data-testid="trustline-unlimited">
            This trustline will have <strong>no limit</strong> (unlimited): your account will be able to hold any amount of{" "}
            {s.code} from this issuer. You can lower the limit later in your wallet.
          </p>
          {!s.canAffordReserve && (
            <p role="alert">
              Your account doesn&apos;t have enough spare XLM for the 0.5 XLM reserve. Add XLM, then re-check.
            </p>
          )}
          <button type="button" disabled={!s.canAffordReserve} onClick={() => startSetup(s)}>
            Create trustline in my wallet
          </button>{" "}
          {recheckButton()}
        </Guidance>
      );
    case "unauthorized":
      return (
        <Guidance role="alert">
          <p>
            You have a trustline for <strong>{s.code}</strong>, but the issuer hasn&apos;t authorized it. Only the issuer can
            do that, and this app can&apos;t. Ask them to authorize your account, then re-check.
          </p>
          {recheckButton()}
        </Guidance>
      );
    case "limit-too-low":
      return (
        <Guidance role="alert">
          <p>
            Your <strong>{s.code}</strong> trustline limit is too low: it has room for{" "}
            {formatAmount(s.headroom < 0n ? 0n : s.headroom, 7)} more but you expect {formatAmount(s.needed, 7)}. Raise
            the limit in your wallet&apos;s asset settings, then re-check.
          </p>
          {recheckButton()}
        </Guidance>
      );
    default:
      return null;
  }
}

/** Reads the connected wallet from context; renders nothing when disconnected. */
export function ConnectedTrustlineAssistant(
  props: Omit<TrustlineAssistantProps, "address" | "walletNetwork" | "sign">
) {
  const { address, network, signTransaction } = useWallet();
  if (!address) return null;
  return (
    <TrustlineAssistant {...props} address={address} walletNetwork={network} sign={signTransaction} />
  );
}
