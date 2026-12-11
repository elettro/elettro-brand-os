// Fine Tuning page (Dean, 2026-12-11): types and pure helpers shared by the page and its views.
// The data comes from the dev-api review actions "fine-tuning-*" (services/dev-api-lambda/fine-tuning.mjs).
import { ANALYTICS_BRANDS } from "@/lib/analytics";

// The brands the page covers: the active brands with publishing.
export const FINE_TUNING_BRANDS = ANALYTICS_BRANDS;

export type FtFile = "brand" | "platforms";
export type FtRawSection = { slug: string | null; title: string; body: string };
export type FtDoc = { title: string; about: string; sections: FtRawSection[] };
export type FtRecommendation = {
  id: string; kind: "seo" | "aio" | "gap" | "ai"; title: string; why: string; file: FtFile; group: FtGroup;
  target: { slug: string | null; title: string } | null; newTitle: string | null; slug?: string; needsEdit: boolean; text: string; tokens: number;
};
export type FtState = {
  ok: boolean; error?: string; overBudget?: boolean; brand: string; version: number; updatedAt: string | null; updatedBy: string | null;
  files: Record<FtFile, FtDoc & { exists: boolean; edited: boolean; defaults: FtDoc | null }>;
  budget: { tokens: number; budget: number; at: { destination: string | null; sector: string | null }; fixed: Record<string, number>; tip: { budget: number; tokens: number; destination: string | null } };
  sectors: Array<{ slug: string; label: string }>; platforms: Array<{ slug: string; name: string }>; connected: string[];
  aiWriting: boolean; aiSuggest: boolean; recommendations: FtRecommendation[]; limits: { sections: number; title: number; body: number; about: number };
};

export type FtGroup = "core" | "topic" | "platform";
export type FtCat = "identity" | "voice" | "audience" | "rules" | "goals" | "focus" | "topic" | "platform";
// One section as the page holds it. `key` is stable while the page is open.
export type FtSection = { key: string; file: FtFile; slug: string | null; title: string; body: string };

export const CATS: Record<FtCat, { label: string; color: string; icon: string }> = {
  identity: { label: "Who we are", color: "#81ecff", icon: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c0-4.4 3.6-7 8-7s8 2.6 8 7" },
  voice: { label: "Voice & language", color: "#ff7ac6", icon: "M4 12h2M8 8v8M12 5v14M16 8v8M20 11v2" },
  audience: { label: "Audience", color: "#a78bfa", icon: "M8 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM16 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM2 20c0-3 2.7-5 6-5s6 2 6 5M14 15.5c3.2-.4 8 1 8 4.5" },
  rules: { label: "Rules & guardrails", color: "#fbbf24", icon: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4" },
  goals: { label: "Goals & priorities", color: "#2efd7c", icon: "M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z" },
  focus: { label: "Focus notes", color: "#60a5fa", icon: "M5 4h11l3 3v13H5zM8 10h8M8 14h8M8 18h5" },
  topic: { label: "Topics", color: "#fb923c", icon: "M4 7h16M4 12h10M4 17h13M19 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z" },
  platform: { label: "Platform tips", color: "#5eead4", icon: "M9 2.5h6a3 3 0 0 1 3 3v13a3 3 0 0 1-3 3H9a3 3 0 0 1-3-3v-13a3 3 0 0 1 3-3zM10 18.5h4" }
};
export const GROUPS: Record<FtGroup, { label: string; when: string; blurb: string; add: string }> = {
  core: { label: "Always on", when: "Every post", blurb: "Who the brand is. Read on every post.", add: "Add a section" },
  topic: { label: "Topics", when: "Posts on this topic", blurb: "Read only when a post is about that topic.", add: "Add a topic" },
  platform: { label: "Platform tips", when: "Posts on this platform", blurb: "Read only when a post goes to that platform.", add: "Add a platform tip" }
};
export const GROUP_ORDER: FtGroup[] = ["core", "topic", "platform"];

export const groupOf = (s: { file: FtFile; slug: string | null }): FtGroup => (s.file === "platforms" ? "platform" : s.slug ? "topic" : "core");

/** The colour family of a section: topics and platform tips have their own; an always-on section is read from its name. */
export function catOf(s: { file: FtFile; slug: string | null; title: string }): FtCat {
  const g = groupOf(s);
  if (g !== "core") return g;
  const h = s.title.toLowerCase();
  if (/voice|\bton\b|tone|sprache|language/.test(h)) return "voice";
  if (/^who\b|^wer\b|about|über|facts|fakten/.test(h)) return "identity";
  if (/audience|zielgruppe|question|fragen/.test(h)) return "audience";
  if (/rule|regeln|restriction|guardrail/.test(h)) return "rules";
  if (/goal|priority|ziel/.test(h)) return "goals";
  return "focus";
}

export const shortTitle = (title: string) => title.replace(/\s*\(.*\)\s*$/, "").split(":")[0].trim();

export function whenText(s: { file: FtFile; slug: string | null; title: string }) {
  const g = groupOf(s);
  return g === "core" ? "Every post" : `Only ${shortTitle(s.title)} posts`;
}

/** The server's two files as one flat list for the page. */
export function sectionsOf(state: FtState): FtSection[] {
  const out: FtSection[] = [];
  (["brand", "platforms"] as const).forEach((file) => state.files[file].sections.forEach((s, i) => out.push({ key: `${file}:${s.slug || "core"}:${i}`, file, slug: s.slug, title: s.title, body: s.body })));
  return out;
}

/** The page's list back into the two files the server saves. */
export function docsOf(state: FtState, sections: FtSection[]): Record<FtFile, FtDoc> {
  const doc = (file: FtFile): FtDoc => ({ title: state.files[file].title, about: state.files[file].about, sections: sections.filter((s) => s.file === file).map(({ slug, title, body }) => ({ slug, title, body })) });
  return { brand: doc("brand"), platforms: doc("platforms") };
}

/** True when this section differs from the original (packaged) notes, or is new. */
export function isEdited(state: FtState, s: FtSection) {
  const d = state.files[s.file].defaults;
  if (!d) return true;
  return !d.sections.some((o) => (o.slug || null) === (s.slug || null) && o.title === s.title && o.body.trim() === s.body.trim());
}

const tok = (chars: number) => Math.ceil(chars / 4);
const secLen = (s: { slug: string | null; title: string; body: string }) => `## ${s.slug ? `[${s.slug}] ` : ""}${s.title}\n\n${s.body}`.length + 2;

/**
 * The fullest guidance one caption can carry with these sections (shared notes + always-on + one topic), estimated the
 * way the server counts it. Platform tips are not part of it: each has its own small allowance (tipTokens). The server's
 * own count decides on save.
 */
export function estimateBudget(state: FtState, sections: FtSection[]) {
  const brand = state.files.brand;
  const core = `# ${brand.title}\n\n${brand.about}`.length + sections.filter((s) => groupOf(s) === "core").reduce((a, s) => a + secLen(s), 0);
  const topics = [0, ...sections.filter((s) => groupOf(s) === "topic").map(secLen)];
  const fixed = Object.values(state.budget.fixed);
  const base = fixed.length ? Math.max(...fixed) : 0;
  return base + tok(core) + tok(Math.max(...topics));
}

/** What one platform tip uses of its own allowance (it travels with the platform file's intro note). */
export function tipTokens(state: FtState, s: { slug: string | null; title: string; body: string }) {
  const about = `# ${state.files.platforms.title}\n\n${state.files.platforms.about}`.length;
  return tok(secLen(s) + about + 60);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const inline = (s: string) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");

/** The small Markdown the notes use (paragraphs, bullets, numbered lists, tables, bold, italic, code) as safe HTML: text is escaped first. */
export function mdToHtml(src: string) {
  const lines = src.split("\n");
  let out = "";
  let i = 0;
  const isItem = (l: string) => /^\s*([-*]|\d+\.)\s/.test(l);
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    if (/^\s*\|/.test(l)) {
      const rows: string[] = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r: string) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const hasHead = rows.length > 1 && /^[\s|:-]+$/.test(rows[1]);
      out += "<table>";
      if (hasHead) out += `<tr>${cells(rows[0]).map((c) => `<th>${inline(c)}</th>`).join("")}</tr>`;
      for (const r of rows.slice(hasHead ? 2 : 0)) out += `<tr>${cells(r).map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`;
      out += "</table>";
      continue;
    }
    if (/^#{3,6}\s/.test(l)) { out += `<h4>${inline(l.replace(/^#+\s/, ""))}</h4>`; i++; continue; }
    if (isItem(l)) {
      const ol = /^\s*\d+\./.test(l);
      const items: string[] = [];
      while (i < lines.length && lines[i].trim() && (isItem(lines[i]) || /^\s{2,}\S/.test(lines[i]))) {
        if (isItem(lines[i])) items.push(lines[i].replace(/^\s*([-*]|\d+\.)\s/, ""));
        else items[items.length - 1] += ` ${lines[i].trim()}`;
        i++;
      }
      out += `<${ol ? "ol" : "ul"}>${items.map((t) => `<li>${inline(t)}</li>`).join("")}</${ol ? "ol" : "ul"}>`;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !isItem(lines[i]) && !/^\s*\|/.test(lines[i]) && !/^#{3,6}\s/.test(lines[i])) para.push(lines[i++].trim());
    out += `<p>${inline(para.join(" "))}</p>`;
  }
  return out;
}

/** Where a recommendation lands: the existing section it adds to, or null when it would be a new section. */
export function recTarget(sections: FtSection[], rec: FtRecommendation): FtSection | null {
  if (!rec.target) return null;
  return sections.find((s) => s.file === rec.file && (rec.target!.slug ? s.slug === rec.target!.slug : !s.slug && s.title === rec.target!.title)) || null;
}

/** The section a recommendation would produce (an existing one with the lines added, or a new one), ready to save or to open in the editor. */
export function recSection(sections: FtSection[], rec: FtRecommendation): FtSection {
  const target = recTarget(sections, rec);
  if (target) return { ...target, body: `${target.body.replace(/\s+$/, "")}\n${rec.text}` };
  return { key: `new:${rec.id}`, file: rec.file, slug: rec.slug || null, title: rec.newTitle || rec.target?.title || rec.title, body: rec.text };
}

/** Put one section into the list: replace it by key, or append it. */
export function upsert(sections: FtSection[], next: FtSection): FtSection[] {
  return sections.some((s) => s.key === next.key) ? sections.map((s) => (s.key === next.key ? next : s)) : [...sections, next];
}

export const REC_KIND: Record<FtRecommendation["kind"], string> = { seo: "Search", aio: "AI answers", gap: "Missing", ai: "AI idea" };
