# Payroll maker-checker approvals

Issue #780. Payroll needs separation of duties: the person who prepares a
run should not be the only person who can release it. This adds an
off-chain maker-checker approval workflow over payroll runs — policy,
request → approve/reject → quorum unlocks execution, content-hash
binding, wallet-signature attestation, an append-only audit log, an
approver inbox with run diffs, and blocked-state messaging.

Implementation: [`frontend/lib/payroll-approvals.ts`](../frontend/lib/payroll-approvals.ts)
(pure functions, no I/O) and
[`frontend/components/PayrollApprovalsPanel.tsx`](../frontend/components/PayrollApprovalsPanel.tsx)
(presentational UI; the parent owns state and persistence).

- [1. Trust model — read this first](#1-trust-model--read-this-first)
- [2. Policy model](#2-policy-model)
- [3. Approval flow](#3-approval-flow)
- [4. Content-hash binding and attestation](#4-content-hash-binding-and-attestation)
- [5. Audit log and run report](#5-audit-log-and-run-report)
- [6. Edge cases](#6-edge-cases)
- [7. Notifications](#7-notifications)
- [8. Tests](#8-tests)

## 1. Trust model — read this first

Approvals are stored **off-chain with the run data** and gate the
UI/execution path only. **This is not on-chain enforcement.** Nothing
here stops a maker who controls the sending account from submitting the
payroll transaction directly, bypassing this layer entirely. If you need
enforcement the chain itself checks, use the multisig account
([MULTISIG.md](MULTISIG.md), issue #50) as the sender; maker-checker
complements it, and milestone escrow approvals (#45), rather than
replacing either.

What this layer does guarantee, for runs released through it:

- an approval attests the **exact** run content — line items (order
  included), asset, maker, revision — via a SHA-256 content hash signed
  by the approver's Stellar key. Editing any line item changes the hash
  and invalidates every prior approval;
- the maker cannot approve their own run (unless a policy explicitly
  opts out), and execution stays blocked until the configured quorum of
  distinct, currently-authorised approvers has approved;
- every decision lands in an append-only audit log that exports with the
  run report, including decisions that later stopped counting (expired,
  superseded by an edit, approver removed).

## 2. Policy model

Per sender/organisation, stored off-chain with the run data
(`PayrollApprovalPolicy`):

| Field | Meaning |
|---|---|
| `approvers` | Stellar addresses authorised to approve. |
| `requiredApprovals` | Distinct approvals (seats) needed to unlock execution. |
| `thresholdAmount` | `bigint` smallest units; approval is mandatory only when the run total is **above** this. |
| `approvalTtlSeconds` | How long a recorded approval stays valid. |
| `delegations` | Time-boxed `from → to` authority for a delegate to decide for an approver. |
| `allowSelfApproval` | Defaults to `false`. Only for single-operator orgs that consciously accept losing separation of duties. |

Amounts are `bigint` smallest token units end to end.
`validatePolicy` / `validateRun` report structural problems (unreachable
quorum, duplicate approvers, maker-only approver set under the
self-approval prohibition, delegations from non-approvers or to contract
addresses, empty runs, non-positive line items) before any decision is
recorded.

## 3. Approval flow

1. The maker prepares a run. At or below the threshold it needs no
   approval (`not_required`); above it, it is `pending` and execution is
   blocked with a message naming how many approvals are still needed.
2. Each checker approves, or rejects **with a comment** (required, so
   the maker knows what to fix). A single valid rejection rejects the
   run — checker veto. Quorum of distinct approver seats flips the run
   to `approved` and unlocks execution.
3. Editing line items bumps the run revision, changes the content hash,
   and invalidates prior decisions. Resubmitting a rejected run also
   bumps the revision, so earlier decisions — including the rejection —
   stay in the audit history but can never count again, even if the
   resubmitted line items are identical.

`recordDecision` enforces every guard before accepting a decision;
`evaluateRun` is the pure verdict function any caller (UI, indexer-side
checker, test) can replay; `canExecute` turns the verdict into the
blocked/ready message. `approverInbox` lists runs awaiting a given
address; `diffPayrollRuns` produces the "what changed since last
revision" view.

## 4. Content-hash binding and attestation

The run hash is SHA-256 over canonical JSON (sorted keys, amounts as
decimal strings) of a domain-separated payload
(`StreamPayPayrollApproval:v1`): run id, revision, maker, asset, and
line items in order.

A decision attests a canonical payload naming the run hash, decision,
comment, timestamp, and delegate seat when applicable. The checker's
wallet signs it (Freighter `signMessage`, the same pattern as
`frontend/lib/discovery/client.ts`); verification accepts a signature
over the payload digest or the payload bytes, matching how discovery
consent signatures are verified. Approvals without a verifying
attestation never count.

A contract (`C…`) approver cannot produce an Ed25519 attestation, so
contract/multisig approvers are rejected with an explicit error rather
than silently trusted — route those through the multisig account itself.

## 5. Audit log and run report

Every event — run created, approval requested, approved, rejected,
approvals invalidated, resubmitted, executed — appends an entry
(`appendAuditEntry`) with sequence number, timestamp, actor, run hash,
decision and comment. Entries are never edited or removed;
`buildRunReport` / `serializeRunReport` export the run, policy summary,
evaluation, every decision (counted and invalidated, with reasons), and
the full audit log as JSON to attach to the payroll record.

## 6. Edge cases

- **Approver removed mid-approval:** base membership is judged at
  evaluation time, so removal stops their pending decision counting —
  the safe reading when removal may mean compromise. The decision stays
  in the audit log, reported as `not_approver`.
- **Delegation expiry:** authority is judged at decision time. A
  delegate who acted inside their window acted with authority; the
  scheduled expiry does not retroactively void it. The delegating
  approver and their delegate share one seat.
- **Concurrent approvers:** decisions are considered in timestamp order;
  a seat counts once, later duplicates are reported, not double-counted.
- **Contract/multisig approver:** rejected explicitly (see §4).
- **Rejected then resubmitted:** revision bump keeps the full audit
  history while resetting the round (see §3).
- **Approval expiry:** decisions older than `approvalTtlSeconds` stop
  counting and are reported as `expired`; the run returns to needing
  fresh approvals rather than silently executing on stale consent.

## 7. Notifications

`approvalNotificationIntents` owns the recipient logic — checkers on
approval requested/invalidated, the maker on approved/rejected, never
the actor themselves — and returns intents for the existing
`frontend/lib/notifications/` dispatcher to deliver over its channels.

## 8. Tests

```bash
cd frontend
npx vitest run lib/payroll-approvals.spec.ts components/PayrollApprovalsPanel.spec.tsx
```

The core suite covers quorum, self-approval blocking, hash invalidation
on edit, rejection + resubmission history, expiry, delegation windows,
removed approvers, concurrent duplicate seats, attestation verification
(including tampered and contract-approver cases), diffs, inbox,
notification routing, and report export. The panel suite covers the
inbox/blocked messaging, maker exclusion, attestation signing hand-off,
error surfacing, and report export.
