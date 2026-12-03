"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { radioSyncSummary } from "@/lib/ar-access";

// Owner-only "Sync now": the Radio song covers also follow the Radio by themselves every 6 hours.
export function RadioSync({ brand, scannerUrl }: { brand: string; scannerUrl: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");

  async function sync() {
    setBusy(true);
    setError("");
    setResult("");
    try {
      const response = await fetch("/api/ar/radio-sync", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ brand }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.error || "That did not work");
      setResult(radioSyncSummary(data));
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work");
    } finally {
      setBusy(false);
    }
  }

  return <section className="card ar-qr">
    <div>
      <div className="ar-muted ar-small">Stashbox Radio songs</div>
      <b>Every Radio song cover scans, straight from the Radio song list</b>
      <div className="ar-muted ar-small">New songs and new artwork are picked up every 6 hours. Scanner: <a href={scannerUrl} target="_blank" rel="noreferrer">{scannerUrl}</a></div>
      {result && <div className="ar-small">{result}</div>}
      {error && <span className="ar-error">{error}</span>}
    </div>
    <button type="button" className="ar-btn primary" disabled={busy} onClick={sync}>{busy ? "Syncing…" : "Sync now"}</button>
  </section>;
}
