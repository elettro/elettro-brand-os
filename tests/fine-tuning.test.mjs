import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseDoc, serializeDoc, cleanDoc, fineTuningOverrides, worstCase, recommendations, fineTuningGet, fineTuningSave, fineTuningReset, fineTuningDismiss, fineTuningSuggest, parseSuggestions } from "../services/dev-api-lambda/fine-tuning.mjs";
import { buildGuidance, defaultIntelligenceRoot } from "../services/dev-api-lambda/intelligence.mjs";

const root = defaultIntelligenceRoot();
const read = (rel) => readFileSync(new URL(`../intelligence/${rel}`, import.meta.url), "utf8");

// A stand-in for the Postgres client: remembers the last settings write and answers the SocialAccount lookup.
function fakeClient(destinations = ["youtube", "instagram"]) {
  const calls = [];
  return { calls, query: async (sql, params) => {
    calls.push({ sql, params });
    if (/FROM "SocialAccount"/.test(sql)) return { rows: destinations.map((destination) => ({ destination })) };
    return { rows: [] };
  } };
}
const brandRow = (slug, settings = {}) => ({ id: "b1", slug, timezone: "America/New_York", settings });
const deps = { intelligenceRoot: root, now: new Date("2026-12-11T15:00:00Z"), advisorModelId: null };

test("parse and serialize round-trip every packaged brand file without losing a section", () => {
  for (const slug of ["stashbox", "elettro", "neckermann-strom", "solarmeister"]) {
    for (const file of ["brand.md", "platforms.md"]) {
      const text = read(`brands/${slug}/${file}`);
      const doc = parseDoc(text);
      const again = parseDoc(serializeDoc(doc));
      assert.deepEqual(again, doc, `${slug}/${file}`);
      assert.equal((text.match(/^## /gm) || []).length, doc.sections.length);
    }
  }
});

test("the loader reads a serialized doc the same way it reads the packaged file", () => {
  const packaged = buildGuidance("write_copy", { brand: "stashbox", destination: "instagram", sectors: ["radio"] }, root);
  const text = serializeDoc(parseDoc(read("brands/stashbox/brand.md")));
  const overridden = buildGuidance("write_copy", { brand: "stashbox", destination: "instagram", sectors: ["radio"] }, root, { overrides: { "brands/stashbox/brand.md": text } });
  assert.ok(Math.abs(overridden.tokens - packaged.tokens) <= 5);
  assert.match(overridden.guidance, /Who Stashbox is/);
  assert.notEqual(overridden.hashes["brands/stashbox/brand.md"], undefined);
});

test("an override replaces the packaged text in the guidance, and a brand with no packaged file works from its override", () => {
  const doc = parseDoc(read("brands/elettro/brand.md"));
  doc.sections.push({ slug: null, title: "Search phrases", body: "- Use the phrase PURPLE-MARKER once." });
  const g = buildGuidance("write_copy", { brand: "elettro", destination: "linkedin" }, root, { overrides: { "brands/elettro/brand.md": serializeDoc(doc) } });
  assert.match(g.guidance, /PURPLE-MARKER/);
  assert.throws(() => buildGuidance("write_copy", { brand: "therasbox", destination: "instagram" }, root), /missing/);
  const fresh = buildGuidance("write_copy", { brand: "therasbox", destination: "instagram" }, root, { overrides: { "brands/therasbox/brand.md": "# Therasbox\n\n## Voice\n\nCalm.\n" } });
  assert.match(fresh.guidance, /Calm\./);
});

test("fineTuningOverrides maps saved files to loader paths and ignores empty ones", () => {
  assert.deepEqual(fineTuningOverrides(brandRow("stashbox")), {});
  assert.deepEqual(fineTuningOverrides(brandRow("stashbox", { fineTuning: { files: { "brand.md": "# S\n", "platforms.md": " " } } })), { "brands/stashbox/brand.md": "# S\n" });
});

test("cleanDoc tidies input and refuses bad sections", () => {
  const ok = cleanDoc({ title: "X", about: "", sections: [{ slug: null, title: "  Voice  ", body: "Hi\n## Sneaky heading\ntext" }] });
  assert.equal(ok.doc.sections[0].title, "Voice");
  assert.match(ok.doc.sections[0].body, /^Hi\n### Sneaky heading/);
  assert.match(cleanDoc({ sections: [{ title: "", body: "x" }] }).error, /name/);
  assert.match(cleanDoc({ sections: [{ title: "A", body: "" }] }).error, /empty/);
  assert.match(cleanDoc({ sections: [{ title: "A", body: "x", slug: "Bad Slug" }] }).error, /unknown/);
  assert.match(cleanDoc({ sections: [{ title: "A", body: "x", slug: "radio" }, { title: "B", body: "y", slug: "radio" }] }).error, /two sections/);
  assert.match(cleanDoc({ sections: [{ title: "A", body: "x" }] }, { bracketedOnly: true }).error, /platform/);
});

test("worstCase matches the loader's own count and stays within budget for the packaged brands", () => {
  for (const slug of ["stashbox", "elettro", "neckermann-strom", "solarmeister"]) {
    const w = worstCase(slug, {}, root);
    assert.equal(w.budget, 5000);
    assert.ok(w.tokens > 2000 && w.tokens <= w.budget, `${slug}: ${w.tokens}`);
    const g = buildGuidance("write_copy", { brand: slug, destination: w.at.destination, sectors: w.at.sector ? [w.at.sector] : [] }, root);
    assert.equal(g.tokens, w.tokens);
    assert.ok(w.fixed.instagram > 1000);
    assert.equal(w.tip.budget, 600);
    assert.ok(w.tip.tokens <= 600, `${slug} tip: ${w.tip.tokens}`);
  }
});

test("a platform tip has its own allowance: it does not use the main budget, and an oversized tip is refused", async () => {
  const withTip = buildGuidance("write_copy", { brand: "stashbox", destination: "instagram", sectors: ["radio"] }, root);
  const noTip = buildGuidance("write_copy", { brand: "stashbox", destination: "snapchat", sectors: ["radio"] }, root);
  assert.ok(withTip.separateTokens > 100 && noTip.separateTokens === 0);
  assert.equal(withTip.totalTokens, withTip.tokens + withTip.separateTokens);
  assert.match(withTip.guidance, /Reels are the main reach engine/);
  const client = fakeClient();
  const brand = brandRow("solarmeister");
  const first = await fineTuningGet(client, brand, {}, deps);
  const main = first.body.budget.tokens;
  const sections = first.body.files.platforms.sections.map((s, i) => (i === 0 ? { ...s, body: `${s.body}\n${"- tip words here ".repeat(60)}` } : s));
  const ok = await fineTuningSave(client, brand, { docs: { platforms: { ...first.body.files.platforms, sections } }, baseVersion: 0 }, deps);
  assert.equal(ok.code, 200);
  assert.equal(ok.body.budget.tokens, main, "a longer platform tip leaves the main budget untouched");
  const huge = sections.map((s, i) => (i === 0 ? { ...s, body: "word ".repeat(700) } : s));
  const refused = await fineTuningSave(client, brand, { docs: { platforms: { ...first.body.files.platforms, sections: huge } }, baseVersion: 1 }, deps);
  assert.equal(refused.code, 422);
  assert.match(refused.body.error, /tip is about .* characters over/);
});

test("get returns the packaged notes, flags nothing as edited, and offers recommendations", async () => {
  const r = await fineTuningGet(fakeClient(), brandRow("stashbox", { planner: { sectors: [{ slug: "radio" }, { slug: "holiday-specials" }], links: { merchStore: "https://stashbox.ai" } } }), { name: "Stashbox" }, deps);
  assert.equal(r.code, 200);
  assert.equal(r.body.version, 0);
  assert.equal(r.body.files.brand.edited, false);
  assert.equal(r.body.files.brand.sections.filter((s) => s.slug).length, 7);
  assert.equal(r.body.aiSuggest, false);
  const ids = r.body.recommendations.map((x) => x.id);
  assert.ok(ids.includes("search-phrases") && ids.includes("ai-facts") && ids.includes("answer-first") && ids.includes("platform-youtube"));
  assert.ok(ids.includes("topic-holiday-specials") && !ids.includes("topic-radio"));
  const facts = r.body.recommendations.find((x) => x.id === "ai-facts");
  assert.match(facts.text, /Stashbox is a South Florida band and music company\./);
  assert.equal(facts.needsEdit, false);
  assert.equal(r.body.recommendations.find((x) => x.id === "answer-first").target.title, "Voice");
});

test("a recommendation disappears once its text is in the notes, and a brand without seeds must edit first", async () => {
  const docs = { brand: parseDoc(read("brands/elettro/brand.md")), platforms: parseDoc(read("brands/elettro/platforms.md")) };
  const before = recommendations(docs, { slug: "elettro", name: "Elettro", sectors: [], destinations: [] });
  const rec = before.find((x) => x.id === "search-phrases");
  docs.brand.sections.push({ slug: null, title: rec.newTitle, body: rec.text });
  assert.ok(!recommendations(docs, { slug: "elettro", name: "Elettro", sectors: [], destinations: [] }).some((x) => x.id === "search-phrases"));
  const blank = recommendations({ brand: { title: "New", about: "", sections: [] }, platforms: { title: "", about: "", sections: [] } }, { slug: "newbrand", name: "New", sectors: [], destinations: ["pinterest"] });
  assert.equal(blank.find((x) => x.id === "search-phrases").needsEdit, true);
  assert.equal(blank.find((x) => x.id === "ai-facts").needsEdit, true);
  assert.ok(blank.some((x) => x.id === "platform-pinterest") && !blank.some((x) => x.id === "platform-youtube"));
});

test("save stores an override, bumps the version, and a stale version is refused", async () => {
  const client = fakeClient();
  const brand = brandRow("elettro");
  const first = await fineTuningGet(client, brand, {}, deps);
  const docs = { brand: { ...first.body.files.brand, sections: [...first.body.files.brand.sections, { slug: null, title: "Search phrases", body: "- one phrase per post" }] } };
  const saved = await fineTuningSave(client, brand, { docs, baseVersion: 0, by: "dean@example.com" }, deps);
  assert.equal(saved.code, 200);
  assert.equal(saved.body.version, 1);
  assert.equal(saved.body.files.brand.edited, true);
  assert.equal(saved.body.updatedBy, "dean@example.com");
  const write = client.calls.find((c) => /UPDATE "Brand"/.test(c.sql));
  assert.match(JSON.parse(write.params[1]).files["brand.md"], /## Search phrases\n\n- one phrase per post/);
  assert.match(buildGuidance("write_copy", { brand: "elettro", destination: "x" }, root, { overrides: fineTuningOverrides(brand) }).guidance, /one phrase per post/);
  const stale = await fineTuningSave(client, brand, { docs, baseVersion: 0 }, deps);
  assert.equal(stale.code, 409);
});

test("saving the packaged text back removes the override; reset does too", async () => {
  const client = fakeClient();
  const brand = brandRow("solarmeister", { fineTuning: { version: 3, files: { "brand.md": "# SolarMeister\n\n## Regeln\n\nNur Test.\n" } } });
  const packagedDoc = parseDoc(read("brands/solarmeister/brand.md"));
  const back = await fineTuningSave(client, brand, { docs: { brand: packagedDoc }, baseVersion: 3 }, deps);
  assert.equal(back.body.files.brand.edited, false);
  assert.equal(back.body.version, 4);
  const again = brandRow("solarmeister", { fineTuning: { version: 1, files: { "brand.md": "# S\n\n## A\n\nb\n", "platforms.md": "# P\n\n## [x] X\n\ny\n" } } });
  const reset = await fineTuningReset(client, again, { file: "brand", baseVersion: 1 }, deps);
  assert.equal(reset.body.files.brand.edited, false);
  assert.equal(reset.body.files.platforms.edited, true);
});

test("a save that would overflow the caption budget is refused with a plain reason and nothing is written", async () => {
  const client = fakeClient();
  const brand = brandRow("stashbox");
  const first = await fineTuningGet(client, brand, {}, deps);
  const docs = { brand: { ...first.body.files.brand, sections: [...first.body.files.brand.sections, { slug: null, title: "Extra", body: "word ".repeat(600) }] } };
  const r = await fineTuningSave(client, brand, { docs, baseVersion: 0 }, deps);
  assert.equal(r.code, 422);
  assert.equal(r.body.overBudget, true);
  assert.match(r.body.error, /Trim something first/);
  assert.ok(!client.calls.some((c) => /UPDATE "Brand"/.test(c.sql)));
});

test("dismiss hides a recommendation for the brand and restore brings it back", async () => {
  const client = fakeClient();
  const brand = brandRow("elettro");
  const hidden = await fineTuningDismiss(client, brand, { id: "search-phrases" }, deps);
  assert.ok(!hidden.body.recommendations.some((x) => x.id === "search-phrases"));
  const back = await fineTuningDismiss(client, brand, { restore: true }, deps);
  assert.ok(back.body.recommendations.some((x) => x.id === "search-phrases"));
  assert.equal((await fineTuningDismiss(client, brand, { id: "" }, deps)).code, 400);
});

test("AI suggestions: off without a model id; with one, the answer is parsed and nothing is saved", async () => {
  const client = fakeClient();
  assert.equal((await fineTuningSuggest(client, brandRow("elettro"), {}, deps)).code, 409);
  let asked;
  const answer = 'Here you go {"suggestions":[{"title":"Name the city","why":"Local search.","section":"voice","newTitle":null,"text":"- Say Davie, Florida once."},{"title":"","text":"x"},{"title":"New idea","section":null,"newTitle":"Local facts","text":"- A\\n## heading"}]}';
  const r = await fineTuningSuggest(client, brandRow("elettro"), {}, { ...deps, advisorModelId: "model-x", bedrock: async (input) => { asked = input; return answer; } });
  assert.equal(r.code, 200);
  assert.equal(asked.modelId, "model-x");
  assert.match(JSON.parse(asked.user).notes, /## Voice/);
  assert.equal(r.body.suggestions.length, 2);
  assert.deepEqual(r.body.suggestions[0].target, { slug: null, title: "Voice" });
  assert.equal(r.body.suggestions[1].newTitle, "Local facts");
  assert.match(r.body.suggestions[1].text, /### heading/);
  assert.deepEqual(parseSuggestions("not json", { brand: { sections: [] } }), []);
  assert.ok(!client.calls.some((c) => /UPDATE "Brand"/.test(c.sql)));
});
