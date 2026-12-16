import { describe, expect, it } from "vitest";
import { Keypair, StrKey, hash } from "@stellar/stellar-sdk";

import {
  appendAuditEntry,
  approvalNotificationIntents,
  approvalRequired,
  approverInbox,
  buildAttestationPayload,
  buildRunReport,
  canExecute,
  canonicalJsonStringify,
  diffPayrollRuns,
  editRun,
  effectiveApprovers,
  evaluateRun,
  hashPayrollRun,
  recordDecision,
  resubmitRun,
  totalRunAmount,
  validatePolicy,
  validateRun,
  verifyApprovalAttestation,
  type PayrollApproval,
  type PayrollApprovalPolicy,
  type PayrollRun,
} from "./payroll-approvals";

const MAKER = Keypair.random();
const CHECKER_A = Keypair.random();
const CHECKER_B = Keypair.random();
const CHECKER_C = Keypair.random();
const OUTSIDER = Keypair.random();
const EMPLOYEE_1 = Keypair.random().publicKey();
const EMPLOYEE_2 = Keypair.random().publicKey();
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 9));

const NOW = 1_800_000_000;

function makeRun(overrides: Partial<PayrollRun> = {}): PayrollRun {
  return {
    id: "run-2026-12",
    maker: MAKER.publicKey(),
    asset: "native",
    lineItems: [
      { recipient: EMPLOYEE_1, amount: 600_000_000n, durationSeconds: 2_592_000n, label: "Ada" },
      { recipient: EMPLOYEE_2, amount: 400_000_000n, durationSeconds: 2_592_000n, label: "Bola" },
    ],
    createdAt: NOW - 3600,
    revision: 1,
    ...overrides,
  };
}

function makePolicy(
  overrides: Partial<PayrollApprovalPolicy> = {},
): PayrollApprovalPolicy {
  return {
    approvers: [CHECKER_A.publicKey(), CHECKER_B.publicKey(), CHECKER_C.publicKey()],
    requiredApprovals: 2,
    thresholdAmount: 500_000_000n,
    approvalTtlSeconds: 7 * 24 * 3600,
    ...overrides,
  };
}

/** Signs an attestation the way a wallet would: Ed25519 over the digest. */
function attest(
  keypair: Keypair,
  run: PayrollRun,
  decision: "approve" | "reject",
  decidedAt: number,
  comment?: string,
  onBehalfOf?: string,
): string {
  const payload = buildAttestationPayload({
    run,
    approver: keypair.publicKey(),
    decision,
    comment,
    decidedAt,
    onBehalfOf,
  });
  const digest = hash(Buffer.from(canonicalJsonStringify(payload), "utf8"));
  return Buffer.from(keypair.sign(digest)).toString("base64");
}

function approve(
  policy: PayrollApprovalPolicy,
  run: PayrollRun,
  approvals: PayrollApproval[],
  keypair: Keypair,
  decidedAt = NOW,
) {
  return recordDecision(
    policy,
    run,
    approvals,
    {
      approver: keypair.publicKey(),
      decision: "approve",
      attestation: attest(keypair, run, "approve", decidedAt),
      decidedAt,
    },
    NOW,
  );
}

describe("policy and run validation", () => {
  it("accepts a sound policy and run", () => {
    expect(validatePolicy(makePolicy(), MAKER.publicKey())).toEqual([]);
    expect(validateRun(makeRun())).toEqual([]);
  });

  it("flags unreachable quorum, duplicates and bad addresses", () => {
    const problems = validatePolicy(
      makePolicy({
        approvers: [CHECKER_A.publicKey(), CHECKER_A.publicKey(), "not-an-address"],
        requiredApprovals: 5,
      }),
    );
    expect(problems.join(" ")).toMatch(/more than once/);
    expect(problems.join(" ")).toMatch(/not a valid Stellar address/);
    expect(problems.join(" ")).toMatch(/exceeds the approver count/);
  });

  it("flags maker-only approver set when self-approval is prohibited", () => {
    const problems = validatePolicy(
      makePolicy({ approvers: [MAKER.publicKey()], requiredApprovals: 1 }),
      MAKER.publicKey(),
    );
    expect(problems.join(" ")).toMatch(/only approver/);
    expect(
      validatePolicy(
        makePolicy({
          approvers: [MAKER.publicKey()],
          requiredApprovals: 1,
          allowSelfApproval: true,
        }),
        MAKER.publicKey(),
      ),
    ).toEqual([]);
  });

  it("flags delegations from non-approvers and to contract addresses", () => {
    const problems = validatePolicy(
      makePolicy({
        delegations: [
          { from: OUTSIDER.publicKey(), to: CHECKER_B.publicKey(), expiresAt: NOW + 60 },
          { from: CHECKER_A.publicKey(), to: CONTRACT, expiresAt: NOW + 60 },
        ],
      }),
    );
    expect(problems.join(" ")).toMatch(/not from a listed approver/);
    expect(problems.join(" ")).toMatch(/must be an account/);
  });

  it("flags empty runs and non-positive line items", () => {
    expect(validateRun(makeRun({ lineItems: [] })).join(" ")).toMatch(
      /at least one line item/,
    );
    expect(
      validateRun(
        makeRun({
          lineItems: [{ recipient: EMPLOYEE_1, amount: 0n, durationSeconds: 60n }],
        }),
      ).join(" "),
    ).toMatch(/amount must be positive/);
  });
});

describe("threshold", () => {
  it("requires approval only above the threshold, in bigint", () => {
    const run = makeRun();
    expect(totalRunAmount(run)).toBe(1_000_000_000n);
    expect(approvalRequired(makePolicy(), run)).toBe(true);
    expect(
      approvalRequired(makePolicy({ thresholdAmount: 1_000_000_000n }), run),
    ).toBe(false);
    const evaluation = evaluateRun(
      makePolicy({ thresholdAmount: 1_000_000_000n }),
      run,
      [],
      NOW,
    );
    expect(evaluation.status).toBe("not_required");
    expect(
      canExecute(makePolicy({ thresholdAmount: 1_000_000_000n }), run, [], NOW)
        .allowed,
    ).toBe(true);
  });
});

describe("content hash binding", () => {
  it("is stable for identical content and changes on any edit", () => {
    const run = makeRun();
    expect(hashPayrollRun(run)).toBe(hashPayrollRun(makeRun()));
    const edited = makeRun({
      lineItems: [
        { ...run.lineItems[0], amount: run.lineItems[0].amount + 1n },
        run.lineItems[1],
      ],
    });
    expect(hashPayrollRun(edited)).not.toBe(hashPayrollRun(run));
    const reordered = makeRun({ lineItems: [run.lineItems[1], run.lineItems[0]] });
    expect(hashPayrollRun(reordered)).not.toBe(hashPayrollRun(run));
    const relabelled = makeRun({
      lineItems: [{ ...run.lineItems[0], label: "Ada Lovelace" }, run.lineItems[1]],
    });
    expect(hashPayrollRun(relabelled)).not.toBe(hashPayrollRun(run));
  });

  it("invalidates prior approvals when line items are edited", () => {
    const policy = makePolicy();
    const run = makeRun();
    const first = approve(policy, run, [], CHECKER_A);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const { run: edited, invalidated, audit } = editRun(
      run,
      [
        { ...run.lineItems[0], amount: 650_000_000n },
        run.lineItems[1],
      ],
      first.value.approvals,
      NOW,
    );
    expect(edited.revision).toBe(run.revision + 1);
    expect(invalidated).toHaveLength(1);
    expect(audit?.action).toBe("approvals_invalidated");

    const evaluation = evaluateRun(policy, edited, first.value.approvals, NOW);
    expect(evaluation.status).toBe("pending");
    expect(evaluation.countedApprovals).toHaveLength(0);
    expect(evaluation.invalidApprovals[0].reason).toBe("hash_mismatch");
    expect(canExecute(policy, edited, first.value.approvals, NOW).allowed).toBe(false);
  });

  it("leaves the run untouched on a no-op edit", () => {
    const run = makeRun();
    const result = editRun(run, run.lineItems, [], NOW);
    expect(result.run).toBe(run);
    expect(result.audit).toBeUndefined();
  });
});

describe("quorum flow", () => {
  it("unlocks execution only at quorum of distinct approvers", () => {
    const policy = makePolicy();
    const run = makeRun();

    const first = approve(policy, run, [], CHECKER_A);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.evaluation.status).toBe("pending");
    expect(first.value.evaluation.remainingApprovals).toBe(1);
    expect(canExecute(policy, run, first.value.approvals, NOW).allowed).toBe(false);

    const second = approve(policy, run, first.value.approvals, CHECKER_B, NOW + 60);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.evaluation.status).toBe("approved");
    expect(canExecute(policy, run, second.value.approvals, NOW).allowed).toBe(true);

    const third = approve(policy, run, second.value.approvals, CHECKER_C, NOW + 120);
    expect(third.ok).toBe(false);
    if (!third.ok) expect(third.error).toBe("already_decided");
  });

  it("counts concurrent approvers once per seat", () => {
    const policy = makePolicy();
    const run = makeRun();
    // Two decisions from the same seat recorded out of band (race).
    const mk = (decidedAt: number): PayrollApproval => ({
      approver: CHECKER_A.publicKey(),
      decision: "approve",
      runHash: hashPayrollRun(run),
      attestation: attest(CHECKER_A, run, "approve", decidedAt),
      decidedAt,
    });
    const evaluation = evaluateRun(policy, run, [mk(NOW), mk(NOW + 1)], NOW + 2);
    expect(evaluation.countedApprovals).toHaveLength(1);
    expect(evaluation.invalidApprovals[0].reason).toBe("duplicate");

    const dup = approve(policy, run, [mk(NOW)], CHECKER_A, NOW + 5);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error).toBe("duplicate_decision");
  });

  it("blocks self-approval even when the maker is a listed approver", () => {
    const policy = makePolicy({
      approvers: [MAKER.publicKey(), CHECKER_A.publicKey(), CHECKER_B.publicKey()],
    });
    const run = makeRun();
    const result = approve(policy, run, [], MAKER);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("self_approval");

    const evaluation = evaluateRun(policy, run, [], NOW);
    expect(evaluation.eligibleApprovers).not.toContain(MAKER.publicKey());
  });

  it("rejects decisions from non-approvers", () => {
    const result = approve(makePolicy(), makeRun(), [], OUTSIDER);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("not_approver");
  });

  it("a single valid rejection rejects the run and needs a comment", () => {
    const policy = makePolicy();
    const run = makeRun();

    const noComment = recordDecision(
      policy,
      run,
      [],
      {
        approver: CHECKER_A.publicKey(),
        decision: "reject",
        attestation: attest(CHECKER_A, run, "reject", NOW),
        decidedAt: NOW,
      },
      NOW,
    );
    expect(noComment.ok).toBe(false);
    if (!noComment.ok) expect(noComment.error).toBe("comment_required");

    const rejected = recordDecision(
      policy,
      run,
      [],
      {
        approver: CHECKER_A.publicKey(),
        decision: "reject",
        comment: "Ada's amount does not match the offer letter.",
        attestation: attest(
          CHECKER_A,
          run,
          "reject",
          NOW,
          "Ada's amount does not match the offer letter.",
        ),
        decidedAt: NOW,
      },
      NOW,
    );
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) return;
    expect(rejected.value.evaluation.status).toBe("rejected");
    const gate = canExecute(policy, run, rejected.value.approvals, NOW);
    expect(gate.allowed).toBe(false);
    expect(gate.message).toMatch(/offer letter/);
  });

  it("resubmission after rejection keeps history but resets the round", () => {
    const policy = makePolicy();
    const run = makeRun();
    const rejected = recordDecision(
      policy,
      run,
      [],
      {
        approver: CHECKER_A.publicKey(),
        decision: "reject",
        comment: "Wrong total.",
        attestation: attest(CHECKER_A, run, "reject", NOW, "Wrong total."),
        decidedAt: NOW,
      },
      NOW,
    );
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) return;

    let log = appendAuditEntry([], rejected.value.audit);
    const { run: resubmitted, audit } = resubmitRun(run, NOW + 3600);
    log = appendAuditEntry(log, audit);
    expect(log.map((e) => e.action)).toEqual(["rejected", "resubmitted"]);
    expect(log.map((e) => e.seq)).toEqual([1, 2]);

    // Identical line items, new revision: the old rejection must not count.
    const evaluation = evaluateRun(
      policy,
      resubmitted,
      rejected.value.approvals,
      NOW + 3600,
    );
    expect(evaluation.status).toBe("pending");
    expect(evaluation.invalidApprovals[0].reason).toBe("hash_mismatch");
  });
});

describe("expiry and delegation", () => {
  it("stops counting approvals past their TTL", () => {
    const policy = makePolicy({ approvalTtlSeconds: 3600 });
    const run = makeRun();
    const first = approve(policy, run, [], CHECKER_A, NOW);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const later = evaluateRun(policy, run, first.value.approvals, NOW + 3601);
    expect(later.countedApprovals).toHaveLength(0);
    expect(later.invalidApprovals[0].reason).toBe("expired");
    expect(later.remainingApprovals).toBe(2);
  });

  it("lets a delegate decide inside the delegation window", () => {
    const delegate = Keypair.random();
    const policy = makePolicy({
      delegations: [
        { from: CHECKER_A.publicKey(), to: delegate.publicKey(), expiresAt: NOW + 3600 },
      ],
    });
    const run = makeRun();
    expect(effectiveApprovers(policy, NOW).get(delegate.publicKey())).toBe(
      CHECKER_A.publicKey(),
    );
    expect(effectiveApprovers(policy, NOW + 3601).has(delegate.publicKey())).toBe(false);

    const result = recordDecision(
      policy,
      run,
      [],
      {
        approver: delegate.publicKey(),
        decision: "approve",
        attestation: attest(delegate, run, "approve", NOW, undefined, CHECKER_A.publicKey()),
        decidedAt: NOW,
      },
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.approval.onBehalfOf).toBe(CHECKER_A.publicKey());
    expect(result.value.evaluation.countedApprovals).toHaveLength(1);

    // The delegating approver cannot also fill the same seat.
    const dup = approve(policy, run, result.value.approvals, CHECKER_A, NOW + 10);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error).toBe("duplicate_decision");

    // Delegation expiry after the decision does not void it.
    const after = evaluateRun(policy, run, result.value.approvals, NOW + 7200);
    expect(after.countedApprovals).toHaveLength(1);
  });

  it("stops counting a removed approver's pending decision", () => {
    const run = makeRun();
    const first = approve(makePolicy(), run, [], CHECKER_A);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const shrunk = makePolicy({
      approvers: [CHECKER_B.publicKey(), CHECKER_C.publicKey()],
    });
    const evaluation = evaluateRun(shrunk, run, first.value.approvals, NOW);
    expect(evaluation.countedApprovals).toHaveLength(0);
    expect(evaluation.invalidApprovals[0].reason).toBe("not_approver");
  });
});

describe("attestation", () => {
  it("verifies wallet signatures and rejects tampered or missing ones", () => {
    const policy = makePolicy();
    const run = makeRun();

    const unsigned = recordDecision(
      policy,
      run,
      [],
      { approver: CHECKER_A.publicKey(), decision: "approve", decidedAt: NOW },
      NOW,
    );
    expect(unsigned.ok).toBe(false);
    if (!unsigned.ok) expect(unsigned.error).toBe("bad_attestation");

    // Signature over a different run must not verify for this one.
    const otherRun = makeRun({ id: "run-other" });
    const forged = recordDecision(
      policy,
      run,
      [],
      {
        approver: CHECKER_A.publicKey(),
        decision: "approve",
        attestation: attest(CHECKER_A, otherRun, "approve", NOW),
        decidedAt: NOW,
      },
      NOW,
    );
    expect(forged.ok).toBe(false);

    const good: PayrollApproval = {
      approver: CHECKER_A.publicKey(),
      decision: "approve",
      runHash: hashPayrollRun(run),
      attestation: attest(CHECKER_A, run, "approve", NOW),
      decidedAt: NOW,
    };
    expect(verifyApprovalAttestation(run, good).valid).toBe(true);
    expect(
      verifyApprovalAttestation(run, { ...good, decision: "reject" }).valid,
    ).toBe(false);
  });

  it("rejects contract (multisig) approvers explicitly", () => {
    const policy = makePolicy({
      approvers: [CONTRACT, CHECKER_A.publicKey(), CHECKER_B.publicKey()],
    });
    const run = makeRun();
    const result = recordDecision(
      policy,
      run,
      [],
      { approver: CONTRACT, decision: "approve", decidedAt: NOW },
      NOW,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("contract_approver");
      expect(result.message).toMatch(/multisig/);
    }
    const check = verifyApprovalAttestation(run, {
      approver: CONTRACT,
      decision: "approve",
      runHash: hashPayrollRun(run),
      decidedAt: NOW,
    });
    expect(check.valid).toBe(false);
    if (!check.valid) expect(check.reason).toBe("contract_approver");
  });
});

describe("diff, inbox, notifications, report", () => {
  it("diffs line items between revisions", () => {
    const before = makeRun();
    const after = makeRun({
      revision: 2,
      lineItems: [
        { recipient: EMPLOYEE_1, amount: 650_000_000n, durationSeconds: 2_592_000n, label: "Ada" },
        { recipient: OUTSIDER.publicKey(), amount: 100_000_000n, durationSeconds: 2_592_000n },
      ],
    });
    const diff = diffPayrollRuns(before, after);
    expect(diff.totalBefore).toBe(1_000_000_000n);
    expect(diff.totalAfter).toBe(750_000_000n);
    expect(diff.added.map((i) => i.recipient)).toContain(OUTSIDER.publicKey());
    expect(diff.removed.map((i) => i.recipient)).toContain(EMPLOYEE_2);
    expect(diff.changed).toEqual([
      {
        recipient: EMPLOYEE_1,
        amountBefore: 600_000_000n,
        amountAfter: 650_000_000n,
        itemsBefore: 1,
        itemsAfter: 1,
      },
    ]);
  });

  it("builds the approver inbox from pending, eligible runs only", () => {
    const policy = makePolicy();
    const run = makeRun();
    const small = makeRun({
      id: "run-small",
      lineItems: [{ recipient: EMPLOYEE_1, amount: 10n, durationSeconds: 60n }],
    });
    const inbox = approverInbox(
      policy,
      [
        { run, approvals: [] },
        { run: small, approvals: [] },
      ],
      CHECKER_A.publicKey(),
      NOW,
    );
    expect(inbox.map((entry) => entry.run.id)).toEqual(["run-2026-12"]);
    expect(
      approverInbox(policy, [{ run, approvals: [] }], OUTSIDER.publicKey(), NOW),
    ).toEqual([]);
    expect(
      approverInbox(policy, [{ run, approvals: [] }], MAKER.publicKey(), NOW),
    ).toEqual([]);
  });

  it("routes notification intents to checkers on request, maker on outcome", () => {
    const policy = makePolicy();
    const run = makeRun();
    const requested = approvalNotificationIntents({
      kind: "approval_requested",
      policy,
      run,
      actor: MAKER.publicKey(),
      now: NOW,
    });
    expect(requested.map((i) => i.to).sort()).toEqual(
      [CHECKER_A.publicKey(), CHECKER_B.publicKey(), CHECKER_C.publicKey()].sort(),
    );
    const approved = approvalNotificationIntents({
      kind: "approved",
      policy,
      run,
      actor: CHECKER_B.publicKey(),
      now: NOW,
    });
    expect(approved).toEqual([
      {
        to: MAKER.publicKey(),
        kind: "approved",
        runId: run.id,
        runHash: hashPayrollRun(run),
      },
    ]);
  });

  it("exports a report with decisions, invalidations and audit history", () => {
    const policy = makePolicy();
    const run = makeRun();
    const first = approve(policy, run, [], CHECKER_A);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const log = appendAuditEntry([], first.value.audit);
    const report = buildRunReport(policy, run, first.value.approvals, log, NOW);
    const serialized = JSON.stringify(report);
    expect(serialized).toContain(hashPayrollRun(run));
    expect(serialized).toContain("1000000000");
    expect(serialized).toContain("not on-chain enforcement");
    expect((report.auditLog as unknown[]).length).toBe(1);
    expect(
      (report.evaluation as { countedApprovals: number }).countedApprovals,
    ).toBe(1);
  });
});
