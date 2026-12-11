"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  CATS, GROUPS, GROUP_ORDER, REC_KIND, catOf, docsOf, estimateBudget, groupOf, isEdited, mdToHtml, recSection, recTarget, sectionsOf, shortTitle, tipTokens, upsert, whenText,
  type FtCat, type FtGroup, type FtRecommendation, type FtSection, type FtState
} from "@/lib/fine-tuning";

// Fine Tuning (Dean, 2026-12-11): one brand's notes in four views. Big boxes is the view you land on (Dean: boxes large
// enough that nothing scrolls inside them, with room to work while editing). The choice of view is remembered per browser.
type View = "boxes" | "notebook" | "orbit" | "cards";
const VIEWS: Array<{ id: View; letter: string; name: string }> = [
  { id: "boxes", letter: "A", name: "Big boxes" },
  { id: "notebook", letter: "B", name: "Brand notebook" },
  { id: "orbit", letter: "C", name: "Personality orbit" },
  { id: "cards", letter: "D", name: "Section cards" }
];
const VIEW_KEY = "elettro-fine-tuning-view";

const cvar = (color: string) => ({ "--c": color } as CSSProperties);
const num = (n: number) => n.toLocaleString("en-US");

function Md({ src, className = "ft-md" }: { src: string; className?: string }) {
  // mdToHtml escapes the text before adding its own tags, so this never renders markup typed into a note.
  return <div className={className} dangerouslySetInnerHTML={{ __html: mdToHtml(src) }} />;
}

function Icon({ cat }: { cat: FtCat }) {
  const c = CATS[cat];
  return <span className="ft-ico" style={{ background: `color-mix(in srgb, ${c.color} 16%, transparent)`, color: c.color }} aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={c.icon} /></svg>
  </span>;
}

function Meter({ used, budget }: { used: number; budget: number }) {
  if (!budget) return <div className="ft-meter"><span>Writing budget</span><span>not measured for this brand yet</span></div>;
  const pct = Math.min(100, (used / budget) * 100);
  const hot = pct > 92;
  return <div className={`ft-meter${hot ? " ft-hot" : ""}`} title="How much of what the AI can read for one post these notes use, at their fullest.">
    <span>Writing budget</span>
    <div className="ft-bar" aria-hidden="true"><i style={{ width: `${pct}%` }} /></div>
    <span><b>{num(used)}</b> / {num(budget)} tokens{used > budget ? " · over the limit" : hot ? " · nearly full" : ""}</span>
  </div>;
}

function Chips({ state, s }: { state: FtState; s: FtSection }) {
  return <>
    {isEdited(state, s) && <span className="ft-chip" style={{ color: "var(--success)" }}>● edited</span>}
    <span className="ft-chip ft-when">{whenText(s)}</span>
  </>;
}

type Ctx = {
  state: FtState; sections: FtSection[]; busy: boolean; used: number;
  save: (next: FtSection) => Promise<boolean>;
  remove: (key: string) => Promise<boolean>;
  blank: (group: FtGroup) => FtSection | null;
};

// The topics / platforms that don't have a section yet (a new one must be one of these, or the AI would never load it).
function freeSlugs(ctx: Pick<Ctx, "state" | "sections">, group: FtGroup, keep?: string | null) {
  const taken = new Set(ctx.sections.filter((s) => groupOf(s) === group && s.slug !== keep).map((s) => s.slug));
  const all = group === "topic" ? ctx.state.sectors.map((s) => ({ slug: s.slug, label: s.label })) : ctx.state.platforms.map((p) => ({ slug: p.slug, label: p.name }));
  return all.filter((o) => !taken.has(o.slug));
}

/**
 * The one editor every view uses. `grow`: the text area sizes itself to the text plus spare room and never scrolls
 * (Big boxes). `preview`: shows how the text reads beside it (Section cards). Ctrl/Cmd+S saves, Esc cancels.
 */
function Editor({ ctx, section, isNew, grow = false, preview = false, onDone }: { ctx: Ctx; section: FtSection; isNew: boolean; grow?: boolean; preview?: boolean; onDone: (saved: boolean) => void }) {
  const [title, setTitle] = useState(section.title);
  const [body, setBody] = useState(section.body);
  const [slug, setSlug] = useState(section.slug);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const group = groupOf(section);
  const options = group === "core" ? [] : freeSlugs(ctx, group, section.slug);
  const draft: FtSection = { ...section, title: title.trim(), body, slug };
  // A platform tip is measured against its own small allowance; everything else against the main writing budget.
  const isTip = group === "platform";
  const total = isTip ? tipTokens(ctx.state, draft) : estimateBudget(ctx.state, upsert(ctx.sections, draft));
  const delta = isTip ? 0 : total - ctx.used;
  const budget = isTip ? ctx.state.budget.tip.budget : ctx.state.budget.budget;
  const over = !!budget && total > budget;
  const tooLong = body.length > ctx.state.limits.body;
  const ready = !!title.trim() && !!body.trim() && !tooLong && !over && (group === "core" || !!slug);

  useEffect(() => {
    const el = area.current;
    if (!el || !grow) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 140}px`;
  }, [body, grow]);
  useEffect(() => { area.current?.focus(); }, []);

  async function submit() {
    if (!ready || ctx.busy) return;
    if (await ctx.save(draft)) onDone(true);
  }
  return <div className="ft-editor" onKeyDown={(e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void submit(); }
    if (e.key === "Escape") { e.stopPropagation(); onDone(false); }
  }}>
    <div className={isNew && group !== "core" ? "ft-fields" : undefined}>
      <div>
        <label htmlFor={`ft-t-${section.key}`}>Section name</label>
        <input id={`ft-t-${section.key}`} type="text" className="ft-e-title" value={title} maxLength={ctx.state.limits.title} onChange={(e) => setTitle(e.target.value)} />
      </div>
      {isNew && group !== "core" && <div>
        <label htmlFor={`ft-s-${section.key}`}>{group === "topic" ? "Which topic" : "Which platform"}</label>
        <select id={`ft-s-${section.key}`} value={slug || ""} onChange={(e) => {
          const next = options.find((o) => o.slug === e.target.value);
          setSlug(next?.slug || null);
          if (next && (!title.trim() || options.some((o) => o.label === title))) setTitle(next.label);
        }}>
          {!options.some((o) => o.slug === slug) && <option value="">Choose…</option>}
          {options.map((o) => <option key={o.slug} value={o.slug}>{o.label}</option>)}
        </select>
      </div>}
    </div>
    {preview
      ? <div className="ft-split">
        <div><label htmlFor={`ft-b-${section.key}`}>Text</label><textarea id={`ft-b-${section.key}`} ref={area} className="ft-e-body" value={body} onChange={(e) => setBody(e.target.value)} /></div>
        <div><label>How it reads</label><Md src={body} className="ft-prev ft-md" /></div>
      </div>
      : <><label htmlFor={`ft-b-${section.key}`}>Text</label><textarea id={`ft-b-${section.key}`} ref={area} className="ft-e-body" value={body} onChange={(e) => setBody(e.target.value)} /></>}
    <div className="ft-row">
      <span className="ft-hint">
        {num(body.length)} characters{tooLong ? ` · over the ${num(ctx.state.limits.body)} limit` : ""}
        {budget ? <> · {isTip ? "this tip" : "budget"} {num(total)} / {num(budget)}{delta ? <> (<b style={{ color: delta > 0 ? "var(--warn)" : "var(--success)" }}>{delta > 0 ? "+" : ""}{num(delta)}</b>)</> : null}</> : null}
        {over ? <b className="ft-danger"> · too much for one post: trim about {num((total - budget) * 4)} characters</b> : " · Ctrl+S saves, Esc cancels"}
      </span>
      {!isNew && (confirmDelete
        ? <button type="button" className="ft-btn ft-ghost ft-small ft-del ft-danger" disabled={ctx.busy} onClick={async () => { if (await ctx.remove(section.key)) onDone(true); }}>Yes, remove it</button>
        : <button type="button" className="ft-link ft-del" onClick={() => setConfirmDelete(true)}>Remove section</button>)}
      <button type="button" className="ft-btn ft-ghost ft-small" onClick={() => onDone(false)}>Cancel</button>
      <button type="button" className="ft-btn ft-small" disabled={!ready || ctx.busy} onClick={() => void submit()}>{ctx.busy ? "Saving…" : "Save"}</button>
    </div>
  </div>;
}

function Modal({ ctx, section, isNew, heading, onClose }: { ctx: Ctx; section: FtSection; isNew: boolean; heading?: string; onClose: () => void }) {
  const cat = catOf(section);
  return <div className="ft-modal-bg ft-on" role="dialog" aria-modal="true" aria-label={heading || section.title || "New section"} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="ft-modal">
      <div className="ft-mh"><Icon cat={cat} /><div>
        <div className="ft-kicker" style={{ color: CATS[cat].color }}>{CATS[cat].label} · {GROUPS[groupOf(section)].when}</div>
        <h3>{heading || section.title || "New section"}</h3>
      </div></div>
      <Editor ctx={ctx} section={section} isNew={isNew} preview onDone={onClose} />
    </div>
  </div>;
}

// ---------- A: Big boxes ----------
function BoxesView({ ctx }: { ctx: Ctx }) {
  const [editing, setEditing] = useState<FtSection | null>(null);
  const open = (s: FtSection) => { setEditing(s); requestAnimationFrame(() => document.getElementById(`ft-box-${s.key}`)?.scrollIntoView({ block: "start", behavior: "smooth" })); };
  return <>
    {GROUP_ORDER.map((g) => {
      const list = ctx.sections.filter((s) => groupOf(s) === g);
      const adding = editing && !ctx.sections.some((s) => s.key === editing.key) && groupOf(editing) === g ? editing : null;
      const canAdd = g === "core" || freeSlugs(ctx, g).length > 0;
      if (!list.length && !canAdd) return null;
      return <section className="ft-d-group" id={`ft-g-${g}`} key={g}>
        <h2>{GROUPS[g].label}</h2><p>{GROUPS[g].blurb}</p>
        <div className="ft-d-grid">
          {[...list, ...(adding ? [adding] : [])].map((s) => {
            const cat = catOf(s);
            const c = CATS[cat];
            if (editing?.key === s.key) return <div className="ft-d-box ft-editing" id={`ft-box-${s.key}`} key={s.key} style={cvar(c.color)}>
              <div className="ft-dh"><Icon cat={cat} /><div><div className="ft-k">{c.label}</div></div><div className="ft-r"><span className="ft-chip ft-when">{GROUPS[g].when}</span></div></div>
              <Editor ctx={ctx} section={s} isNew={s === adding} grow onDone={() => setEditing(null)} />
            </div>;
            return <div className="ft-d-box" id={`ft-box-${s.key}`} key={s.key} style={cvar(c.color)} role="button" tabIndex={0} aria-label={`Edit ${s.title}`}
              onClick={() => { if (!window.getSelection()?.toString()) open(s); }} onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) open(s); }}>
              <div className="ft-dh"><Icon cat={cat} /><div><div className="ft-k">{c.label}</div><h3>{s.title}</h3></div><div className="ft-r"><Chips state={ctx.state} s={s} /></div></div>
              <Md src={s.body} />
              <div className="ft-tap">Click anywhere in the box to edit · {num(s.body.length)} characters</div>
            </div>;
          })}
          {canAdd && !adding && <button type="button" className="ft-d-add" onClick={() => { const b = ctx.blank(g); if (b) open(b); }}>+ {GROUPS[g].add}</button>}
        </div>
      </section>;
    })}
  </>;
}

// ---------- B: Brand notebook ----------
const NOTEBOOK_PARTS: Record<FtGroup, string> = { core: "The brand, every post", topic: "Topics, loaded only for that kind of post", platform: "Platform tips, loaded only on that platform" };
function NotebookView({ ctx, brandName }: { ctx: Ctx; brandName: string }) {
  const [editing, setEditing] = useState<FtSection | null>(null);
  const [quickKey, setQuickKey] = useState("");
  const [quickText, setQuickText] = useState("");
  const [flash, setFlash] = useState<string | null>(null);
  const core = ctx.sections.filter((s) => groupOf(s) === "core");
  const target = core.find((s) => s.key === quickKey) || core.find((s) => catOf(s) === "rules") || core[0] || null;
  const counts = new Map<FtCat, number>();
  for (const s of ctx.sections) counts.set(catOf(s), (counts.get(catOf(s)) || 0) + s.body.length);
  const total = [...counts.values()].reduce((a, v) => a + v, 0) || 1;
  const mix = [...counts.entries()].sort((a, b) => b[1] - a[1]);

  async function quickAdd() {
    const text = quickText.trim();
    if (!text || !target) return;
    const title = target.title;
    if (await ctx.save({ ...target, body: `${target.body.replace(/\s+$/, "")}\n- ${text.replace(/^[-*]\s*/, "")}` })) {
      setQuickText("");
      setFlash(title);
      setTimeout(() => setFlash(null), 1800);
    }
  }
  return <div className="ft-b-wrap">
    <nav className="ft-b-rail" aria-label="Sections">
      {GROUP_ORDER.map((g) => {
        const list = ctx.sections.filter((s) => groupOf(s) === g);
        return list.length ? <div key={g}><h6>{GROUPS[g].label}</h6>{list.map((s) => <a key={s.key} href={`#ft-nb-${s.key}`}><span className="ft-dot" style={{ background: CATS[catOf(s)].color }} />{shortTitle(s.title)}</a>)}</div> : null;
      })}
    </nav>
    <article className="ft-b-doc">
      <div className="ft-bt">{brandName}</div>
      <div className="ft-ab">{ctx.state.files.brand.about ? <Md src={ctx.state.files.brand.about} /> : <p>The notes Elettro OS keeps about {brandName}.</p>}</div>
      {GROUP_ORDER.map((g) => {
        const list = ctx.sections.filter((s) => groupOf(s) === g);
        const adding = editing && !ctx.sections.some((s) => s.key === editing.key) && groupOf(editing) === g ? editing : null;
        const canAdd = g === "core" || freeSlugs(ctx, g).length > 0;
        if (!list.length && !canAdd) return null;
        return <div key={g}>
          <div className="ft-b-part">{NOTEBOOK_PARTS[g]}</div>
          {[...list, ...(adding ? [adding] : [])].map((s) => {
            const c = CATS[catOf(s)];
            if (editing?.key === s.key) return <div className="ft-b-blk ft-editing" id={`ft-nb-${s.key}`} key={s.key} style={cvar(c.color)}><Editor ctx={ctx} section={s} isNew={s === adding} onDone={() => setEditing(null)} /></div>;
            return <div className={`ft-b-blk${flash === s.title && groupOf(s) === "core" ? " ft-flash" : ""}`} id={`ft-nb-${s.key}`} key={s.key} style={cvar(c.color)}>
              <div className="ft-bh"><h3>{s.title}</h3><span className="ft-chip" style={{ color: c.color }}><span className="ft-dot" style={{ background: c.color }} />{c.label}</span><Chips state={ctx.state} s={s} />
                <span className="ft-act"><button type="button" className="ft-btn ft-ghost ft-small" onClick={() => setEditing(s)}>Edit</button></span></div>
              <Md src={s.body} />
            </div>;
          })}
          {canAdd && !adding && <button type="button" className="ft-btn ft-ghost ft-small ft-b-add" onClick={() => { const b = ctx.blank(g); if (b) setEditing(b); }}>+ {GROUPS[g].add}</button>}
        </div>;
      })}
    </article>
    <aside className="ft-b-side">
      <div className="ft-b-card">
        <h4>Personality mix <span style={{ color: "var(--muted)", fontWeight: 500 }}>{num(total)} chars</span></h4>
        <div className="ft-b-mix" aria-hidden="true">{mix.map(([k, v]) => <i key={k} style={{ width: `${(v / total) * 100}%`, background: CATS[k].color }} />)}</div>
        <div className="ft-b-mixlist">{mix.map(([k, v]) => <span key={k} style={{ display: "contents" }}><span><span className="ft-dot" style={{ background: CATS[k].color }} /> {CATS[k].label}</span><span>{Math.round((v / total) * 100)}%</span></span>)}</div>
      </div>
      {target && <div className="ft-b-card ft-b-quick">
        <h4>Quick add</h4>
        <div style={{ fontSize: 12, color: "var(--muted)" }}>Type one new thing the brand should know. It lands as a new line in the section you pick.</div>
        <select aria-label="Section to add to" value={target.key} onChange={(e) => setQuickKey(e.target.value)}>{core.map((s) => <option key={s.key} value={s.key}>{s.title}</option>)}</select>
        <textarea aria-label="New line" value={quickText} onChange={(e) => setQuickText(e.target.value)} placeholder="e.g. Never mention prices in a caption." />
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 8 }}><button type="button" className="ft-btn ft-small" disabled={ctx.busy || !quickText.trim()} onClick={() => void quickAdd()}>{ctx.busy ? "Saving…" : "Add"}</button></div>
      </div>}
    </aside>
  </div>;
}

// ---------- C: Personality orbit ----------
function OrbitView({ ctx, brandName }: { ctx: Ctx; brandName: string }) {
  const [sel, setSel] = useState<string | null>(null);
  const [editing, setEditing] = useState<FtSection | null>(null);
  const [hidden, setHidden] = useState<FtCat[]>([]);
  const shown = ctx.sections.filter((s) => !hidden.includes(catOf(s)));
  const inner = shown.filter((s) => groupOf(s) === "core");
  const outer = shown.filter((s) => groupOf(s) !== "core");
  const maxLen = Math.max(1, ...ctx.sections.map((s) => s.body.length));
  const budget = ctx.state.budget.budget;
  const pct = budget ? Math.min(1, ctx.used / budget) : 0;
  const C = 2 * Math.PI * 48;
  const cats = [...new Set(ctx.sections.map(catOf))];
  const current = editing || ctx.sections.find((s) => s.key === sel) || null;
  const node = (s: FtSection, angle: number, r: number, small: boolean) => {
    const size = (small ? 8.5 : 11.5) + (small ? 3.5 : 5) * Math.sqrt(s.body.length / maxLen);
    return <button type="button" key={s.key} className={`ft-c-node${small ? " ft-sm" : ""}${sel === s.key ? " ft-sel" : ""}`} title={s.title}
      style={{ ...cvar(CATS[catOf(s)].color), left: `${50 + r * Math.cos(angle)}%`, top: `${50 + r * Math.sin(angle)}%`, width: `${size}%`, height: `${size}%` }}
      onClick={() => { setSel(s.key); setEditing(null); }}>
      <span>{shortTitle(s.title)}</span>{isEdited(ctx.state, s) && <i className="ft-e" />}
    </button>;
  };
  return <div className="ft-c-wrap">
    <div>
      <div className="ft-c-stage">
        <div className="ft-c-ring" style={{ width: "46%", height: "46%" }} /><div className="ft-c-ring" style={{ width: "82%", height: "82%" }} />
        <div className="ft-c-core">
          <svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="48" fill="none" stroke="#1f2b49" strokeWidth="2.5" /><circle cx="50" cy="50" r="48" fill="none" stroke={pct > 0.92 ? "var(--warn)" : "var(--accent)"} strokeWidth="2.5" strokeLinecap="round" strokeDasharray={`${C * pct} ${C}`} /></svg>
          <div><div className="ft-n">{brandName}</div>{budget ? <div className="ft-s">{Math.round(pct * 100)}% of writing budget</div> : null}</div>
        </div>
        {inner.map((s, i) => node(s, -Math.PI / 2 + (i * 2 * Math.PI) / inner.length, 23, false))}
        {outer.map((s, i) => node(s, -Math.PI / 2 + ((i + 0.5) * 2 * Math.PI) / outer.length, 41, true))}
        <button type="button" className="ft-btn ft-small ft-c-add" onClick={() => { const b = ctx.blank("core"); if (b) { setSel(null); setEditing(b); } }}>+ Add section</button>
      </div>
      <div className="ft-c-legend">{cats.map((k) => <button type="button" key={k} className={hidden.includes(k) ? "ft-off" : undefined} aria-pressed={!hidden.includes(k)}
        onClick={() => setHidden((h) => (h.includes(k) ? h.filter((x) => x !== k) : [...h, k]))}><span className="ft-dot" style={{ background: CATS[k].color }} />{CATS[k].label}</button>)}</div>
    </div>
    <aside className="ft-c-panel">
      {!current && <div className="ft-c-empty"><div className="ft-big">Tap a bubble</div>The middle ring is who {brandName} is on every post. The outer ring only joins in for one topic or one platform. Bigger bubble, more text.</div>}
      {current && <>
        <div className="ft-ph"><Icon cat={catOf(current)} /><div><div className="ft-kind2" style={{ color: CATS[catOf(current)].color }}>{CATS[catOf(current)].label}</div><h3>{current.title || "New section"}</h3></div></div>
        {editing
          ? <Editor ctx={ctx} section={editing} isNew={!ctx.sections.some((s) => s.key === editing.key)} onDone={() => setEditing(null)} />
          : <>
            <div style={{ marginTop: 8, display: "flex", gap: 6, flexWrap: "wrap" }}><Chips state={ctx.state} s={current} /><span className="ft-chip">{num(current.body.length)} chars</span></div>
            <Md src={current.body} />
            <div className="ft-acts"><button type="button" className="ft-btn ft-small" onClick={() => setEditing(current)}>Edit</button><button type="button" className="ft-btn ft-ghost ft-small" onClick={() => setSel(null)}>Close</button></div>
          </>}
      </>}
    </aside>
  </div>;
}

// ---------- D: Section cards ----------
function CardsView({ ctx }: { ctx: Ctx }) {
  const [open, setOpen] = useState<FtSection | null>(null);
  return <>
    {GROUP_ORDER.map((g) => {
      const list = ctx.sections.filter((s) => groupOf(s) === g);
      const canAdd = g === "core" || freeSlugs(ctx, g).length > 0;
      if (!list.length && !canAdd) return null;
      return <section className="ft-a-group" key={g}>
        <h2>{GROUPS[g].label} <small>{GROUPS[g].when} · {list.length} section{list.length === 1 ? "" : "s"}</small></h2>
        <div className="ft-a-grid">
          {list.map((s) => {
            const cat = catOf(s);
            const c = CATS[cat];
            return <button type="button" className="ft-a-card" key={s.key} style={cvar(c.color)} onClick={() => setOpen(s)}>
              <div className="ft-top" />{isEdited(ctx.state, s) && <span className="ft-chip ft-edited" style={{ color: "var(--success)" }}>● edited</span>}
              <div className="ft-hd"><Icon cat={cat} /><div><div className="ft-k">{c.label}</div><div className="ft-t">{s.title}</div></div></div>
              <Md src={s.body} className="ft-pv ft-md" />
              <div className="ft-ft"><span className="ft-chip ft-when">{whenText(s)}</span><span>{num(s.body.length)} chars</span><span className="ft-ed">Edit</span></div>
            </button>;
          })}
          {canAdd && <button type="button" className="ft-a-card ft-add" onClick={() => setOpen(ctx.blank(g))}><span>+</span>{GROUPS[g].add}</button>}
        </div>
      </section>;
    })}
    {open && <Modal ctx={ctx} section={open} isNew={!ctx.sections.some((s) => s.key === open.key)} onClose={() => setOpen(null)} />}
  </>;
}

// ---------- Recommended to add ----------
function Recommendations({ ctx, recs, aiBusy, onAdd, onEdit, onDismiss, onAskAi, onRestore }: {
  ctx: Ctx; recs: FtRecommendation[]; aiBusy: boolean;
  onAdd: (r: FtRecommendation) => void; onEdit: (r: FtRecommendation) => void; onDismiss: (r: FtRecommendation) => void; onAskAi: () => void; onRestore: () => void;
}) {
  const budget = ctx.state.budget.budget;
  // Two at a time keeps the notes themselves on the first screen; "Show all" opens the rest.
  const [all, setAll] = useState(false);
  const shown = all ? recs : recs.slice(0, 2);
  return <details className="ft-recs" open={recs.length > 0}>
    <summary>Recommended to add <span className="ft-count">{recs.length}</span><small>Ideas that help people and AI assistants find and quote the brand. Add one as it is, or edit it first.</small></summary>
    {recs.length === 0 && <p className="ft-why" style={{ margin: "12px 0 0", color: "var(--muted)", fontSize: 13.5 }}>Nothing to recommend right now. These notes already cover the search and AI-answer basics.</p>}
    <div className="ft-rec-grid">{shown.map((r) => {
      const target = recTarget(ctx.sections, r);
      const next = recSection(ctx.sections, r);
      const isTip = groupOf(next) === "platform";
      const total = isTip ? tipTokens(ctx.state, next) : estimateBudget(ctx.state, upsert(ctx.sections, next));
      const cap = isTip ? ctx.state.budget.tip.budget : budget;
      const noRoom = !!cap && total > cap;
      return <div className="ft-rec" key={r.id}>
        <div className="ft-meta"><span className={`ft-kind ft-k-${r.kind}`}>{REC_KIND[r.kind]}</span>
          <span className="ft-chip ft-when">{target ? `Adds to: ${target.title}` : `New section: ${next.title}`}</span><span className="ft-chip">+{num(r.tokens)} tokens</span></div>
        <h4>{r.title}</h4>
        <p className="ft-why">{r.why}</p>
        <Md src={r.text} />
        <div className="ft-acts">
          {!r.needsEdit && <button type="button" className="ft-btn ft-small" disabled={ctx.busy || noRoom} onClick={() => onAdd(r)}>Add</button>}
          <button type="button" className={`ft-btn ft-small${r.needsEdit ? "" : " ft-ghost"}`} disabled={ctx.busy} onClick={() => onEdit(r)}>{r.needsEdit ? "Fill in, then add" : "Edit, then add"}</button>
          {r.kind !== "ai" && <button type="button" className="ft-link" disabled={ctx.busy} onClick={() => onDismiss(r)}>Not now</button>}
        </div>
        {noRoom && <p className="ft-why ft-danger">No room: this would put the notes about {num(total - cap)} tokens over what the AI can read for one post. Trim something first, or edit this down.</p>}
        {r.needsEdit && <p className="ft-why">This one has blanks only you can fill in.</p>}
      </div>;
    })}</div>
    {recs.length > 2 && <button type="button" className="ft-btn ft-ghost ft-small ft-recs-more" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${recs.length}`}</button>}
    <div className="ft-recs-foot">
      {ctx.state.aiSuggest
        ? <button type="button" className="ft-btn ft-ghost ft-small" disabled={aiBusy} onClick={onAskAi}>{aiBusy ? "Asking…" : "Ask AI for more ideas"}</button>
        : <span>AI-written ideas are switched off for now. These built-in recommendations work without it.</span>}
      <button type="button" className="ft-link" onClick={onRestore}>Show the ones I hid</button>
    </div>
  </details>;
}

export function FineTuning({ brand, brandName, initial }: { brand: string; brandName: string; initial: FtState }) {
  const [state, setState] = useState(initial);
  const [sections, setSections] = useState(() => sectionsOf(initial));
  const [view, setView] = useState<View>("boxes");
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ text: string; bad: boolean } | null>(null);
  const [aiRecs, setAiRecs] = useState<FtRecommendation[]>([]);
  const [aiBusy, setAiBusy] = useState(false);
  const [recEdit, setRecEdit] = useState<{ rec: FtRecommendation; section: FtSection } | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const counter = useRef(0);

  useEffect(() => {
    const saved = window.localStorage.getItem(VIEW_KEY);
    if (VIEWS.some((v) => v.id === saved)) setView(saved as View);
  }, []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.bad ? 9000 : 2600);
    return () => clearTimeout(t);
  }, [toast]);

  const used = useMemo(() => estimateBudget(state, sections), [state, sections]);

  async function call(action: string, extra: Record<string, unknown> = {}): Promise<FtState | null> {
    setBusy(true);
    try {
      const r = await fetch("/api/fine-tuning", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ brand, action, ...extra }) });
      const data = await r.json().catch(() => null) as FtState | null;
      if (!data?.ok) { setToast({ text: data?.error || `That didn't work (HTTP ${r.status}).`, bad: true }); return null; }
      return data;
    } catch {
      setToast({ text: "Elettro OS could not be reached. Nothing was saved.", bad: true });
      return null;
    } finally {
      setBusy(false);
    }
  }
  function adopt(next: FtState, message: string) {
    setState(next);
    setSections(sectionsOf(next));
    setToast({ text: message, bad: false });
  }
  async function commit(next: FtSection[], message: string) {
    const data = await call("fine-tuning-save", { docs: docsOf(state, next), baseVersion: state.version });
    if (!data) return false;
    adopt(data, message);
    return true;
  }
  const ctx: Ctx = {
    state, sections, busy, used,
    save: (next) => commit(upsert(sections, next), `Saved "${next.title}"`),
    remove: (key) => commit(sections.filter((s) => s.key !== key), "Section removed"),
    blank: (group) => {
      const free = group === "core" ? [] : freeSlugs({ state, sections }, group);
      if (group !== "core" && !free.length) return null;
      counter.current += 1;
      return { key: `new:${counter.current}`, file: group === "platform" ? "platforms" : "brand", slug: free[0]?.slug || null, title: free[0]?.label || "", body: "" };
    }
  };

  const recs = [...state.recommendations, ...aiRecs];
  async function addRec(r: FtRecommendation) {
    const next = recSection(sections, r);
    if (await commit(upsert(sections, next), `Added to "${next.title}"`)) setAiRecs((list) => list.filter((x) => x.id !== r.id));
  }
  async function dismissRec(r: FtRecommendation) {
    const data = await call("fine-tuning-dismiss", { id: r.id });
    if (data) adopt(data, "Hidden. You can bring it back below the list.");
  }
  async function restoreRecs() {
    const data = await call("fine-tuning-dismiss", { restore: true });
    if (data) adopt(data, "All recommendations are showing again");
  }
  async function askAi() {
    setAiBusy(true);
    try {
      const r = await fetch("/api/fine-tuning", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ brand, action: "fine-tuning-suggest" }) });
      const data = await r.json().catch(() => null) as { ok?: boolean; error?: string; suggestions?: FtRecommendation[] } | null;
      if (!data?.ok) setToast({ text: data?.error || "The AI did not answer.", bad: true });
      else { setAiRecs(data.suggestions || []); setToast({ text: data.suggestions?.length ? `${data.suggestions.length} new idea${data.suggestions.length === 1 ? "" : "s"} from the AI` : "The AI had nothing new to add", bad: false }); }
    } catch {
      setToast({ text: "Elettro OS could not be reached.", bad: true });
    } finally {
      setAiBusy(false);
    }
  }
  async function resetAll() {
    const data = await call("fine-tuning-reset", { baseVersion: state.version });
    setConfirmReset(false);
    if (data) adopt(data, "Back to the original notes");
  }

  const edited = state.files.brand.edited || state.files.platforms.edited;
  return <div className="ft">
    {state.aiWriting
      ? <p className="ft-note ft-good"><span aria-hidden="true">✓</span><span><b>AI writing is on.</b> What you save here steers captions and picks from the next plan.</span></p>
      : <p className="ft-note"><span aria-hidden="true">ⓘ</span><span><b>What changes today if you edit here:</b> nothing posts differently yet. AI captions and AI picks are switched off, so posts use fixed caption templates. Your edits are saved and start steering captions and picks the moment AI writing is switched on.</span></p>}
    <Recommendations ctx={ctx} recs={recs} aiBusy={aiBusy} onAdd={(r) => void addRec(r)} onEdit={(r) => setRecEdit({ rec: r, section: recSection(sections, r) })} onDismiss={(r) => void dismissRec(r)} onAskAi={() => void askAi()} onRestore={() => void restoreRecs()} />
    <div className="ft-bar2">
      <div className="ft-views" role="group" aria-label="View">
        {VIEWS.map((v) => <button type="button" key={v.id} aria-pressed={view === v.id} onClick={() => { setView(v.id); window.localStorage.setItem(VIEW_KEY, v.id); }}><b>{v.letter}</b>{v.name}</button>)}
      </div>
      <Meter used={used} budget={state.budget.budget} />
      {edited && (confirmReset
        ? <span className="ft-saved">Throw away every edit for {brandName}? <button type="button" className="ft-link ft-danger" disabled={busy} onClick={() => void resetAll()}>Yes, restore the originals</button> · <button type="button" className="ft-link" onClick={() => setConfirmReset(false)}>Keep my edits</button></span>
        : <span className="ft-saved">Edited{state.updatedAt ? ` ${new Date(state.updatedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : ""}{state.updatedBy ? ` by ${state.updatedBy}` : ""} · <button type="button" className="ft-link" onClick={() => setConfirmReset(true)}>Restore original notes</button></span>)}
    </div>
    {sections.length === 0 && <p className="ft-note"><span aria-hidden="true">ⓘ</span><span><b>{brandName} has no notes yet.</b> Start with the recommendations above, or add a first section below.</span></p>}
    {view === "boxes" && <BoxesView ctx={ctx} />}
    {view === "notebook" && <NotebookView ctx={ctx} brandName={brandName} />}
    {view === "orbit" && <OrbitView ctx={ctx} brandName={brandName} />}
    {view === "cards" && <CardsView ctx={ctx} />}
    {recEdit && <Modal ctx={{ ...ctx, save: async (next) => { const ok = await commit(upsert(sections, next), `Added to "${next.title}"`); if (ok) setAiRecs((list) => list.filter((x) => x.id !== recEdit.rec.id)); return ok; } }}
      section={recEdit.section} isNew={!sections.some((s) => s.key === recEdit.section.key)} heading={recEdit.rec.title} onClose={() => setRecEdit(null)} />}
    <div className={`ft-toast${toast ? " ft-on" : ""}${toast?.bad ? " ft-err" : ""}`} role="status" aria-live="polite">{toast?.text}</div>
  </div>;
}
