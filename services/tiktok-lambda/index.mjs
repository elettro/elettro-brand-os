import { SecretsManagerClient, GetSecretValueCommand, ListSecretsCommand, PutSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

// TikTok worker for Elettro OS. Runs outside the VPC (it needs open.tiktokapis.com) and is only
// invoked directly through IAM: no HTTP route points at it. Ways in:
//   an EventBridge schedule (every 15 min)   the tick: renew access tokens that expire within
//                                             12 hours, then send approved TikTok posts whose time
//                                             has come (planner claim-due-posts / finish-post)
//   { action: "refresh" }                     renew tokens only, on demand
//   { action: "post", brand, dropboxPath, caption?, mode? }
//                                             send a Dropbox video to the brand's TikTok:
//                                             mode "draft" (default) lands in the creator's TikTok
//                                             inbox to finish in the app; "direct" posts it
//   { action: "status", brand, publishId }    where a post is in TikTok's pipeline
//   { action: "revoke", brand }               Disconnect: withdraw Elettro OS's access at TikTok, so the
//                                             next Connect shows TikTok's consent screen again
//   { action: "creator-info", brand }         the account's name, avatar and allowed settings,
//                                             fresh from TikTok, for the Review page's TikTok card
// A photo carousel (placement "carousel", 2-35 images) goes through /post/publish/content/init/. TikTok takes photos
// only by URL (PULL_FROM_URL) and only from a domain/URL prefix verified in the TikTok developer portal, so each slide
// is first copied from Dropbox to the S3 bucket behind that domain (TIKTOK_PHOTO_BUCKET / TIKTOK_PHOTO_BASE_URL;
// scripts/tiktok-photo-host-setup.sh). Without those settings a carousel post fails with a clear message.
// TikTok access tokens last 24 hours; the 365-day refresh token renews them, and each refresh
// can hand back a new refresh token, so the whole token record is rewritten every time.

const secrets = new SecretsManagerClient({});
const lambda = new LambdaClient({});
const API_FUNCTION = process.env.API_FUNCTION_NAME || "elettro-brand-os-dev-api";
// TikTok approved the Direct Post audit (2026-12-30): scheduled posts go live with the settings saved on them.
// A post set to "Send to my TikTok drafts" is still a draft; TIKTOK_TICK_MODE=draft sends every post as a draft. One per tick.
const TICK_MODE = process.env.TIKTOK_TICK_MODE || "direct";
const POSTS_PER_TICK = 1;
const APP_SECRET = process.env.TIKTOK_OAUTH_SECRET_NAME || "elettro-brand-os-dev/tiktok-oauth";
const TOKEN_PREFIX = process.env.TIKTOK_TOKEN_SECRET_PREFIX || "elettro-brand-os-dev/tiktok/";
const DROPBOX_SECRET = process.env.DROPBOX_SECRET_NAME || "elettro-brand-os-dev/dropbox";
const API = "https://open.tiktokapis.com/v2";
const TOKEN_URL = `${API}/oauth/token/`;
// Renew when less than this is left; with a 6-hour schedule every token gets two tries.
const RENEW_WITHIN_MS = 12 * 3600 * 1000;
// Test switch: TIKTOK_PRIVACY=SELF_ONLY forces private posts over the reviewer's choice. Unset, posts use the privacy picked on the Review page.
const PRIVACY_OVERRIDE = process.env.TIKTOK_PRIVACY || "";
const BRANDS_ROOT = "/1---elettro-brand-os/brands/";
const MB = 1024 * 1024;
// Photo carousels: image host (a TikTok-verified domain in front of an S3 bucket), image count and text limits.
const PHOTO_BUCKET = process.env.TIKTOK_PHOTO_BUCKET || "";
const PHOTO_BASE_URL = (process.env.TIKTOK_PHOTO_BASE_URL || "").replace(/\/+$/, "");
const PHOTO_MIN = 2;
const PHOTO_MAX = 35;
const PHOTO_TITLE_MAX = 90;
const PHOTO_DESCRIPTION_MAX = 4000;
const PHOTO_TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };
// The planner placements this worker publishes.
const PLACEMENTS = ["video", "carousel"];
// TikTok chunks: 5-64 MB each, the last one may run up to 128 MB; videos up to 64 MB go in one piece.
const CHUNK = 10 * MB;

const result = (statusCode, payload) => ({ statusCode, ...payload });

export function needsRefresh(record, now = new Date()) {
  const expires = Date.parse(record?.accessExpiresAt || "");
  return !Number.isFinite(expires) || expires - now.getTime() < RENEW_WITHIN_MS;
}

// Fallbacks match TikTok's documented lifetimes when a response leaves them out.
function at(now, seconds, fallback) {
  const s = Number(seconds);
  return new Date(now.getTime() + (Number.isFinite(s) && s > 0 ? s : fallback) * 1000).toISOString();
}

export async function refreshRecord(record, app, now = new Date(), post = fetch) {
  if (!record?.refreshToken) throw new Error("no refresh token stored");
  const response = await post(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_key: app.clientKey, client_secret: app.clientSecret, grant_type: "refresh_token", refresh_token: record.refreshToken
    })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.error || !body.access_token) {
    throw new Error(`TikTok refresh failed: ${body.error_description || body.error || response.status}`);
  }
  return {
    ...record,
    accessToken: body.access_token,
    accessExpiresAt: at(now, body.expires_in, 86_400),
    refreshToken: body.refresh_token || record.refreshToken,
    refreshExpiresAt: body.refresh_token ? at(now, body.refresh_expires_in, 31_536_000) : record.refreshExpiresAt,
    scope: body.scope || record.scope,
    refreshedAt: now.toISOString()
  };
}

async function secretJson(SecretId) {
  const secret = await secrets.send(new GetSecretValueCommand({ SecretId }));
  return JSON.parse(secret.SecretString || "{}");
}

async function tokenSecretNames() {
  const names = [];
  let NextToken;
  do {
    const page = await secrets.send(new ListSecretsCommand({ Filters: [{ Key: "name", Values: [TOKEN_PREFIX] }], NextToken }));
    for (const s of page.SecretList || []) if (s.Name?.startsWith(TOKEN_PREFIX)) names.push(s.Name);
    NextToken = page.NextToken;
  } while (NextToken);
  return names;
}

export async function refreshAll(now = new Date()) {
  const app = await secretJson(APP_SECRET);
  if (!app.clientKey || !app.clientSecret) throw new Error(`${APP_SECRET} needs "clientKey" and "clientSecret"`);
  const accounts = [];
  for (const SecretId of await tokenSecretNames()) {
    const record = await secretJson(SecretId);
    const handle = record.username ? "@" + record.username : record.openId;
    // A disconnected account has no tokens left to renew; Connect writes a fresh record.
    if (record.revokedAt) continue;
    if (!needsRefresh(record, now)) { accounts.push({ handle, refreshed: false, accessExpiresAt: record.accessExpiresAt }); continue; }
    try {
      const next = await refreshRecord(record, app, now);
      await secrets.send(new PutSecretValueCommand({ SecretId, SecretString: JSON.stringify(next) }));
      accounts.push({ handle, refreshed: true, accessExpiresAt: next.accessExpiresAt });
    } catch (error) {
      // One revoked account must not stop the others; the brand reconnects from /connections.
      console.error("TikTok refresh failed:", handle, error?.message);
      accounts.push({ handle, refreshed: false, error: error?.message || "Refresh failed" });
    }
  }
  const summary = { ok: accounts.every((a) => !a.error), accounts };
  console.log("TikTok refresh", JSON.stringify(summary));
  return summary;
}

// Validates a post request, or throws with a readable reason.
export function postRequest(event) {
  const brand = String(event.brand || "");
  if (!/^[a-z0-9-]{2,40}$/.test(brand)) throw new Error("brand must be a brand slug such as stashbox");
  const dropboxPath = String(event.dropboxPath || "").replace(/\\/g, "/");
  if (!dropboxPath.toLowerCase().startsWith(BRANDS_ROOT) || dropboxPath.split("/").some((s) => s === ".." || s === ".")) {
    throw new Error(`dropboxPath must be inside ${BRANDS_ROOT}`);
  }
  if (!/\.(mp4|mov|webm)$/i.test(dropboxPath)) throw new Error("dropboxPath must be an .mp4, .mov or .webm video");
  const caption = String(event.caption || "");
  if (caption.length > 2200) throw new Error("caption allows up to 2200 characters");
  const mode = event.mode || "draft";
  if (!["draft", "direct"].includes(mode)) throw new Error('mode must be "draft" or "direct"');
  return { brand, dropboxPath, caption, mode };
}

export function chunkPlan(size) {
  if (!Number.isFinite(size) || size <= 0) throw new Error("video is empty");
  // Small enough to hold in one piece; bigger videos go in CHUNK-sized parts so the worker's memory
  // use stays flat however long the clip is (a 30-64 MB single chunk ran the 256 MB Lambda out of memory).
  // The remainder rides on the last chunk, so it stays under 2 × CHUNK; a single chunk is the whole file.
  const count = Math.floor(size / CHUNK);
  return count <= 1 ? { chunkSize: size, count: 1 } : { chunkSize: CHUNK, count };
}

// TikTok wraps every answer as { data, error: { code, message, log_id } }; code "ok" means success.
async function tiktok(path, accessToken, body) {
  const response = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json; charset=UTF-8" },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(30000)
  });
  const out = await response.json().catch(() => ({}));
  if (!response.ok || (out.error?.code && out.error.code !== "ok")) {
    throw new Error(`TikTok ${path} failed: ${out.error?.code || response.status}${out.error?.message ? " — " + out.error.message : ""}`);
  }
  return out.data || {};
}

// A brand can have more than one stored login: a reconnect can bring a new open_id, and the old record stays behind
// (EOS-BUG-0012). Newest connection first, disconnected ones left out.
export function brandLogins(entries, brand) {
  return entries
    .filter(({ record }) => record.brand === brand && !record.revokedAt)
    .sort((a, b) => (Date.parse(b.record.connectedAt) || 0) - (Date.parse(a.record.connectedAt) || 0));
}

// The first login that TikTok still accepts. Only a dead login moves on to the next one; a network error is not a dead login.
export async function firstWorkingLogin(entries, renew) {
  let dead;
  for (const entry of entries) {
    try { return await renew(entry); } catch (error) {
      if (!DEAD_LOGIN.test(String(error?.message || ""))) throw error;
      dead ||= error;
    }
  }
  if (dead) throw dead;
  return null;
}

async function tokenRecords(names) {
  const entries = [];
  for (const SecretId of names) entries.push({ SecretId, record: await secretJson(SecretId) });
  return entries;
}

async function renewIfNeeded({ SecretId, record }) {
  if (!needsRefresh(record)) return record;
  const next = await refreshRecord(record, await secretJson(APP_SECRET));
  await secrets.send(new PutSecretValueCommand({ SecretId, SecretString: JSON.stringify(next) }));
  return next;
}

// The token record for a brand (manual posts, account settings) or an open_id (planner posts), renewed first when
// it is close to expiring.
async function brandAccount(brand, openId) {
  const names = await tokenSecretNames();
  const entries = openId
    ? (await tokenRecords(names.filter((n) => n === TOKEN_PREFIX + openId))).filter(({ record }) => !record.revokedAt)
    : brandLogins(await tokenRecords(names), brand);
  const account = await firstWorkingLogin(entries, renewIfNeeded);
  if (account) return account;
  throw new Error(`No TikTok account is connected for ${openId || brand}`);
}

async function dropboxAccessToken() {
  const config = await secretJson(DROPBOX_SECRET);
  const refreshToken = config.refresh_token || config.refreshToken;
  const appKey = config.app_key || config.appKey;
  const appSecret = config.app_secret || config.appSecret;
  if (!refreshToken || !appKey || !appSecret) throw new Error("Dropbox OAuth refresh configuration is incomplete");
  const response = await fetch("https://api.dropboxapi.com/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: appKey, client_secret: appSecret }),
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error(`Dropbox refresh failed (HTTP ${response.status})`);
  return (await response.json()).access_token;
}

// A short-lived direct link we can read in byte ranges, plus the file size.
async function dropboxFile(path) {
  const token = await dropboxAccessToken();
  const response = await fetch("https://api.dropboxapi.com/2/files/get_temporary_link", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ path }),
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error(`Dropbox could not open ${path} (HTTP ${response.status}: ${(await response.text()).slice(0, 200)})`);
  const { link, metadata } = await response.json();
  return { link, size: Number(metadata.size), name: metadata.name };
}

async function sendChunks(uploadUrl, file, plan) {
  for (let i = 0; i < plan.count; i++) {
    const start = i * plan.chunkSize;
    const end = i === plan.count - 1 ? file.size - 1 : start + plan.chunkSize - 1;
    const part = await fetch(file.link, { headers: { range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(300000) });
    const bytes = Buffer.from(await part.arrayBuffer());
    if (!part.ok || bytes.length !== end - start + 1) throw new Error(`Dropbox read failed at byte ${start} (HTTP ${part.status})`);
    const response = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "content-type": "video/mp4", "content-range": `bytes ${start}-${end}/${file.size}` },
      body: bytes,
      signal: AbortSignal.timeout(300000)
    });
    if (!response.ok) throw new Error(`TikTok upload failed at byte ${start} (HTTP ${response.status}: ${(await response.text()).slice(0, 300)})`);
  }
}

// post_info for a direct post from the settings the creator picked on the Review page.
export function postInfo(settings, caption, override = PRIVACY_OVERRIDE) {
  if (!settings?.privacyLevel) throw new Error("No TikTok settings: approve this post from its TikTok card on the Review page");
  return {
    title: caption, privacy_level: override || settings.privacyLevel,
    disable_comment: settings.allowComment !== true, disable_duet: settings.allowDuet !== true, disable_stitch: settings.allowStitch !== true,
    brand_organic_toggle: settings.yourBrand === true, brand_content_toggle: settings.brandedContent === true
  };
}

// TikTok's creator_info limit on video length for this account. The Review card already blocks a
// longer clip; this refuses it again on the server so a call that skips the card cannot send it.
export function checkDuration(creator, durationSec) {
  const max = Number(creator?.max_video_post_duration_sec);
  const length = Number(durationSec);
  if (Number.isFinite(max) && max > 0 && Number.isFinite(length) && length > max) {
    throw new Error(`This clip is ${Math.round(length)}s; TikTok allows up to ${max}s for this account`);
  }
}

const PRIVACY_LEVELS = ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"];

// A manual post: the TikTok card's choices from the Connections page ({ settings }), or for a bare
// console test a private post with interactions on.
export function manualSettings(event) {
  const s = event.settings && typeof event.settings === "object" ? event.settings : null;
  // A draft needs no posting settings: the creator picks them in TikTok when finishing it.
  if (s?.sendTo === "draft") return { sendTo: "draft" };
  if (!s) return { privacyLevel: String(event.privacyLevel || "SELF_ONLY"), allowComment: true, allowDuet: true, allowStitch: true };
  if (!PRIVACY_LEVELS.includes(s.privacyLevel)) throw new Error("Choose who can view this TikTok post");
  const settings = {
    privacyLevel: s.privacyLevel, allowComment: s.allowComment === true, allowDuet: s.allowDuet === true, allowStitch: s.allowStitch === true,
    yourBrand: s.yourBrand === true, brandedContent: s.brandedContent === true
  };
  if (settings.brandedContent && settings.privacyLevel === "SELF_ONLY") throw new Error("Branded content can't be private");
  return settings;
}

// TikTok's revoke endpoint ends the account's authorization of the app (all its tokens).
export async function revokeRecord(record, app, post = fetch) {
  if (!record?.accessToken) throw new Error("no access token stored");
  const response = await post(`${API}/oauth/revoke/`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_key: app.clientKey, client_secret: app.clientSecret, token: record.accessToken })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.error) throw new Error(`TikTok revoke failed: ${body.error_description || body.error || response.status}`);
}

// TikTok's answer when the stored login no longer works (refresh_token or access_token rejected).
const DEAD_LOGIN = /invalid or expired|invalid_grant|access_token_invalid|token is invalid/i;

// Revoke the grant at TikTok. If TikTok already rejects the stored login, there is no access left
// to withdraw, so that counts as disconnected; anything else (network, 5xx) still fails.
export async function revokeTokens(record, app, { refresh = refreshRecord, revoke = revokeRecord, now = new Date() } = {}) {
  try {
    // An access token that already lapsed can't be revoked; renew it first so TikTok drops the grant.
    const current = needsRefresh(record, now) ? await refresh(record, app, now) : record;
    await revoke(current, app);
    return { alreadyInvalid: false };
  } catch (error) {
    if (DEAD_LOGIN.test(String(error?.message || ""))) return { alreadyInvalid: true };
    throw error;
  }
}

// Disconnect covers every stored login of the brand, so an old dead record can't hide a working one.
async function revokeBrand(brand) {
  const app = await secretJson(APP_SECRET);
  const entries = brandLogins(await tokenRecords(await tokenSecretNames()), brand);
  if (!entries.length) return { revoked: false, note: `No connected TikTok account for ${brand}` };
  let alreadyInvalid = true;
  for (const { SecretId, record } of entries) {
    const outcome = await revokeTokens(record, app);
    alreadyInvalid &&= outcome.alreadyInvalid;
    await secrets.send(new PutSecretValueCommand({ SecretId, SecretString: JSON.stringify({
      openId: record.openId, username: record.username, brand, revokedAt: new Date().toISOString()
    }) }));
  }
  const { record } = entries[0];
  return { handle: record.username ? "@" + record.username : record.openId, revoked: true, alreadyInvalid };
}

async function creatorInfo(brand) {
  const account = await brandAccount(String(brand || ""));
  const c = await tiktok("/post/publish/creator_info/query/", account.accessToken);
  return {
    username: c.creator_username || account.username || null, nickname: c.creator_nickname || null, avatarUrl: c.creator_avatar_url || null,
    privacyLevelOptions: c.privacy_level_options || [], commentDisabled: c.comment_disabled === true,
    duetDisabled: c.duet_disabled === true, stitchDisabled: c.stitch_disabled === true, maxVideoPostDurationSec: c.max_video_post_duration_sec || null
  };
}

// TikTok accepts 23-60 frames per second and only says so after the whole upload (frame_rate_check_failed).
const FPS_MIN = 23;
const FPS_MAX = 60;
const MAX_MOOV = 32 * MB;

function* boxes(buffer, start = 0, end = buffer.length) {
  for (let at = start; at + 8 <= end;) {
    let size = buffer.readUInt32BE(at), head = 8;
    if (size === 1) { if (at + 16 > end) return; size = Number(buffer.readBigUInt64BE(at + 8)); head = 16; }
    if (size === 0) size = end - at;
    if (size < head || at + size > end) return;
    yield { type: buffer.toString("latin1", at + 4, at + 8), start: at + head, end: at + size };
    at += size;
  }
}

/** Average frame rate of the video track from an MP4/MOV "moov" box body, or null when it can't be read. */
export function frameRateOf(moov) {
  const child = (box, type) => { for (const b of boxes(moov, box.start, box.end)) if (b.type === type) return b; return null; };
  for (const trak of boxes(moov)) {
    if (trak.type !== "trak") continue;
    const mdia = child(trak, "mdia"), hdlr = mdia && child(mdia, "hdlr"), mdhd = mdia && child(mdia, "mdhd");
    if (!hdlr || !mdhd || moov.toString("latin1", hdlr.start + 8, hdlr.start + 12) !== "vide") continue;
    const minf = child(mdia, "minf"), stbl = minf && child(minf, "stbl"), stts = stbl && child(stbl, "stts");
    if (!stts) return null;
    const timescale = moov.readUInt32BE(mdhd.start + (moov[mdhd.start] === 1 ? 20 : 12));
    let frames = 0, ticks = 0;
    for (let i = 0, at = stts.start + 8, n = moov.readUInt32BE(stts.start + 4); i < n && at + 8 <= stts.end; i += 1, at += 8) {
      const count = moov.readUInt32BE(at);
      frames += count; ticks += count * moov.readUInt32BE(at + 4);
    }
    return frames && ticks && timescale ? (frames * timescale) / ticks : null;
  }
  return null;
}

/** Reads only the headers of the file. Null when unknown (WebM, fragmented MP4, a failed read): TikTok then decides. */
export async function videoFrameRate(file, get = fetch) {
  const read = async (from, to) => {
    const response = await get(file.link, { headers: { range: `bytes=${from}-${to}` }, signal: AbortSignal.timeout(30000) });
    // Without a 206 the server is sending the whole file; never pull that into memory.
    if (response.status !== 206) { await response.body?.cancel?.(); throw new Error(`range read answered ${response.status}`); }
    return Buffer.from(await response.arrayBuffer());
  };
  try {
    for (let at = 0, i = 0; at + 8 <= file.size && i < 50; i += 1) {
      const head = await read(at, Math.min(at + 15, file.size - 1));
      let size = head.readUInt32BE(0), skip = 8;
      if (size === 1) { size = Number(head.readBigUInt64BE(8)); skip = 16; }
      if (size === 0) size = file.size - at;
      if (size < skip) return null;
      if (head.toString("latin1", 4, 8) === "moov") return size > MAX_MOOV ? null : frameRateOf(await read(at + skip, at + size - 1));
      at += size;
    }
  } catch (error) { console.warn("TikTok frame rate not read:", error?.message); }
  return null;
}

export function checkFrameRate(fps) {
  // Half a frame of slack: 22.98 or 60.02 is a rounding matter, 15 is not.
  if (fps === null || (fps >= FPS_MIN - 0.5 && fps <= FPS_MAX + 0.5)) return;
  throw new Error(`This video runs at ${Math.round(fps * 100) / 100} frames per second; TikTok needs ${FPS_MIN} to ${FPS_MAX}. Export it at 30 and link it as the TikTok version`);
}

async function postVideo(request) {
  const [account, file] = await Promise.all([brandAccount(request.brand, request.openId), dropboxFile(request.dropboxPath)]);
  checkFrameRate(await videoFrameRate(file));
  const plan = chunkPlan(file.size);
  const source_info = { source: "FILE_UPLOAD", video_size: file.size, chunk_size: plan.chunkSize, total_chunk_count: plan.count };
  let init;
  if (request.mode === "direct") {
    // TikTok requires a fresh creator_info query before every direct post.
    const creator = await tiktok("/post/publish/creator_info/query/", account.accessToken);
    checkDuration(creator, request.durationSec);
    const post_info = postInfo(request.settings, request.caption);
    if (!(creator.privacy_level_options || []).includes(post_info.privacy_level)) {
      throw new Error(`TikTok does not allow ${post_info.privacy_level} for ${account.username || account.openId} (options: ${(creator.privacy_level_options || []).join(", ")})`);
    }
    // Interactions the creator turned off in the TikTok app stay off.
    if (creator.comment_disabled) post_info.disable_comment = true;
    if (creator.duet_disabled) post_info.disable_duet = true;
    if (creator.stitch_disabled) post_info.disable_stitch = true;
    // TikTok's "AI-generated content" label, required for realistic AI-made video.
    if (request.aigc === true) post_info.is_aigc = true;
    init = await tiktok("/post/publish/video/init/", account.accessToken, { post_info, source_info });
  } else {
    init = await tiktok("/post/publish/inbox/video/init/", account.accessToken, { source_info });
  }
  await sendChunks(init.upload_url, file, plan);
  const status = await tiktok("/post/publish/status/fetch/", account.accessToken, { publish_id: init.publish_id }).catch((error) => ({ status: "UNKNOWN", error: error.message }));
  return {
    handle: account.username ? "@" + account.username : account.openId, mode: request.mode, file: file.name, bytes: file.size,
    publishId: init.publish_id, status: status.status, failReason: status.fail_reason || undefined
  };
}

// A planner carousel as a photo-post request: 2-35 safe JPEG/WebP slides, caption plus hashtags as the description.
export function photoRequestFromPost(post, mode) {
  const slides = Array.isArray(post.slides) ? post.slides : [];
  if (slides.length < PHOTO_MIN || slides.length > PHOTO_MAX) {
    throw new Error(`a TikTok photo carousel needs ${PHOTO_MIN}-${PHOTO_MAX} images; this one has ${slides.length}`);
  }
  const slidePaths = slides.map((slide) => {
    const path = String(slide.dropboxPath || "").replace(/\\/g, "/");
    if (!path.toLowerCase().startsWith(BRANDS_ROOT) || path.split("/").some((part) => part === ".." || part === ".")) throw new Error(`dropboxPath must be inside ${BRANDS_ROOT}`);
    if (!PHOTO_TYPES[path.split(".").pop().toLowerCase()]) throw new Error("every TikTok carousel slide must be a .jpg, .jpeg or .webp image");
    return path;
  });
  if (!["draft", "direct"].includes(mode)) throw new Error('mode must be "draft" or "direct"');
  const tags = (post.hashtags || []).map((h) => String(h).replace(/^#/, "").trim()).filter(Boolean);
  const description = [post.caption, tags.map((t) => `#${t}`).join(" ")].map((part) => String(part || "").trim()).filter(Boolean).join("\n\n").slice(0, PHOTO_DESCRIPTION_MAX);
  if (!description) throw new Error("the planned post has no caption");
  const title = String(post.title || description.split("\n")[0]).trim().slice(0, PHOTO_TITLE_MAX);
  return { brand: "planner", slidePaths, title, description, mode, openId: String(post.channelId || ""), settings: post.tiktok || null, aigc: post.synthetic === true, postId: String(post.id || "") };
}

// The /post/publish/content/init/ body: a draft needs only the text, a direct post also the creator's choices.
export function photoPayload(request, urls, creator) {
  const source_info = { source: "PULL_FROM_URL", photo_cover_index: 0, photo_images: urls };
  const post_info = { title: request.title, description: request.description };
  if (request.mode !== "direct") return { media_type: "PHOTO", post_mode: "MEDIA_UPLOAD", post_info, source_info };
  const settings = postInfo(request.settings, request.title);
  if (!(creator?.privacy_level_options || []).includes(settings.privacy_level)) {
    throw new Error(`TikTok does not allow ${settings.privacy_level} here (options: ${(creator?.privacy_level_options || []).join(", ")})`);
  }
  // Interactions the creator turned off in the TikTok app stay off. Photo posts have no duet or stitch.
  return {
    media_type: "PHOTO", post_mode: "DIRECT_POST", source_info,
    post_info: {
      ...post_info, privacy_level: settings.privacy_level, disable_comment: settings.disable_comment || creator?.comment_disabled === true,
      auto_add_music: false, brand_organic_toggle: settings.brand_organic_toggle, brand_content_toggle: settings.brand_content_toggle
    },
    ...(request.aigc === true ? { is_aigc: true } : {})
  };
}

let s3;
// Copies each slide from Dropbox to the verified image host and returns the public URLs, in order.
export async function hostImages(request, deps = {}) {
  const { bucket = PHOTO_BUCKET, baseUrl = PHOTO_BASE_URL, link = async (path) => (await dropboxFile(path)).link,
    get = fetch, put = (params) => (s3 ||= new S3Client({})).send(new PutObjectCommand(params)), stamp = Date.now() } = deps;
  if (!bucket || !baseUrl) throw new Error("TikTok photo carousels need the verified image host: set TIKTOK_PHOTO_BUCKET and TIKTOK_PHOTO_BASE_URL (scripts/tiktok-photo-host-setup.sh)");
  const urls = [];
  for (const [i, path] of request.slidePaths.entries()) {
    const ext = path.split(".").pop().toLowerCase();
    const source = await get(await link(path), { signal: AbortSignal.timeout(60000) });
    if (!source.ok) throw new Error(`Dropbox download failed (HTTP ${source.status})`);
    const key = `tiktok/${request.postId || stamp}-${stamp}/${i + 1}.${ext === "jpeg" ? "jpg" : ext}`;
    await put({ Bucket: bucket, Key: key, Body: Buffer.from(await source.arrayBuffer()), ContentType: PHOTO_TYPES[ext], CacheControl: "public, max-age=86400" });
    urls.push(`${baseUrl}/${key}`);
  }
  return urls;
}

export async function postPhotos(request, deps = {}) {
  const { account = () => brandAccount(request.brand, request.openId), host = (r) => hostImages(r), call = tiktok } = deps;
  const urls = await host(request);
  const who = await account();
  // TikTok requires a fresh creator_info query before every direct post.
  const creator = request.mode === "direct" ? await call("/post/publish/creator_info/query/", who.accessToken) : null;
  const init = await call("/post/publish/content/init/", who.accessToken, photoPayload(request, urls, creator));
  return { handle: who.username ? "@" + who.username : who.openId, mode: request.mode, images: urls.length, publishId: init.publish_id };
}

async function postStatus(brand, publishId) {
  if (!/^[A-Za-z0-9_.~-]{4,200}$/.test(String(publishId || ""))) throw new Error("publishId is required");
  const account = await brandAccount(String(brand || ""));
  const status = await tiktok("/post/publish/status/fetch/", account.accessToken, { publish_id: publishId });
  return { publishId, status: status.status, failReason: status.fail_reason || undefined, postIds: status.publicaly_available_post_id || [] };
}

// A planner post as a post request: caption plus hashtags, TikTok's 2200-character limit.
export function requestFromPost(post, mode) {
  const tags = (post.hashtags || []).map((h) => String(h).replace(/^#/, "").trim()).filter(Boolean);
  const caption = [post.caption, tags.map((t) => `#${t}`).join(" ")].map((p) => String(p || "").trim()).filter(Boolean).join("\n\n");
  return {
    // The approver's choice wins: "Send to my TikTok drafts" is a draft even after the audit passes.
    ...postRequest({ brand: "planner", dropboxPath: post.dropboxPath, caption: caption.slice(0, 2200), mode: post.tiktok?.sendTo === "draft" ? "draft" : mode }),
    openId: String(post.channelId || ""), settings: post.tiktok || null, aigc: post.synthetic === true
  };
}

async function api(payload) {
  const response = await lambda.send(new InvokeCommand({ FunctionName: API_FUNCTION, Payload: Buffer.from(JSON.stringify(payload)) }));
  const out = JSON.parse(Buffer.from(response.Payload || []).toString() || "{}");
  if (response.FunctionError) throw new Error(`${payload.action} crashed: ${out.errorMessage || response.FunctionError}`);
  return { statusCode: out.statusCode, ...JSON.parse(out.body || "{}") };
}

/**
 * Daily login check: claim-due-posts lists the accounts due (once a day, after 7 AM New York) and the dev API keeps the
 * outcome for the warning banner. Runs inside the tick so no second process refreshes a login at the same moment.
 */
export async function checkLogins(destination, ids, probe, callApi = api) {
  if (!ids?.length) return;
  const results = [];
  for (const id of ids) {
    try { await probe(id); results.push({ id, ok: true }); } catch (error) { results.push({ id, ok: false, error: error?.message || "Login check failed" }); }
  }
  await callApi({ action: "record-login-checks", destination, results }).catch((error) => console.error("Login check not saved:", error?.message));
}

async function publishingTick() {
  const claimed = await api({ action: "claim-due-posts", destination: "tiktok", placements: PLACEMENTS, limit: POSTS_PER_TICK, retryStuck: true });
  if (!claimed.ok) throw new Error(`claim-due-posts failed: ${claimed.error}`);
  const published = [];
  for (const post of claimed.posts) {
    let outcome;
    try {
      const sent = post.placement === "carousel" ? await postPhotos(photoRequestFromPost(post, TICK_MODE)) : await postVideo(requestFromPost(post, TICK_MODE));
      // TikTok gives a publish_id at once; the public post id only exists after the creator
      // finishes a draft (or after a direct post is processed), so the ledger keeps the publish_id.
      outcome = { externalPostId: sent.publishId };
    } catch (error) {
      console.error("Scheduled TikTok post failed:", post.id, error?.message);
      outcome = { error: error?.message || "Post failed" };
    }
    await api({ action: "finish-post", id: post.id, ...outcome });
    published.push({ id: post.id, ...outcome });
  }
  await checkLogins("tiktok", claimed.loginChecks, (id) => brandAccount(null, id), api);
  return { missed: claimed.missed, stuck: claimed.stuck, published };
}

export async function handler(event = {}) {
  if (event.requestContext || event.rawPath) return result(403, { ok: false, error: "Direct invoke only" });
  if (event.source === "aws.events" || event.action === "tick") {
    // Tokens first, so a post never goes out on an expired token; a refresh failure doesn't stop posting.
    const refresh = await refreshAll().catch((error) => ({ ok: false, error: error?.message }));
    try {
      const tick = await publishingTick();
      console.log("TikTok tick", JSON.stringify(tick));
      return result(200, { ok: refresh.ok !== false, refresh, ...tick });
    } catch (error) {
      console.error("TikTok tick failed:", error?.message);
      return result(502, { ok: false, refresh, error: error?.message || "Tick failed" });
    }
  }
  if (event.action === "refresh") {
    try { return result(200, await refreshAll()); } catch (error) {
      console.error("TikTok refresh run failed:", error?.message);
      return result(502, { ok: false, error: error?.message || "Refresh failed" });
    }
  }
  if (event.action === "post") {
    let request;
    try { request = postRequest(event); } catch (error) { return result(400, { ok: false, error: error.message }); }
    try {
      const posted = await postVideo({ ...request, durationSec: Number(event.durationSec) || null, settings: manualSettings(event) });
      console.log("TikTok post", JSON.stringify(posted));
      return result(200, { ok: true, ...posted });
    } catch (error) {
      console.error("TikTok post failed:", error?.message);
      return result(502, { ok: false, error: error?.message || "Post failed" });
    }
  }
  if (event.action === "revoke") {
    try { return result(200, { ok: true, ...(await revokeBrand(String(event.brand || ""))) }); } catch (error) {
      console.error("TikTok revoke failed:", error?.message);
      return result(502, { ok: false, error: error?.message || "Revoke failed" });
    }
  }
  if (event.action === "creator-info") {
    try { return result(200, { ok: true, ...(await creatorInfo(event.brand)) }); } catch (error) {
      return result(502, { ok: false, error: error?.message || "TikTok account lookup failed" });
    }
  }
  if (event.action === "status") {
    try { return result(200, { ok: true, ...(await postStatus(event.brand, event.publishId)) }); } catch (error) {
      return result(502, { ok: false, error: error?.message || "Status check failed" });
    }
  }
  return result(400, { ok: false, error: "Unknown action" });
}
