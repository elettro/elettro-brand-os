/**
 * "Set once" TikTok settings (Dean 2026-12-30, after TikTok approved the Direct Post audit).
 *
 * The owner of a brand picks who can view, comments/Duet/Stitch and the content disclosure ONE time on Review; the choice
 * is kept in Brand.settings.tiktokDefaults and stamped on every TikTok post when it is approved (Approve week, the week's
 * TikTok button, or the planner filling an already approved week). Nothing is ever pre-picked by Elettro OS: until a
 * brand saves its choice, TikTok posts wait for their settings exactly as before.
 *
 * Every brand works this way since 2027-01-01 (Dean). A brand listed below would approve each TikTok post by itself,
 * as Neckermann Strom did until then.
 */
// Keep in step with apps/web/lib/tiktok-brand-flow.ts.
export const TIKTOK_PER_POST_BRANDS = [];

/** The brand's saved TikTok settings, or null (never saved, or a brand that approves post by post). */
export function tiktokDefaultsOf(brand) {
  const saved = brand?.settings?.tiktokDefaults;
  if (TIKTOK_PER_POST_BRANDS.includes(brand?.slug) || !saved || typeof saved !== "object") return null;
  return saved.sendTo === "draft" || saved.privacyLevel ? saved : null;
}

/** What goes on a post: the choices only, marked so a later change of the saved settings can update it. */
export function stampOf(defaults, now = new Date()) {
  const { sendTo, privacyLevel, allowComment, allowDuet, allowStitch, yourBrand, brandedContent } = defaults;
  return { ...(sendTo ? { sendTo } : {}), privacyLevel, allowComment, allowDuet, allowStitch, yourBrand, brandedContent,
    fromDefaults: true, approvedAt: now.toISOString() };
}

/** False when a clip is known to be longer than TikTok allows this account (the limit is saved with the settings). */
export function fitsTiktok(defaults, durationMs) {
  const max = Number(defaults?.maxDurationSec) || 0;
  return !max || !(Number(durationMs) / 1000 > max);
}
