import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

import {
  applyPayrollDecision,
  batchToPayrollRun,
  deserializePayrollApprovalState,
  loadPayrollApprovalState,
  markPayrollRunExecuted,
  payrollReleaseGate,
  requestPayrollApproval,
  savePayrollApprovalState,
  serializePayrollApprovalState,
  type PayrollApprovalState,
} from "./payroll-approval-store";
import {
  buildAttestationPayload,
  canonicalJsonStringify,
  sep53Digest,
  type PayrollApprovalPolicy,
} from "./payroll-approvals";

const MAKER = Keypair.random();
const CHECKER = Keypair.random();
const EMPLOYEE = Keypair.random().publicKey();
const TOKEN = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const NETWORK = "Test SDF Network ; September 2015";
const NOW = 1_800_000_000;

const entries = [
  { recipient: EMPLOYEE, deposit: "900000000", duration: "2592000" },
];

const policy: PayrollApprovalPolicy = {
  approvers: [CHECKER.publicKey()],
  requiredApprovals: 1,
  thresholdAmount: 500_000_000n,
  approvalTtlSeconds: 7 * 24 * 3600,
};

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe("payroll approval store + release gate", () => {
  it("blocks release with no policy, no request, and before quorum; unlocks after approval", () => {
    const params = {
      maker: MAKER.publicKey(),
      token: TOKEN,
      entries,
      now: NOW,
    };
    // No policy configured: fail closed.
    expect(
      payrollReleaseGate({ policy: null, runs: [] }, params).allowed,
    ).toBe(false);

    // Policy but no approval request for this batch.
    let state: PayrollApprovalState = { policy, runs: [] };
    expect(payrollReleaseGate(state, params).allowed).toBe(false);
    expect(payrollReleaseGate(state, params).message).toMatch(
      /no approval request/,
    );

    // Request saved, quorum not yet reached.
    const run = batchToPayrollRun(params);
    state = requestPayrollApproval(state, run, NOW).state;
    const blocked = payrollReleaseGate(state, params);
    expect(blocked.allowed).toBe(false);
    expect(blocked.message).toMatch(/Waiting on 1 more approval/);

    // Checker approves with a Freighter-style SEP-53 signature.
    const payload = buildAttestationPayload({
      run,
      approver: CHECKER.publicKey(),
      decision: "approve",
      decidedAt: NOW,
      network: NETWORK,
    });
    const attestation = Buffer.from(
      CHECKER.sign(sep53Digest(canonicalJsonStringify(payload))),
    ).toString("base64");
    const decided = applyPayrollDecision(
      state,
      run.id,
      {
        approver: CHECKER.publicKey(),
        decision: "approve",
        attestation,
        decidedAt: NOW,
        network: NETWORK,
      },
      NOW,
    );
    expect(decided.error).toBeNull();
    state = decided.state;
    expect(payrollReleaseGate(state, params).allowed).toBe(true);

    // Editing the batch after approval blocks release again.
    const edited = [
      { recipient: EMPLOYEE, deposit: "950000000", duration: "2592000" },
    ];
    expect(
      payrollReleaseGate(state, { ...params, entries: edited }).allowed,
    ).toBe(false);

    // Execution is appended to the audit log.
    state = markPayrollRunExecuted(state, run.id, MAKER.publicKey(), NOW);
    expect(state.runs[0].auditLog.map((entry) => entry.action)).toEqual([
      "run_created",
      "approval_requested",
      "approved",
      "executed",
    ]);
  });

  it("allows below-threshold batches without a request", () => {
    const small = [
      { recipient: EMPLOYEE, deposit: "1000", duration: "2592000" },
    ];
    const gate = payrollReleaseGate(
      { policy, runs: [] },
      { maker: MAKER.publicKey(), token: TOKEN, entries: small, now: NOW },
    );
    expect(gate.allowed).toBe(true);
  });

  it("persists policy, runs, approvals and audit log through storage", () => {
    const storage = fakeStorage();
    const run = batchToPayrollRun({
      maker: MAKER.publicKey(),
      token: TOKEN,
      entries,
      now: NOW,
    });
    const state = requestPayrollApproval({ policy, runs: [] }, run, NOW).state;
    savePayrollApprovalState(state, storage, "testnet");
    const loaded = loadPayrollApprovalState(storage, "testnet");
    expect(loaded.policy?.thresholdAmount).toBe(500_000_000n);
    expect(loaded.runs[0].run.lineItems[0].amount).toBe(900_000_000n);
    expect(loaded.runs[0].auditLog).toHaveLength(2);
    expect(
      deserializePayrollApprovalState(serializePayrollApprovalState(state)),
    ).toEqual(state);
    // Corrupt storage fails closed to empty state, never throws.
    storage.setItem("streampay:testnet:payrollApprovals:v1", "{nope");
    expect(loadPayrollApprovalState(storage, "testnet")).toEqual({
      policy: null,
      runs: [],
    });
  });
});
