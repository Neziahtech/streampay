"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import type { AnalyticsStream } from "@/lib/analytics";
import {
  addManualItem,
  BOUNDARY_COPY,
  createPeriod,
  deletePeriod,
  derivePeriodAutoItems,
  listPeriods,
  MAX_LABEL_LENGTH,
  MAX_NOTE_LENGTH,
  monthlyPeriodPreset,
  removeItem,
  setItemNote,
  setItemState,
  summarizePeriod,
  type AutoItemStatus,
  type ChecklistItem,
  type ChecklistNetwork,
  type ManualItemState,
  type Period,
  type StorageLike,
} from "@/lib/compliance/evidence-checklist";

export interface EvidenceChecklistProps {
  address: string;
  network?: ChecklistNetwork;
  streams: readonly AnalyticsStream[];
  indexerAvailable: boolean;
  isStaleFallback?: boolean;
  /** Optional storage override for testing; defaults to window.localStorage. */
  storage?: StorageLike;
}

function autoStatusPresentation(status: AutoItemStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case "done":
      return { label: "✓ Done", className: "status-badge status-active" };
    case "pending":
      return { label: "○ Pending", className: "status-badge status-pending" };
    case "no-activity":
      return {
        label: "— No activity, confirm manually",
        className: "status-badge status-pending",
      };
    case "unknown":
      return {
        label: "? Unknown (stale)",
        className: "status-badge status-cancelled",
      };
  }
}

function manualStatusPresentation(state: ManualItemState): {
  label: string;
  className: string;
} {
  switch (state) {
    case "done":
      return { label: "✓ Done", className: "status-badge status-active" };
    case "not-applicable":
      return { label: "— N/A", className: "status-badge status-completed" };
    case "pending":
      return { label: "○ Pending", className: "status-badge status-pending" };
  }
}

function outstandingStatusLabel(status: ManualItemState | AutoItemStatus): string {
  switch (status) {
    case "no-activity":
      return "No activity, confirm manually";
    case "unknown":
      return "Unknown (stale)";
    case "pending":
      return "Pending";
    case "not-applicable":
      return "N/A";
    case "done":
      return "Done";
  }
}

function currentMonthValue(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export default function EvidenceChecklist({
  address,
  network,
  streams,
  indexerAvailable,
  isStaleFallback = false,
  storage,
}: EvidenceChecklistProps) {
  const scope = useMemo(
    () => ({ address: address.trim(), network }),
    [address, network]
  );

  const [periods, setPeriods] = useState<Period[]>([]);
  const [selectedPeriodId, setSelectedPeriodId] = useState<string | null>(null);

  // Create-period form state
  const [presetMonth, setPresetMonth] = useState<string>(currentMonthValue);
  const [labelInput, setLabelInput] = useState<string>("");
  const [startInput, setStartInput] = useState<string>("");
  const [endInput, setEndInput] = useState<string>("");
  const [formError, setFormError] = useState<string | null>(null);

  // Item controls state
  const [newItemLabel, setNewItemLabel] = useState<string>("");
  const [itemError, setItemError] = useState<string | null>(null);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [noteErrors, setNoteErrors] = useState<Record<string, string>>({});

  // Load periods whenever wallet address or network changes
  useEffect(() => {
    if (!scope.address) {
      setPeriods([]);
      setSelectedPeriodId(null);
      return;
    }
    const loaded = listPeriods(scope, storage);
    setPeriods(loaded);
    setSelectedPeriodId((prev) =>
      prev && loaded.some((p) => p.id === prev) ? prev : (loaded[0]?.id ?? null)
    );
    setNoteDrafts({});
    setNoteErrors({});
    setNewItemLabel("");
    setItemError(null);
    setFormError(null);
  }, [scope, storage]);

  const activePeriod = useMemo(
    () => periods.find((p) => p.id === selectedPeriodId) ?? null,
    [periods, selectedPeriodId]
  );

  const derivedAuto = useMemo(() => {
    if (!activePeriod) return undefined;
    return derivePeriodAutoItems(activePeriod, {
      indexerAvailable,
      isStaleFallback,
      streams,
    });
  }, [activePeriod, indexerAvailable, isStaleFallback, streams]);

  const summary = useMemo(() => {
    if (!activePeriod) return null;
    return summarizePeriod(activePeriod, derivedAuto);
  }, [activePeriod, derivedAuto]);

  function applyMonthlyPreset() {
    setFormError(null);
    const match = /^(\d{4})-(\d{2})$/.exec(presetMonth.trim());
    if (!match) {
      setFormError("Select a valid month (YYYY-MM) for the monthly preset.");
      return;
    }
    const preset = monthlyPeriodPreset(Number(match[1]), Number(match[2]));
    setLabelInput(preset.label);
    setStartInput(preset.start);
    setEndInput(preset.end);
  }

  function handleCreatePeriod(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    const res = createPeriod(
      scope,
      { label: labelInput, start: startInput, end: endInput },
      storage
    );
    if (!res.ok) {
      setFormError(res.error);
      return;
    }
    const updated = listPeriods(scope, storage);
    setPeriods(updated);
    setSelectedPeriodId(res.value.id);
    setLabelInput("");
    setStartInput("");
    setEndInput("");
  }

  function handleDeletePeriod(periodId: string) {
    setFormError(null);
    const res = deletePeriod(scope, periodId, storage);
    if (!res.ok) {
      setFormError(res.error);
      return;
    }
    setPeriods(res.value);
    setSelectedPeriodId((prev) =>
      prev === periodId ? (res.value[0]?.id ?? null) : prev
    );
  }

  function handleManualState(item: ChecklistItem, nextState: ManualItemState) {
    if (!activePeriod) return;
    setItemError(null);
    const res = setItemState(scope, activePeriod.id, item.id, nextState, storage);
    if (!res.ok) {
      setItemError(res.error);
      return;
    }
    setPeriods(listPeriods(scope, storage));
  }

  function handleRemoveItem(item: ChecklistItem) {
    if (!activePeriod) return;
    setItemError(null);
    const res = removeItem(scope, activePeriod.id, item.id, storage);
    if (!res.ok) {
      setItemError(res.error);
      return;
    }
    setPeriods(listPeriods(scope, storage));
  }

  function handleAddManualItem(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activePeriod) return;
    setItemError(null);
    const res = addManualItem(scope, activePeriod.id, newItemLabel, storage);
    if (!res.ok) {
      setItemError(res.error);
      return;
    }
    setNewItemLabel("");
    setPeriods(listPeriods(scope, storage));
  }

  function handleSaveNote(item: ChecklistItem) {
    if (!activePeriod) return;
    const draft = noteDrafts[item.id] ?? item.note ?? "";
    setNoteErrors((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    const res = setItemNote(scope, activePeriod.id, item.id, draft, storage);
    if (!res.ok) {
      setNoteErrors((prev) => ({ ...prev, [item.id]: res.error }));
      return;
    }
    setPeriods(listPeriods(scope, storage));
  }

  return (
    <section
      id="compliance-evidence-checklist"
      className="card"
      aria-labelledby="evidence-checklist-heading"
    >
      <h2 id="evidence-checklist-heading" style={{ marginTop: 0 }}>
        Payroll Compliance Evidence Checklist
      </h2>

      {/* Step 4: Boundary copy — always visibly rendered */}
      <div
        role="note"
        aria-label="Scope and privacy notice"
        style={{
          padding: "12px 14px",
          borderRadius: 8,
          border: "1px solid var(--status-warning-border)",
          background: "var(--status-warning-subtle)",
          marginBottom: "1rem",
          fontSize: "0.85rem",
        }}
      >
        <p style={{ margin: "0 0 4px", fontWeight: 600 }}>
          {BOUNDARY_COPY.organisationalAid}
        </p>
        <p style={{ margin: "0 0 4px" }}>{BOUNDARY_COPY.nonCustodial}</p>
        <p style={{ margin: 0 }}>{BOUNDARY_COPY.localNotesWarning}</p>
      </div>

      {!scope.address ? (
        <p className="muted">
          Connect a wallet or enter a Stellar address above to create and manage
          per-period compliance checklists.
        </p>
      ) : (
        <>
          {/* Create-period form with monthly preset */}
          <form
            onSubmit={handleCreatePeriod}
            aria-label="Create compliance period"
            style={{
              padding: "12px 14px",
              borderRadius: 8,
              border: "1px solid var(--line)",
              background: "var(--surface-inset)",
              marginBottom: "1.25rem",
            }}
          >
            <div className="row" style={{ alignItems: "end" }}>
              <div>
                <label htmlFor="checklist-month-preset">Monthly preset</label>
                <input
                  id="checklist-month-preset"
                  type="month"
                  value={presetMonth}
                  onChange={(e) => setPresetMonth(e.target.value)}
                  style={{
                    width: "100%",
                    background: "var(--panel)",
                    border: "1px solid var(--border-control)",
                    color: "var(--text)",
                    borderRadius: 8,
                    padding: "8px 10px",
                  }}
                />
              </div>
              <div style={{ flex: "0 0 auto", minWidth: "auto" }}>
                <button
                  type="button"
                  className="page-btn"
                  onClick={applyMonthlyPreset}
                >
                  Apply monthly preset
                </button>
              </div>
            </div>

            <div className="row" style={{ alignItems: "end", marginTop: 8 }}>
              <div>
                <label htmlFor="checklist-period-label">Period label</label>
                <input
                  id="checklist-period-label"
                  type="text"
                  placeholder="e.g. 2026-03 Payroll"
                  value={labelInput}
                  onChange={(e) => setLabelInput(e.target.value)}
                  maxLength={MAX_LABEL_LENGTH + 10}
                />
              </div>
              <div>
                <label htmlFor="checklist-period-start">Start date</label>
                <input
                  id="checklist-period-start"
                  type="date"
                  value={startInput}
                  onChange={(e) => setStartInput(e.target.value)}
                  style={{
                    width: "100%",
                    background: "var(--panel)",
                    border: "1px solid var(--border-control)",
                    color: "var(--text)",
                    borderRadius: 8,
                    padding: "8px 10px",
                  }}
                />
              </div>
              <div>
                <label htmlFor="checklist-period-end">End date</label>
                <input
                  id="checklist-period-end"
                  type="date"
                  value={endInput}
                  onChange={(e) => setEndInput(e.target.value)}
                  style={{
                    width: "100%",
                    background: "var(--panel)",
                    border: "1px solid var(--border-control)",
                    color: "var(--text)",
                    borderRadius: 8,
                    padding: "8px 10px",
                  }}
                />
              </div>
              <div style={{ flex: "0 0 auto", minWidth: "auto" }}>
                <button type="submit">Create period</button>
              </div>
            </div>

            {formError && (
              <p className="err" role="alert" style={{ marginTop: 8, marginBottom: 0 }}>
                {formError}
              </p>
            )}
          </form>

          {/* Period selector */}
          {periods.length > 0 && (
            <div
              role="region"
              aria-label="Saved compliance periods"
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 8,
                alignItems: "center",
                marginBottom: "1rem",
              }}
            >
              {periods.map((p) => {
                const isSelected = p.id === activePeriod?.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`filter-btn${isSelected ? " active" : ""}`}
                    aria-pressed={isSelected}
                    onClick={() => {
                      setSelectedPeriodId(p.id);
                      setItemError(null);
                    }}
                  >
                    {p.label} ({p.start} – {p.end})
                  </button>
                );
              })}
            </div>
          )}

          {/* Active period checklist */}
          {activePeriod && summary ? (
            <div>
              {/* Summary bar */}
              <div
                aria-label="Period completion summary"
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  flexWrap: "wrap",
                  gap: 12,
                  padding: "12px 14px",
                  borderRadius: 8,
                  border: "1px solid var(--line)",
                  background: "var(--surface-inset)",
                  marginBottom: "1rem",
                }}
              >
                <div>
                  <p style={{ margin: 0, fontWeight: 700, fontSize: "1rem" }}>
                    {summary.completed} of {summary.total} complete
                  </p>
                  {summary.outstandingCount > 0 ? (
                    <div style={{ marginTop: 6 }}>
                      <span className="muted">
                        Outstanding ({summary.outstandingCount}):
                      </span>
                      <ul style={{ margin: "4px 0 0", paddingLeft: 18, fontSize: "0.85rem" }}>
                        {summary.outstandingItems.map(({ item, status }) => (
                          <li key={item.id}>
                            {item.label} — {outstandingStatusLabel(status)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : (
                    <p className="ok" style={{ margin: "4px 0 0" }}>
                      All checklist items resolved for this period.
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  className="page-btn"
                  onClick={() => handleDeletePeriod(activePeriod.id)}
                >
                  Delete period
                </button>
              </div>

              {!indexerAvailable && (
                <p className="warn" role="status" style={{ marginBottom: "0.75rem" }}>
                  ⚠ Indexer data is currently unavailable. Auto items are marked
                  Unknown (stale); manual items remain fully operable.
                </p>
              )}

              {itemError && (
                <p className="err" role="alert" style={{ marginBottom: "0.75rem" }}>
                  {itemError}
                </p>
              )}

              {/* Checklist items */}
              <ul
                style={{
                  listStyle: "none",
                  padding: 0,
                  margin: 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                {activePeriod.items.map((item) => {
                  const isAuto = item.kind === "auto";
                  const derived =
                    isAuto && item.autoKey && derivedAuto
                      ? derivedAuto[item.autoKey]
                      : undefined;
                  const statusBadge = isAuto
                    ? autoStatusPresentation(derived?.status ?? "unknown")
                    : manualStatusPresentation(item.state);
                  const noteValue =
                    noteDrafts[item.id] !== undefined
                      ? noteDrafts[item.id]
                      : (item.note ?? "");
                  const noteErr = noteErrors[item.id];

                  return (
                    <li
                      key={item.id}
                      style={{
                        border: "1px solid var(--line)",
                        borderRadius: 10,
                        padding: "12px 14px",
                        background: "var(--panel)",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          flexWrap: "wrap",
                          gap: 8,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <span
                            className="badge-pill"
                            style={{
                              border: "1px solid var(--border-control)",
                              background: "var(--surface-inset)",
                              color: "var(--text)",
                            }}
                          >
                            {isAuto ? "Auto" : "Manual"}
                          </span>

                          {!isAuto && (
                            <input
                              id={`check-${item.id}`}
                              type="checkbox"
                              checked={item.state === "done"}
                              aria-label={`Mark ${item.label} done`}
                              onChange={(e) =>
                                handleManualState(
                                  item,
                                  e.target.checked ? "done" : "pending"
                                )
                              }
                            />
                          )}

                          <span style={{ fontWeight: 600 }}>{item.label}</span>
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <span className={statusBadge.className}>
                            {statusBadge.label}
                          </span>

                          {!isAuto && (
                            <>
                              <button
                                type="button"
                                className="page-btn"
                                aria-pressed={item.state === "not-applicable"}
                                onClick={() =>
                                  handleManualState(
                                    item,
                                    item.state === "not-applicable"
                                      ? "pending"
                                      : "not-applicable"
                                  )
                                }
                              >
                                {item.state === "not-applicable" ? "Unmark N/A" : "Mark N/A"}
                              </button>
                              <button
                                type="button"
                                className="page-btn"
                                aria-label={`Remove ${item.label}`}
                                onClick={() => handleRemoveItem(item)}
                              >
                                Remove
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      {isAuto && derived && (
                        <p className="muted" style={{ margin: "6px 0 0" }}>
                          {derived.detail}{" "}
                          <Link href={derived.linkHref}>{derived.linkLabel}</Link>
                        </p>
                      )}

                      {/* Editable note (supported on both auto and manual items) */}
                      <div
                        style={{
                          display: "flex",
                          gap: 8,
                          alignItems: "flex-end",
                          marginTop: 8,
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ flex: 1, minWidth: 200 }}>
                          <label htmlFor={`note-${item.id}`} style={{ marginTop: 0 }}>
                            Note for {item.label} ({noteValue.length}/{MAX_NOTE_LENGTH})
                          </label>
                          <input
                            id={`note-${item.id}`}
                            type="text"
                            placeholder="Add local-only operator note (no personal data)"
                            value={noteValue}
                            onChange={(e) =>
                              setNoteDrafts((prev) => ({
                                ...prev,
                                [item.id]: e.target.value,
                              }))
                            }
                          />
                        </div>
                        <button
                          type="button"
                          className="page-btn"
                          onClick={() => handleSaveNote(item)}
                        >
                          Save note
                        </button>
                      </div>
                      {noteErr && (
                        <p className="err" role="alert" style={{ margin: "6px 0 0" }}>
                          {noteErr}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>

              {/* Add manual item */}
              <form
                onSubmit={handleAddManualItem}
                aria-label="Add manual checklist item"
                style={{
                  display: "flex",
                  gap: 8,
                  alignItems: "flex-end",
                  marginTop: "1rem",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ flex: 1, minWidth: 220 }}>
                  <label htmlFor="checklist-new-manual-item">
                    Add manual checklist item
                  </label>
                  <input
                    id="checklist-new-manual-item"
                    type="text"
                    placeholder="e.g. Board payroll summary archived"
                    value={newItemLabel}
                    onChange={(e) => setNewItemLabel(e.target.value)}
                  />
                </div>
                <button type="submit">Add item</button>
              </form>
            </div>
          ) : (
            <p className="muted">
              No compliance periods yet. Use the monthly preset or enter custom
              dates above to start a checklist.
            </p>
          )}
        </>
      )}
    </section>
  );
}
