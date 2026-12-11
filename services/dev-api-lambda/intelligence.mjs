// Context builder for EPE AI tasks: assembles the Markdown guidance a task needs
// (per intelligence/manifest.json), with file hashes so every decision records
// exactly which intelligence version produced it. Missing required files fail loudly.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export function defaultIntelligenceRoot() {
  // Packaged Lambda ships ./intelligence; the repo keeps it at the root.
  for (const candidate of [join(here, "intelligence"), join(here, "..", "..", "intelligence")]) {
    if (existsSync(join(candidate, "manifest.json"))) return candidate;
  }
  throw new Error("Intelligence folder not found (expected ./intelligence with manifest.json)");
}

/** Split a Markdown file into its core (before the first bracketed heading) and `## [slug]` sections. */
export function splitSections(text, headingPattern) {
  const pattern = new RegExp(headingPattern);
  const lines = text.split(/\r?\n/);
  const sections = {};
  const core = [];
  let current = null;
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match) {
      current = match[1];
      sections[current] = [line];
    } else if (current && /^## /.test(line)) {
      current = null;
      core.push(line);
    } else if (current) {
      sections[current].push(line);
    } else {
      core.push(line);
    }
  }
  return {
    core: core.join("\n").trim(),
    sections: Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, v.join("\n").trim()]))
  };
}

export const estimateTokens = (text) => Math.ceil(text.length / 4);

/**
 * Build guidance for one task. `vars` fills {brand}, {destination}; `sectors`
 * expands {sector} to each listed sector (a week call may span several).
 * `overrides` maps a file path (e.g. "brands/stashbox/brand.md") to text that replaces the packaged file: the
 * Fine Tuning page saves a brand's edited files in Brand.settings.fineTuning (fine-tuning.mjs).
 * `enforceBudget: false` returns the token count instead of throwing when the guidance is over budget.
 */
export function buildGuidance(task, { brand, destination, sectors = [] }, root, { overrides = {}, enforceBudget = true } = {}) {
  root = root || defaultIntelligenceRoot();
  const overridden = (rel) => typeof overrides?.[rel] === "string";
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  const spec = manifest.tasks?.[task];
  if (!spec) throw new Error(`Unknown intelligence task: ${task}`);
  const fill = (s) => s.replaceAll("{brand}", brand).replaceAll("{destination}", destination || "");

  for (const required of manifest.requiredFiles || []) {
    if (!overridden(fill(required)) && !existsSync(join(root, fill(required)))) throw new Error(`Required intelligence file missing: ${fill(required)}`);
  }

  const optional = new Set(manifest.optionalSections || []);
  const files = new Map();
  const loadFile = (rel) => {
    if (!files.has(rel)) {
      const path = join(root, rel);
      if (!overridden(rel) && !existsSync(path)) throw new Error(`Intelligence file missing: ${rel}`);
      const text = overridden(rel) ? overrides[rel] : readFileSync(path, "utf8");
      files.set(rel, { text, hash: createHash("sha256").update(text).digest("hex").slice(0, 12), parts: splitSections(text, manifest.sectionHeadingPattern) });
    }
    return files.get(rel);
  };

  const blocks = [];
  const separate = manifest.separateBudgets || {};
  let separateTokens = 0;
  const used = new Set();
  const expand = spec.files.flatMap((template) => template.includes("{sector}")
    ? sectors.map((s) => ({ template, entry: fill(template.replaceAll("{sector}", s)) }))
    : [{ template, entry: fill(template) }]);
  for (const { template, entry } of expand) {
    const [rel, section] = entry.split("#");
    // An optional section whose whole file is absent (a brand with no platforms.md) is simply skipped.
    if (optional.has(template) && !overridden(rel) && !existsSync(join(root, rel))) continue;
    const file = loadFile(rel);
    let text;
    if (!section) text = file.text.trim();
    else if (section === "core") text = file.parts.core;
    else if (file.parts.sections[section]) {
      // A section always travels with its file's core, once.
      text = used.has(`${rel}#core`) ? file.parts.sections[section] : `${file.parts.core}\n\n${file.parts.sections[section]}`;
      used.add(`${rel}#core`);
    } else if (optional.has(template)) {
      continue;
    } else {
      throw new Error(`Intelligence section missing: ${entry}`);
    }
    if (section === "core") {
      if (used.has(`${rel}#core`)) continue;
      used.add(`${rel}#core`);
    }
    const block = `<<${entry}>>\n${text}`;
    blocks.push(block);
    // A brand's platform tips have their own small allowance (manifest.separateBudgets; Dean 2026-12-11): they load only
    // for their own network, so they don't use up the task's main budget.
    const own = separate[template];
    if (own) {
      const mine = estimateTokens(block) + 1;
      separateTokens += mine;
      if (enforceBudget && mine > own) throw new Error(`${entry} is ~${mine} tokens, over its own ${own} budget`);
    }
  }

  const guidance = blocks.join("\n\n");
  const totalTokens = estimateTokens(guidance);
  const tokens = Math.max(0, totalTokens - separateTokens);
  const budget = spec.maxGuidanceTokens || Infinity;
  if (enforceBudget && tokens > budget) throw new Error(`Guidance for ${task} is ~${tokens} tokens, over its ${budget} budget`);
  const hashes = Object.fromEntries([...files].map(([rel, f]) => [rel, f.hash]));
  const intelligenceVersion = createHash("sha256").update(JSON.stringify(hashes)).digest("hex").slice(0, 12);
  return { task, guidance, tokens, totalTokens, separateTokens, budget, hashes, intelligenceVersion };
}
