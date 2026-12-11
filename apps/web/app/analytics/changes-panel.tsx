"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// Changes for next week (Dean, 2026-11-08): nothing reaches the planner until approved here; Undo is always one click.
export type PlannerChange = {
  id: string; kind: string; title: string; detail: string | null; status: "watching" | "proposed" | "approved" | "skipped" | "undone";
  weekKey: string; seenWeeks: number; skips: number; mutedUntil: string | null; weightsVersion: number | null; decidedAt: string | null;
  evidence: { account?: string; destination?: string; bucket?: string; posts?: number; lift?: number; rawLift?: number } | null;
  outcome?: { label: "helped" | "hurt" | "no clear difference" | "waiting"; posts: number; lift: number | null; bucket: string | null; checkedAt: string; undoSuggested: boolean } | null;
};

// The weekly grade of an approved change: how the boosted asset's posts since approval did against their accounts' normal.
function outcomeText(o: NonNullable<PlannerChange["outcome"]>) {
  if (o.label === "waiting") return "Waiting: no new post of this asset yet";
  const head = o.label === "helped" ? "Helped" : o.label === "hurt" ? "Hurt" : "No clear difference";
  return `${head}: ${o.lift}x normal over ${o.posts} post${o.posts === 1 ? "" : "s"} (${o.bucket})`;
}
export type ChangesList = { ok: boolean; error?: string; weightsVersion: number; activeBoosts: number; changes: PlannerChange[] };

const STATUS_LABEL: Record<PlannerChange["status"], string> = {
  proposed: "Needs your OK", approved: "Approved", watching: "Watching: needs a second week", skipped: "Skipped", undone: "Undone"
};

// A change shown on the page (one row).
function ChangeRow({ c, busy, done, onDecide }: { c: PlannerChange; busy: boolean; done: string | undefined; onDecide: (c: PlannerChange, decision: "approve" | "skip" | "undo") => void }) {
  return <li className={done ? "an-done" : c.status === "proposed" ? undefined : "an-weak"}>
    <div className="an-change">
      <strong>{c.title}</strong>
      {done
        ? <span className="an-chip ok" role="status">✓ {done}</span>
        : <span className={`an-chip ${c.status === "approved" ? "ok" : c.status === "proposed" ? "late" : ""}`}>{STATUS_LABEL[c.status]}{c.weightsVersion && c.status === "approved" ? ` · v${c.weightsVersion}` : ""}</span>}
      {c.detail && <p className="muted">{c.detail}</p>}
      {c.status === "approved" && c.outcome && <p className={c.outcome.label === "hurt" ? "an-gap" : c.outcome.label === "helped" ? "an-good" : "muted"}>
        {outcomeText(c.outcome)}{c.outcome.undoSuggested ? ". Hurt two weeks running: Undo suggested." : ""} <span className="muted">(checked {c.outcome.checkedAt.slice(0, 10)})</span>
      </p>}
    </div>
    {!done && <div className="an-actions">
      {(c.status === "proposed" || c.status === "skipped") && <button type="button" className="status-chip" disabled={busy} onClick={() => onDecide(c, "approve")}>Approve</button>}
      {c.status === "proposed" && <button type="button" className="status-chip" disabled={busy} onClick={() => onDecide(c, "skip")}>Skip</button>}
      {c.status === "approved" && <button type="button" className="status-chip" disabled={busy} onClick={() => onDecide(c, "undo")}>Undo</button>}
    </div>}
  </li>;
}

const DONE_LABEL = { approve: "Approved", skip: "Skipped", undo: "Undone" } as const;
// How long a row shows its "✓ Approved" before it leaves the list.
const DONE_MS = 1500;
const POST_TIMEOUT_MS = 30000;

export function ChangesPanel({ brand, initial }: { brand: string; initial: ChangesList | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Rows just decided on this page: show "✓ Approved" (etc.) for a moment, then the row leaves the open list.
  const [done, setDone] = useState<Record<string, string>>({});
  const [gone, setGone] = useState<Record<string, true>>({});

  // Never wait forever (Dean, 2026-12-11: Approve all sat on "Approving…"): a request that takes over 30 s is reported, not waited on.
  async function post(action: string, extra: Record<string, string> = {}) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), POST_TIMEOUT_MS);
    try {
      const r = await fetch("/api/analytics/changes", { method: "POST", signal: ac.signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ brand, action, ...extra }) });
      const data = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
      // 409 = someone (another tab, an earlier click) already made this decision: the page was just out of date.
      return { ...data, alreadyDone: r.status === 409 };
    } catch (error) {
      return { ok: false, error: ac.signal.aborted ? "No answer after 30 seconds; refresh the page to see what was saved" : `Network error: ${error instanceof Error ? error.message : "request failed"}` };
    } finally {
      clearTimeout(timer);
    }
  }
  function finish(ids: string[]) {
    setTimeout(() => {
      setGone((g) => ({ ...g, ...Object.fromEntries(ids.map((id) => [id, true as const])) }));
      router.refresh();
    }, DONE_MS);
  }
  async function refresh() {
    setBusy("changes-refresh");
    setNote(null);
    try {
      const data = await post("changes-refresh");
      setNote(data.ok ? `Checked: ${data.candidates} candidate${data.candidates === 1 ? "" : "s"}, ${data.watching} new to watch, ${data.proposed} now need your OK.` : data.error || "That didn't work");
      router.refresh();
    } finally {
      setBusy(null);
    }
  }
  async function decide(c: PlannerChange, decision: "approve" | "skip" | "undo") {
    setBusy(c.id);
    setNote(null);
    try {
      const data = await post("change-decide", { id: c.id, decision });
      if (!data.ok && !data.alreadyDone) { setNote(data.error || "That didn't work"); return; }
      setDone((d) => ({ ...d, [c.id]: data.alreadyDone ? "Already done" : DONE_LABEL[decision] }));
      finish([c.id]);
    } finally {
      setBusy(null);
    }
  }
  // One at a time: every approval writes a new planner-weights version, so they must not race each other.
  async function approveAll(list: PlannerChange[]) {
    setBusy("approve-all");
    setNote(null);
    const ok: string[] = [];
    const failed: string[] = [];
    try {
      for (const c of list) {
        const data = await post("change-decide", { id: c.id, decision: "approve" });
        if (data.ok || data.alreadyDone) { ok.push(c.id); setDone((d) => ({ ...d, [c.id]: data.ok ? "Approved" : "Already approved" })); }
        else failed.push(`${c.title}: ${data.error || "failed"}`);
      }
      setNote(failed.length
        ? `Approved ${ok.length} of ${list.length}. Not approved: ${failed.join("; ")}`
        : `✓ All ${ok.length} approved. They now count in next week's plan.`);
      finish(ok);
    } finally {
      setBusy(null);
    }
  }

  if (!initial || !initial.ok) return <section className="card an-section" aria-labelledby="an-changes">
    <h2 id="an-changes">Changes for next week</h2>
    <p className="muted">Not set up yet{initial?.error ? ` (${initial.error})` : ""}. After the next deploy the change log table is created, and proposals appear here.</p>
  </section>;
  // A row decided here stays in the open list (showing its ✓) until it leaves; after that it shows in its new section.
  const here = (c: PlannerChange) => !!done[c.id] && !gone[c.id];
  const open = initial.changes.filter((c) => here(c) || (c.status === "proposed" && !gone[c.id]));
  const pending = open.filter((c) => !done[c.id]);
  const approved = initial.changes.filter((c) => c.status === "approved" && !here(c));
  const rest = initial.changes.filter((c) => c.status !== "proposed" && c.status !== "approved" && !here(c));
  const row = (c: PlannerChange) => <ChangeRow key={c.id} c={c} busy={!!busy} done={done[c.id]} onDecide={decide} />;
  return <section className="card an-section" aria-labelledby="an-changes">
    <div className="an-head-row">
      <h2 id="an-changes">Changes for next week</h2>
      <div className="an-actions">
        {pending.length > 1 && <button type="button" className="status-chip an-primary" disabled={!!busy} onClick={() => approveAll(pending)}>{busy === "approve-all" ? "Approving…" : `Approve all (${pending.length})`}</button>}
        <button type="button" className="status-chip" disabled={!!busy} onClick={refresh}>{busy === "changes-refresh" ? "Checking…" : "Check now"}</button>
      </div>
    </div>
    <p className="muted">Planner weights v{initial.weightsVersion} · {initial.activeBoosts} boost{initial.activeBoosts === 1 ? "" : "s"} active. Approving a boost gives that post a few extra points when the planner picks next week's posts, so it comes back more often once its cooldown ends. Cooldowns, date windows, approvals and format rules never change. Checked automatically every Sunday night; approved boosts are graded then too, and every approval can be undone below.</p>
    {note && <p className="an-note" role="status">{note}</p>}
    {open.length === 0 && <p className="muted">Nothing needs your OK right now.</p>}
    {open.length > 0 && <ul className="an-list">{open.map(row)}</ul>}
    {approved.length > 0 && <details className="an-why an-sub">
      <summary>Approved ({approved.length}): Undo is here</summary>
      <ul className="an-list">{approved.map(row)}</ul>
    </details>}
    {rest.length > 0 && <details className="an-why an-sub">
      <summary>Watching and skipped ({rest.length})</summary>
      <ul className="an-list">{rest.map(row)}</ul>
    </details>}
  </section>;
}
