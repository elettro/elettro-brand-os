"use client";

import { useState } from "react";
import type { TiktokCreator, TiktokSettings } from "@/lib/planner-review";

// What the card needs from a post: its saved TikTok settings (if any), status and clip length.
export type TiktokCardPost = { tiktok: TiktokSettings | null; status: string; asset: { durationMs: number | null } };

const PRIVACY: Record<string, string> = {
  PUBLIC_TO_EVERYONE: "Everyone",
  MUTUAL_FOLLOW_FRIENDS: "Friends",
  FOLLOWER_OF_CREATOR: "Followers",
  SELF_ONLY: "Only me"
};

/** One line for saved settings, e.g. "Everyone can view · Comments, Duet and Stitch on". */
export function describeTiktok(s: TiktokSettings) {
  if (s.sendTo === "draft") return "Sent to your TikTok drafts to finish in the TikTok app";
  const on = [s.allowComment && "Comments", s.allowDuet && "Duet", s.allowStitch && "Stitch"].filter(Boolean).join(", ");
  const label = s.brandedContent ? "Disclosed as Branded content" : s.yourBrand ? "Disclosed as Your brand" : "No content disclosure";
  return `Who can view: ${PRIVACY[s.privacyLevel] || s.privacyLevel} · ${on ? `${on} on` : "Comments, Duet and Stitch off"} · ${label}`;
}

// TikTok's Content Posting rules, shown before every TikTok approval: the account it posts to,
// who can view (no default), comments/duet/stitch, the commercial content disclosure and the
// consent line. Approving sends these settings with the post.
// TikTok requires a preview of the content that will be posted: a playable copy of the exact video,
// loaded on request through a short-lived link.
function VideoPreview({ brand, assetId }: { brand: string; assetId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  async function load() {
    setLoading(true); setError(null);
    try {
      const r = await fetch(`/api/tiktok/preview?brand=${encodeURIComponent(brand)}&assetId=${encodeURIComponent(assetId)}`);
      const data = await r.json().catch(() => ({})) as { ok?: boolean; url?: string; error?: string };
      if (!r.ok || !data.ok || !data.url) throw Error(data.error || `HTTP ${r.status}`);
      setUrl(data.url);
    } catch (e) { setError(e instanceof Error ? e.message : "Preview failed"); } finally { setLoading(false); }
  }
  if (url) return <video className="tiktok-preview" src={url} controls playsInline preload="metadata" style={{ maxWidth: 220, maxHeight: 390, borderRadius: 8 }} />;
  return <div className="tiktok-preview-box">
    <button type="button" className="status-chip" disabled={loading} onClick={load}>{loading ? "Loading preview…" : "Preview the video that will be posted"}</button>
    {error && <p className="review-warn">{error}</p>}
  </div>;
}

export function TiktokCard({ post, creator, creatorError, busy, onApprove, actionLabel, preview, everyPost, prefill = false }: {
  post: TiktokCardPost; creator: TiktokCreator | null; creatorError: string | null; busy: boolean;
  onApprove: (settings: TiktokSettings & { disclose: boolean }) => void; actionLabel?: string;
  // Single posts pass their brand and video so the card can play it; the week's shared card has no single video.
  preview?: { brand: string; assetId: string };
  // The set-once card: the choices are saved for every TikTok post of the brand.
  everyPost?: boolean;
  // Dean's own brands (2026-12-30): with nothing saved yet, Everyone, comments, Duet, Stitch, Disclose and
  // Your brand start chosen. Everyone only when TikTok offers it: a private TikTok account gets Followers, Friends, Only me. Outside client brands start with everything off.
  prefill?: boolean;
}) {
  const saved = post.tiktok;
  // The approver chooses: post it live now (Direct Post) or send it to their TikTok drafts to finish in TikTok.
  const [sendTo, setSendTo] = useState<"live" | "draft">(saved?.sendTo === "draft" ? "draft" : "live");
  const [privacyChoice, setPrivacy] = useState<string | null>(saved?.privacyLevel || null);
  const [allowComment, setComment] = useState(saved?.allowComment ?? prefill);
  const [allowDuet, setDuet] = useState(saved?.allowDuet ?? prefill);
  const [allowStitch, setStitch] = useState(saved?.allowStitch ?? prefill);
  const [disclose, setDisclose] = useState(saved ? Boolean(saved.yourBrand || saved.brandedContent) : prefill);
  const [yourBrand, setYourBrand] = useState(saved?.yourBrand ?? prefill);
  const [brandedContent, setBranded] = useState(saved?.brandedContent ?? false);

  // The account's options arrive from TikTok after the first render, so the starting choice is worked out here.
  const offersEveryone = Boolean(creator?.privacyLevelOptions.includes("PUBLIC_TO_EVERYONE"));
  const privacyLevel = privacyChoice ?? (prefill && offersEveryone ? "PUBLIC_TO_EVERYONE" : "");

  if (creatorError) return <p className="review-warn">TikTok account unavailable: {creatorError}</p>;
  if (!creator) return <p className="muted tiktok-card">Checking the TikTok account…</p>;

  const tooLong = creator.maxVideoPostDurationSec && post.asset.durationMs
    ? post.asset.durationMs / 1000 > creator.maxVideoPostDurationSec : false;
  const disclosureIncomplete = disclose && !yourBrand && !brandedContent;
  const ready = sendTo === "draft" ? !tooLong : Boolean(privacyLevel) && !disclosureIncomplete && !tooLong;

  return <div className="tiktok-card">
    <div className="tiktok-account">
      {creator.avatarUrl && <img src={creator.avatarUrl} alt="" width={28} height={28} />}
      <span>Posting to <b>{creator.nickname || creator.username}</b>{creator.username && <span className="muted"> @{creator.username}</span>}</span>
    </div>
    {preview && <VideoPreview brand={preview.brand} assetId={preview.assetId} />}
    {tooLong && <p className="review-warn">This clip is longer than the {creator.maxVideoPostDurationSec}s TikTok allows for this account. Swap the clip.</p>}
    <fieldset className="tiktok-sendto" style={{ border: 0, padding: 0, margin: "8px 0" }}>
      <legend className="muted">{everyPost ? "What should happen when a TikTok post is approved?" : "What should happen when this post is approved?"}</legend>
      <label><input type="radio" name="tiktok-sendto" checked={sendTo === "live"} onChange={() => setSendTo("live")} /> Post live now <span className="muted">— publishes to the TikTok profile</span></label>{" "}
      <label><input type="radio" name="tiktok-sendto" checked={sendTo === "draft"} onChange={() => setSendTo("draft")} /> Send to my TikTok drafts <span className="muted">— finish and post it in the TikTok app</span></label>
    </fieldset>
    {sendTo === "live" && <>
    <label className="tiktok-field">{everyPost ? "Who can view your videos" : "Who can view this video"}
      <select value={privacyLevel} onChange={(e) => setPrivacy(e.target.value)}>
        <option value="" disabled>Choose…</option>
        {creator.privacyLevelOptions.map((o) => <option key={o} value={o}
          disabled={brandedContent && o === "SELF_ONLY"}
          title={brandedContent && o === "SELF_ONLY" ? "Branded content visibility can't be set to private" : undefined}>{PRIVACY[o] || o}</option>)}
      </select>
      {creator.privacyLevelOptions.includes("FOLLOWER_OF_CREATOR") && !offersEveryone && <span className="muted">This TikTok account is private, so TikTok does not offer Everyone. In the TikTok app, open Settings and privacy, then Privacy, and turn off Private account. Then reload this page.</span>}
    </label>
    <div className="tiktok-toggles">
      <label><input type="checkbox" checked={allowComment && !creator.commentDisabled} disabled={creator.commentDisabled} onChange={(e) => setComment(e.target.checked)} /> Allow comments</label>
      <label><input type="checkbox" checked={allowDuet && !creator.duetDisabled} disabled={creator.duetDisabled} onChange={(e) => setDuet(e.target.checked)} /> Allow Duet</label>
      <label><input type="checkbox" checked={allowStitch && !creator.stitchDisabled} disabled={creator.stitchDisabled} onChange={(e) => setStitch(e.target.checked)} /> Allow Stitch</label>
    </div>
    <label className="tiktok-switch"><input type="checkbox" checked={disclose} onChange={(e) => { setDisclose(e.target.checked); if (!e.target.checked) { setYourBrand(false); setBranded(false); } }} />
      Disclose video content <span className="muted">— this video promotes goods or services in exchange for something of value</span></label>
    {disclose && <div className="tiktok-disclosure">
      <label><input type="checkbox" checked={yourBrand} onChange={(e) => setYourBrand(e.target.checked)} /> Your brand <span className="muted">— promoting yourself or your own business</span></label>
      <label><input type="checkbox" checked={brandedContent} onChange={(e) => { setBranded(e.target.checked); if (e.target.checked && privacyLevel === "SELF_ONLY") setPrivacy(""); }} /> Branded content <span className="muted">— promoting another brand or a third party</span></label>
      {disclosureIncomplete && <p className="review-warn">You need to indicate if your content promotes yourself, a third party, or both.</p>}
      {(yourBrand || brandedContent) && <p className="muted tiktok-label">Your video will be labeled “{brandedContent ? "Paid partnership" : "Promotional content"}”.</p>}
    </div>}
    </>}
    {sendTo === "draft" && <p className="muted">The video goes to the drafts of the connected TikTok account. Nothing is posted: you choose who can view it, comments, Duet and Stitch, and post it yourself in the TikTok app.</p>}
    <p className="muted tiktok-consent">
      By posting, you agree to TikTok&apos;s{" "}
      {sendTo === "live" && brandedContent && <><a href="https://www.tiktok.com/legal/page/global/bc-policy/en" target="_blank" rel="noreferrer">Branded Content Policy</a> and{" "}</>}
      <a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noreferrer">Music Usage Confirmation</a>.
      {" "}{sendTo === "live" ? "After it posts, TikTok may take a few minutes to process the video before it appears on the profile." : "TikTok may take a few minutes to process the video before it appears in your drafts."}
    </p>
    <div className="review-actions">
      <button className="status-chip" disabled={busy || !ready} onClick={() => onApprove(sendTo === "draft" ? {
        sendTo: "draft", privacyLevel: "", allowComment: false, allowDuet: false, allowStitch: false, yourBrand: false, brandedContent: false, disclose: false
      } : {
        privacyLevel, allowComment: allowComment && !creator.commentDisabled, allowDuet: allowDuet && !creator.duetDisabled,
        allowStitch: allowStitch && !creator.stitchDisabled, yourBrand, brandedContent, disclose
      })}>{actionLabel || (post.status === "approved" ? "Update TikTok settings" : "Approve for TikTok")}</button>
    </div>
  </div>;
}
