"use client";

import { useState } from "react";
import type { SpotlightDraft, SpotlightList, ReviewAsset } from "@/lib/planner-review";
import { AssetThumb as Thumb } from "@/components/asset-thumb";

const NETWORK: Record<string, string> = {
  instagram: "Instagram", facebook: "Facebook", youtube: "YouTube", linkedin: "LinkedIn", threads: "Threads", x: "X",
  bluesky: "Bluesky", mastodon: "Mastodon", pinterest: "Pinterest", tiktok: "TikTok"
};
const PLACEMENT: Record<string, string> = { reel: "Reel", short: "Short", video: "Video", post: "Post", songlink: "Link post" };

async function call(body: Record<string, unknown>) {
  const response = await fetch("/api/planner/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return await response.json().catch(() => ({ ok: false, error: "No answer" })) as { ok: boolean; error?: string; [k: string]: unknown };
}
const when = (iso: string, tz: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
const day = (ymd: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${ymd}T12:00:00Z`));

export function SpotlightClient({ spotlight, initial, names }: { spotlight: string; initial: SpotlightList[]; names: Record<string, string> }) {
  const [lists, setLists] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [caption, setCaption] = useState("");
  const [tags, setTags] = useState("");

  async function refresh(brand: string) {
    const data = await call({ brand, action: "spotlight-list", key: spotlight }) as unknown as SpotlightList;
    if (data.ok) setLists((cur) => cur.map((l) => (l.brand === brand ? data : l)));
  }
  async function act(brand: string, action: string, extra: Record<string, unknown>, id: string) {
    setBusy(id); setNote(null);
    const r = await call({ brand, action, key: spotlight, ...extra });
    if (!r.ok) setNote(r.error || "That did not work");
    await refresh(brand);
    setBusy(null);
    return r;
  }
  const ready = (l: SpotlightList) => l.drafts.filter((d) => d.status === "draft" && d.connected);
  async function approve(l: SpotlightList, draftIds: string[], id: string) {
    const r = await act(l.brand, "spotlight-approve", { draftIds }, id);
    if (r.ok) setNote(`${names[l.brand] || l.brand}: ${r.posts} posts scheduled.`);
  }

  function renderDraft(d: SpotlightDraft, l: SpotlightList) {
    const id = `${l.brand}:${d.id}`;
    const isBusy = busy === id, isEditing = editing === id, locked = d.status === "approved";
    return <div key={d.id} className={`hol-card ${d.status}`} style={!d.connected && d.status !== "approved" ? { opacity: .5 } : undefined}>
      <div className="eyebrow">{NETWORK[d.destination] || d.destination} · {PLACEMENT[d.placement] || d.placement}</div>
      {d.status !== "draft" && <span className="hol-tag">{d.status === "approved" ? "Approved" : "Skipped"}</span>}
      {!d.connected && d.status !== "approved" && <span className="hol-tag">Not connected</span>}
      {isEditing ? <>
        <textarea value={caption} maxLength={d.captionMax} onChange={(e) => setCaption(e.target.value)} aria-label="Caption" />
        <div className="muted">{caption.length} / {d.captionMax}</div>
        <input value={tags} onChange={(e) => setTags(e.target.value)} aria-label="Hashtags" placeholder="Hashtags, separated by spaces" />
        <div className="hol-actions">
          <button className="cal-btn" disabled={isBusy || !caption.trim()} onClick={async () => { const r = await act(l.brand, "spotlight-edit", { draftId: d.id, caption, hashtags: tags.split(/[\s,]+/).filter(Boolean) }, id); if (r.ok) setEditing(null); }}>Save</button>
          <button className="cal-btn" onClick={() => setEditing(null)}>Cancel</button>
        </div>
      </> : <>
        <div style={{ whiteSpace: "pre-line" }}>{d.caption}</div>
        {d.hashtags.length > 0 && <div className="muted">{d.hashtags.map((h) => `#${h}`).join(" ")}</div>}
        {d.placement === "songlink" && <div className="muted">Link card: {l.link.title}</div>}
      </>}
      {locked && d.posts.length > 0 && <div className="muted">{d.posts.map((p) => `${p.accountName || NETWORK[p.destination]} ${when(p.scheduledFor, l.timeZone)} (${p.status})`).join(" · ")}</div>}
      {!locked && !isEditing && <div className="hol-actions">
        {d.status === "skipped"
          ? <button className="cal-btn" disabled={isBusy} onClick={() => void act(l.brand, "spotlight-skip", { draftId: d.id, skipped: false }, id)}>Bring back</button>
          : <>
            <button className="cal-btn" disabled={isBusy || !l.video || !d.connected} title={!l.video ? "Add the video to the library first" : !d.connected ? "Connect this network first" : undefined} onClick={() => void approve(l, [d.id], id)}>Approve</button>
            <button className="cal-btn" disabled={isBusy} onClick={() => { setCaption(d.caption); setTags(d.hashtags.join(" ")); setEditing(id); }}>Edit</button>
            <button className="cal-btn" disabled={isBusy} onClick={() => void act(l.brand, "spotlight-skip", { draftId: d.id }, id)}>Skip</button>
          </>}
      </div>}
    </div>;
  }

  return <>
    {note && <div className="hol-bar"><span role="status">{note}</span></div>}
    {lists.map((l) => {
      const pending = ready(l).length;
      return <section className="hol-brand" key={l.brand}>
        <h2>{names[l.brand] || l.brand}</h2>
        <div className="hol-bar" style={{ alignItems: "flex-start" }}>
          <div className="hol-media">{l.video ? <Thumb asset={l.video as ReviewAsset} size={140} /> : <div className="muted" style={{ maxWidth: 360 }}>The video is not in the library yet. Put it in the Elettro library as <strong>{l.videoHint}</strong> and approve it; it shows up here for every brand.</div>}</div>
          <label className="muted">Start date{" "}
            <input type="date" value={l.date} disabled={busy !== null} onChange={(e) => void act(l.brand, "spotlight-date", { date: e.target.value }, `${l.brand}:date`)} />
          </label>
          <button className="hol-big" disabled={busy !== null || pending === 0 || !l.video} onClick={() => void approve(l, ready(l).map((d) => d.id), `${l.brand}:all`)}>
            {busy === `${l.brand}:all` ? "Approving…" : `Approve all (${pending})`}
          </button>
        </div>
        {l.rounds.map((r) => {
          const drafts = l.drafts.filter((d) => d.round === r.round);
          if (!drafts.length) return null;
          return <div key={r.round} style={{ marginTop: 18 }}>
            <h3 style={{ margin: "0 0 4px" }}>{r.label}</h3>
            <div className="muted">{day(drafts[0].postDate)}</div>
            <div className="hol-grid">{drafts.map((d) => renderDraft(d, l))}</div>
          </div>;
        })}
      </section>;
    })}
  </>;
}
