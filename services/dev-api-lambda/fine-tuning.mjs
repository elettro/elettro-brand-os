// Fine Tuning (Dean, 2026-12-11): view and edit each brand's intelligence (intelligence/brands/<slug>/brand.md and
// platforms.md) section by section from the web app. The packaged Markdown stays the default; a brand's edits are saved
// as whole-file overrides in Brand.settings.fineTuning { version, updatedAt, updatedBy, files: { "brand.md", "platforms.md" },
// dismissed: [recommendation ids] } and handed to buildGuidance (intelligence.mjs) wherever the AI reads guidance, so an
// edit takes effect on the next plan with no deploy. Review actions: fine-tuning-get | -save | -reset | -dismiss | -suggest.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildGuidance, defaultIntelligenceRoot, estimateTokens, splitSections } from "./intelligence.mjs";
import { bedrockInvoke } from "./curator.mjs";

const FILES = { brand: "brand.md", platforms: "platforms.md" };
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LIMITS = { sections: 60, title: 120, body: 6000, about: 1500 };
const BRACKET = /^\[([a-z0-9-]+)\]\s+(.*)$/;

const relOf = (slug, file) => `brands/${slug}/${FILES[file]}`;

/** Markdown file -> { title, about, sections: [{ slug|null, title, body }] }. A `## [slug] Title` heading is a loaded-on-demand section. */
export function parseDoc(text) {
  const doc = { title: "", about: "", sections: [] };
  const about = [];
  let current = null;
  for (const line of String(text || "").split(/\r?\n/)) {
    if (/^## /.test(line)) {
      const heading = line.slice(3).trim();
      const m = BRACKET.exec(heading);
      current = { slug: m ? m[1] : null, title: m ? m[2].trim() : heading, body: [] };
      doc.sections.push(current);
    } else if (current) current.body.push(line);
    else if (/^# /.test(line) && !doc.title) doc.title = line.slice(2).trim();
    else about.push(line);
  }
  doc.about = about.join("\n").trim();
  doc.sections = doc.sections.map((s) => ({ slug: s.slug, title: s.title, body: s.body.join("\n").trim() }));
  return doc;
}

/** The inverse of parseDoc. Always-on sections first, then the bracketed ones (the loader treats anything before the first bracket as core). */
export function serializeDoc(doc) {
  const out = [`# ${doc.title}`];
  if (doc.about) out.push("", doc.about);
  const ordered = [...doc.sections.filter((s) => !s.slug), ...doc.sections.filter((s) => s.slug)];
  for (const s of ordered) out.push("", `## ${s.slug ? `[${s.slug}] ` : ""}${s.title}`, "", s.body);
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

// A body line that starts a new heading level 1 or 2 would split the section on the next load: demote it.
const safeBody = (text) => String(text ?? "").replace(/\r\n?/g, "\n").replace(/^#{1,2} /gm, "### ").trim();
const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

/** Check and tidy a doc sent by the page. Returns { doc } or { error }. */
export function cleanDoc(input, { bracketedOnly = false } = {}) {
  if (!input || typeof input !== "object" || !Array.isArray(input.sections)) return { error: "Sections are missing" };
  if (input.sections.length > LIMITS.sections) return { error: `At most ${LIMITS.sections} sections` };
  const about = safeBody(input.about);
  if (about.length > LIMITS.about) return { error: "The intro note is too long" };
  const seen = new Set();
  const sections = [];
  for (const raw of input.sections) {
    const title = oneLine(raw?.title).replace(/^\[|\]$/g, "");
    const body = safeBody(raw?.body);
    const slug = raw?.slug ? String(raw.slug) : null;
    if (!title) return { error: "Every section needs a name" };
    if (title.length > LIMITS.title) return { error: `"${title.slice(0, 30)}…": the name is too long` };
    if (!body) return { error: `"${title}" is empty. Add some text or remove the section.` };
    if (body.length > LIMITS.body) return { error: `"${title}" is over ${LIMITS.body.toLocaleString("en-US")} characters` };
    if (slug && !SLUG.test(slug)) return { error: `"${title}": unknown topic or platform` };
    if (bracketedOnly && !slug) return { error: `"${title}": platform tips need a platform` };
    if (slug) {
      if (seen.has(slug)) return { error: `There are two sections for "${slug}". Keep one.` };
      seen.add(slug);
    }
    sections.push({ slug, title, body });
  }
  return { doc: { title: oneLine(input.title).slice(0, LIMITS.title), about, sections } };
}

/** The packaged (git) text of a brand file, or null. */
function packaged(root, slug, file) {
  const path = join(root, relOf(slug, file));
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/** What buildGuidance should read instead of the packaged files: { "brands/<slug>/brand.md": text, ... }. Empty when nothing was edited. */
export function fineTuningOverrides(brand) {
  const files = brand?.settings?.fineTuning?.files;
  const out = {};
  if (!brand?.slug || !files || typeof files !== "object") return out;
  for (const file of Object.keys(FILES)) if (typeof files[FILES[file]] === "string" && files[FILES[file]].trim()) out[relOf(brand.slug, file)] = files[FILES[file]];
  return out;
}

function manifestOf(root) { return JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")); }

/** Every platform the shared guidance knows: [{ slug, name }] from shared/platforms.md's `## [slug] Name` headings. */
export function knownPlatforms(root) {
  const path = join(root, "shared", "platforms.md");
  if (!existsSync(path)) return [];
  return parseDoc(readFileSync(path, "utf8")).sections.filter((s) => s.slug).map((s) => ({ slug: s.slug, name: s.title.replace(/\s*\(.*\)\s*$/, "") }));
}

/**
 * The fullest guidance any one caption call can carry for this brand: shared files + the brand's always-on text + one
 * topic. A platform tip is counted on its own (manifest.separateBudgets): it loads only for its own network.
 * Returns { tokens, budget, at: { destination, sector }, fixed: { destination: tokens of the shared part },
 *           tip: { budget, tokens, destination } } where `tip` is the largest platform tip against its own allowance.
 */
export function worstCase(slug, overrides, root) {
  const manifest = manifestOf(root);
  const pattern = manifest.sectionHeadingPattern;
  const text = (file) => overrides[relOf(slug, file)] ?? packaged(root, slug, file) ?? "";
  const brandParts = splitSections(text("brand"), pattern);
  const platParts = splitSections(text("platforms"), pattern);
  const destinations = [...new Set([...knownPlatforms(root).map((p) => p.slug), ...Object.keys(platParts.sections)])];
  const sectors = [null, ...Object.keys(brandParts.sections)];
  const tipBudget = Number(manifest.separateBudgets?.["brands/{brand}/platforms.md#{destination}"]) || 0;
  const worst = { tokens: 0, budget: 0, at: { destination: null, sector: null }, fixed: {}, tip: { budget: tipBudget, tokens: 0, destination: null } };
  for (const destination of destinations) {
    for (const sector of sectors) {
      let g;
      try { g = buildGuidance("write_copy", { brand: slug, destination, sectors: sector ? [sector] : [] }, root, { overrides, enforceBudget: false }); }
      catch { continue; }
      worst.budget = g.budget;
      if (!sector) {
        worst.fixed[destination] = g.tokens - estimateTokens(brandParts.core);
        if (g.separateTokens > worst.tip.tokens) worst.tip = { budget: tipBudget, tokens: g.separateTokens, destination };
      }
      if (g.tokens > worst.tokens) { worst.tokens = g.tokens; worst.at = { destination, sector }; }
    }
  }
  return worst;
}

// ---------- Recommendations: search (SEO) and AI-answer (AIO) habits the brand's notes don't cover yet ----------

// Starter phrases and questions for the brands whose notes we know. Every one is a suggestion the person can edit before adding.
const SEEDS = {
  stashbox: {
    phrases: ["Bob Dylan tribute band South Florida", "Sublime tribute band South Florida", "live reggae band for hire South Florida", "reggae rock radio", "Stashbox Radio"],
    questions: ["How do I book Stashbox for a venue or private event in South Florida?", "What is Stashbox Does Dylan?", "Where can I listen to Stashbox's original music for free?", "Where is the official Stashbox merch store?"]
  },
  elettro: {
    phrases: ["digital agency Davie Florida", "AI automation for small business", "AI search visibility (AIO)", "social media automation system", "web design and SEO South Florida"],
    questions: ["What does Elettro do?", "What is AIO (AI search visibility)?", "How does an automated social media system work?", "Where is Elettro based?"]
  },
  "neckermann-strom": {
    phrases: ["dynamischer Stromtarif", "Ökostrom Anbieter", "Stromanbieter wechseln", "Strom zum Börsenpreis", "Stromtarif für Wärmepumpe und E-Auto"],
    questions: ["Was ist ein dynamischer Stromtarif?", "Brauche ich einen Smart Meter für den dynamischen Tarif?", "Wie wechsle ich zu Neckermann Strom?", "Woher kommt der Ökostrom?"]
  },
  solarmeister: {
    phrases: ["Balkonkraftwerk kaufen", "Balkonkraftwerk Halterung", "Photovoltaik selbst installieren", "Solaranlage für Mieter", "Balkonkraftwerk Zubehör"],
    questions: ["Was ist ein Balkonkraftwerk?", "Kann ich ein Balkonkraftwerk selbst montieren?", "Welche Halterung passt zu meinem Balkon oder Dach?", "Wo finde ich passendes Zubehör?"]
  }
};

const PLATFORM_TIPS = {
  youtube: { name: "YouTube", text: "- **Search-ready titles:** put the words people search first (what it is, who, where), then the hook. Stay under 70 characters so nothing is cut off.\n- **Description:** the first two lines repeat the main phrase in one natural sentence. Search and AI summaries read those lines." },
  pinterest: { name: "Pinterest", text: "- **Pins are search results:** the pin title and description say what the pin shows in the words someone would type, with the product or song name included once." },
  gmb: { name: "Google Business Profile", text: "- **Local search:** name the service and the area served in one natural sentence. One idea per update." },
  linkedin: { name: "LinkedIn", text: "- **First two lines carry the point:** the rest hides behind \"see more\". Name the problem and the outcome in plain words a buyer would search for." }
};

const firstSentence = (body) => {
  const flat = String(body || "").replace(/[*`_]/g, "").replace(/^\s*[-\d.]+\s+/gm, "").replace(/\s+/g, " ").trim();
  const m = /^(.{20,220}?[.!?])(\s|$)/.exec(flat);
  return m ? m[1] : "";
};
const has = (sections, re) => sections.find((s) => re.test(s.title));
const SEARCH_RE = /search|keyword|such|seo|find/i;

/**
 * Plain checks over the brand's current notes. Each recommendation either adds lines to an existing section
 * (`target` = that section) or proposes a new one. `needsEdit` = it has blanks, so the page only offers "Edit, then add".
 * ctx: { slug, name, site, sectors: [{ slug, label }], destinations: [slug] }.
 */
export function recommendations(docs, ctx) {
  const core = docs.brand.sections.filter((s) => !s.slug);
  const topics = docs.brand.sections.filter((s) => s.slug);
  const plats = docs.platforms.sections.filter((s) => s.slug);
  const seed = SEEDS[ctx.slug] || null;
  const name = ctx.name || docs.brand.title || ctx.slug;
  const out = [];
  const add = (r) => out.push({ needsEdit: false, kind: "seo", ...r, tokens: estimateTokens(r.text) });
  const allText = [...core, ...topics].map((s) => s.body).join("\n");

  if (!has(core, SEARCH_RE)) {
    add({
      id: "search-phrases", kind: "seo", title: "Add the phrases people search for",
      why: "Posts get found when the title or first line uses the words a real person types into Google, YouTube or Pinterest. The brand notes don't list any yet.",
      file: "brand", group: "core", target: null, newTitle: "Search phrases", needsEdit: !seed,
      text: `- Work one plain search phrase into the title or first line of a post, written the way a person would say it. YouTube titles, Pinterest pins and Google Business updates matter most.\n- Phrases to use: ${seed ? seed.phrases.map((p) => `"${p}"`).join(", ") : "(list 3 to 5 phrases your customers type)"}.\n- One phrase per post. Never stack keywords, and never bend a sentence to fit one.`
    });
  }

  const identity = has(core, /^who\b|^wer\b|about|über/i);
  const fact = identity ? firstSentence(identity.body) : "";
  if (!has(core, /facts|fakten|ai assistants|answer engines/i)) {
    add({
      id: "ai-facts", kind: "aio", title: "Give AI assistants the same facts every time",
      why: "ChatGPT, Gemini and Google's AI answers repeat what they see said the same way in many places. A short fixed fact list keeps every post consistent.",
      file: "brand", group: "core", target: null, newTitle: "Facts AI assistants should get right", needsEdit: !fact,
      text: [`- Always write the name exactly as "${name}".`,
        `- Describe ${name} the same way each time: ${fact || "(one plain sentence: what it is, who it is for, where)"}`,
        ctx.site ? `- The one home address is ${ctx.site}. Name it the same way everywhere.` : null,
        "- When a post states a fact (place, service, product name), use the same wording as here. Consistent wording is what AI answers pick up."].filter(Boolean).join("\n")
    });
  }

  const voice = has(core, /voice|^ton\b|tone/i);
  if (!/lead with the answer|answer first|quote it on its own/i.test(allText)) {
    add({
      id: "answer-first", kind: "aio", title: "Lead with the answer",
      why: "Search engines and AI assistants quote the first sentence. If it says who, what and where on its own, it can be lifted straight into an answer.",
      file: "brand", group: "core", target: voice ? { slug: null, title: voice.title } : null, newTitle: voice ? null : "Voice",
      text: "- **Lead with the answer:** the first sentence says who, what and where in plain words, so it still makes sense if it is quoted alone.\n- When a post explains something, open with the question people ask (\"What is…?\", \"How do I…?\") and answer it in the very next sentence."
    });
  }

  if (!has(core, /question|fragen|faq/i)) {
    add({
      id: "questions", kind: "aio", title: "List the questions customers ask",
      why: "People now ask AI assistants full questions. Posts that answer a real question in plain words are the ones that get quoted.",
      file: "brand", group: "core", target: null, newTitle: "Questions people ask", needsEdit: !seed,
      text: `- Now and then, build a post around one real question and answer it in the first two sentences.\n- Questions to answer: ${seed ? seed.questions.map((q) => `"${q}"`).join(" ") : "(list 3 to 5 questions customers actually ask)"}\n- Answer only with facts from the post's data. If the fact is not there, pick another question.`
    });
  }

  const rules = has(core, /rule|regeln|restriction/i);
  if (!/alt text|alt-text|alternativtext/i.test(allText)) {
    add({
      id: "alt-text", kind: "seo", title: "Describe pictures in words (alt text)",
      why: "Alt text is how search engines, AI assistants and screen readers know what a picture shows.",
      file: "brand", group: "core", target: rules ? { slug: null, title: rules.title } : null, newTitle: rules ? null : "Rules",
      text: `- **Alt text:** when a post has a picture, describe it in one plain sentence with the ${name} or product name once. No hashtags, no "image of".`
    });
  }

  if (!has(core, /audience|zielgruppe|who we talk to/i) && !/wir\s+sprechen|we (speak|talk) to/i.test(allText)) {
    add({
      id: "audience", kind: "gap", title: "Say who the posts are for",
      why: "The notes don't describe the audience. Naming who reads the posts sharpens every caption and the words it uses.",
      file: "brand", group: "core", target: null, newTitle: "Audience", needsEdit: true,
      text: "- **Main audience:** (who they are, where they are)\n- **What they want:** (the problem or wish that brings them here)\n- **Words they use:** (how they would describe it themselves)"
    });
  }

  for (const [slug, tip] of Object.entries(PLATFORM_TIPS)) {
    const section = plats.find((s) => s.slug === slug);
    const connected = (ctx.destinations || []).includes(slug);
    if (section ? SEARCH_RE.test(section.body) : !connected) continue;
    add({
      id: `platform-${slug}`, kind: "seo", title: `${tip.name}: write for search`,
      why: `${tip.name} is a search engine as much as a feed. ${section ? "The tips for it don't mention search wording yet." : `${name} posts there but has no tips for it yet.`}`,
      file: "platforms", group: "platform", target: section ? { slug, title: section.title } : null, newTitle: section ? null : tip.name, slug, text: tip.text
    });
  }

  for (const sector of ctx.sectors || []) {
    if (topics.some((t) => t.slug === sector.slug)) continue;
    add({
      id: `topic-${sector.slug}`, kind: "gap", title: `No notes yet for "${sector.label}" posts`,
      why: "This is one of the brand's content pillars, but there is nothing here telling the writer what these posts are for.",
      file: "brand", group: "topic", target: null, newTitle: sector.label, slug: sector.slug, needsEdit: true,
      text: "- **Goal:** (what a post in this pillar should make someone do)\n- **Show:** (what the picture or clip should show)\n- **Ask:** (the one thing to invite people to do, and where the link comes from)"
    });
  }
  return out;
}

// ---------- Review actions ----------

const label = (slug) => slug.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

async function destinationsOf(client, brand) {
  try {
    return (await client.query('SELECT DISTINCT "destination"::text AS "destination" FROM "SocialAccount" WHERE "brandId" = $1', [brand.id])).rows.map((r) => String(r.destination).toLowerCase());
  } catch { return []; }
}

const advisorModel = (deps) => ("advisorModelId" in deps ? deps.advisorModelId : process.env.EPE_BEDROCK_ADVISOR_MODEL_ID || process.env.EPE_BEDROCK_CURATOR_MODEL_ID || null);

function stateOf(brand, root) {
  const saved = brand.settings?.fineTuning || {};
  const overrides = fineTuningOverrides(brand);
  const files = {};
  for (const file of Object.keys(FILES)) {
    const base = packaged(root, brand.slug, file);
    const current = overrides[relOf(brand.slug, file)] ?? base ?? "";
    files[file] = { exists: base !== null, edited: relOf(brand.slug, file) in overrides, ...parseDoc(current), defaults: base === null ? null : parseDoc(base) };
  }
  return { saved, overrides, files };
}

export async function fineTuningGet(client, brand, body, deps = {}) {
  const root = deps.intelligenceRoot || defaultIntelligenceRoot();
  const { saved, overrides, files } = stateOf(brand, root);
  const planner = brand.settings?.planner || {};
  const sectors = (Array.isArray(planner.sectors) ? planner.sectors : []).filter((s) => s?.slug && SLUG.test(s.slug)).map((s) => ({ slug: s.slug, label: s.label || label(s.slug) }));
  const destinations = await destinationsOf(client, brand);
  const name = oneLine(body?.name) || files.brand.title || label(brand.slug);
  const site = planner.links?.site || planner.links?.merchStore || null;
  const dismissed = Array.isArray(saved.dismissed) ? saved.dismissed : [];
  const recs = recommendations({ brand: files.brand, platforms: files.platforms }, { slug: brand.slug, name, site, sectors, destinations })
    .filter((r) => !dismissed.includes(r.id));
  return { code: 200, body: {
    ok: true, brand: brand.slug, version: Number(saved.version) || 0, updatedAt: saved.updatedAt || null, updatedBy: saved.updatedBy || null,
    files, budget: worstCase(brand.slug, overrides, root), sectors, platforms: knownPlatforms(root), connected: destinations,
    // What an edit changes today: nothing reaches captions until AI writing is on (EPE_BEDROCK_CURATOR_MODEL_ID) and not switched off for the brand.
    aiWriting: !!(deps.copyModelId ?? process.env.EPE_BEDROCK_CURATOR_MODEL_ID) && planner.copy?.enabled !== false,
    aiSuggest: !!advisorModel(deps), recommendations: recs, limits: LIMITS
  } };
}

async function writeSettings(client, brand, next) {
  await client.query(`UPDATE "Brand" SET "settings" = jsonb_set(COALESCE("settings",'{}'::jsonb), '{fineTuning}', $2::jsonb, true), "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`,
    [brand.id, JSON.stringify(next)]);
  brand.settings = { ...(brand.settings || {}), fineTuning: next };
}

/** Save the whole edited doc: { docs: { brand, platforms }, baseVersion, by }. Refused when it would overflow the caption budget. */
export async function fineTuningSave(client, brand, body, deps = {}) {
  const root = deps.intelligenceRoot || defaultIntelligenceRoot();
  const saved = brand.settings?.fineTuning || {};
  const version = Number(saved.version) || 0;
  if (Number(body?.baseVersion) !== version) return { code: 409, body: { ok: false, error: "These notes were changed somewhere else since you opened the page. Reload to see the latest, then make your edit again." } };
  const files = { ...(saved.files || {}) };
  for (const file of Object.keys(FILES)) {
    if (!body?.docs?.[file]) continue;
    const { doc, error } = cleanDoc(body.docs[file], { bracketedOnly: file === "platforms" });
    if (error) return { code: 400, body: { ok: false, error } };
    const base = packaged(root, brand.slug, file);
    doc.title = doc.title || (base ? parseDoc(base).title : "") || (file === "platforms" ? `${label(brand.slug)} platform tactics` : label(brand.slug));
    if (file === "platforms" && !doc.sections.length && base === null) { delete files[FILES[file]]; continue; }
    if (file === "brand" && !doc.sections.length && !doc.about) return { code: 400, body: { ok: false, error: "The brand notes can't be empty" } };
    const text = serializeDoc(doc);
    // Identical to the packaged file (compared after the same round trip): no override needed.
    if (base !== null && serializeDoc(parseDoc(base)) === text) delete files[FILES[file]];
    else files[FILES[file]] = text;
  }
  const next = { ...saved, version: version + 1, updatedAt: (deps.now || new Date()).toISOString(), updatedBy: oneLine(body?.by).slice(0, 120) || null, files };
  const overrides = fineTuningOverrides({ slug: brand.slug, settings: { fineTuning: next } });
  const budget = worstCase(brand.slug, overrides, root);
  if (budget.budget && budget.tokens > budget.budget) {
    const over = budget.tokens - budget.budget;
    return { code: 422, body: { ok: false, overBudget: true, budget,
      error: `Not saved: this would be about ${over.toLocaleString("en-US")} tokens (roughly ${(over * 4).toLocaleString("en-US")} characters) more than the AI can read for one post. Trim something first.` } };
  }
  if (budget.tip.budget && budget.tip.tokens > budget.tip.budget) {
    const over = budget.tip.tokens - budget.tip.budget;
    return { code: 422, body: { ok: false, overBudget: true, budget,
      error: `Not saved: the ${budget.tip.destination} tip is about ${(over * 4).toLocaleString("en-US")} characters over what one platform tip can hold. Trim it first.` } };
  }
  await writeSettings(client, brand, next);
  return fineTuningGet(client, brand, body, deps);
}

/** Back to the packaged notes: { file?: "brand" | "platforms", baseVersion, by }. */
export async function fineTuningReset(client, brand, body, deps = {}) {
  const saved = brand.settings?.fineTuning || {};
  const version = Number(saved.version) || 0;
  if (Number(body?.baseVersion) !== version) return { code: 409, body: { ok: false, error: "These notes were changed somewhere else. Reload first." } };
  const files = { ...(saved.files || {}) };
  for (const file of Object.keys(FILES)) if (!body?.file || body.file === file) delete files[FILES[file]];
  await writeSettings(client, brand, { ...saved, version: version + 1, updatedAt: (deps.now || new Date()).toISOString(), updatedBy: oneLine(body?.by).slice(0, 120) || null, files });
  return fineTuningGet(client, brand, body, deps);
}

/** Hide one recommendation for this brand ({ id }), or bring them all back ({ restore: true }). */
export async function fineTuningDismiss(client, brand, body, deps = {}) {
  const saved = brand.settings?.fineTuning || {};
  const id = String(body?.id || "");
  if (!body?.restore && !/^[a-z0-9-]{2,60}$/.test(id)) return { code: 400, body: { ok: false, error: "id is required" } };
  const dismissed = body?.restore ? [] : [...new Set([...(Array.isArray(saved.dismissed) ? saved.dismissed : []), id])].slice(-100);
  await writeSettings(client, brand, { ...saved, dismissed });
  return fineTuningGet(client, brand, body, deps);
}

const SUGGEST_SYSTEM = `You advise on a brand's social media guidance notes. The notes steer an AI that writes post captions.
Suggest additions that make the brand's posts easier to find in search engines (SEO) and easier for AI assistants to quote correctly (AIO / answer engines).
Rules: use only facts already in the notes; never invent clients, numbers, prices, places or claims. Write in the language the notes use. Each suggestion is short Markdown bullets (under 500 characters) that could be pasted into the notes as guidance for the caption writer.
Answer with JSON only: {"suggestions":[{"title":"...","why":"one plain sentence","section":"exact name of an existing section to add to, or null for a new section","newTitle":"name for the new section, or null","text":"- bullet..."}]} with at most 4 suggestions.`;

/** Parse the model's answer into recommendation rows; anything malformed is dropped. */
export function parseSuggestions(text, docs) {
  let data;
  try { data = JSON.parse(String(text).slice(String(text).indexOf("{"), String(text).lastIndexOf("}") + 1)); } catch { return []; }
  const core = docs.brand.sections.filter((s) => !s.slug);
  return (Array.isArray(data?.suggestions) ? data.suggestions : []).slice(0, 4).map((s, i) => {
    const title = oneLine(s?.title).slice(0, 90);
    const body = safeBody(s?.text).slice(0, 700);
    if (!title || !body) return null;
    const target = core.find((c) => c.title.toLowerCase() === oneLine(s?.section).toLowerCase());
    return { id: `ai-${i + 1}`, kind: "ai", title, why: oneLine(s?.why).slice(0, 240), file: "brand", group: "core",
      target: target ? { slug: null, title: target.title } : null, newTitle: target ? null : (oneLine(s?.newTitle).slice(0, 60) || title), needsEdit: false, text: body, tokens: estimateTokens(body) };
  }).filter(Boolean);
}

/** Ask the model for fresh ideas. Only runs when a model id is configured; nothing is saved until the person adds a suggestion. */
export async function fineTuningSuggest(client, brand, body, deps = {}) {
  const modelId = advisorModel(deps);
  if (!modelId) return { code: 409, body: { ok: false, error: "AI suggestions are switched off for now. The built-in recommendations still work." } };
  const root = deps.intelligenceRoot || defaultIntelligenceRoot();
  const { files } = stateOf(brand, root);
  const notes = serializeDoc({ title: files.brand.title || brand.slug, about: "", sections: files.brand.sections.filter((s) => !s.slug) }).slice(0, 12000);
  try {
    const answer = await (deps.bedrock || bedrockInvoke)({ modelId, system: SUGGEST_SYSTEM, user: JSON.stringify({ brand: brand.slug, notes }) });
    return { code: 200, body: { ok: true, suggestions: parseSuggestions(answer, { brand: files.brand }) } };
  } catch (error) {
    console.error("[fine-tuning] suggest failed", error?.name, error?.message);
    return { code: 502, body: { ok: false, error: "The AI did not answer. Try again in a minute." } };
  }
}
