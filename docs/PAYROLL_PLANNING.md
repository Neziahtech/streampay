# Payroll planning: roster, forecast, portfolio, template clones

Offchain/frontend features for issues #782, #786, #796 and #789. No contract
code changes (core Wasm budget untouched). Amounts are integer smallest
units (`bigint`) end to end; multi-asset amounts are never summed into one
number unless the user supplies valuation rates, in which case the result is
labelled user-supplied, not a market price.

## Employee roster (#782) — `frontend/lib/payroll-roster.ts`

- Roster rows: operator-chosen employee id (never a national id), optional
  display name, payout address, asset, salary per period, period seconds,
  department, effective dates, status.
- CSV (BOM/CRLF/quoted commas handled) and JSON import with row-level errors
  and duplicate-id rejection; a shared payout address is a warning, never a
  silent merge.
- Import only produces a diff preview (added/changed/removed/unchanged).
  Confirming the diff creates a **draft** payroll run
  (create/adjust/end-date actions, each linked to its roster change); no
  stream is created, adjusted or cancelled before that run is separately
  approved and executed. Removed employees are end-dated, never
  instant-cancelled. Payout-address changes are sensitive and need explicit
  confirmation; old streams are never silently redirected.
- Salary → rate: `rate = floor(salary / periodSeconds)` smallest units per
  second; the remainder stays with the employer and is reported, so the
  effective per-period total can be previewed before confirmation.
- Privacy/storage: the roster is local-only (browser storage key
  `streampay.payroll-roster.v1`), never synced to the indexer, and can be
  exported as JSON or deleted from the panel. Address-shape validation is
  not checksum validation; the signing flow remains authoritative.

## Employer cash-flow forecast (#786) — `frontend/lib/payroll-forecast.ts`

- Pure, deterministic projection over active streams, scheduled intents
  (expired/executed intents excluded with a note), capped refill rules and
  planned roster/run changes, reusing `lib/accrual.ts` accrual math.
- Per-asset daily/weekly buckets (aggregated past 260 buckets), funding
  runway/shortfall date against stated balances, and shortfall alerts with
  a dedupe key so an alert does not refire every render/poll.
- What-if scenarios (add/remove headcount, rate changes, pause a
  department) compute a delta vs baseline without mutating baseline data.
- Every forecast/export states assumptions and data-as-of time and is
  labelled a projection, not a commitment. No fiat conversion.

## Multi-asset portfolio creation (#796) — `frontend/lib/multi-asset-portfolio.ts`

- A portfolio is an offchain grouping (shared label, versioned metadata
  schema) of independent onchain streams, one per allowlisted asset. No
  pooled custody, no cross-asset netting or conversion.
- Per-asset allowlist/balance/trustline/policy preflight is fail-closed:
  unverified (`null`) blocks. A failing leg either blocks the whole
  portfolio or is explicitly excluded, per user choice — never silently.
  The same asset twice is rejected, or merged only when recipient, duration
  and start match.
- Reload reconstruction matches stored metadata to onchain streams and
  flags missing/mismatched legs instead of guessing.

## Template cloning/inheritance (#789) — `frontend/lib/template-clone.ts`

- Clone or inherit (depth capped at one parent) an approved template into
  an offchain draft preserving exact template id+version lineage, including
  pinned older versions.
- Only deposit (within template min/max, inclusive), recipient and start
  time are overridable. Token, duration, cancelable and use-oracle are
  locked with explanations. Every override appears in a parent → override
  diff; an empty diff is an identical clone.
- Draft JSON export/import is versioned and fails closed with typed errors
  on malformed or future-schema input. A template deprecated between clone
  and submit blocks submission with a refresh prompt.

## UI

`frontend/components/PayrollPlanningPanel.tsx` (home page) wires the four
modules together: roster CSV import with diff review and draft-run
confirmation, 90-day forecast with CSV export, portfolio preflight status
(blocked until real balance/trustline data is supplied by a signing flow),
and template override diff with locked-field explanations. The panel never
signs or submits transactions.
