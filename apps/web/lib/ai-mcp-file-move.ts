// Pure helpers for the MCP file move and the same-content (duplicate bytes) check.
// No "@/" value imports, so plain Node tests can load this file.

const VERSION_PATTERN = /^(.*)_v(\d{1,3})(\.[^.\/]+)$/i;
const COPY_SUFFIX = /\s+\(\d{1,3}\)(\.[^.\/]+)$/;

/** Drop the " (1)" a desktop copy or Dropbox conflict adds before the extension. */
export function cleanFileName(name: string): string {
  return name.replace(COPY_SUFFIX, "$1");
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

/**
 * A name in the destination folder that is not taken (compared case-insensitively, as Dropbox does).
 * A taken name gets the next free version number: name_v01.mp4 -> name_v02.mp4; a name with no
 * version gets _v02. Never overwrites. Throws when v999 is reached.
 */
export function nextFreeName(name: string, taken: Iterable<string>): { name: string; renamed: boolean } {
  const used = new Set([...taken].map(n => n.toLowerCase()));
  if (!used.has(name.toLowerCase())) return { name, renamed: false };
  const match = VERSION_PATTERN.exec(name);
  const ext = match ? match[3] : extensionOf(name) ? name.slice(name.lastIndexOf(".")) : "";
  const base = match ? match[1] : ext ? name.slice(0, -ext.length) : name;
  const width = match ? Math.max(2, match[2].length) : 2;
  for (let v = match ? Number(match[2]) + 1 : 2; v < 1000; v++) {
    const candidate = base + "_v" + String(v).padStart(width, "0") + ext;
    if (!used.has(candidate.toLowerCase())) return { name: candidate, renamed: true };
  }
  throw new Error("No free version number left for " + name);
}

export type SameContentMatch = {
  id: string; filename: string; brandSlug: string; sourcePath: string | null;
  approvalStatus: string | null; retired: boolean;
};

/**
 * Assets holding exactly the same bytes as the given Dropbox file, other than the file itself.
 * Returns null when the registry answer is not a complete content-hash lookup (for example a
 * backend that does not support it yet), so callers can say the check was unavailable.
 */
export function sameContentMatches(lookup: unknown, contentHash: string, dropboxFileId: string): SameContentMatch[] | null {
  if (!lookup || typeof lookup !== "object") return null;
  const data = lookup as Record<string, unknown>;
  if (data.lookupComplete !== true || data.contentHash !== contentHash || !Array.isArray(data.matches)) return null;
  const out: SameContentMatch[] = [];
  for (const raw of data.matches) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    if (m.sourceFileId === dropboxFileId || m.sourceExternalId === dropboxFileId) continue;
    if (typeof m.id !== "string") continue;
    out.push({
      id: m.id, filename: typeof m.filename === "string" ? m.filename : "",
      brandSlug: typeof m.brandSlug === "string" ? m.brandSlug : "",
      sourcePath: typeof m.sourcePath === "string" ? m.sourcePath : null,
      approvalStatus: typeof m.approvalStatus === "string" ? m.approvalStatus : null,
      retired: m.retiredAt !== null && m.retiredAt !== undefined
    });
  }
  return out;
}

export function sameContentMessage(matches: SameContentMatch[]): string {
  const first = matches[0];
  const where = first.sourcePath || first.filename;
  return "The same file (identical bytes) is already registered as " + (first.filename || first.id) +
    " (asset " + first.id + (first.brandSlug ? ", brand " + first.brandSlug : "") + (first.retired ? ", retired" : "") +
    (where ? ", at " + where : "") + ")" + (matches.length > 1 ? " and " + (matches.length - 1) + " more" : "") +
    ". Not registered. Use the existing asset, or register anyway only if the user confirms this copy is intended (allowSameContent).";
}
