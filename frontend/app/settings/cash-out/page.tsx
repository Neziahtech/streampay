"use client";

import Link from "next/link";
import CashOutPreferences from "@/components/CashOutPreferences";

export default function CashOutSettingsPage() {
  return (
    <main className="wrap">
      <div style={{ marginBottom: 16 }}>
        <Link href="/settings" style={{ fontSize: 13, color: "var(--muted)" }}>
          ← Settings
        </Link>
      </div>
      <h1>Cash-out preferences</h1>
      <p style={{ color: "var(--muted)" }}>
        We remember each anchor&apos;s fees and limits when you save a preference and tell you if they
        change. Alerts are advisory: the live quote at confirmation is what applies.
      </p>
      <CashOutPreferences />
    </main>
  );
}
