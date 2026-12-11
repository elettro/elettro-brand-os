// Elettro MultiCam intake (2026-11-01). Spec: docs/multicam/ELETTRO-MULTICAM-SPEC.md
//
// A host (the owner, signed in to Elettro OS) opens a session for a brand and shows its 6-digit code (and a QR that
// carries it). Anyone in the room types or scans it and uploads their phone clips for a song straight to S3 (presigned multipart, no AWS keys on the phone).
// The host sees which angles arrived and taps "Make it", which records the request (the auto-edit worker is Phase 3).
//
// One HTTP route, POST /multicam, behind the shared connect key like every other route. The web app calls it from two
// server-side proxies: /api/multicam/host (owner session; host ops) and /api/multicam/band (public; band ops, which
// all need a valid open session code). The session code is the band's only credential, so every band op checks it.
// Tables are created by the IAM-only action setup-multicam-tables-20261101 (dry run unless mode:"apply").
//
// Stashbox app (2026-12-03, Dean): any signed-in Stashbox Radio app user can film for a public session. A third proxy,
// /api/multicam/app, verifies the Stashbox Cognito access token and passes the user's id as appUser; app ops are
// scoped to that user and to the brand the proxy pins. The host can mark a session public, cue "Start song" (every
// phone with the camera open counts down and records), hide clips and block a user. Public sessions keep taking app
// uploads for some days after the show (uploadsUntil), so people can add clips to songs that are already done.

import { createHash, randomInt, randomUUID } from "node:crypto";
import {
  S3Client, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand, HeadObjectCommand, GetObjectCommand, PutObjectCommand, DeleteObjectCommand
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

// ---------- pure helpers (unit-tested in tests/multicam.test.mjs) ----------

// Join codes (2026-12-11, Dean): six digits, typed on the band page (os.elettro.com/mc) or in the Stashbox app's
// "Scan the band's QR code" box, or carried by the host's QR. Sessions made before then keep their 10-character code
// until they end, so normalizeCode still accepts that form.
export const CODE_LENGTH = 6;
const LEGACY_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L
const LEGACY_CODE_LENGTH = 10;
// Six digits are guessable, so wrong codes are counted per caller (a hash of the phone's IP, else the app user):
// after CODE_MISS_LIMIT misses in CODE_MISS_WINDOW_SECONDS every code is refused until the window ends.
export const CODE_MISS_LIMIT = 10;
export const CODE_MISS_WINDOW_SECONDS = 600;
export const MAX_CLIP_BYTES = 20 * 1024 ** 3;         // 20 GiB, far above a 4K30 song
export const MIN_PART_BYTES = 16 * 1024 ** 2;         // 16 MiB parts; S3 minimum is 5 MiB
export const MAX_PARTS = 10000;                       // S3 limit
export const MAX_CLIPS_PER_SESSION = 500;
export const MAX_SONGS_PER_SESSION = 60;
export const DEFAULT_SESSION_HOURS = 18;
export const PART_URL_SECONDS = 6 * 3600;
export const DEFAULT_ANGLES = ["Wide", "Drums", "Guitar", "Bass", "Keys", "Singer", "Crowd", "Roaming"];
// One phone may roll through several songs in one file (Dean, 2026-11-01). Those clips go under this session-level
// "song"; every real song counts them as candidates, and the auto-edit (Phase 3) cuts each song out of them by audio.
export const LONG_TAKE_TITLE = "Several songs (long take)";
export const LONG_TAKE_SLUG = "several-songs-long-take";

const VIDEO_EXT = ["mp4", "mov", "m4v", "webm", "3gp", "mkv"];
const AUDIO_EXT = ["wav", "m4a", "mp3", "aac", "aif", "aiff", "flac"];

export function newSessionCode(pick = () => randomInt(0, 10 ** CODE_LENGTH)) {
  return String(pick()).padStart(CODE_LENGTH, "0");
}

export function normalizeCode(value) {
  const code = String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (code.length === CODE_LENGTH && /^\d+$/.test(code)) return code;
  if (code.length === LEGACY_CODE_LENGTH && [...code].every((ch) => LEGACY_CODE_ALPHABET.includes(ch))) return code;
  return null;
}

// Who is guessing: the phone's IP (passed by the web proxies, never by the phone itself), hashed so no IP is stored.
export function codeGuesser({ clientIp, appUser } = {}) {
  const ip = String(clientIp || "").trim().slice(0, 64);
  if (ip) return "ip:" + createHash("sha256").update(ip).digest("hex").slice(0, 32);
  const user = cleanAppUser(appUser);
  return user ? "app:" + user : null;
}

// Refuses a caller who has used up their wrong guesses, even when this code is right. A missing table (setup not
// re-run yet) only logs: joining must not break because of the guard.
async function checkCodeGuesses(client, guesser, now) {
  if (!guesser) return;
  const window = Math.floor(now.getTime() / 1000 / CODE_MISS_WINDOW_SECONDS);
  try {
    const row = (await client.query(`SELECT "n" FROM "MultiCamCodeMiss" WHERE "guesser"=$1 AND "window"=$2`, [guesser, window])).rows[0];
    if (row && Number(row.n) >= CODE_MISS_LIMIT) throw new Bad(429, "Too many wrong codes. Wait a few minutes and try again.");
  } catch (error) {
    if (error instanceof Bad) throw error;
    console.warn("[multicam] code guard unavailable", error?.code || error?.name);
  }
}

async function countCodeMiss(client, guesser, now) {
  if (!guesser) return;
  const window = Math.floor(now.getTime() / 1000 / CODE_MISS_WINDOW_SECONDS);
  try {
    await client.query(
      `INSERT INTO "MultiCamCodeMiss" ("guesser","window","n") VALUES ($1,$2,1)
       ON CONFLICT ("guesser","window") DO UPDATE SET "n"="MultiCamCodeMiss"."n"+1`,
      [guesser, window]
    );
    await client.query(`DELETE FROM "MultiCamCodeMiss" WHERE "window" < $1`, [window - 144]);
  } catch (error) {
    console.warn("[multicam] code guard unavailable", error?.code || error?.name);
  }
}

export function slug(value, max = 40) {
  return String(value || "")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .slice(0, max).replace(/-+$/g, "");
}

// A person's name or an angle label: printable, trimmed, 1..max chars.
export function cleanLabel(value, max) {
  const text = String(value ?? "").replace(/[\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim();
  if (!text || text.length > max || !slug(text)) return null;
  return text;
}

export function isoDate(value) {
  const text = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const d = new Date(text + "T00:00:00Z");
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== text ? null : text;
}

// Dean writes dates as YYMMDD (261108); file and folder names follow him.
export function yymmdd(iso) { return iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10); }

export function clipExtension(filename) {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(String(filename || ""));
  const ext = m ? m[1].toLowerCase() : "";
  if (VIDEO_EXT.includes(ext)) return { ext, kind: "video" };
  if (AUDIO_EXT.includes(ext)) return { ext, kind: "audio" };
  return null;
}

// Part size so the whole file fits in S3's 10,000-part limit, rounded up to a whole MiB.
export function partPlan(size) {
  const mib = 1024 * 1024;
  const partSize = Math.max(MIN_PART_BYTES, Math.ceil(size / MAX_PARTS / mib) * mib);
  return { partSize, partCount: Math.ceil(size / partSize) };
}

// <brand>/<YYMMDD>-<location>-<id8>/ is the session folder; one folder per song inside it.
export function sessionFolder(session) {
  return `${yymmdd(session.sessionDate)}-${slug(session.location) || "session"}-${String(session.id).slice(0, 8)}`;
}

// 261108_studio-one_simple-twist_michael_drums_ab12cd.mp4
export function clipFilename({ sessionDate, location, songTitle, contributor, angle, ext, uniq }) {
  return [yymmdd(sessionDate), slug(location, 30) || "session", slug(songTitle, 40) || "song", slug(contributor, 24), slug(angle, 20), uniq].join("_") + "." + ext;
}

export function clipKey({ brandSlug, session, songSlug, filename }) {
  return `multicam/${brandSlug}/${sessionFolder(session)}/${songSlug}/${filename}`;
}

// The folder name Dean asked for once everyone has uploaded: 261108-studio-one-dean-michael-david-ron.
export function deliveryFolderName(session, contributors) {
  const names = [...new Set(contributors.map((c) => slug(c, 24)).filter(Boolean))];
  return [yymmdd(session.sessionDate), slug(session.location) || "session", ...names].join("-");
}

export function sessionIsOpen(session, now = new Date()) {
  return !!session && session.status === "open" && new Date(session.expiresAt).getTime() > now.getTime();
}

export function validParts(parts, partCount) {
  if (!Array.isArray(parts) || parts.length !== partCount) return null;
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const n = Number(parts[i]?.partNumber), etag = String(parts[i]?.etag || "");
    if (n !== i + 1 || !/^"?[A-Za-z0-9-]{1,80}"?$/.test(etag)) return null;
    out.push({ PartNumber: n, ETag: etag.startsWith('"') ? etag : `"${etag}"` });
  }
  return out;
}

// "Make it" carries a style prompt and the outputs to render (Dean, 2026-11-02). The prompt is free text for the
// editor (Claude today, the Phase 3 worker later); the outputs are a fixed menu so the worker can plan the render.
export const MAX_STYLE_CHARS = 1000;
export const MAX_SHORTS = 20;
export const QUALITIES = ["1080p", "1080p+4k", "4k"];
export const DEFAULT_OUTPUTS = { full: true, shorts: 3, stills: true, quality: "1080p" };

export function cleanStyle(value) {
  return String(value ?? "").replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, " ").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

// Returns { style, outputs } or throws a message for the host.
export function makeRequest(body) {
  const style = cleanStyle(body?.style);
  if (style.length > MAX_STYLE_CHARS) throw new Error(`Style prompt is too long (max ${MAX_STYLE_CHARS} characters)`);
  const raw = body?.outputs && typeof body.outputs === "object" ? body.outputs : {};
  const shorts = raw.shorts === undefined ? DEFAULT_OUTPUTS.shorts : Number(raw.shorts);
  if (!Number.isInteger(shorts) || shorts < 0 || shorts > MAX_SHORTS) throw new Error(`Shorts must be 0-${MAX_SHORTS}`);
  const quality = raw.quality === undefined ? DEFAULT_OUTPUTS.quality : String(raw.quality);
  if (!QUALITIES.includes(quality)) throw new Error("Quality must be 1080p, 1080p+4k or 4k");
  const outputs = {
    full: raw.full === undefined ? DEFAULT_OUTPUTS.full : raw.full === true,
    shorts,
    stills: raw.stills === undefined ? DEFAULT_OUTPUTS.stills : raw.stills === true,
    quality
  };
  if (!outputs.full && !outputs.shorts && !outputs.stills) throw new Error("Pick at least one thing to make");
  return { style: style || null, outputs };
}

// ---------- Stashbox app: public sessions, Start-song cue, late uploads (2026-12-03) ----------

export const DEFAULT_LATE_UPLOAD_DAYS = 14;
export const MAX_LATE_UPLOAD_DAYS = 60;
export const DEFAULT_COUNTDOWN_SECONDS = 5;
// A cue that nobody stopped stops counting as live after this long, so a forgotten cue can't keep phones recording.
export const LIVE_CUE_MAX_MINUTES = 20;
// The app uploads each clip as one presigned PUT through the phone's background uploader (S3's single-PUT limit is 5 GB;
// a 4K HEVC song is well under 1 GB). Retrying a failed clip asks for a fresh URL and sends the file again.
export const MAX_APP_CLIP_BYTES = 5 * 1000 ** 3;
export const MAX_APP_CLIPS_PER_USER = 40;            // per session
export const APP_URL_SECONDS = 12 * 3600;

// Which kinds of uploads a session takes now. live: the session is open (the show is on); late: a public session
// still within its upload window after the show. App users need public (or the session code from the QR).
export function sessionWindows(session, now = new Date()) {
  const live = sessionIsOpen(session, now);
  const late = !!session?.uploadsUntil && new Date(session.uploadsUntil).getTime() > now.getTime();
  return { live, late };
}

// The current "Start song" cue, or null. startAt is in server time; phones correct for their clock with serverTime.
export function liveCue(session, now = new Date()) {
  if (!session?.liveSongId || !session.liveStartAt || !sessionIsOpen(session, now)) return null;
  const startAt = new Date(session.liveStartAt);
  if (now.getTime() - startAt.getTime() > LIVE_CUE_MAX_MINUTES * 60 * 1000) return null;
  return { songId: session.liveSongId, startAt: startAt.toISOString() };
}

export function lateUploadDays(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_LATE_UPLOAD_DAYS;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_LATE_UPLOAD_DAYS) return null;
  return n;
}

// The Cognito "sub" the app proxy passes; anything else is refused before the database.
export function cleanAppUser(value) {
  const text = String(value ?? "");
  return /^[A-Za-z0-9-]{8,128}$/.test(text) ? text : null;
}

// ---------- database setup (IAM only) ----------

const TABLES_SQL = [
  `CREATE TABLE IF NOT EXISTS "MultiCamSession" (
    "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    "brandId" UUID NOT NULL REFERENCES "Brand"("id") ON DELETE CASCADE,
    "code" TEXT NOT NULL UNIQUE,
    "title" TEXT,
    "location" TEXT NOT NULL,
    "sessionDate" DATE NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS "MultiCamSession_brandId_sessionDate_idx" ON "MultiCamSession"("brandId","sessionDate")`,
  `CREATE TABLE IF NOT EXISTS "MultiCamSong" (
    "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    "sessionId" UUID NOT NULL REFERENCES "MultiCamSession"("id") ON DELETE CASCADE,
    "title" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'collecting',
    "makeRequestedAt" TIMESTAMP(3),
    "makeRequestedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE ("sessionId","slug")
  )`,
  `CREATE TABLE IF NOT EXISTS "MultiCamClip" (
    "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    "sessionId" UUID NOT NULL REFERENCES "MultiCamSession"("id") ON DELETE CASCADE,
    "songId" UUID NOT NULL REFERENCES "MultiCamSong"("id") ON DELETE CASCADE,
    "contributor" TEXT NOT NULL,
    "angle" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'video',
    "filename" TEXT NOT NULL,
    "originalName" TEXT,
    "contentType" TEXT,
    "sizeBytes" BIGINT NOT NULL,
    "partSize" INTEGER NOT NULL,
    "partCount" INTEGER NOT NULL,
    "bucket" TEXT NOT NULL,
    "s3Key" TEXT NOT NULL UNIQUE,
    "uploadId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'uploading',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3)
  )`,
  `CREATE INDEX IF NOT EXISTS "MultiCamClip_songId_status_idx" ON "MultiCamClip"("songId","status")`,
  // 2026-11-02: style prompt + outputs on Make it. Safe to re-run on the live tables.
  `ALTER TABLE "MultiCamSong" ADD COLUMN IF NOT EXISTS "makeStyle" TEXT`,
  `ALTER TABLE "MultiCamSong" ADD COLUMN IF NOT EXISTS "makeOutputs" JSONB`,
  // 2026-12-03: Stashbox app (public sessions, Start-song cue, late uploads, hide and block).
  `ALTER TABLE "MultiCamSession" ADD COLUMN IF NOT EXISTS "public" BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE "MultiCamSession" ADD COLUMN IF NOT EXISTS "uploadsUntil" TIMESTAMP(3)`,
  `ALTER TABLE "MultiCamSession" ADD COLUMN IF NOT EXISTS "liveSongId" UUID`,
  `ALTER TABLE "MultiCamSession" ADD COLUMN IF NOT EXISTS "liveStartAt" TIMESTAMP(3)`,
  `ALTER TABLE "MultiCamClip" ADD COLUMN IF NOT EXISTS "appUser" TEXT`,
  `ALTER TABLE "MultiCamClip" ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'band'`,
  `ALTER TABLE "MultiCamClip" ADD COLUMN IF NOT EXISTS "hidden" BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE "MultiCamClip" ADD COLUMN IF NOT EXISTS "recordedLive" BOOLEAN NOT NULL DEFAULT false`,
  `CREATE INDEX IF NOT EXISTS "MultiCamClip_sessionId_appUser_idx" ON "MultiCamClip"("sessionId","appUser")`,
  `CREATE TABLE IF NOT EXISTS "MultiCamBlockedUser" (
    "appUser" TEXT PRIMARY KEY,
    "blockedBy" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  // 2026-12-11: six-digit join codes; wrong guesses per caller per 10-minute window (no IPs, only a hash).
  `CREATE TABLE IF NOT EXISTS "MultiCamCodeMiss" (
    "guesser" TEXT NOT NULL,
    "window" BIGINT NOT NULL,
    "n" INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY ("guesser","window")
  )`
];
const TABLES = ["MultiCamSession", "MultiCamSong", "MultiCamClip", "MultiCamBlockedUser", "MultiCamCodeMiss"];
// Columns added after the first setup, as "Table.column"; a dry run lists the ones still missing.
const ADDED_COLUMNS = [
  "MultiCamSong.makeStyle", "MultiCamSong.makeOutputs",
  "MultiCamSession.public", "MultiCamSession.uploadsUntil", "MultiCamSession.liveSongId", "MultiCamSession.liveStartAt",
  "MultiCamClip.appUser", "MultiCamClip.source", "MultiCamClip.hidden", "MultiCamClip.recordedLive"
];

export async function runMultiCamSetup(event, connectDatabase, json) {
  if (event.requestContext || event.rawPath || event.path) return json(403, { ok: false, error: "Direct IAM invocation required" });
  const mode = event.mode === "apply" ? "apply" : "dry-run";
  let client;
  try {
    client = await connectDatabase();
    const existing = (await client.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY($1)`, [TABLES]
    )).rows.map((r) => r.table_name).sort();
    const have = (await client.query(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public' AND table_name = ANY($1)`, [TABLES]
    )).rows.map((r) => `${r.table_name}.${r.column_name}`);
    const missingColumns = ADDED_COLUMNS.filter((c) => !have.includes(c));
    if (mode !== "apply") return json(200, { ok: true, mode, note: "Dry run; nothing changed", existing, missingColumns, statements: TABLES_SQL.length });
    await client.query("BEGIN");
    await client.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
    for (const sql of TABLES_SQL) await client.query(sql);
    await client.query("COMMIT");
    return json(200, { ok: true, mode, before: existing, created: TABLES.filter((t) => !existing.includes(t)), addedColumns: missingColumns });
  } catch (error) {
    if (client) { try { await client.query("ROLLBACK"); } catch {} }
    console.error("[multicam-setup] failed", error);
    return json(500, { ok: false, error: error instanceof Error ? error.message : "setup failed" });
  } finally {
    if (client) { try { await client.end(); } catch {} }
  }
}

// Dean (2026-12-11): every session, old ones too, uses a 6-digit code. IAM-only, dry run unless mode:"apply".
// Gives each session whose code is not 6 digits a new unique 6-digit code; its old code and QR stop working.
export async function runMultiCamRecode(event, connectDatabase, json, pick) {
  if (event.requestContext || event.rawPath || event.path) return json(403, { ok: false, error: "Direct IAM invocation required" });
  const mode = event.mode === "apply" ? "apply" : "dry-run";
  let client;
  try {
    client = await connectDatabase();
    const rows = (await client.query(
      `SELECT "id","code","location","title","sessionDate","status","expiresAt" FROM "MultiCamSession" WHERE "code" !~ '^[0-9]{6}$' ORDER BY "createdAt"`
    )).rows;
    const sessions = rows.map((r) => ({ id: r.id, location: r.location, title: r.title, sessionDate: isoOf(r.sessionDate), status: r.status }));
    if (mode !== "apply") return json(200, { ok: true, mode, note: "Dry run; nothing changed", toRecode: sessions.length, sessions });
    const changed = [];
    const failed = [];
    for (const row of rows) {
      let code = null;
      for (let attempt = 0; attempt < 10 && !code; attempt++) {
        const next = newSessionCode(pick);
        try {
          const done = await client.query(
            `UPDATE "MultiCamSession" SET "code"=$1,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$2
               AND NOT EXISTS (SELECT 1 FROM "MultiCamSession" WHERE "code"=$1) RETURNING "id"`,
            [next, row.id]
          );
          if (done.rows[0]) code = next;
        } catch (error) {
          if (error?.code !== "23505") throw error; // unique clash with a concurrent insert: try another
        }
      }
      const info = { id: row.id, location: row.location, sessionDate: isoOf(row.sessionDate), status: row.status };
      if (code) changed.push({ ...info, code }); else failed.push(info);
    }
    return json(failed.length ? 500 : 200, { ok: !failed.length, mode, recoded: changed.length, changed, failed });
  } catch (error) {
    console.error("[multicam-recode] failed", error);
    return json(500, { ok: false, error: error instanceof Error ? error.message : "recode failed" });
  } finally {
    if (client) { try { await client.end(); } catch {} }
  }
}

// ---------- HTTP route: POST /multicam ----------

export const HOST_OPS = [
  "create-session", "list-sessions", "get-session", "add-song", "end-session", "reopen-session", "request-make", "clip-download",
  "set-public", "start-song", "stop-song", "hide-clip", "block-user", "unblock-user", "delete-clip"
];
export const BAND_OPS = ["join", "band-add-song", "start-upload", "complete-upload", "abort-upload"];
export const APP_OPS = [
  "app-shows", "app-session", "app-live", "app-start-upload", "app-retry-upload", "app-complete-upload", "app-abort-upload", "app-my-clips",
  "app-config"
];
// App ops that work signed out: app-config only says whether any show is open for filming in the app.
export const PUBLIC_APP_OPS = ["app-config"];

let s3Client;
function s3() { return (s3Client ||= new S3Client({})); }
function bucketName() { return process.env.MULTICAM_BUCKET || process.env.ASSET_UPLOAD_BUCKET || ""; }

class Bad extends Error { constructor(status, message) { super(message); this.status = status; } }

export async function handleMultiCam(body, connectDatabase, json, deps = {}) {
  const op = String(body?.op || "");
  if (!HOST_OPS.includes(op) && !BAND_OPS.includes(op) && !APP_OPS.includes(op)) return json(400, { ok: false, error: "Unknown MultiCam op" });
  if (APP_OPS.includes(op) && !PUBLIC_APP_OPS.includes(op) && !cleanAppUser(body.appUser)) return json(401, { ok: false, error: "Sign in to Stashbox to film" });
  const ctx = {
    s3: deps.s3 || s3(), presign: deps.presign || getSignedUrl, bucket: deps.bucket ?? bucketName(), now: deps.now || (() => new Date()),
    guesser: codeGuesser(body)
  };
  let client;
  try {
    client = await connectDatabase();
    const result = HOST_OPS.includes(op) ? await hostOp(op, body, client, ctx)
      : APP_OPS.includes(op) ? await appOp(op, body, client, ctx) : await bandOp(op, body, client, ctx);
    return json(200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof Bad) return json(error.status, { ok: false, error: error.message });
    console.error("[multicam] failed", op, error);
    return json(500, { ok: false, error: "MultiCam request failed" });
  } finally {
    if (client) { try { await client.end(); } catch {} }
  }
}

// ----- host ops: the web proxy has already checked the owner session -----

async function brandBySlug(client, brandSlug) {
  const row = (await client.query(`SELECT "id","slug","name" FROM "Brand" WHERE "slug"=$1 AND "status"='active' LIMIT 1`, [String(brandSlug || "")])).rows[0];
  if (!row) throw new Bad(404, "Active brand not found");
  return row;
}

async function hostSession(client, brandId, sessionId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ""))) throw new Bad(400, "sessionId is required");
  const row = (await client.query(`SELECT * FROM "MultiCamSession" WHERE "id"=$1 AND "brandId"=$2`, [sessionId, brandId])).rows[0];
  if (!row) throw new Bad(404, "Session not found");
  return row;
}

async function insertSong(client, sessionId, title) {
  const clean = cleanLabel(title, 80);
  if (!clean) throw new Bad(400, "Event title is required (up to 80 characters)");
  const songSlug = slug(clean);
  const count = Number((await client.query(`SELECT COUNT(*)::int AS n FROM "MultiCamSong" WHERE "sessionId"=$1`, [sessionId])).rows[0].n);
  const existing = (await client.query(`SELECT * FROM "MultiCamSong" WHERE "sessionId"=$1 AND "slug"=$2`, [sessionId, songSlug])).rows[0];
  if (existing) return existing;
  if (count >= MAX_SONGS_PER_SESSION) throw new Bad(400, "This session already has the maximum number of events");
  return (await client.query(
    `INSERT INTO "MultiCamSong" ("sessionId","title","slug","position") VALUES ($1,$2,$3,$4) RETURNING *`,
    [sessionId, clean, songSlug, count]
  )).rows[0];
}

async function sessionDetail(client, session, brand, now = new Date()) {
  const songs = (await client.query(`SELECT * FROM "MultiCamSong" WHERE "sessionId"=$1 ORDER BY "position","createdAt"`, [session.id])).rows;
  const clips = (await client.query(
    `SELECT "id","songId","contributor","angle","kind","filename","sizeBytes","status","createdAt","completedAt","appUser","source","hidden","recordedLive"
     FROM "MultiCamClip" WHERE "sessionId"=$1 AND "status" NOT IN ('aborted','deleted') ORDER BY "createdAt"`,
    [session.id]
  )).rows;
  const appUsers = [...new Set(clips.map((c) => c.appUser).filter(Boolean))];
  const blocked = appUsers.length
    ? (await client.query(`SELECT "appUser" FROM "MultiCamBlockedUser" WHERE "appUser" = ANY($1)`, [appUsers])).rows.map((r) => r.appUser)
    : [];
  const contributors = clips.filter((c) => c.status === "uploaded" && !c.hidden).map((c) => c.contributor);
  const windows = sessionWindows(session, now);
  return {
    session: {
      id: session.id, brand: brand.slug, brandName: brand.name, code: session.code, title: session.title, location: session.location,
      sessionDate: isoOf(session.sessionDate), status: session.status, expiresAt: session.expiresAt, open: sessionIsOpen({ ...session, sessionDate: isoOf(session.sessionDate) }, now),
      folder: sessionFolder({ ...session, sessionDate: isoOf(session.sessionDate) }),
      deliveryFolder: deliveryFolderName({ ...session, sessionDate: isoOf(session.sessionDate) }, contributors),
      public: !!session.public, uploadsUntil: session.uploadsUntil || null, lateOpen: windows.late, live: liveCue(session, now)
    },
    songs: songs.map((s) => ({
      id: s.id, title: s.title, slug: s.slug, status: s.status, makeRequestedAt: s.makeRequestedAt, makeRequestedBy: s.makeRequestedBy || null,
      makeStyle: s.makeStyle ?? null, makeOutputs: s.makeOutputs ?? null, longTake: s.slug === LONG_TAKE_SLUG,
      clips: clips.filter((c) => c.songId === s.id).map((c) => ({
        ...c, sizeBytes: Number(c.sizeBytes), source: c.source || "band", hidden: !!c.hidden, recordedLive: !!c.recordedLive,
        blocked: !!c.appUser && blocked.includes(c.appUser)
      }))
    }))
  };
}

function isoOf(date) { return date instanceof Date ? date.toISOString().slice(0, 10) : String(date).slice(0, 10); }

async function hostOp(op, body, client, ctx) {
  const brand = await brandBySlug(client, body.brand);
  const who = cleanLabel(body.requestedBy, 200) || null;

  if (op === "create-session") {
    const location = cleanLabel(body.location, 60);
    const sessionDate = isoDate(body.sessionDate);
    if (!location || !sessionDate) throw new Bad(400, "location and sessionDate (YYYY-MM-DD) are required");
    const title = body.title ? cleanLabel(body.title, 80) : null;
    const hours = Math.min(72, Math.max(1, Number(body.hours) || DEFAULT_SESSION_HOURS));
    const expiresAt = new Date(ctx.now().getTime() + hours * 3600 * 1000);
    let session;
    for (let attempt = 0; attempt < 10 && !session; attempt++) {
      const code = newSessionCode();
      session = (await client.query(
        `INSERT INTO "MultiCamSession" ("brandId","code","title","location","sessionDate","expiresAt","createdBy")
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT ("code") DO NOTHING RETURNING *`,
        [brand.id, code, title, location, sessionDate, expiresAt, who]
      )).rows[0];
    }
    if (!session) throw new Error("could not allocate a session code");
    const songs = Array.isArray(body.songs) ? body.songs.slice(0, MAX_SONGS_PER_SESSION) : [];
    for (const title of songs) if (cleanLabel(title, 80)) await insertSong(client, session.id, title);
    return sessionDetail(client, session, brand, ctx.now());
  }

  if (op === "list-sessions") {
    const rows = (await client.query(
      `SELECT s.*, (SELECT COUNT(*)::int FROM "MultiCamSong" g WHERE g."sessionId"=s."id") AS "songCount",
              (SELECT COUNT(*)::int FROM "MultiCamClip" c WHERE c."sessionId"=s."id" AND c."status"='uploaded') AS "clipCount"
       FROM "MultiCamSession" s WHERE s."brandId"=$1 ORDER BY s."sessionDate" DESC, s."createdAt" DESC LIMIT 50`,
      [brand.id]
    )).rows;
    return {
      sessions: rows.map((s) => ({
        id: s.id, title: s.title, location: s.location, sessionDate: isoOf(s.sessionDate), status: s.status,
        open: sessionIsOpen({ ...s, sessionDate: isoOf(s.sessionDate) }, ctx.now()), songCount: s.songCount, clipCount: s.clipCount, public: !!s.public
      }))
    };
  }

  const session = await hostSession(client, brand.id, body.sessionId);

  if (op === "get-session") return sessionDetail(client, session, brand, ctx.now());

  if (op === "add-song") { await insertSong(client, session.id, body.title); return sessionDetail(client, session, brand, ctx.now()); }

  if (op === "end-session" || op === "reopen-session") {
    const status = op === "end-session" ? "closed" : "open";
    const expiresAt = op === "reopen-session" ? new Date(ctx.now().getTime() + DEFAULT_SESSION_HOURS * 3600 * 1000) : session.expiresAt;
    const row = (await client.query(
      `UPDATE "MultiCamSession" SET "status"=$2,"expiresAt"=$3,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1 RETURNING *`,
      [session.id, status, expiresAt]
    )).rows[0];
    return sessionDetail(client, row, brand, ctx.now());
  }

  if (op === "request-make") {
    const song = (await client.query(`SELECT * FROM "MultiCamSong" WHERE "id"=$1 AND "sessionId"=$2`, [String(body.songId || ""), session.id])).rows[0];
    if (!song) throw new Bad(404, "Event not found");
    if (song.slug === LONG_TAKE_SLUG) throw new Bad(400, "Long takes are used by every event; tap Make it on an event instead");
    if (song.status !== "collecting" && song.status !== "requested") throw new Bad(409, "This event is already rendering or done");
    let make;
    try { make = makeRequest(body); } catch (error) { throw new Bad(400, error.message); }
    const uploaded = Number((await client.query(
      `SELECT COUNT(*)::int AS n FROM "MultiCamClip" c JOIN "MultiCamSong" g ON g."id"=c."songId"
       WHERE c."status"='uploaded' AND NOT COALESCE(c."hidden",false) AND (c."songId"=$1 OR (g."sessionId"=$2 AND g."slug"=$3))`,
      [song.id, session.id, LONG_TAKE_SLUG]
    )).rows[0].n);
    if (!uploaded) throw new Bad(400, "No clips have finished uploading for this event yet");
    await client.query(
      `UPDATE "MultiCamSong" SET "status"='requested',"makeRequestedAt"=CURRENT_TIMESTAMP,"makeRequestedBy"=$2,"makeStyle"=$3,"makeOutputs"=$4::jsonb,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`,
      [song.id, who, make.style, JSON.stringify(make.outputs)]
    );
    // Phase 3 hands this song (style + outputs) to the auto-edit worker; until then the editor (Claude) picks it up.
    // Tapping again while it is still "requested" replaces the style and outputs.
    return sessionDetail(client, session, brand, ctx.now());
  }

  if (op === "set-public") {
    const isPublic = body.public === true;
    const days = lateUploadDays(body.lateDays);
    if (days === null) throw new Bad(400, `Late uploads can stay open 0-${MAX_LATE_UPLOAD_DAYS} days`);
    // Late uploads run from the end of the live window (or from now, if it already ended).
    const from = Math.max(new Date(session.expiresAt).getTime(), ctx.now().getTime());
    const uploadsUntil = isPublic && days ? new Date(from + days * 86400 * 1000) : null;
    const row = (await client.query(
      `UPDATE "MultiCamSession" SET "public"=$2,"uploadsUntil"=$3,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1 RETURNING *`,
      [session.id, isPublic, uploadsUntil]
    )).rows[0];
    return sessionDetail(client, row, brand, ctx.now());
  }

  if (op === "start-song" || op === "stop-song") {
    let songId = null, startAt = null;
    if (op === "start-song") {
      if (!sessionIsOpen({ ...session, sessionDate: isoOf(session.sessionDate) }, ctx.now())) throw new Bad(409, "Reopen the session to start an event");
      const song = (await client.query(`SELECT * FROM "MultiCamSong" WHERE "id"=$1 AND "sessionId"=$2`, [String(body.songId || ""), session.id])).rows[0];
      if (!song) throw new Bad(404, "Event not found");
      if (song.slug === LONG_TAKE_SLUG) throw new Bad(400, "Pick an event to start");
      const countdown = Math.min(15, Math.max(3, Number(body.countdown) || DEFAULT_COUNTDOWN_SECONDS));
      songId = song.id;
      startAt = new Date(ctx.now().getTime() + countdown * 1000);
    }
    const row = (await client.query(
      `UPDATE "MultiCamSession" SET "liveSongId"=$2,"liveStartAt"=$3,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1 RETURNING *`,
      [session.id, songId, startAt]
    )).rows[0];
    return sessionDetail(client, row, brand, ctx.now());
  }

  if (op === "hide-clip") {
    const r = await client.query(`UPDATE "MultiCamClip" SET "hidden"=$3 WHERE "id"=$1 AND "sessionId"=$2 RETURNING "id"`, [String(body.clipId || ""), session.id, body.hidden !== false]);
    if (!r.rows[0]) throw new Bad(404, "Clip not found");
    return sessionDetail(client, session, brand, ctx.now());
  }

  // Delete (Dean 2026-12-11): the clip leaves every list for good (host, band page, the filmer's "my clips") and its file
  // is removed from S3. Hide only keeps a clip out of the edit. The row stays as status 'deleted' for the record; if the
  // role is not allowed s3:DeleteObject the file stays and the delete still counts (logged).
  if (op === "delete-clip") {
    const clip = (await client.query(`SELECT * FROM "MultiCamClip" WHERE "id"=$1 AND "sessionId"=$2 AND "status"<>'deleted'`, [String(body.clipId || ""), session.id])).rows[0];
    if (!clip) throw new Bad(404, "Clip not found");
    await client.query(`UPDATE "MultiCamClip" SET "status"='deleted' WHERE "id"=$1`, [clip.id]);
    if (clip.bucket && clip.s3Key) {
      try { await ctx.s3.send(new DeleteObjectCommand({ Bucket: clip.bucket, Key: clip.s3Key })); }
      catch (error) { console.error("MultiCam clip file delete failed", error?.name || "Error", clip.id); }
    }
    return sessionDetail(client, session, brand, ctx.now());
  }

  if (op === "block-user" || op === "unblock-user") {
    const clip = (await client.query(`SELECT * FROM "MultiCamClip" WHERE "id"=$1 AND "sessionId"=$2`, [String(body.clipId || ""), session.id])).rows[0];
    if (!clip) throw new Bad(404, "Clip not found");
    if (!clip.appUser) throw new Bad(400, "Only clips from the Stashbox app can be blocked by account");
    if (op === "block-user") {
      await client.query(`INSERT INTO "MultiCamBlockedUser" ("appUser","blockedBy","reason") VALUES ($1,$2,$3) ON CONFLICT ("appUser") DO NOTHING`, [clip.appUser, who, cleanLabel(body.reason, 200)]);
      // Every clip from that account, in every session, leaves the edit.
      await client.query(`UPDATE "MultiCamClip" SET "hidden"=true WHERE "appUser"=$1`, [clip.appUser]);
    } else {
      await client.query(`DELETE FROM "MultiCamBlockedUser" WHERE "appUser"=$1`, [clip.appUser]);
    }
    return sessionDetail(client, session, brand, ctx.now());
  }

  if (op === "clip-download") {
    const clip = (await client.query(`SELECT * FROM "MultiCamClip" WHERE "id"=$1 AND "sessionId"=$2 AND "status"='uploaded'`, [String(body.clipId || ""), session.id])).rows[0];
    if (!clip) throw new Bad(404, "Clip not found");
    const url = await ctx.presign(ctx.s3, new GetObjectCommand({
      Bucket: clip.bucket, Key: clip.s3Key, ResponseContentDisposition: `attachment; filename="${clip.filename}"`
    }), { expiresIn: 3600 });
    return { url, filename: clip.filename };
  }
  throw new Bad(400, "Unknown MultiCam op");
}

// ----- band ops: the session code is the only credential -----

async function openSessionByCode(client, code, ctx) {
  const now = ctx.now();
  await checkCodeGuesses(client, ctx.guesser, now);
  const clean = normalizeCode(code);
  const row = clean ? (await client.query(
    `SELECT s.*, b."slug" AS "brandSlug", b."name" AS "brandName" FROM "MultiCamSession" s JOIN "Brand" b ON b."id"=s."brandId" WHERE s."code"=$1`,
    [clean]
  )).rows[0] : null;
  if (!row) {
    await countCodeMiss(client, ctx.guesser, now);
    throw new Bad(404, "That code doesn't match a MultiCam session. Check the 6 digits and try again.");
  }
  const session = { ...row, sessionDate: isoOf(row.sessionDate) };
  if (!sessionIsOpen(session, now)) throw new Bad(410, "This session has ended. Ask the host for the new code.");
  return session;
}

async function bandSummary(client, session) {
  const songs = (await client.query(`SELECT "id","title","slug" FROM "MultiCamSong" WHERE "sessionId"=$1 ORDER BY "position","createdAt"`, [session.id])).rows;
  const clips = (await client.query(
    `SELECT "songId","contributor","angle","status" FROM "MultiCamClip" WHERE "sessionId"=$1 AND "status" NOT IN ('aborted','deleted')`, [session.id]
  )).rows;
  return {
    session: { brandName: session.brandName, title: session.title, location: session.location, sessionDate: session.sessionDate, expiresAt: session.expiresAt },
    angles: DEFAULT_ANGLES,
    longTakeTitle: LONG_TAKE_TITLE,
    songs: songs.map((s) => ({
      id: s.id, title: s.title, longTake: s.slug === LONG_TAKE_SLUG,
      angles: clips.filter((c) => c.songId === s.id).map((c) => ({ contributor: c.contributor, angle: c.angle, status: c.status }))
    }))
  };
}

async function bandOp(op, body, client, ctx) {
  const session = await openSessionByCode(client, body.code, ctx);

  if (op === "join") return bandSummary(client, session);

  if (op === "band-add-song") { const song = await insertSong(client, session.id, body.title); return { song: { id: song.id, title: song.title }, ...(await bandSummary(client, session)) }; }

  if (op === "start-upload") {
    if (!ctx.bucket) throw new Error("MULTICAM_BUCKET is not configured");
    const song = (await client.query(`SELECT * FROM "MultiCamSong" WHERE "id"=$1 AND "sessionId"=$2`, [String(body.songId || ""), session.id])).rows[0];
    if (!song) throw new Bad(404, "Pick an event first");
    const contributor = cleanLabel(body.contributor, 40);
    const angle = cleanLabel(body.angle, 30);
    if (!contributor || !angle) throw new Bad(400, "Your name and your angle are required");
    const type = clipExtension(body.filename);
    if (!type) throw new Bad(400, "That file type is not a video (mp4, mov, m4v, webm) or audio file");
    const size = Number(body.size);
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_CLIP_BYTES) throw new Bad(400, "File size is not supported");
    const clipCount = Number((await client.query(`SELECT COUNT(*)::int AS n FROM "MultiCamClip" WHERE "sessionId"=$1`, [session.id])).rows[0].n);
    if (clipCount >= MAX_CLIPS_PER_SESSION) throw new Bad(400, "This session has reached its clip limit");

    const uniq = randomUUID().replace(/-/g, "").slice(0, 6);
    const filename = clipFilename({ sessionDate: session.sessionDate, location: session.location, songTitle: song.title, contributor, angle, ext: type.ext, uniq });
    const key = clipKey({ brandSlug: session.brandSlug, session, songSlug: song.slug, filename });
    const contentType = /^(video|audio)\/[\w.+-]{1,60}$/.test(String(body.contentType || "")) ? String(body.contentType) : (type.kind === "video" ? "video/mp4" : "audio/mpeg");
    const { partSize, partCount } = partPlan(size);

    const created = await ctx.s3.send(new CreateMultipartUploadCommand({
      Bucket: ctx.bucket, Key: key, ContentType: contentType,
      Metadata: { "multicam-session": session.id, "multicam-song": song.id, contributor: slug(contributor, 24), angle: slug(angle, 20) }
    }));
    const clip = (await client.query(
      `INSERT INTO "MultiCamClip" ("sessionId","songId","contributor","angle","kind","filename","originalName","contentType","sizeBytes","partSize","partCount","bucket","s3Key","uploadId")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING "id"`,
      [session.id, song.id, contributor, angle, type.kind, filename, String(body.filename).slice(0, 200), contentType, size, partSize, partCount, ctx.bucket, key, created.UploadId]
    )).rows[0];
    const parts = [];
    for (let n = 1; n <= partCount; n++) {
      parts.push({ partNumber: n, url: await ctx.presign(ctx.s3, new UploadPartCommand({ Bucket: ctx.bucket, Key: key, UploadId: created.UploadId, PartNumber: n }), { expiresIn: PART_URL_SECONDS }) });
    }
    return { clipId: clip.id, filename, partSize, partCount, parts };
  }

  const clip = (await client.query(`SELECT * FROM "MultiCamClip" WHERE "id"=$1 AND "sessionId"=$2`, [String(body.clipId || ""), session.id])).rows[0];
  if (!clip) throw new Bad(404, "Upload not found");

  if (op === "complete-upload") {
    if (clip.status === "uploaded") return { clipId: clip.id, filename: clip.filename, status: "uploaded" };
    if (clip.status !== "uploading") throw new Bad(409, "This upload was cancelled");
    const parts = validParts(body.parts, clip.partCount);
    if (!parts) throw new Bad(400, "The upload is incomplete; some parts are missing");
    await ctx.s3.send(new CompleteMultipartUploadCommand({ Bucket: clip.bucket, Key: clip.s3Key, UploadId: clip.uploadId, MultipartUpload: { Parts: parts } }));
    const head = await ctx.s3.send(new HeadObjectCommand({ Bucket: clip.bucket, Key: clip.s3Key }));
    if (Number(head.ContentLength) !== Number(clip.sizeBytes)) throw new Bad(409, "Uploaded size does not match the file");
    await client.query(`UPDATE "MultiCamClip" SET "status"='uploaded',"completedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`, [clip.id]);
    return { clipId: clip.id, filename: clip.filename, status: "uploaded", ...(await bandSummary(client, session)) };
  }

  if (op === "abort-upload") {
    if (clip.status === "uploading") {
      try { await ctx.s3.send(new AbortMultipartUploadCommand({ Bucket: clip.bucket, Key: clip.s3Key, UploadId: clip.uploadId })); } catch (e) { console.warn("[multicam] abort failed", e?.name); }
      await client.query(`UPDATE "MultiCamClip" SET "status"='aborted' WHERE "id"=$1`, [clip.id]);
    }
    return { clipId: clip.id, status: "aborted" };
  }
  throw new Bad(400, "Unknown MultiCam op");
}

// ----- app ops: a signed-in Stashbox app user (appUser = Cognito sub, checked by /api/multicam/app) -----
//
// An app user reaches a session two ways: the host made it public (listed in the app), or they scanned its QR, in which
// case the app sends the code and it works like the band page. Clips are theirs alone: they see their own uploads and
// nobody else's, so nothing one user films is shown to another (Apple's user-generated-content rules then mostly
// don't apply; the host still hides clips and blocks accounts).

async function appSession(client, brand, body, now, guesser = null) {
  let row;
  if (body.code) {
    await checkCodeGuesses(client, guesser, now);
    const code = normalizeCode(body.code);
    row = code ? (await client.query(`SELECT * FROM "MultiCamSession" WHERE "code"=$1 AND "brandId"=$2`, [code, brand.id])).rows[0] : null;
    if (!row) {
      await countCodeMiss(client, guesser, now);
      throw new Bad(404, "That code doesn't match a show. Check the 6 digits and try again.");
    }
  } else if (/^[0-9a-f-]{36}$/i.test(String(body.sessionId || ""))) {
    row = (await client.query(`SELECT * FROM "MultiCamSession" WHERE "id"=$1 AND "brandId"=$2 AND "public"=true`, [body.sessionId, brand.id])).rows[0];
  }
  if (!row) throw new Bad(404, "This show isn't open for filming");
  const session = { ...row, sessionDate: isoOf(row.sessionDate) };
  const { live, late } = sessionWindows(session, now);
  if (!live && !(session.public && late)) throw new Bad(410, "Filming for this show has closed");
  return { session, live, late: !!session.public && late };
}

function publicSessionInfo(session) {
  return { id: session.id, title: session.title, location: session.location, sessionDate: isoOf(session.sessionDate) };
}

async function appOp(op, body, client, ctx) {
  const now = ctx.now();
  const appUser = cleanAppUser(body.appUser);
  const brand = await brandBySlug(client, body.brand);

  // Shows the host ticked "Public in the Stashbox app" that are still open or taking late clips.
  const publicShows = async () => (await client.query(
    `SELECT * FROM "MultiCamSession" WHERE "brandId"=$1 AND "public"=true
       AND (("status"='open' AND "expiresAt">$2) OR "uploadsUntil">$2)
     ORDER BY "sessionDate" DESC, "createdAt" DESC LIMIT 30`,
    [brand.id, now]
  )).rows;

  // Signed out too (2026-12-10): the app shows "Film the show" only while at least one show is public, so the
  // host's per-session checkbox is the on/off switch and the app needs no update to turn it on.
  if (op === "app-config") return { filming: (await publicShows()).length > 0 };

  if (op === "app-shows") {
    const rows = await publicShows();
    return {
      serverTime: now.toISOString(),
      shows: rows.map((row) => {
        const s = { ...row, sessionDate: isoOf(row.sessionDate) };
        const w = sessionWindows(s, now);
        return { ...publicSessionInfo(s), live: w.live, uploadsUntil: s.uploadsUntil || null, cue: !!liveCue(s, now) };
      })
    };
  }

  const { session, live, late } = await appSession(client, brand, body, now, ctx.guesser);
  const blocked = !!(await client.query(`SELECT 1 FROM "MultiCamBlockedUser" WHERE "appUser"=$1`, [appUser])).rows[0];

  if (op === "app-live") {
    const cue = live ? liveCue(session, now) : null;
    const title = cue ? (await client.query(`SELECT "title" FROM "MultiCamSong" WHERE "id"=$1`, [cue.songId])).rows[0]?.title : null;
    return { serverTime: now.toISOString(), live, late, cue: cue ? { ...cue, songTitle: title || "" } : null };
  }

  if (op === "app-session") {
    const songs = (await client.query(`SELECT "id","title","slug" FROM "MultiCamSong" WHERE "sessionId"=$1 ORDER BY "position","createdAt"`, [session.id])).rows;
    const cue = live ? liveCue(session, now) : null;
    return {
      serverTime: now.toISOString(),
      session: { ...publicSessionInfo(session), brandName: brand.name, live, late, uploadsUntil: session.uploadsUntil || null },
      angles: DEFAULT_ANGLES, longTakeTitle: LONG_TAKE_TITLE,
      songs: songs.map((s) => ({ id: s.id, title: s.title, longTake: s.slug === LONG_TAKE_SLUG })),
      cue: cue ? { ...cue, songTitle: songs.find((s) => s.id === cue.songId)?.title || "" } : null
    };
  }

  if (op === "app-my-clips") {
    const rows = (await client.query(
      `SELECT c."id",c."angle",c."status",c."sizeBytes",c."createdAt",c."recordedLive",g."title" AS "songTitle"
       FROM "MultiCamClip" c JOIN "MultiCamSong" g ON g."id"=c."songId"
       WHERE c."sessionId"=$1 AND c."appUser"=$2 AND c."status" NOT IN ('aborted','deleted') ORDER BY c."createdAt" DESC`,
      [session.id, appUser]
    )).rows;
    // A hidden clip still shows as sent to its owner; hiding is the host's call, not a message to the user.
    return { clips: rows.map((c) => ({ id: c.id, songTitle: c.songTitle, angle: c.angle, status: c.status, sizeBytes: Number(c.sizeBytes), recordedLive: !!c.recordedLive, createdAt: c.createdAt })) };
  }

  if (blocked) throw new Bad(403, "This account can't upload to MultiCam");

  if (op === "app-start-upload") {
    if (!ctx.bucket) throw new Error("MULTICAM_BUCKET is not configured");
    const song = (await client.query(`SELECT * FROM "MultiCamSong" WHERE "id"=$1 AND "sessionId"=$2`, [String(body.songId || ""), session.id])).rows[0];
    if (!song) throw new Bad(404, "Pick an event first");
    const contributor = cleanLabel(body.contributor, 40);
    const angle = cleanLabel(body.angle, 30);
    if (!contributor || !angle) throw new Bad(400, "Your name and your angle are required");
    const type = clipExtension(body.filename);
    if (!type || type.kind !== "video") throw new Bad(400, "That file isn't a video (mp4, mov, m4v, webm)");
    const size = Number(body.size);
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_APP_CLIP_BYTES) throw new Bad(400, "Videos up to 5 GB can be sent from the app");
    const counts = (await client.query(
      `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE "appUser"=$2)::int AS mine FROM "MultiCamClip" WHERE "sessionId"=$1`, [session.id, appUser]
    )).rows[0];
    if (Number(counts.n) >= MAX_CLIPS_PER_SESSION) throw new Bad(400, "This show has reached its clip limit");
    if (Number(counts.mine) >= MAX_APP_CLIPS_PER_USER) throw new Bad(400, `You can send up to ${MAX_APP_CLIPS_PER_USER} clips for one show`);

    const uniq = randomUUID().replace(/-/g, "").slice(0, 6);
    const filename = clipFilename({ sessionDate: session.sessionDate, location: session.location, songTitle: song.title, contributor, angle, ext: type.ext, uniq });
    const brandSlug = brand.slug;
    const key = clipKey({ brandSlug, session, songSlug: song.slug, filename });
    const contentType = /^video\/[\w.+-]{1,60}$/.test(String(body.contentType || "")) ? String(body.contentType) : "video/mp4";
    const recordedLive = body.recordedLive === true && live;
    const clip = (await client.query(
      `INSERT INTO "MultiCamClip" ("sessionId","songId","contributor","angle","kind","filename","originalName","contentType","sizeBytes","partSize","partCount","bucket","s3Key","uploadId","appUser","source","recordedLive")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'app',$16) RETURNING "id"`,
      [session.id, song.id, contributor, angle, type.kind, filename, String(body.filename).slice(0, 200), contentType, size, size, 1, ctx.bucket, key, null, appUser, recordedLive]
    )).rows[0];
    return { clipId: clip.id, filename, ...(await appPutUrl(ctx, { bucket: ctx.bucket, s3Key: key, contentType })) };
  }

  const clip = (await client.query(`SELECT * FROM "MultiCamClip" WHERE "id"=$1 AND "sessionId"=$2 AND "appUser"=$3`, [String(body.clipId || ""), session.id, appUser])).rows[0];
  if (!clip) throw new Bad(404, "Upload not found");

  if (op === "app-retry-upload") {
    if (clip.status !== "uploading") throw new Bad(409, clip.status === "uploaded" ? "This clip is already in" : "This upload was cancelled");
    return { clipId: clip.id, filename: clip.filename, ...(await appPutUrl(ctx, { bucket: clip.bucket, s3Key: clip.s3Key, contentType: clip.contentType })) };
  }

  if (op === "app-complete-upload") {
    if (clip.status === "uploaded") return { clipId: clip.id, status: "uploaded" };
    if (clip.status !== "uploading") throw new Bad(409, "This upload was cancelled");
    let head;
    try { head = await ctx.s3.send(new HeadObjectCommand({ Bucket: clip.bucket, Key: clip.s3Key })); }
    catch { throw new Bad(409, "The video hasn't arrived yet"); }
    if (Number(head.ContentLength) !== Number(clip.sizeBytes)) throw new Bad(409, "Uploaded size does not match the file");
    await client.query(`UPDATE "MultiCamClip" SET "status"='uploaded',"completedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`, [clip.id]);
    return { clipId: clip.id, status: "uploaded" };
  }

  if (op === "app-abort-upload") {
    if (clip.status === "uploading") await client.query(`UPDATE "MultiCamClip" SET "status"='aborted' WHERE "id"=$1`, [clip.id]);
    return { clipId: clip.id, status: clip.status === "uploaded" ? "uploaded" : "aborted" };
  }
  throw new Bad(400, "Unknown MultiCam op");
}

async function appPutUrl(ctx, { bucket, s3Key, contentType }) {
  // The key already names the session and song, so no metadata: one signed header keeps the phone's request simple.
  const url = await ctx.presign(ctx.s3, new PutObjectCommand({ Bucket: bucket, Key: s3Key, ContentType: contentType }),
    { expiresIn: APP_URL_SECONDS, signableHeaders: new Set(["content-type"]) });
  return { url, method: "PUT", expiresIn: APP_URL_SECONDS, headers: { "Content-Type": contentType } };
}
