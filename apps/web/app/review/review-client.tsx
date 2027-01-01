"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { PublishingFormat, ReviewAccount, ReviewList, ReviewPost, TiktokCreator } from "@/lib/planner-review";
import { AssetThumb as Thumb } from "@/components/asset-thumb";
import { TiktokCard, describeTiktok } from "./tiktok-card";
import { NetworkLogo } from "@/components/network-logo";
import { WhyThisPost } from "@/components/why-this-post";
import { TICK_MS, countdown } from "@/lib/post-eta";
import { PlanProgress, totals as planTotals } from "./plan-progress";
import { TIKTOK_PER_POST_BRANDS } from "@/lib/tiktok-brand-flow";

// While a week is being planned the page re-reads the list this often; a finished plan shows its summary this long.
const PLAN_POLL_MS = 5000;
const PLAN_SUMMARY_MS = 6 * 3600000;

const NETWORK: Record<string, string> = {
  instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok", threads: "Threads", bluesky: "Bluesky", youtube: "YouTube",
  pinterest: "Pinterest", mastodon: "Mastodon", snapchat: "Snapchat", substack: "Substack", linkedin: "LinkedIn", x: "X", gmb: "Google Business"
};
const STATUS: Record<PublishingFormat["status"], string> = {
  live: "Manually approved, set to auto-publish", planning: "planned only", review: "awaiting app review", integration: "awaiting integration"
};
// TikTok leads the posts-per-day list (Dean, 2026-12-30), then YouTube and Google Business; Bluesky and then Snapchat come last; every other network keeps the API order (the sort is stable).
const FIRST = ["tiktok", "youtube", "gmb"];
// Bluesky (Dean, 2026-10-29), then Snapchat at the very bottom while Snap has not approved the app (Dean, 2026-12-30).
const LAST = ["bluesky", "snapchat"];
// Networks not offered on Review for now (none; X was hidden until its publisher was built, 2026-11-06).
const HIDDEN_NETWORKS: string[] = [];
const rank = (destination: string) => {
  const i = FIRST.indexOf(destination);
  if (i >= 0) return i;
  return FIRST.length + 1 + LAST.indexOf(destination);
};
// The time box works in the brand's own time zone: "2026-10-28T09:00" in, a UTC instant out, and back.
function localInput(iso: string, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
function instantOf(local: string, tz: string) {
  const [d, t] = local.split("T");
  const [y, mo, da] = d.split("-").map(Number);
  const [h, mi] = t.split(":").map(Number);
  const guess = Date.UTC(y, mo - 1, da, h, mi);
  // The zone's offset at that moment, found by reading the guess back in the zone.
  const back = localInput(new Date(guess).toISOString(), tz).split("T");
  const [by, bmo, bda] = back[0].split("-").map(Number);
  const [bh, bmi] = back[1].split(":").map(Number);
  return new Date(guess - (Date.UTC(by, bmo - 1, bda, bh, bmi) - guess)).toISOString();
}
// A planner month is 4 weeks (plan-month / approve-month).
const WEEKS_PER_MONTH = 4;
// One posts-per-day setting per format of each connected account; a network with no connected
// account still shows its formats, disabled. Formats come from the API, so new ones appear on their own.
type Slot = { key: string; format: PublishingFormat; account: ReviewAccount | null };

function addDays(ymd: string, days: number) {
  const d = new Date(ymd + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function act(body: Record<string, unknown>) {
  const response = await fetch("/api/planner/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({})) as { ok?: boolean; error?: string } & Partial<ReviewList>;
  if (!response.ok || !data.ok) throw Error(data.error || `HTTP ${response.status}`);
  return data;
}

// The planner stores hashtags with their "#"; edited ones are stored without. Show exactly one.
const tag = (h: string) => "#" + h.replace(/^#+/, "");
// Networks that publish a title with the post; YouTube and Pinterest cap it at 100 characters.
const TITLE_NETWORKS = ["youtube", "pinterest"];
const TITLE_MAX = 100;

// What a review action may add to its answer: the Google Business note, and TikTok posts a week approval left waiting.
type ActionResult = { gmb?: { message?: string }; tiktokWaiting?: number };

export function ReviewClient({ initial }: { initial: ReviewList }) {
  const [list, setList] = useState(initial);
  // Ticks every 30 s so the countdowns on the cards stay current.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNowMs(Date.now()), 30000); return () => clearInterval(t); }, []);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [titleDraft, setTitleDraft] = useState("");
  const [whenDraft, setWhenDraft] = useState("");
  const [swapping, setSwapping] = useState<string | null>(null);
  // A single TikTok post's settings open only on request; the week's TikTok box handles the rest.
  const [tiktokOpen, setTiktokOpen] = useState<string | null>(null);
  const tz = list.timeZone;
  const brand = list.brand;
  // Outside client brands approve TikTok posts one by one; the week-wide TikTok box is hidden for them.
  const perPostTiktok = TIKTOK_PER_POST_BRANDS.includes(brand);
  // A finished plan summary ("Ready to review: 89 posts") can be closed; remembered per run in this browser.
  const [dismissedRuns, setDismissedRuns] = useState<string[]>([]);
  useEffect(() => { try { setDismissedRuns(JSON.parse(localStorage.getItem("review-plan-dismissed") || "[]")); } catch { /* private window: nothing remembered */ } }, []);
  function dismissRun(runId: string) {
    setDismissedRuns((now) => {
      const next = [...now, runId].slice(-50);
      try { localStorage.setItem("review-plan-dismissed", JSON.stringify(next)); } catch { /* private window: closes for this visit only */ }
      return next;
    });
  }

  const fmtDay = (iso: string) => new Date(iso).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: tz });
  const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz });
  const ymdOf = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: tz });
  const today = ymdOf(new Date().toISOString());
  const reviewable = (p: ReviewPost) => ["planned", "approved", "skipped", "paused", "removed"].includes(p.status);

  const weeks = useMemo(() => Array.from({ length: list.weeks }, (_, i) => {
    const start = addDays(list.weekStart, 7 * i);
    const end = addDays(start, 6);
    const posts = list.posts.filter((p) => { const d = ymdOf(p.scheduledFor); return d >= start && d <= end; });
    const days = new Map<string, ReviewPost[]>();
    for (const p of posts) days.set(ymdOf(p.scheduledFor), [...(days.get(ymdOf(p.scheduledFor)) || []), p]);
    return { start, end, posts, days: [...days.entries()] };
  }), [list]);

  // list.accounts has one row per account and cadence rule; one entry per connected account here.
  // The same login can sit on two account rows (a seed row plus the connected one); show it once, keeping the row that has an active rule.
  const connectedAccounts = useMemo(() => {
    const byLogin = new Map<string, (typeof list.accounts)[number]>();
    for (const a of [...list.accounts.filter((x) => x.externalAccountId)].sort((x, y) => Number(Boolean(y.active)) - Number(Boolean(x.active)))) {
      const key = `${a.destination}:${a.externalAccountId}`;
      if (!byLogin.has(key)) byLogin.set(key, a);
    }
    return [...new Map([...byLogin.values()].map((a) => [a.socialAccountId, a])).values()];
  }, [list.accounts]);
  const slots = useMemo(() => [...(list.formats ?? [])].filter((f) => !HIDDEN_NETWORKS.includes(f.destination)).sort((a, b) => rank(a.destination) - rank(b.destination)).flatMap((format): Slot[] => {
    const accounts = format.status === "integration" && !format.savesCadence ? [] : connectedAccounts.filter((a) => a.destination === format.destination);
    if (!accounts.length) return [{ key: `${format.destination}:${format.placement}`, format, account: null }];
    return accounts.map((account) => ({ key: `${account.socialAccountId}:${format.placement}`, format, account }));
  }), [list.formats, connectedAccounts]);
  const savedWeekly = (s: Slot) => {
    const rule = s.account && list.accounts.find((a) => a.socialAccountId === s.account!.socialAccountId && a.placement === s.format.placement && a.active);
    return rule?.postsPerWeek || 0;
  };
  const maxWeek = list.maxPostsPerWeek || 98;
  // Planned formats, plus GMB, whose number is stored even though the planner does not build GMB posts yet.
  const canEdit = (f: { status: string; savesCadence?: boolean }) => f.status !== "integration" || f.savesCadence === true;
  // Weeks fold so one can be read on its own; the current week starts open.
  const [open, setOpen] = useState(() => new Set([list.weekStart]));
  // Weeks whose published posts are shown; published posts are hidden by default so the posts still to act on lead.
  const [showPublished, setShowPublished] = useState<Set<string>>(() => new Set());
  const toggle = (start: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(start)) next.delete(start); else next.add(start);
    return next;
  });
  // Weekly numbers underneath; a box shows per day unless its number isn't a whole number of days.
  const [weekly, setWeekly] = useState<Record<string, number>>(() => Object.fromEntries(slots.map((s) => [s.key, savedWeekly(s)])));
  const [perWeek, setPerWeek] = useState<Record<string, boolean>>(() => Object.fromEntries(slots.map((s) => [s.key, s.format.defaultUnit === "week" || savedWeekly(s) % 7 !== 0])));
  const weeklyOf = (s: Slot) => weekly[s.key] ?? savedWeekly(s);
  // Carousel formats also take a min and max number of images, per brand and format.
  const slideKey = (s: Slot) => `${s.format.destination}:${s.format.placement}`;
  const savedSlides = (s: Slot) => list.slideRanges?.[slideKey(s)] ?? s.format.slides ?? { min: 2, max: 2 };
  const [slides, setSlides] = useState<Record<string, { min: number; max: number }>>({});
  const slidesOf = (s: Slot) => slides[slideKey(s)] ?? savedSlides(s);
  const slidesChanged = (s: Slot) => Boolean(s.account && s.format.slides) && (slidesOf(s).min !== savedSlides(s).min || slidesOf(s).max !== savedSlides(s).max);
  const networkGroups = useMemo(() => {
    const groups = new Map<string, Slot[]>();
    for (const s of slots) {
      const key = s.account ? s.account.socialAccountId : s.format.destination;
      groups.set(key, [...(groups.get(key) || []), s]);
    }
    return [...groups.values()];
  }, [slots]);
  const groupWeekly = (group: Slot[]) => group.reduce((n, s) => n + (s.account ? weeklyOf(s) : 0), 0);
  const brandWeekly = networkGroups.reduce((n, g) => n + groupWeekly(g), 0);
  const overCap = networkGroups.filter((g) => groupWeekly(g) > maxWeek);
  const totals = (week: number) => `${week}/wk · ${week * WEEKS_PER_MONTH}/mo`;
  // Brand totals as big dashboard pills; shown under the Posts per day title and again above Save (the section is very tall).
  const brandPills = <div className={`review-pills${overCap.length ? " over" : ""}`} aria-label="Brand total posts">
    {([["Posts / day", Math.round((brandWeekly / 7) * 10) / 10], ["Posts / week", brandWeekly], ["Posts / month", brandWeekly * WEEKS_PER_MONTH]] as const).map(([label, n]) =>
      <div key={label} className="review-pill"><b>{n}</b><span>{label}</span></div>)}
  </div>;
  // TikTok's card needs the account's current settings from TikTok, fetched once per page load.
  const tiktokConnected = connectedAccounts.some((a) => a.destination === "tiktok");
  const hasTiktok = tiktokConnected || list.posts.some((p) => p.destination === "tiktok" && reviewable(p));
  // The brand's set-once TikTok settings; every TikTok post is approved with them.
  const tiktokDefaults = list.tiktokDefaults || null;
  const [editTiktokDefaults, setEditTiktokDefaults] = useState(false);
  // The box folds to one line (Dean, 2027-01-01): folded from the start once settings are saved, and a box
  // minimized before that stays folded in this browser.
  const [tiktokFolded, setTiktokFolded] = useState(Boolean(list.tiktokDefaults));
  const foldKey = `review-tiktok-folded:${brand}`;
  useEffect(() => { try { if (localStorage.getItem(foldKey)) setTiktokFolded(true); } catch { /* private window: nothing remembered */ } }, [foldKey]);
  function foldTiktok(fold: boolean) {
    setTiktokFolded(fold);
    if (fold) setEditTiktokDefaults(false);
    try { if (fold) localStorage.setItem(foldKey, "1"); else localStorage.removeItem(foldKey); } catch { /* private window: lasts for this visit only */ }
  }
  const tiktokBox = useRef<HTMLElement>(null);
  // Approve week with only TikTok posts left and no saved settings: bring up the box that lets it cover them.
  function askForTiktokSettings() {
    foldTiktok(false);
    setNotice("The posts left to review are TikTok posts. Save the TikTok settings once, then press Approve week again.");
    tiktokBox.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  const [creator, setCreator] = useState<TiktokCreator | null>(null);
  const [creatorError, setCreatorError] = useState<string | null>(null);
  useEffect(() => {
    if (!hasTiktok || creator || creatorError) return;
    fetch(`/api/tiktok/creator?brand=${brand}`).then(async (r) => {
      const data = await r.json().catch(() => ({})) as TiktokCreator & { ok?: boolean; error?: string };
      if (r.ok && data.ok) setCreator(data); else setCreatorError(data.error || `HTTP ${r.status}`);
    }).catch(() => setCreatorError("Elettro OS could not reach TikTok"));
  }, [hasTiktok, brand, creator, creatorError]);

  // Planning runs in the background (one run per network): poll while any week is still being planned, and say so
  // when a week finishes, so nobody has to guess when to refresh.
  const runningWeeks = Object.entries(list.planStatus || {}).filter(([, s]) => s.running).map(([w]) => w);
  const anyRunning = runningWeeks.length > 0;
  const wasRunning = useRef(new Set(runningWeeks));
  useEffect(() => {
    if (!anyRunning) return;
    const t = setInterval(async () => {
      const fresh = await act({ brand, action: "list", weekStart: list.weekStart, weeks: list.weeks }).catch(() => null);
      if (fresh) setList(fresh as ReviewList);
    }, PLAN_POLL_MS);
    return () => clearInterval(t);
  }, [anyRunning, brand, list.weekStart, list.weeks]);
  useEffect(() => {
    const now = new Set(runningWeeks);
    const finished = [...wasRunning.current].filter((w) => !now.has(w) && list.planStatus?.[w]);
    wasRunning.current = now;
    if (!finished.length) return;
    setNotice(finished.map((w) => {
      const t = planTotals(list.planStatus![w]);
      return `Week of ${w} is ready to review: ${t.posts} posts, ${t.ai} with AI captions${t.failed ? `; ${t.failed} network${t.failed === 1 ? "" : "s"} failed (replan to retry)` : ""}.`;
    }).join(" "));
  }, [list.planStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  async function run(label: string, body: Record<string, unknown>, done?: string | ((result: ActionResult) => string)) {
    setBusy(label);
    setNotice(null);
    try {
      const result = await act({ brand, ...body });
      const fresh = await act({ brand, action: "list", weekStart: list.weekStart, weeks: list.weeks });
      setList(fresh as ReviewList);
      if (done) setNotice(typeof done === "function" ? done(result as ActionResult) : done);
      return result;
    } catch (error) {
      setNotice(`Not saved: ${error instanceof Error ? error.message : "unknown error"}`);
    } finally {
      setBusy(null);
    }
  }

  // Saves only the boxes that changed, lowering ones first so a network never passes 14 a day mid-save.
  async function saveCadence() {
    const slidesToSave = [...new Map(slots.filter(slidesChanged).map((s) => [slideKey(s), s])).values()];
    const changed = slots.filter((s) => s.account && canEdit(s.format) && weeklyOf(s) !== savedWeekly(s))
      .sort((a, b) => (weeklyOf(a) - savedWeekly(a)) - (weeklyOf(b) - savedWeekly(b)));
    if (!changed.length && !slidesToSave.length) { setNotice("Nothing changed."); return; }
    setBusy("cadence");
    setNotice(null);
    const done: string[] = [];
    try {
      for (const s of changed) {
        await act({ brand, action: "cadence", destination: s.format.destination, placement: s.format.placement,
          socialAccountId: s.account!.socialAccountId, postsPerWeek: weeklyOf(s) });
        done.push(`${NETWORK[s.format.destination] || s.format.destination} ${s.format.label} ${perWeek[s.key] ? `${weeklyOf(s)}/wk` : `${weeklyOf(s) / 7}/day`}`);
      }
      for (const s of slidesToSave) {
        await act({ brand, action: "slides", destination: s.format.destination, placement: s.format.placement, min: slidesOf(s).min, max: slidesOf(s).max });
        done.push(`${NETWORK[s.format.destination] || s.format.destination} ${s.format.label} ${slidesOf(s).min}-${slidesOf(s).max} images`);
      }
      setNotice(`Saved: ${done.join(", ")}. Plan a week to use it.`);
    } catch (error) {
      setNotice(`${done.length ? `Saved ${done.join(", ")}; then not saved` : "Not saved"}: ${error instanceof Error ? error.message : "unknown error"}`);
    } finally {
      const fresh = await act({ brand, action: "list", weekStart: list.weekStart, weeks: list.weeks }).catch(() => null);
      if (fresh) setList(fresh as ReviewList);
      setBusy(null);
    }
  }

  // One format's posts-per-day row (and, for carousels, its images-per-carousel min/max).
  const renderRow = (s: Slot) => {
              const editable = Boolean(s.account) && canEdit(s.format);
              const cap = s.format.maxPostsPerWeek || maxWeek;
              const wk = Boolean(perWeek[s.key]);
              const value = weeklyOf(s);
              return <label key={s.key} className="review-cadence" title={s.format.note || ""}>
                {s.format.label} <span className={`review-format ${s.format.status}`}>{STATUS[s.format.status]}</span>
                <input type="number" min={0} max={wk ? cap : cap / 7}
                  value={wk ? value : Math.round((value / 7) * 10) / 10} disabled={!editable}
                  onChange={(e) => {
                    const n = Math.max(0, Math.floor(Number(e.target.value) || 0));
                    setWeekly({ ...weekly, [s.key]: Math.min(cap, wk ? n : n * 7) });
                  }} />
                <button type="button" className="status-chip review-unit" disabled={!editable}
                  title={wk ? "Switch to posts per day" : "Switch to posts per week"}
                  onClick={() => setPerWeek({ ...perWeek, [s.key]: !wk })}>{wk ? "/wk" : "/day"}</button>
                {editable && <span className="muted">{totals(value)}</span>}
                {s.format.bestPerDay && <span className="muted review-best" title={s.format.bestPerDay.why}>best practice: {s.format.bestPerDay.text} a day</span>}
                {s.format.slides && <span className="review-slides">
                  images per {s.format.slidesNoun || "carousel"}
                  <input type="number" aria-label={`${s.format.label} minimum images`} min={s.format.slides.min} max={slidesOf(s).max} value={slidesOf(s).min} disabled={!editable}
                    onChange={(e) => {
                      const lim = s.format.slides!;
                      const n = Math.min(lim.max, Math.max(lim.min, Math.floor(Number(e.target.value) || lim.min)));
                      setSlides({ ...slides, [slideKey(s)]: { min: n, max: Math.max(n, slidesOf(s).max) } });
                    }} />
                  to
                  <input type="number" aria-label={`${s.format.label} maximum images`} min={slidesOf(s).min} max={s.format.slides.max} value={slidesOf(s).max} disabled={!editable}
                    onChange={(e) => {
                      const lim = s.format.slides!;
                      const n = Math.min(lim.max, Math.max(lim.min, Math.floor(Number(e.target.value) || lim.max)));
                      setSlides({ ...slides, [slideKey(s)]: { min: Math.min(n, slidesOf(s).min), max: n } });
                    }} />
                  <span className="muted">{NETWORK[s.format.destination]} allows {s.format.slides.min}-{s.format.slides.max} · best {s.format.slides.recommended[0]}-{s.format.slides.recommended[1]}</span>
                </span>}
              </label>;
  };


  return <div className="review">
    <section className="card review-settings">
      <div>
        <h2 className="review-settings-title">Posts per day</h2>
        {brandPills}
        {networkGroups.map((group) => {
          const first = group[0];
          const week = groupWeekly(group);
          // Carousels use several images each: sum the images a day they need (fewest to most).
          const car = group.filter((s) => s.account && s.format.slides);
          const carPerDay = car.reduce((n, s) => n + weeklyOf(s) / 7, 0);
          const imgMin = car.reduce((n, s) => n + (weeklyOf(s) / 7) * slidesOf(s).min, 0);
          const imgMax = car.reduce((n, s) => n + (weeklyOf(s) / 7) * slidesOf(s).max, 0);
          const r1 = (n: number) => Math.round(n * 10) / 10;
          return <div key={first.key} className="review-network">
            <div className="review-network-head">
              <h3><NetworkLogo network={first.format.destination} /> {NETWORK[first.format.destination] || first.format.destination}</h3>
              {first.account ? <span className="review-network-account">{first.account.accountName}</span> : <span className="muted">{first.format.status === "integration" ? first.format.note : "not connected"}</span>}
            </div>
            {group.map(renderRow)}
            {first.account && <div className={week > maxWeek ? "review-warn" : "muted"}>
              Total: {r1(week / 7)} posts/day · {totals(week)}{week > maxWeek ? ` · over ${maxWeek / 7} a day` : ""}
              {car.length > 0 && ` · assets: ${r1(carPerDay)} carousels/day use ${r1(imgMin)}-${r1(imgMax)} images/day`}
            </div>}
          </div>;
        })}
        <div className="review-network">
          <div className="review-total-label">Brand total</div>
          {brandPills}
          {overCap.length > 0 && <p className="review-warn" style={{ margin: 0 }}>A network takes at most {maxWeek / 7} posts a day across its formats.</p>}
          <button className="status-chip" disabled={!!busy || overCap.length > 0} onClick={saveCadence}>Save</button>
        </div>
      </div>
      <p className="muted" style={{ margin: 0 }}>
        Planning picks clips from the approved content pool and writes captions; it takes a minute or two, then refresh.
        Replanning a week replaces only its posts that are not approved yet.
      </p>
    </section>

    {notice && <p className="card review-notice">{notice}</p>}

    {tiktokConnected && !perPostTiktok && <section className="card tiktok-week" ref={tiktokBox}>
      <div className="tiktok-fold-head">
        <div className="eyebrow">TikTok settings for every post</div>
        {tiktokFolded && <span className="muted">{tiktokDefaults ? "Saved" : "Not saved yet: TikTok posts wait for these"}</span>}
        <button type="button" className="status-chip" aria-expanded={!tiktokFolded} onClick={() => foldTiktok(!tiktokFolded)}>{tiktokFolded ? "Show" : "Minimize"}</button>
      </div>
      {tiktokFolded ? null : tiktokDefaults && !editTiktokDefaults ? <>
        <p style={{ margin: 0 }}>{describeTiktok(tiktokDefaults)}</p>
        <p className="muted" style={{ margin: 0 }}>Every TikTok post is approved with these settings, including when you press Approve week. One post can still have its own under its TikTok settings.</p>
        <div className="review-actions"><button className="status-chip" disabled={!!busy} onClick={() => setEditTiktokDefaults(true)}>Change</button></div>
      </> : <>
        <p className="muted" style={{ margin: 0 }}>Choose these once. They then go on every TikTok post for this brand, and Approve week covers TikTok too.</p>
        <TiktokCard key={tiktokDefaults?.savedAt || "new"} post={{ tiktok: tiktokDefaults, status: "planned", asset: { durationMs: null } }} everyPost prefill
          creator={creator} creatorError={creatorError} busy={!!busy} actionLabel="Save for every TikTok post"
          onApprove={async (settings) => {
            const saved = await run("tiktok-defaults", { action: "tiktok-defaults", ...settings, maxDurationSec: creator?.maxVideoPostDurationSec }, "TikTok settings saved for every post.");
            if (saved) foldTiktok(true);
          }} />
        {editTiktokDefaults && <div className="review-actions">
          <button className="status-chip" disabled={!!busy} onClick={() => setEditTiktokDefaults(false)}>Cancel</button>
          <button className="status-chip" disabled={!!busy} title="TikTok posts then wait for their settings again; posts already approved keep theirs."
            onClick={async () => { if (await run("tiktok-defaults", { action: "tiktok-defaults", clear: true }, "Saved TikTok settings removed.")) setEditTiktokDefaults(false); }}>Stop using saved settings</button>
        </div>}
      </>}
    </section>}

    {weeks.map((w) => {
      const planned = w.posts.filter((p) => p.status === "planned").length;
      const approved = w.posts.filter((p) => p.status === "approved").length;
      const skipped = w.posts.filter((p) => p.status === "skipped").length;
      const isOpen = open.has(w.start);
      const publishedCount = w.posts.filter((p) => p.status === "published").length;
      // Only weeks with posts still to act on get the toggle; a fully published week shows everything.
      const canHidePublished = publishedCount > 0 && publishedCount < w.posts.length;
      const hidePublished = canHidePublished && !showPublished.has(w.start);
      const weekApproved = (list.approvedWeeks || []).includes(w.start);
      const tiktokPlanned = w.posts.filter((p) => p.status === "planned" && p.destination === "tiktok");
      const tiktokToReview = tiktokPlanned.length;
      // Clips longer than TikTok allows this account can't be approved; they stay to review until swapped.
      const maxSec = creator?.maxVideoPostDurationSec || tiktokDefaults?.maxDurationSec || null;
      const tiktokTooLong = tiktokPlanned.filter((p) => maxSec && p.asset.durationMs && p.asset.durationMs / 1000 > maxSec);
      const tiktokApprovable = tiktokPlanned.filter((p) => !tiktokTooLong.includes(p));
      // The week under way plans only its remaining days; the planner skips slots already past.
      const underway = w.start <= today;
      const planStatus = list.planStatus?.[w.start];
      const showPlanStatus = planStatus && (planStatus.running || (nowMs - Date.parse(planStatus.startedAt) < PLAN_SUMMARY_MS && !dismissedRuns.includes(planStatus.runId)));
      return <section key={w.start} className={`review-week${isOpen ? " open" : ""}`}>
        <header onClick={(e) => { if (!(e.target as HTMLElement).closest(".review-actions")) toggle(w.start); }}>
          <button type="button" className="review-week-toggle" aria-expanded={isOpen}>
            <span className="review-chevron" aria-hidden="true">▸</span>
            <h2>Week of {new Date(w.start + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}</h2>
          </button>
          {weekApproved && <span className="review-status approved">Week approved</span>}
          <span className="muted">{w.posts.length ? `${approved} approved · ${planned} to review · ${skipped} skipped` : "Nothing planned yet"}</span>
          <div className="review-actions">
            {/* Shown whenever a post waits (Dean 2027-01-01). When only TikTok posts without saved settings are left, it opens the settings box instead. */}
            {planned > 0 && <button className="status-chip" disabled={!!busy}
              title={`Approves every network's posts this week; posts added to the week later are approved too. TikTok posts are approved ${perPostTiktok ? "one at a time, from each post's TikTok settings" : tiktokDefaults ? "with your saved TikTok settings" : "once you save the TikTok settings above"}.`}
              onClick={() => planned === tiktokToReview && !tiktokDefaults && !perPostTiktok && tiktokConnected ? askForTiktokSettings() : run("week", { action: "approve-range", from: w.start, to: w.end },
                (r) => `Week of ${w.start} approved: every post goes out at its time, including any added later.${r?.tiktokWaiting ? ` ${r.tiktokWaiting} TikTok post${r.tiktokWaiting === 1 ? "" : "s"} still to approve: ${perPostTiktok ? "one at a time from each post's TikTok settings" : tiktokDefaults ? "swap clips that are too long for TikTok" : "save the TikTok settings above first"}.` : ""}`)}>Approve week</button>}
            {w.end >= today && (weekApproved || w.posts.some((p) => ["planned", "approved", "skipped", "failed"].includes(p.status))) && <button className="status-chip" disabled={!!busy}
              title="Deletes this week's posts that haven't gone out yet and un-approves the week. Published and queued posts stay."
              onClick={() => { if (window.confirm(`Reset the week of ${w.start}? Its unsent posts are deleted and the week is un-approved. Published posts stay.`)) run("week", { action: "reset-week", from: w.start, to: w.end }, `Week of ${w.start} reset. Plan it again when ready.`); }}>Reset week</button>}
            {w.end >= today && <button className="status-chip" disabled={!!busy || !!planStatus?.running || !list.accounts.some((a) => a.active && a.postsPerWeek)}
              title={planStatus?.running ? "This week is being planned right now" : list.accounts.some((a) => a.active && a.postsPerWeek) ? "" : "Set posts per day first"}
              onClick={() => run("plan", { action: "plan", weekStart: w.start }, (r) => `Planning ${underway ? "the rest of " : ""}the week of ${w.start}.${r?.gmb?.message ? ` ${r.gmb.message}.` : ""} Progress shows under the week; it fills in by itself.`)}>
              {underway ? (w.posts.length ? "Replan rest of week" : "Plan rest of week") : (w.posts.length ? "Replan unapproved" : "Plan this week")}
            </button>}
          </div>
        </header>
        {showPlanStatus && <PlanProgress status={planStatus} names={NETWORK} onDismiss={() => dismissRun(planStatus.runId)} />}
        {isOpen && tiktokToReview > 0 && !perPostTiktok && <section className="card tiktok-week">
          <div className="eyebrow">TikTok this week · {tiktokToReview} post{tiktokToReview === 1 ? "" : "s"} to approve</div>
          <div className="tiktok-week-thumbs">
            {tiktokPlanned.map((p) => <span key={p.id} title={`${fmtDay(p.scheduledFor)} ${fmtTime(p.scheduledFor)} · ${p.asset.title || p.asset.filename}`}>
              <Thumb asset={p.asset} size={48} /></span>)}
          </div>
          {tiktokTooLong.length > 0 && <p className="review-warn">
            {tiktokTooLong.length} clip{tiktokTooLong.length === 1 ? " is" : "s are"} longer than the {maxSec}s TikTok allows this account. Swap {tiktokTooLong.length === 1 ? "it" : "them"} below; the rest can be approved now.</p>}
          {tiktokDefaults ? <div className="review-actions"><button className="status-chip" disabled={!!busy || !tiktokApprovable.length}
            onClick={() => run("tiktok-week", { action: "tiktok-approve", ids: tiktokApprovable.map((p) => p.id), useDefaults: true },
              `Approved ${tiktokApprovable.length} TikTok post${tiktokApprovable.length === 1 ? "" : "s"} for the week of ${w.start} with your saved settings.`)}>
            Approve {tiktokApprovable.length} TikTok post{tiktokApprovable.length === 1 ? "" : "s"} with your saved settings</button></div>
            : <p className="muted" style={{ margin: 0 }}>Save the TikTok settings for every post at the top of the page first, then approve these in one click.</p>}
        </section>}
        {isOpen && canHidePublished && <label className="review-published-toggle">
          <input type="checkbox" role="switch" checked={!hidePublished}
            onChange={() => setShowPublished((s) => { const n = new Set(s); if (n.has(w.start)) n.delete(w.start); else n.add(w.start); return n; })} />
          {hidePublished ? `Show ${publishedCount} published` : `Hide ${publishedCount} published`}
        </label>}
        {isOpen && w.days.map(([day, allPosts]) => ({ day, posts: hidePublished ? allPosts.filter((p) => p.status !== "published") : allPosts })).filter((d) => d.posts.length).map(({ day, posts }) => <div key={day} className="review-day">
          <h3>{fmtDay(posts[0].scheduledFor)}</h3>
          <div className="review-posts">
            {posts.map((p) => <article key={p.id} className={`review-post status-${p.status}`}>
              {p.songLink?.imageUrl ? <img src={p.songLink.imageUrl} alt={p.songLink.title} style={{ width: 96, height: 54, objectFit: "cover", borderRadius: 6 }} />
                : p.custom ? <div className="muted" style={{ width: 96, fontSize: 12 }}>{p.custom.kind === "poll" ? "Poll" : p.custom.kind === "link" ? "Link" : "Text"}</div> : <Thumb asset={p.asset} />}
              <div className="review-body">
                <div className="review-meta">
                  <b>{NETWORK[p.destination] || p.destination}</b> · {p.placement} · {fmtTime(p.scheduledFor)}
                  <span className={`review-status ${p.status}`}>{p.status === "planned" ? "to review" : p.status === "published" && p.destination === "tiktok" && p.tiktok?.sendTo === "draft" ? "sent to TikTok drafts" : p.status}</span>
                </div>
                {(p.status === "approved" || p.status === "planned") && (() => {
                  const at = new Date(p.scheduledFor).getTime();
                  const left = countdown(at, nowMs);
                  const by = fmtTime(new Date(at + TICK_MS).toISOString());
                  const text = p.status === "planned"
                    ? (left ? `Scheduled ${left}, once approved` : "Time has passed. Approve or reschedule")
                    : left ? `Goes live ${left} (scheduled ${fmtTime(p.scheduledFor)}, posts by ${by})`
                    : nowMs - at > TICK_MS ? "Past due. Posts on the next run" : `Due now. Posts by ${by}`;
                  return <p className="review-eta muted" style={{ fontSize: 12, margin: "2px 0" }} title="Posts go out on the first 15-minute run after the scheduled time">{text}</p>;
                })()}
                {p.title && <p className="review-title"><b>{p.title}</b></p>}
                {p.status === "failed" && <p className="review-warn"><b>Failed:</b> {p.failureReason || "No reason was recorded."}</p>}
                {p.captionStale && <p className="review-warn">Clip was swapped. Check the caption still fits.</p>}
                {p.copyStatus && p.copyStatus !== "ready" && <p className="review-warn">Caption needs work ({p.copyStatus}).</p>}
                {editing === p.id ? <div className="review-edit">
                  {TITLE_NETWORKS.includes(p.destination) && <div className="review-title-edit">
                    <textarea rows={2} aria-label="Title" placeholder="Title" maxLength={TITLE_MAX} value={titleDraft} onChange={(e) => setTitleDraft(e.target.value.replace(/[<>\n]/g, ""))} />
                    <span className={`review-count${titleDraft.length >= TITLE_MAX ? " full" : ""}`}>{titleDraft.length}/{TITLE_MAX}</span>
                  </div>}
                  <div className="review-when">
                    <label>Post at <input type="datetime-local" value={whenDraft} onChange={(e) => setWhenDraft(e.target.value)} /></label>
                    <button type="button" className="status-chip" onClick={() => setWhenDraft(localInput(new Date().toISOString(), tz))}>Now</button>
                    <span className="muted">{tz.replace("_", " ")}</span>
                  </div>
                  <textarea rows={6} maxLength={2200} aria-label="Caption" placeholder="Caption" value={draft} onChange={(e) => setDraft(e.target.value)} />
                  <div className="review-actions">
                    <button className="status-chip" disabled={!!busy || !draft.trim() || (TITLE_NETWORKS.includes(p.destination) && !titleDraft.trim())} onClick={async () => {
                      const [text, ...tags] = draft.split(/\n\s*(?=#)/);
                      const withTitle = TITLE_NETWORKS.includes(p.destination) ? { title: titleDraft.trim() } : {};
                      await run(p.id, { action: "edit", id: p.id, caption: text.trim(), hashtags: tags.join(" ").split(/\s+/).filter((t) => t.startsWith("#")), ...withTitle }, withTitle.title ? "Title and caption saved." : "Caption saved.");
                      if (whenDraft && whenDraft !== localInput(p.scheduledFor, tz)) {
                        await run(p.id, { action: "reschedule", id: p.id, scheduledFor: instantOf(whenDraft, tz) }, "Time saved. Approved posts go out on the next 15-minute run once the time has come.");
                      }
                      setEditing(null);
                    }}>Save text</button>
                    <button className="status-chip" onClick={() => setEditing(null)}>Cancel</button>
                  </div>
                </div> : <p className="review-caption">{p.caption || <span className="muted">No caption yet</span>}
                  {p.hashtags.length > 0 && <span className="review-tags"> {p.hashtags.map(tag).join(" ")}</span>}</p>}
                {p.custom?.kind === "poll" && <p className="review-caption"><b>{p.custom.question}</b> {(p.custom.options || []).join(" · ")} <span className="muted">({p.custom.duration})</span></p>}
                {p.custom?.kind === "link" && <p className="review-caption"><b>{p.custom.title}</b> <a href={p.custom.url} target="_blank" rel="noreferrer">{p.custom.url}</a></p>}
                {p.songLink && <p className="review-caption">Link card: <b>{p.songLink.title}</b> <a href={p.songLink.url} target="_blank" rel="noreferrer">{p.songLink.url}</a></p>}
                {!p.custom && <p className="muted review-file">{p.asset.title || p.asset.filename}{p.sector ? ` · ${p.sector}` : ""}</p>}
                <WhyThisPost why={p.why} />
                {reviewable(p) && p.destination === "tiktok" && p.status !== "skipped" && tiktokOpen === p.id && <TiktokCard post={p.tiktok ? p : { ...p, tiktok: tiktokDefaults }} prefill={!perPostTiktok} creator={creator} creatorError={creatorError} busy={!!busy} preview={{ brand, assetId: p.asset.id }}
                  onApprove={async (settings) => { await run(p.id, { action: "tiktok-approve", id: p.id, ...settings }, "Approved for TikTok with these settings."); setTiktokOpen(null); }} />}
                {reviewable(p) && <div className="review-actions">
                  {p.status !== "approved" && p.destination !== "tiktok" && <button className="status-chip" disabled={!!busy} onClick={() => run(p.id, { action: "set-status", ids: [p.id], status: "approved" })}>Approve</button>}
                  {p.destination === "tiktok" && p.status !== "skipped" && <button className="status-chip" disabled={!!busy}
                    onClick={() => setTiktokOpen(tiktokOpen === p.id ? null : p.id)}>{tiktokOpen === p.id ? "Close TikTok settings" : "TikTok settings"}</button>}
                  {p.status !== "skipped" && <button className="status-chip" disabled={!!busy} onClick={() => run(p.id, { action: "set-status", ids: [p.id], status: "skipped" })}>Skip</button>}
                  {p.status !== "planned" && <button className="status-chip" disabled={!!busy} onClick={() => run(p.id, { action: "set-status", ids: [p.id], status: "planned" })}>Undo</button>}
                  {editing !== p.id && <button className="status-chip" disabled={!!busy} onClick={() => {
                    setEditing(p.id);
                    setTitleDraft(p.title || "");
                    setWhenDraft(localInput(p.scheduledFor, tz));
                    setDraft([p.caption || "", p.hashtags.map(tag).join(" ")].filter(Boolean).join("\n\n"));
                  }}>Edit text</button>}
                  {p.candidates.length > 0 && <button className="status-chip" disabled={!!busy} onClick={() => setSwapping(swapping === p.id ? null : p.id)}>Swap clip</button>}
                </div>}
                {swapping === p.id && <div className="review-swap">
                  {p.candidates.map((c) => <button key={c.id} disabled={!!busy} title={`Use ${c.filename}`}
                    onClick={async () => { await run(p.id, { action: "swap", id: p.id, assetId: c.id }, "Clip swapped. Check the caption."); setSwapping(null); }}>
                    <Thumb asset={c} size={72} />
                  </button>)}
                </div>}
              </div>
            </article>)}
          </div>
        </div>)}
      </section>;
    })}
  </div>;
}
