/**
 * Persistence + release gating for payroll maker-checker approvals
 * (issue #780), wiring `lib/payroll-approvals` into the real payroll
 * batch form.
 *
 * State (policy, runs, approvals, audit log) persists in localStorage,
 * scoped by network, following the `lib/storage.ts` pattern. This is a
 * client-side org workspace: the maker requests approval in this
 * browser, checkers connect their own wallets in the same browser to
 * decide, and the release action in the batch form consults
 * `payrollReleaseGate` before submitting. Moving this state server-side
 * (so checkers can decide from their own machines, and notification
 * intents can reach `lib/notifications/`) is future work; the pure
 * rules in `lib/payroll-approvals` are shared either way.
 */

import type { BatchStreamEntry } from "./batch";
import {
  appendAuditEntry,
  approvalRequired,
  canExecute,
  hashPayrollRun,
  recordDecision,
  validatePolicy,
  type PayrollApproval,
  type PayrollApprovalPolicy,
  type PayrollAuditEntry,
  type PayrollRun,
  type RecordDecisionInput,
} from "./payroll-approvals";

export interface StoredPayrollRun {
  run: PayrollRun;
  approvals: PayrollApproval[];
  auditLog: PayrollAuditEntry[];
  previousRun?: PayrollRun;
}

export interface PayrollApprovalState {
  policy: PayrollApprovalPolicy | null;
  runs: StoredPayrollRun[];
}

export const EMPTY_PAYROLL_APPROVAL_STATE: PayrollApprovalState = {
  policy: null,
  runs: [],
};

const NETWORK_LABEL =
  process.env.NEXT_PUBLIC_NETWORK === "PUBLIC" ? "public" : "testnet";

export function payrollApprovalStorageKey(
  networkLabel: string = NETWORK_LABEL,
): string {
  return `streampay:${networkLabel}:payrollApprovals:v1`;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// --- Serialisation (bigints as decimal strings) ---------------------------

function serializeRun(run: PayrollRun): Record<string, unknown> {
  return {
    ...run,
    lineItems: run.lineItems.map((item) => ({
      ...item,
      amount: item.amount.toString(),
      durationSeconds: item.durationSeconds.toString(),
    })),
  };
}

function deserializeRun(raw: Record<string, unknown>): PayrollRun {
  const lineItems = (raw.lineItems as Record<string, unknown>[]).map(
    (item) => ({
      recipient: String(item.recipient),
      amount: BigInt(String(item.amount)),
      durationSeconds: BigInt(String(item.durationSeconds)),
      ...(item.label !== undefined ? { label: String(item.label) } : {}),
    }),
  );
  return {
    id: String(raw.id),
    maker: String(raw.maker),
    asset: String(raw.asset),
    lineItems,
    createdAt: Number(raw.createdAt),
    revision: Number(raw.revision),
    ...(raw.note !== undefined ? { note: String(raw.note) } : {}),
  };
}

export function serializePayrollApprovalState(
  state: PayrollApprovalState,
): string {
  return JSON.stringify({
    policy: state.policy
      ? { ...state.policy, thresholdAmount: state.policy.thresholdAmount.toString() }
      : null,
    runs: state.runs.map((view) => ({
      run: serializeRun(view.run),
      approvals: view.approvals,
      auditLog: view.auditLog,
      ...(view.previousRun
        ? { previousRun: serializeRun(view.previousRun) }
        : {}),
    })),
  });
}

export function deserializePayrollApprovalState(
  raw: string,
): PayrollApprovalState {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const policyRaw = parsed.policy as Record<string, unknown> | null;
  const policy: PayrollApprovalPolicy | null = policyRaw
    ? {
        approvers: (policyRaw.approvers as string[]) ?? [],
        requiredApprovals: Number(policyRaw.requiredApprovals),
        thresholdAmount: BigInt(String(policyRaw.thresholdAmount ?? "0")),
        approvalTtlSeconds: Number(policyRaw.approvalTtlSeconds),
        ...(policyRaw.delegations
          ? {
              delegations: policyRaw.delegations as PayrollApprovalPolicy["delegations"],
            }
          : {}),
        ...(policyRaw.allowSelfApproval !== undefined
          ? { allowSelfApproval: Boolean(policyRaw.allowSelfApproval) }
          : {}),
      }
    : null;
  const runs = ((parsed.runs as Record<string, unknown>[]) ?? []).map(
    (view) => ({
      run: deserializeRun(view.run as Record<string, unknown>),
      approvals: (view.approvals as PayrollApproval[]) ?? [],
      auditLog: (view.auditLog as PayrollAuditEntry[]) ?? [],
      ...(view.previousRun
        ? {
            previousRun: deserializeRun(
              view.previousRun as Record<string, unknown>,
            ),
          }
        : {}),
    }),
  );
  return { policy, runs };
}

export function loadPayrollApprovalState(
  storage: StorageLike | null = defaultStorage(),
  networkLabel: string = NETWORK_LABEL,
): PayrollApprovalState {
  if (!storage) return EMPTY_PAYROLL_APPROVAL_STATE;
  try {
    const raw = storage.getItem(payrollApprovalStorageKey(networkLabel));
    return raw
      ? deserializePayrollApprovalState(raw)
      : EMPTY_PAYROLL_APPROVAL_STATE;
  } catch {
    // Corrupt local state must not crash the payroll page; the gate
    // fails closed below because no policy/run will be found.
    return EMPTY_PAYROLL_APPROVAL_STATE;
  }
}

export function savePayrollApprovalState(
  state: PayrollApprovalState,
  storage: StorageLike | null = defaultStorage(),
  networkLabel: string = NETWORK_LABEL,
): void {
  if (!storage) return;
  try {
    storage.setItem(
      payrollApprovalStorageKey(networkLabel),
      serializePayrollApprovalState(state),
    );
  } catch {
    // Storage full/blocked: in-memory state still gates this session.
  }
}

// --- Run construction + gate ----------------------------------------------

/**
 * Builds the approval run for a batch exactly as the form will release
 * it. The id is content-derived, so re-requesting approval for identical
 * content finds the same run, and any edit is a different run whose
 * approvals start from zero.
 */
export function batchToPayrollRun(params: {
  maker: string;
  token: string;
  entries: BatchStreamEntry[];
  now: number;
}): PayrollRun {
  const draft: PayrollRun = {
    id: "payroll-pending",
    maker: params.maker,
    asset: params.token,
    lineItems: params.entries.map((entry) => ({
      recipient: entry.recipient,
      amount: BigInt(entry.deposit),
      durationSeconds: BigInt(entry.duration),
    })),
    createdAt: params.now,
    revision: 1,
  };
  return { ...draft, id: `payroll-${hashPayrollRun(draft).slice(0, 16)}` };
}

function sameRunContent(a: PayrollRun, b: PayrollRun): boolean {
  return (
    a.maker === b.maker &&
    a.asset === b.asset &&
    a.lineItems.length === b.lineItems.length &&
    a.lineItems.every(
      (item, index) =>
        item.recipient === b.lineItems[index].recipient &&
        item.amount === b.lineItems[index].amount &&
        item.durationSeconds === b.lineItems[index].durationSeconds,
    )
  );
}

/**
 * Saves (or finds) the run for this batch and records the approval
 * request in its audit log. Returns the next state to persist.
 */
export function requestPayrollApproval(
  state: PayrollApprovalState,
  run: PayrollRun,
  now: number,
): { state: PayrollApprovalState; run: PayrollRun; created: boolean } {
  const existing = state.runs.find((view) => sameRunContent(view.run, run));
  if (existing) {
    return { state, run: existing.run, created: false };
  }
  let auditLog = appendAuditEntry([], {
    at: now,
    actor: run.maker,
    action: "run_created",
    runId: run.id,
    runHash: hashPayrollRun(run),
  });
  auditLog = appendAuditEntry(auditLog, {
    at: now,
    actor: run.maker,
    action: "approval_requested",
    runId: run.id,
    runHash: hashPayrollRun(run),
  });
  return {
    state: {
      ...state,
      runs: [{ run, approvals: [], auditLog }, ...state.runs],
    },
    run,
    created: true,
  };
}

export interface PayrollReleaseGate {
  allowed: boolean;
  message: string;
  /** The saved run matching this batch, when one exists. */
  run?: PayrollRun;
}

/**
 * The check the real payroll release action runs before submitting.
 * Fail-closed: no configured policy, an invalid policy, no saved run
 * for this exact batch content, or quorum not reached all block
 * release. Runs at/below the policy threshold need no approval.
 */
export function payrollReleaseGate(
  state: PayrollApprovalState,
  params: {
    maker: string;
    token: string;
    entries: BatchStreamEntry[];
    now: number;
  },
): PayrollReleaseGate {
  if (!state.policy) {
    return {
      allowed: false,
      message:
        "Payroll approvals are not configured. Set an approval policy (approvers, quorum, threshold) below before releasing a payroll batch.",
    };
  }
  const policyProblems = validatePolicy(state.policy, params.maker);
  if (policyProblems.length > 0) {
    return {
      allowed: false,
      message: `Approval policy is invalid, release blocked: ${policyProblems.join(" ")}`,
    };
  }
  const candidate = batchToPayrollRun(params);
  if (!approvalRequired(state.policy, candidate)) {
    return {
      allowed: true,
      message:
        "Batch total is at or below the approval threshold; no checker approval required.",
    };
  }
  const saved = state.runs.find((view) =>
    sameRunContent(view.run, candidate),
  );
  if (!saved) {
    return {
      allowed: false,
      message:
        "This batch is above the approval threshold and has no approval request yet. Request approval below, then release once quorum is reached.",
    };
  }
  const gate = canExecute(
    state.policy,
    saved.run,
    saved.approvals,
    params.now,
  );
  return { ...gate, run: saved.run };
}

/** Records a checker decision into state; returns error message or null. */
export function applyPayrollDecision(
  state: PayrollApprovalState,
  runId: string,
  input: RecordDecisionInput,
  now: number,
): { state: PayrollApprovalState; error: string | null } {
  if (!state.policy) {
    return { state, error: "No approval policy is configured." };
  }
  const view = state.runs.find((entry) => entry.run.id === runId);
  if (!view) return { state, error: `Unknown payroll run ${runId}.` };
  const result = recordDecision(
    state.policy,
    view.run,
    view.approvals,
    input,
    now,
  );
  if (!result.ok) return { state, error: result.message };
  const updated: StoredPayrollRun = {
    ...view,
    approvals: result.value.approvals,
    auditLog: appendAuditEntry(view.auditLog, result.value.audit),
  };
  return {
    state: {
      ...state,
      runs: state.runs.map((entry) =>
        entry.run.id === runId ? updated : entry,
      ),
    },
    error: null,
  };
}

/** Appends the executed audit entry after a successful release. */
export function markPayrollRunExecuted(
  state: PayrollApprovalState,
  runId: string,
  actor: string,
  now: number,
): PayrollApprovalState {
  return {
    ...state,
    runs: state.runs.map((view) =>
      view.run.id === runId
        ? {
            ...view,
            auditLog: appendAuditEntry(view.auditLog, {
              at: now,
              actor,
              action: "executed",
              runId,
              runHash: hashPayrollRun(view.run),
            }),
          }
        : view,
    ),
  };
}
