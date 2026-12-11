import test from "node:test";
import assert from "node:assert/strict";
import {
  newSessionCode, normalizeCode, codeGuesser, CODE_MISS_LIMIT, slug, cleanLabel, isoDate, yymmdd, clipExtension, partPlan, sessionFolder, clipFilename,
  clipKey, deliveryFolderName, sessionIsOpen, validParts, handleMultiCam, runMultiCamSetup, runMultiCamRecode, HOST_OPS, BAND_OPS,
  CODE_LENGTH, MIN_PART_BYTES, MAX_PARTS, LONG_TAKE_TITLE, LONG_TAKE_SLUG, makeRequest, cleanStyle, DEFAULT_OUTPUTS, MAX_STYLE_CHARS,
  APP_OPS, sessionWindows, liveCue, lateUploadDays, cleanAppUser, LIVE_CUE_MAX_MINUTES, MAX_APP_CLIP_BYTES, DEFAULT_LATE_UPLOAD_DAYS
} from "../services/dev-api-lambda/multicam.mjs";

const json = (status, body) => ({ status, body });

// ---------- pure helpers ----------

test("session codes are 6 digits; older 10-character codes still normalize from what people type", () => {
  for (let i = 0; i < 50; i++) {
    const code = newSessionCode();
    assert.equal(code.length, CODE_LENGTH);
    assert.match(code, /^\d{6}$/);
    assert.equal(normalizeCode(code), code);
  }
  assert.equal(newSessionCode(() => 42), "000042", "leading zeros are kept");
  assert.equal(normalizeCode(" 123 456 "), "123456");
  assert.equal(normalizeCode("123-456"), "123456");
  assert.equal(normalizeCode("12345"), null);
  assert.equal(normalizeCode("1234567"), null);
  assert.equal(normalizeCode("12345A"), null);
  assert.equal(normalizeCode("abcd-efgh-jk"), "ABCDEFGHJK", "sessions made before 2026-12-11 keep working");
  assert.equal(normalizeCode("ABCDEFGHJ0"), null); // 0 was never issued in the old form
  assert.equal(normalizeCode("SHORT"), null);
  assert.equal(normalizeCode(undefined), null);
});

test("wrong-code guesser is a hash of the IP, else the app user, never the raw IP", () => {
  const a = codeGuesser({ clientIp: "203.0.113.9" });
  assert.match(a, /^ip:[0-9a-f]{32}$/);
  assert.ok(!a.includes("203"));
  assert.equal(codeGuesser({ clientIp: "203.0.113.9", appUser: "6f1c2d3e-0000-4000-8000-00000000aaaa" }), a);
  assert.equal(codeGuesser({ appUser: "6f1c2d3e-0000-4000-8000-00000000aaaa" }), "app:6f1c2d3e-0000-4000-8000-00000000aaaa");
  assert.equal(codeGuesser({}), null);
});

test("names, dates and file types", () => {
  assert.equal(slug("Simple Twist of Fate!"), "simple-twist-of-fate");
  assert.equal(slug("Rock & Roll"), "rock-and-roll");
  assert.equal(slug("Café Señor"), "cafe-senor");
  assert.equal(cleanLabel("  Michael  ", 40), "Michael");
  assert.equal(cleanLabel("", 40), null);
  assert.equal(cleanLabel("!!!", 40), null);
  assert.equal(cleanLabel("x".repeat(41), 40), null);
  assert.equal(isoDate("2026-11-08"), "2026-11-08");
  assert.equal(isoDate("2026-02-30"), null);
  assert.equal(isoDate("261108"), null);
  assert.equal(yymmdd("2026-11-08"), "261108");
  assert.deepEqual(clipExtension("IMG_4821.MOV"), { ext: "mov", kind: "video" });
  assert.deepEqual(clipExtension("board.wav"), { ext: "wav", kind: "audio" });
  assert.equal(clipExtension("notes.pdf"), null);
  assert.equal(clipExtension("noext"), null);
});

test("part plan stays within S3 limits for small and huge files", () => {
  assert.deepEqual(partPlan(10), { partSize: MIN_PART_BYTES, partCount: 1 });
  assert.deepEqual(partPlan(MIN_PART_BYTES * 3 + 1), { partSize: MIN_PART_BYTES, partCount: 4 });
  const huge = partPlan(20 * 1024 ** 3);
  assert.ok(huge.partCount <= MAX_PARTS);
  assert.ok(huge.partSize >= MIN_PART_BYTES && huge.partSize % (1024 * 1024) === 0);
  const over = partPlan(300 * 1024 ** 3);
  assert.ok(over.partCount <= MAX_PARTS);
});

test("folders and file names follow Dean's YYMMDD convention", () => {
  const session = { id: "ab12cd34-0000-0000-0000-000000000000", sessionDate: "2026-11-08", location: "Studio One" };
  assert.equal(sessionFolder(session), "261108-studio-one-ab12cd34");
  const filename = clipFilename({ sessionDate: "2026-11-08", location: "Studio One", songTitle: "Simple Twist of Fate", contributor: "Michael", angle: "Drums", ext: "mp4", uniq: "x1y2z3" });
  assert.equal(filename, "261108_studio-one_simple-twist-of-fate_michael_drums_x1y2z3.mp4");
  assert.equal(clipKey({ brandSlug: "stashbox", session, songSlug: "simple-twist-of-fate", filename }),
    "multicam/stashbox/261108-studio-one-ab12cd34/simple-twist-of-fate/" + filename);
  assert.equal(deliveryFolderName(session, ["Dean", "Michael", "Dean", "David", "Ron"]), "261108-studio-one-dean-michael-david-ron");
});

test("a session is open only while status is open and it has not expired", () => {
  const now = new Date("2026-11-08T20:00:00Z");
  assert.equal(sessionIsOpen({ status: "open", expiresAt: "2026-11-09T02:00:00Z" }, now), true);
  assert.equal(sessionIsOpen({ status: "open", expiresAt: "2026-11-08T19:59:59Z" }, now), false);
  assert.equal(sessionIsOpen({ status: "closed", expiresAt: "2026-11-09T02:00:00Z" }, now), false);
  assert.equal(sessionIsOpen(null, now), false);
});

test("completed parts must be complete, in order and well-formed", () => {
  assert.deepEqual(validParts([{ partNumber: 1, etag: '"abc"' }, { partNumber: 2, etag: "def" }], 2),
    [{ PartNumber: 1, ETag: '"abc"' }, { PartNumber: 2, ETag: '"def"' }]);
  assert.equal(validParts([{ partNumber: 1, etag: "abc" }], 2), null);
  assert.equal(validParts([{ partNumber: 2, etag: "abc" }, { partNumber: 1, etag: "def" }], 2), null);
  assert.equal(validParts([{ partNumber: 1, etag: "bad etag<script>" }], 1), null);
  assert.equal(validParts("nope", 1), null);
});

test("host and band op lists do not overlap", () => {
  assert.equal(HOST_OPS.filter((op) => BAND_OPS.includes(op)).length, 0);
  assert.equal(APP_OPS.filter((op) => HOST_OPS.includes(op) || BAND_OPS.includes(op)).length, 0);
  assert.ok(APP_OPS.every((op) => op.startsWith("app-")));
});

// ---------- ops against a fake database and S3 ----------

function fakeWorld({ status = "open", expiresAt = "2099-01-01T00:00:00Z", code = "ABCDEFGHJK" } = {}) {
  const brand = { id: "b1", slug: "stashbox", name: "Stashbox" };
  const misses = new Map();
  const session = { id: "5e551011-0000-4000-8000-000000000001", brandId: "b1", code, title: null, location: "Studio One", sessionDate: "2026-11-08", status, expiresAt, brandSlug: "stashbox", brandName: "Stashbox" };
  const songs = [{ id: "50000000-0000-4000-8000-000000000001", sessionId: session.id, title: "Simple Twist", slug: "simple-twist", position: 0, status: "collecting" }];
  const clips = [];
  const log = [];
  const client = {
    async query(sql, params = []) {
      log.push(sql.trim().split(/\s+/).slice(0, 4).join(" "));
      if (sql.includes('SELECT "n" FROM "MultiCamCodeMiss"')) { const n = misses.get(params.join("|")); return { rows: n ? [{ n }] : [] }; }
      if (sql.includes('INSERT INTO "MultiCamCodeMiss"')) { const k = params.join("|"); misses.set(k, (misses.get(k) || 0) + 1); return { rows: [] }; }
      if (sql.includes('FROM "Brand"')) return { rows: params[0] === "stashbox" ? [brand] : [] };
      if (sql.includes('FROM "MultiCamSession" s JOIN "Brand"')) return { rows: params[0] === session.code ? [session] : [] };
      if (sql.includes('SELECT * FROM "MultiCamSession"')) return { rows: params[0] === session.id && params[1] === brand.id ? [session] : [] };
      if (sql.includes('INSERT INTO "MultiCamSession"')) { Object.assign(session, { code: params[1], location: params[3], sessionDate: params[4], expiresAt: params[5] }); return { rows: [session] }; }
      if (sql.includes('COUNT(*)::int AS n FROM "MultiCamSong"')) return { rows: [{ n: songs.length }] };
      if (sql.includes('FROM "MultiCamSong" WHERE "sessionId"=$1 AND "slug"=$2')) return { rows: songs.filter((s) => s.slug === params[1]) };
      if (sql.includes('INSERT INTO "MultiCamSong"')) { const s = { id: "song-" + songs.length, sessionId: params[0], title: params[1], slug: params[2], position: params[3], status: "collecting" }; songs.push(s); return { rows: [s] }; }
      if (sql.includes('FROM "MultiCamSong" WHERE "id"=$1 AND "sessionId"=$2')) return { rows: songs.filter((s) => s.id === params[0]) };
      if (sql.includes('FROM "MultiCamSong" WHERE "sessionId"=$1 ORDER BY')) return { rows: songs };
      if (sql.includes('UPDATE "MultiCamSong"')) { Object.assign(songs.find((s) => s.id === params[0]), { status: "requested", makeRequestedBy: params[1], makeStyle: params[2], makeOutputs: JSON.parse(params[3]) }); return { rows: [] }; }
      if (sql.includes('COUNT(*)::int AS n FROM "MultiCamClip" c JOIN')) {
        const longIds = songs.filter((g) => g.slug === params[2]).map((g) => g.id);
        return { rows: [{ n: clips.filter((c) => c.status === "uploaded" && (c.songId === params[0] || longIds.includes(c.songId))).length }] };
      }
      if (sql.includes('COUNT(*)::int AS n FROM "MultiCamClip"')) return { rows: [{ n: clips.length }] };
      if (sql.includes('INSERT INTO "MultiCamClip"')) {
        const c = { id: "clip-" + clips.length, sessionId: params[0], songId: params[1], contributor: params[2], angle: params[3], kind: params[4], filename: params[5], sizeBytes: params[8], partSize: params[9], partCount: params[10], bucket: params[11], s3Key: params[12], uploadId: params[13], status: "uploading" };
        clips.push(c); return { rows: [{ id: c.id }] };
      }
      if (sql.includes('SELECT * FROM "MultiCamClip" WHERE "id"=$1')) return { rows: clips.filter((c) => c.id === params[0] && (!sql.includes("'uploaded'") || c.status === "uploaded")) };
      if (sql.includes('UPDATE "MultiCamClip" SET "status"=\'uploaded\'')) { clips.find((c) => c.id === params[0]).status = "uploaded"; return { rows: [] }; }
      if (sql.includes('UPDATE "MultiCamClip" SET "status"=\'aborted\'')) { clips.find((c) => c.id === params[0]).status = "aborted"; return { rows: [] }; }
      if (sql.includes('FROM "MultiCamClip"')) return { rows: clips.filter((c) => c.status !== "aborted" && c.status !== "deleted") };
      return { rows: [] };
    },
    async end() {}
  };
  const sent = [];
  const s3 = { async send(cmd) { sent.push(cmd.constructor.name); if (cmd.constructor.name === "CreateMultipartUploadCommand") return { UploadId: "up-1" }; if (cmd.constructor.name === "HeadObjectCommand") return { ContentLength: clips[0]?.sizeBytes }; return {}; } };
  const deps = { s3, bucket: "test-bucket", presign: async (_c, cmd) => "https://s3.example/" + cmd.constructor.name + "?part=" + (cmd.input.PartNumber ?? ""), now: () => new Date("2026-11-08T20:00:00Z") };
  return { connect: async () => client, deps, session, songs, clips, sent, log, misses };
}

test("unknown ops are refused before touching the database", async () => {
  const w = fakeWorld();
  const r = await handleMultiCam({ op: "drop-tables" }, w.connect, json, w.deps);
  assert.equal(r.status, 400);
  assert.equal(w.log.length, 0);
});

test("band ops need a valid, open session code", async () => {
  let w = fakeWorld();
  assert.equal((await handleMultiCam({ op: "join", code: "nope" }, w.connect, json, w.deps)).status, 404);
  assert.equal((await handleMultiCam({ op: "join", code: "ZZZZZZZZZZ" }, w.connect, json, w.deps)).status, 404);
  w = fakeWorld({ status: "closed" });
  assert.equal((await handleMultiCam({ op: "join", code: "ABCDEFGHJK" }, w.connect, json, w.deps)).status, 410);
  w = fakeWorld({ expiresAt: "2026-11-08T19:00:00Z" });
  assert.equal((await handleMultiCam({ op: "join", code: "abcde-fghjk" }, w.connect, json, w.deps)).status, 410);
  w = fakeWorld();
  const ok = await handleMultiCam({ op: "join", code: "abcde-fghjk" }, w.connect, json, w.deps);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.session.brandName, "Stashbox");
  assert.equal(ok.body.songs[0].title, "Simple Twist");
  assert.equal(ok.body.session.code, undefined, "the band never gets the code back or brand ids");
});

test("a 6-digit code joins; wrong guesses are counted per phone and lock it out for a while", async () => {
  const w = fakeWorld({ code: "048213" });
  const ip = "198.51.100.7";
  const ok = await handleMultiCam({ op: "join", code: "048 213", clientIp: ip }, w.connect, json, w.deps);
  assert.equal(ok.status, 200);
  assert.equal(w.misses.size, 0, "a right code is not counted");
  for (let i = 0; i < CODE_MISS_LIMIT; i++) {
    const miss = await handleMultiCam({ op: "join", code: String(100000 + i), clientIp: ip }, w.connect, json, w.deps);
    assert.equal(miss.status, 404);
    assert.match(miss.body.error, /6 digits/);
  }
  const locked = await handleMultiCam({ op: "join", code: "048213", clientIp: ip }, w.connect, json, w.deps);
  assert.equal(locked.status, 429, "even the right code is refused once the guesses are used up");
  const other = await handleMultiCam({ op: "join", code: "048213", clientIp: "198.51.100.8" }, w.connect, json, w.deps);
  assert.equal(other.status, 200, "another phone is not affected");
  const later = { ...w.deps, now: () => new Date("2026-11-08T20:20:00Z") };
  assert.equal((await handleMultiCam({ op: "join", code: "048213", clientIp: ip }, w.connect, json, later)).status, 200, "the lock ends with its window");
});

test("the code guard never blocks joining when its table is missing", async () => {
  const w = fakeWorld({ code: "048213" });
  const client = await w.connect();
  const query = client.query.bind(client);
  client.query = async (sql, params) => { if (sql.includes("MultiCamCodeMiss")) throw Object.assign(new Error("relation does not exist"), { code: "42P01" }); return query(sql, params); };
  assert.equal((await handleMultiCam({ op: "join", code: "048213", clientIp: "198.51.100.7" }, w.connect, json, w.deps)).status, 200);
  assert.equal((await handleMultiCam({ op: "join", code: "111111", clientIp: "198.51.100.7" }, w.connect, json, w.deps)).status, 404);
});

test("a band upload goes start → complete, named and keyed per session and song", async () => {
  const w = fakeWorld();
  const size = MIN_PART_BYTES * 2 + 5;
  const start = await handleMultiCam({ op: "start-upload", code: "ABCDEFGHJK", songId: w.songs[0].id, contributor: "Michael", angle: "Drums", filename: "IMG_1.MOV", size, contentType: "video/quicktime" }, w.connect, json, w.deps);
  assert.equal(start.status, 200);
  assert.equal(start.body.partCount, 3);
  assert.equal(start.body.parts.length, 3);
  assert.match(start.body.filename, /^261108_studio-one_simple-twist_michael_drums_[0-9a-f]{6}\.mov$/);
  assert.match(w.clips[0].s3Key, /^multicam\/stashbox\/261108-studio-one-5e551011\/simple-twist\//);
  assert.deepEqual(w.sent, ["CreateMultipartUploadCommand"]);

  const missing = await handleMultiCam({ op: "complete-upload", code: "ABCDEFGHJK", clipId: start.body.clipId, parts: [{ partNumber: 1, etag: "a" }] }, w.connect, json, w.deps);
  assert.equal(missing.status, 400);

  const parts = [1, 2, 3].map((n) => ({ partNumber: n, etag: "e" + n }));
  const done = await handleMultiCam({ op: "complete-upload", code: "ABCDEFGHJK", clipId: start.body.clipId, parts }, w.connect, json, w.deps);
  assert.equal(done.status, 200);
  assert.equal(done.body.status, "uploaded");
  assert.deepEqual(w.sent.slice(1), ["CompleteMultipartUploadCommand", "HeadObjectCommand"]);
  assert.equal(done.body.songs[0].angles[0].angle, "Drums");
});

test("start-upload refuses bad names, file types and sizes", async () => {
  const w = fakeWorld();
  const base = { op: "start-upload", code: "ABCDEFGHJK", songId: w.songs[0].id, contributor: "Ron", angle: "Wide", filename: "a.mp4", size: 100 };
  assert.equal((await handleMultiCam({ ...base, contributor: "" }, w.connect, json, w.deps)).status, 400);
  assert.equal((await handleMultiCam({ ...base, filename: "a.exe" }, w.connect, json, w.deps)).status, 400);
  assert.equal((await handleMultiCam({ ...base, size: 0 }, w.connect, json, w.deps)).status, 400);
  assert.equal((await handleMultiCam({ ...base, size: 50 * 1024 ** 3 }, w.connect, json, w.deps)).status, 400);
  assert.equal((await handleMultiCam({ ...base, songId: "other" }, w.connect, json, w.deps)).status, 404);
  assert.equal(w.sent.length, 0);
});

test("host: Make it needs at least one finished clip, then records the request", async () => {
  const w = fakeWorld();
  const req = { op: "request-make", brand: "stashbox", sessionId: w.session.id, songId: w.songs[0].id, requestedBy: "dean@example.com" };
  assert.equal((await handleMultiCam(req, w.connect, json, w.deps)).status, 400);
  w.clips.push({ id: "c1", songId: w.songs[0].id, status: "uploaded", contributor: "Dean", angle: "Singer", sizeBytes: 5 });
  const r = await handleMultiCam(req, w.connect, json, w.deps);
  assert.equal(r.status, 200);
  assert.equal(w.songs[0].status, "requested");
  assert.equal(r.body.session.code, "ABCDEFGHJK", "the host does get the code back to show the QR again");
});

test("host ops are scoped to the brand", async () => {
  const w = fakeWorld();
  assert.equal((await handleMultiCam({ op: "get-session", brand: "solarmeister", sessionId: w.session.id }, w.connect, json, w.deps)).status, 404);
  assert.equal((await handleMultiCam({ op: "get-session", brand: "stashbox", sessionId: "not-a-uuid" }, w.connect, json, w.deps)).status, 400);
});

test("host: create-session validates and seeds songs", async () => {
  const w = fakeWorld();
  w.songs.length = 0;
  assert.equal((await handleMultiCam({ op: "create-session", brand: "stashbox", location: "", sessionDate: "2026-11-08" }, w.connect, json, w.deps)).status, 400);
  const r = await handleMultiCam({ op: "create-session", brand: "stashbox", location: "Studio One", sessionDate: "2026-11-08", songs: ["Lovesick", "Simple Twist", ""] }, w.connect, json, w.deps);
  assert.equal(r.status, 200);
  assert.equal(w.songs.length, 2);
  assert.match(r.body.session.code, /^\d{6}$/);
});

test("setup action is IAM-only and a dry run by default", async () => {
  const queries = [];
  const connect = async () => ({ async query(sql) { queries.push(sql); return { rows: [] }; }, async end() {} });
  assert.equal((await runMultiCamSetup({ requestContext: {} }, connect, json)).status, 403);
  const dry = await runMultiCamSetup({}, connect, json);
  assert.equal(dry.body.mode, "dry-run");
  assert.ok(!queries.some((q) => q.includes("CREATE TABLE")));
  const applied = await runMultiCamSetup({ mode: "apply" }, connect, json);
  assert.deepEqual(applied.body.created, ["MultiCamSession", "MultiCamSong", "MultiCamClip", "MultiCamBlockedUser", "MultiCamCodeMiss"]);
  assert.ok(queries.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "MultiCamClip"')));
});

test("a long take (several songs in one file) counts for every song's Make it", async () => {
  assert.equal(slug(LONG_TAKE_TITLE), LONG_TAKE_SLUG);
  const w = fakeWorld();
  w.songs.push({ id: "50000000-0000-4000-8000-000000000002", sessionId: w.session.id, title: LONG_TAKE_TITLE, slug: LONG_TAKE_SLUG, position: 1, status: "collecting" });
  w.clips.push({ id: "c9", songId: w.songs[1].id, status: "uploaded", contributor: "Ron", angle: "Wide", sizeBytes: 9 });
  const r = await handleMultiCam({ op: "request-make", brand: "stashbox", sessionId: w.session.id, songId: w.songs[0].id }, w.connect, json, w.deps);
  assert.equal(r.status, 200);
  assert.equal(w.songs[0].status, "requested");
  const own = await handleMultiCam({ op: "request-make", brand: "stashbox", sessionId: w.session.id, songId: w.songs[1].id }, w.connect, json, w.deps);
  assert.equal(own.status, 400, "the long-take bucket itself is not a song to make");
  const joined = await handleMultiCam({ op: "join", code: "ABCDEFGHJK" }, w.connect, json, w.deps);
  assert.equal(joined.body.longTakeTitle, LONG_TAKE_TITLE);
  assert.equal(joined.body.songs.find((x) => x.longTake).title, LONG_TAKE_TITLE);
});

// ---------- Make it: style prompt + outputs (2026-11-02) ----------

test("makeRequest defaults, cleans the prompt and refuses bad outputs", () => {
  assert.deepEqual(makeRequest({}), { style: null, outputs: DEFAULT_OUTPUTS });
  assert.equal(cleanStyle("  Warm\tsurf\r\n\r\n\r\n\r\nvibe \u0007 "), "Warm surf\n\nvibe");
  const r = makeRequest({ style: "Psychedelic 60s, mirror floor", outputs: { full: true, shorts: 0, stills: false, quality: "1080p+4k" } });
  assert.equal(r.style, "Psychedelic 60s, mirror floor");
  assert.deepEqual(r.outputs, { full: true, shorts: 0, stills: false, quality: "1080p+4k" });
  assert.throws(() => makeRequest({ style: "x".repeat(MAX_STYLE_CHARS + 1) }), /too long/);
  assert.throws(() => makeRequest({ outputs: { shorts: 21 } }), /Shorts/);
  assert.throws(() => makeRequest({ outputs: { shorts: 1.5 } }), /Shorts/);
  assert.throws(() => makeRequest({ outputs: { quality: "8k" } }), /Quality/);
  assert.throws(() => makeRequest({ outputs: { full: false, shorts: 0, stills: false } }), /at least one/);
  assert.equal(makeRequest({ outputs: { full: "yes" } }).outputs.full, false, "only a real true turns an output on");
});

test("host: Make it saves the style prompt and outputs, can be changed, and is locked once rendering", async () => {
  const w = fakeWorld();
  w.clips.push({ id: "c1", songId: w.songs[0].id, status: "uploaded", contributor: "Dean", angle: "Singer", sizeBytes: 5 });
  const base = { op: "request-make", brand: "stashbox", sessionId: w.session.id, songId: w.songs[0].id, requestedBy: "dean@example.com" };
  assert.equal((await handleMultiCam({ ...base, outputs: { quality: "8k" } }, w.connect, json, w.deps)).status, 400);
  assert.equal(w.songs[0].status, "collecting", "a bad request records nothing");
  const r = await handleMultiCam({ ...base, style: "Warm surf vibe, smooth dissolves", outputs: { shorts: 2 } }, w.connect, json, w.deps);
  assert.equal(r.status, 200);
  assert.equal(r.body.songs[0].makeStyle, "Warm surf vibe, smooth dissolves");
  assert.deepEqual(r.body.songs[0].makeOutputs, { full: true, shorts: 2, stills: true, quality: "1080p" });
  const again = await handleMultiCam({ ...base, style: "Psychedelic instead" }, w.connect, json, w.deps);
  assert.equal(again.body.songs[0].makeStyle, "Psychedelic instead");
  w.songs[0].status = "rendering";
  assert.equal((await handleMultiCam({ ...base, style: "too late" }, w.connect, json, w.deps)).status, 409);
});

test("setup adds the Make-it columns to existing tables", async () => {
  const queries = [];
  const connect = async () => ({ async query(sql) { queries.push(sql); return { rows: [] }; }, async end() {} });
  const dry = await runMultiCamSetup({}, connect, json);
  assert.deepEqual(dry.body.missingColumns.slice(0, 2), ["MultiCamSong.makeStyle", "MultiCamSong.makeOutputs"]);
  assert.ok(!queries.some((q) => q.includes("ALTER TABLE")));
  const applied = await runMultiCamSetup({ mode: "apply" }, connect, json);
  assert.deepEqual(applied.body.addedColumns.slice(0, 2), ["MultiCamSong.makeStyle", "MultiCamSong.makeOutputs"]);
  assert.ok(queries.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "makeStyle"')));
});

// ---------- Stashbox app: public sessions, Start-song cue, late uploads, hide and block (2026-12-03) ----------

const NOW = new Date("2026-11-08T20:00:00Z");
const USER = "6f1c2d3e-0000-4000-8000-00000000aaaa";
const OTHER = "6f1c2d3e-0000-4000-8000-00000000bbbb";

test("upload windows, the live cue and the inputs the app proxy passes", () => {
  const open = { status: "open", expiresAt: "2026-11-09T02:00:00Z" };
  assert.deepEqual(sessionWindows(open, NOW), { live: true, late: false });
  assert.deepEqual(sessionWindows({ ...open, status: "closed", uploadsUntil: "2026-11-20T00:00:00Z" }, NOW), { live: false, late: true });
  assert.deepEqual(sessionWindows({ ...open, status: "closed", uploadsUntil: "2026-11-01T00:00:00Z" }, NOW), { live: false, late: false });

  const cued = { ...open, liveSongId: "song-1", liveStartAt: "2026-11-08T20:00:05Z" };
  assert.deepEqual(liveCue(cued, NOW), { songId: "song-1", startAt: "2026-11-08T20:00:05.000Z" });
  assert.equal(liveCue({ ...cued, status: "closed" }, NOW), null, "an ended session has no cue");
  assert.equal(liveCue(cued, new Date(Date.parse(cued.liveStartAt) + (LIVE_CUE_MAX_MINUTES + 1) * 60000)), null, "a forgotten cue lapses");
  assert.equal(liveCue(open, NOW), null);

  assert.equal(lateUploadDays(undefined), DEFAULT_LATE_UPLOAD_DAYS);
  assert.equal(lateUploadDays(0), 0);
  assert.equal(lateUploadDays(61), null);
  assert.equal(lateUploadDays(1.5), null);
  assert.equal(cleanAppUser(USER), USER);
  assert.equal(cleanAppUser("x"), null);
  assert.equal(cleanAppUser("a b; drop"), null);
});

function appWorld({ session: over = {} } = {}) {
  const brand = { id: "b1", slug: "stashbox", name: "Stashbox" };
  const session = {
    id: "5e551011-0000-4000-8000-000000000001", brandId: "b1", code: "ABCDEFGHJK", title: "Stashbox Does Dylan", location: "Studio One",
    sessionDate: "2026-11-08", status: "open", expiresAt: "2026-11-09T02:00:00Z", public: true, uploadsUntil: null, liveSongId: null, liveStartAt: null, ...over
  };
  const songs = [
    { id: "50000000-0000-4000-8000-000000000001", sessionId: session.id, title: "Simple Twist", slug: "simple-twist", position: 0, status: "collecting" },
    { id: "50000000-0000-4000-8000-000000000002", sessionId: session.id, title: LONG_TAKE_TITLE, slug: LONG_TAKE_SLUG, position: 1, status: "collecting" }
  ];
  const clips = [];
  const blocked = new Set();
  let misses = 0;
  const client = {
    async query(sql, p = []) {
      if (sql.includes('INSERT INTO "MultiCamCodeMiss"')) { misses++; return { rows: [] }; }
      if (sql.includes('FROM "Brand"')) return { rows: p[0] === "stashbox" ? [brand] : [] };
      if (sql.includes('FROM "MultiCamSession" WHERE "brandId"=$1 AND "public"=true')) return { rows: session.public ? [session] : [] };
      if (sql.includes('FROM "MultiCamSession" WHERE "code"=$1')) return { rows: p[0] === session.code ? [session] : [] };
      if (sql.includes('FROM "MultiCamSession" WHERE "id"=$1 AND "brandId"=$2 AND "public"=true')) return { rows: p[0] === session.id && session.public ? [session] : [] };
      if (sql.includes('SELECT * FROM "MultiCamSession" WHERE "id"=$1 AND "brandId"=$2')) return { rows: p[0] === session.id ? [session] : [] };
      if (sql.includes('UPDATE "MultiCamSession" SET "public"')) { Object.assign(session, { public: p[1], uploadsUntil: p[2] }); return { rows: [session] }; }
      if (sql.includes('UPDATE "MultiCamSession" SET "liveSongId"')) { Object.assign(session, { liveSongId: p[1], liveStartAt: p[2] }); return { rows: [session] }; }
      if (sql.includes('SELECT 1 FROM "MultiCamBlockedUser"')) return { rows: blocked.has(p[0]) ? [{}] : [] };
      if (sql.includes('SELECT "appUser" FROM "MultiCamBlockedUser"')) return { rows: p[0].filter((u) => blocked.has(u)).map((appUser) => ({ appUser })) };
      if (sql.includes('INSERT INTO "MultiCamBlockedUser"')) { blocked.add(p[0]); return { rows: [] }; }
      if (sql.includes('DELETE FROM "MultiCamBlockedUser"')) { blocked.delete(p[0]); return { rows: [] }; }
      if (sql.includes('SELECT "title" FROM "MultiCamSong"')) return { rows: songs.filter((s) => s.id === p[0]) };
      if (sql.includes('FROM "MultiCamSong" WHERE "id"=$1 AND "sessionId"=$2')) return { rows: songs.filter((s) => s.id === p[0]) };
      if (sql.includes('FROM "MultiCamSong" WHERE "sessionId"=$1 ORDER BY')) return { rows: songs };
      if (sql.includes('COUNT(*) FILTER')) return { rows: [{ n: clips.length, mine: clips.filter((c) => c.appUser === p[1]).length }] };
      if (sql.includes('INSERT INTO "MultiCamClip"')) {
        const c = { id: "clip-" + clips.length, sessionId: p[0], songId: p[1], contributor: p[2], angle: p[3], kind: p[4], filename: p[5], contentType: p[7], sizeBytes: p[8], bucket: p[11], s3Key: p[12], appUser: p[14], source: "app", recordedLive: p[15], hidden: false, status: "uploading" };
        clips.push(c); return { rows: [{ id: c.id }] };
      }
      if (sql.includes('"appUser"=$3')) return { rows: clips.filter((c) => c.id === p[0] && c.appUser === p[2]) };
      if (sql.includes('SELECT * FROM "MultiCamClip" WHERE "id"=$1 AND "sessionId"=$2')) return { rows: clips.filter((c) => c.id === p[0] && !(sql.includes("<>'deleted'") && c.status === "deleted")) };
      if (sql.includes('UPDATE "MultiCamClip" SET "status"=\'deleted\'')) { clips.find((c) => c.id === p[0]).status = "deleted"; return { rows: [] }; }
      if (sql.includes('UPDATE "MultiCamClip" SET "status"=\'uploaded\'')) { clips.find((c) => c.id === p[0]).status = "uploaded"; return { rows: [] }; }
      if (sql.includes('UPDATE "MultiCamClip" SET "status"=\'aborted\'')) { clips.find((c) => c.id === p[0]).status = "aborted"; return { rows: [] }; }
      if (sql.includes('UPDATE "MultiCamClip" SET "hidden"=$3')) { const c = clips.find((x) => x.id === p[0]); if (c) c.hidden = p[2]; return { rows: c ? [{ id: c.id }] : [] }; }
      if (sql.includes('UPDATE "MultiCamClip" SET "hidden"=true WHERE "appUser"=$1')) { clips.filter((c) => c.appUser === p[0]).forEach((c) => (c.hidden = true)); return { rows: [] }; }
      if (sql.includes('JOIN "MultiCamSong" g ON g."id"=c."songId"')) return { rows: clips.filter((c) => c.appUser === p[1] && c.status !== "aborted").map((c) => ({ ...c, songTitle: songs.find((s) => s.id === c.songId).title })) };
      if (sql.includes('FROM "MultiCamClip"')) return { rows: clips.filter((c) => c.status !== "aborted" && c.status !== "deleted") };
      return { rows: [] };
    },
    async end() {}
  };
  const signed = [];
  const deletedKeys = [];
  const s3 = { async send(cmd) { if (cmd.constructor.name === "DeleteObjectCommand") { deletedKeys.push(cmd.input.Key); return {}; } if (cmd.constructor.name === "HeadObjectCommand") { const c = clips.find((x) => x.s3Key === cmd.input.Key); return { ContentLength: c?.sizeBytes }; } return {}; } };
  const deps = { s3, bucket: "test-bucket", now: () => NOW, presign: async (_c, cmd, opts) => { signed.push({ cmd: cmd.constructor.name, input: cmd.input, opts }); return "https://s3.example/put?" + cmd.input.Key; } };
  const call = (body) => handleMultiCam({ brand: "stashbox", appUser: USER, ...body }, async () => client, json, deps);
  return { call, session, songs, clips, blocked, signed, deletedKeys, missCount: () => misses };
}

test("app-config: Film the show appears only while a show is public, signed out too", async () => {
  const w = appWorld();
  assert.deepEqual((await w.call({ op: "app-config", appUser: undefined })).body, { ok: true, filming: true });
  w.session.public = false;
  assert.equal((await w.call({ op: "app-config", appUser: undefined })).body.filming, false);
  assert.equal((await w.call({ op: "app-config", brand: "nope" })).status, 404);
});

test("app ops need a signed-in app user", async () => {
  const w = appWorld();
  assert.equal((await w.call({ op: "app-shows", appUser: undefined })).status, 401);
  assert.equal((await w.call({ op: "app-shows", appUser: "bad user" })).status, 401);
  assert.equal((await w.call({ op: "app-shows" })).status, 200);
});

test("the app lists public shows and joins them by id, or any session by its QR code", async () => {
  const w = appWorld();
  const shows = await w.call({ op: "app-shows" });
  assert.equal(shows.body.shows[0].title, "Stashbox Does Dylan");
  assert.equal(shows.body.shows[0].code, undefined, "the list never hands out session codes");
  const joined = await w.call({ op: "app-session", sessionId: w.session.id });
  assert.equal(joined.status, 200);
  assert.deepEqual(joined.body.songs.map((s) => s.longTake), [false, true]);
  assert.equal(joined.body.session.live, true);

  w.session.public = false;
  assert.equal((await w.call({ op: "app-session", sessionId: w.session.id })).status, 404, "a private session is not open by id");
  assert.equal((await w.call({ op: "app-session", code: "abcde-fghjk" })).status, 200, "but the QR code still works");
});

test("the app joins a 6-digit code typed in its scan box, and wrong codes are counted", async () => {
  const w = appWorld({ session: { code: "731905", public: false } });
  assert.equal((await w.call({ op: "app-session", code: "731 905", clientIp: "198.51.100.9" })).status, 200);
  const miss = await w.call({ op: "app-session", code: "731906", clientIp: "198.51.100.9" });
  assert.equal(miss.status, 404);
  assert.equal(w.missCount(), 1);
});

test("after the show, a public session takes late uploads until its window closes", async () => {
  const w = appWorld({ session: { status: "closed", uploadsUntil: "2026-11-20T00:00:00Z" } });
  const joined = await w.call({ op: "app-session", sessionId: w.session.id });
  assert.equal(joined.status, 200);
  assert.deepEqual([joined.body.session.live, joined.body.session.late], [false, true]);
  const up = await w.call({ op: "app-start-upload", sessionId: w.session.id, songId: w.songs[0].id, contributor: "Sam", angle: "Crowd", filename: "IMG_9.MOV", size: 1000, contentType: "video/quicktime", recordedLive: true });
  assert.equal(up.status, 200);
  assert.equal(w.clips[0].recordedLive, false, "only a clip filmed while the show is on counts as live");

  w.session.uploadsUntil = "2026-11-08T00:00:00Z";
  assert.equal((await w.call({ op: "app-session", sessionId: w.session.id })).status, 410);
});

test("host Start song cues every phone; Stop clears it", async () => {
  const w = appWorld();
  const host = (body) => w.call({ appUser: undefined, sessionId: w.session.id, requestedBy: "dean@example.com", ...body });
  assert.equal((await host({ op: "start-song", songId: w.songs[1].id })).status, 400, "the long-take bucket is not a song to start");
  const started = await host({ op: "start-song", songId: w.songs[0].id, countdown: 5 });
  assert.equal(started.status, 200);
  assert.equal(started.body.session.live.songId, w.songs[0].id);

  const live = await w.call({ op: "app-live", sessionId: w.session.id });
  assert.equal(live.body.cue.songTitle, "Simple Twist");
  assert.equal(Date.parse(live.body.cue.startAt) - Date.parse(live.body.serverTime), 5000, "phones count down to a server-time start");

  await host({ op: "stop-song" });
  assert.equal((await w.call({ op: "app-live", sessionId: w.session.id })).body.cue, null);
  w.session.status = "closed";
  assert.equal((await host({ op: "start-song", songId: w.songs[0].id })).status, 409);
});

test("an app upload is one signed PUT, owned by its user, checked on complete", async () => {
  const w = appWorld();
  const base = { sessionId: w.session.id, songId: w.songs[0].id, contributor: "Sam", angle: "Crowd" };
  assert.equal((await w.call({ op: "app-start-upload", ...base, filename: "board.wav", size: 10 })).status, 400, "video only from the app");
  assert.equal((await w.call({ op: "app-start-upload", ...base, filename: "a.mov", size: MAX_APP_CLIP_BYTES + 1 })).status, 400);

  const up = await w.call({ op: "app-start-upload", ...base, filename: "IMG_1.MOV", size: 2048, contentType: "video/quicktime", recordedLive: true });
  assert.equal(up.status, 200);
  assert.equal(up.body.method, "PUT");
  assert.deepEqual(up.body.headers, { "Content-Type": "video/quicktime" });
  assert.equal(w.signed[0].cmd, "PutObjectCommand");
  assert.ok(w.signed[0].opts.signableHeaders.has("content-type"));
  assert.match(w.clips[0].s3Key, /^multicam\/stashbox\/261108-studio-one-5e551011\/simple-twist\/261108_studio-one_simple-twist_sam_crowd_[0-9a-f]{6}\.mov$/);
  assert.equal(w.clips[0].recordedLive, true);

  assert.equal((await w.call({ op: "app-complete-upload", sessionId: w.session.id, clipId: up.body.clipId, appUser: OTHER })).status, 404, "someone else's clip");
  const retry = await w.call({ op: "app-retry-upload", sessionId: w.session.id, clipId: up.body.clipId });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.url, up.body.url);
  const done = await w.call({ op: "app-complete-upload", sessionId: w.session.id, clipId: up.body.clipId });
  assert.equal(done.body.status, "uploaded");
  assert.equal((await w.call({ op: "app-retry-upload", sessionId: w.session.id, clipId: up.body.clipId })).status, 409);

  const mine = await w.call({ op: "app-my-clips", sessionId: w.session.id });
  assert.deepEqual(mine.body.clips.map((c) => [c.songTitle, c.status]), [["Simple Twist", "uploaded"]]);
  assert.equal((await w.call({ op: "app-my-clips", sessionId: w.session.id, appUser: OTHER })).body.clips.length, 0, "nobody sees anyone else's clips");
});

test("host hides a clip or blocks its account; a blocked account can't upload and leaves every edit", async () => {
  const w = appWorld();
  const up = await w.call({ op: "app-start-upload", sessionId: w.session.id, songId: w.songs[0].id, contributor: "Spam", angle: "Crowd", filename: "x.mp4", size: 10 });
  const host = (body) => w.call({ appUser: undefined, sessionId: w.session.id, ...body });
  const hidden = await host({ op: "hide-clip", clipId: up.body.clipId });
  assert.equal(hidden.body.songs[0].clips[0].hidden, true);
  assert.equal(hidden.body.songs[0].clips[0].source, "app");
  await host({ op: "hide-clip", clipId: up.body.clipId, hidden: false });
  assert.equal(w.clips[0].hidden, false);

  const blocked = await host({ op: "block-user", clipId: up.body.clipId });
  assert.equal(blocked.status, 200);
  assert.equal(blocked.body.songs[0].clips[0].blocked, true);
  assert.equal(w.clips[0].hidden, true);
  const again = await w.call({ op: "app-start-upload", sessionId: w.session.id, songId: w.songs[0].id, contributor: "Spam", angle: "Crowd", filename: "y.mp4", size: 10 });
  assert.equal(again.status, 403);
  assert.equal((await w.call({ op: "app-live", sessionId: w.session.id })).status, 200, "blocked users can still look");
  await host({ op: "unblock-user", clipId: up.body.clipId });
  assert.equal(w.blocked.size, 0);
});

test("host: delete-clip removes the clip from the list and its file from S3", async () => {
  const w = appWorld({ session: { public: true } });
  const up = await w.call({ op: "app-start-upload", sessionId: w.session.id, songId: w.songs[0].id, contributor: "Dean", angle: "Crowd", filename: "x.mp4", size: 10 });
  const host = (body) => w.call({ appUser: undefined, sessionId: w.session.id, ...body });
  const r = await host({ op: "delete-clip", clipId: up.body.clipId });
  assert.equal(r.status, 200);
  assert.equal(r.body.songs[0].clips.length, 0);
  assert.equal(w.clips[0].status, "deleted");
  assert.equal(w.deletedKeys.length, 1);
  assert.equal(w.deletedKeys[0], w.clips[0].s3Key);
  assert.equal((await host({ op: "delete-clip", clipId: up.body.clipId })).status, 404, "a deleted clip can't be deleted again");
});

test("host: making a session public opens late uploads after the show", async () => {
  const w = appWorld({ session: { public: false } });
  const host = (body) => w.call({ appUser: undefined, sessionId: w.session.id, ...body });
  assert.equal((await host({ op: "set-public", public: true, lateDays: 99 })).status, 400);
  const r = await host({ op: "set-public", public: true, lateDays: 7 });
  assert.equal(r.body.session.public, true);
  assert.equal(new Date(w.session.uploadsUntil).toISOString(), "2026-11-16T02:00:00.000Z", "7 days after the live window ends");
  await host({ op: "set-public", public: false });
  assert.equal(w.session.uploadsUntil, null);
});

test("recode gives every older session a new 6-digit code; IAM-only and a dry run by default", async () => {
  const sessions = [
    { id: "s1", code: "ABCDEFGHJK", location: "Studio One", title: null, sessionDate: "2026-12-10", status: "open" },
    { id: "s2", code: "UQ5UT3EA2N", location: "Apple test", title: null, sessionDate: "2026-12-04", status: "closed" },
    { id: "s3", code: "906059", location: "New", title: null, sessionDate: "2026-12-11", status: "closed" }
  ];
  const connect = async () => ({
    async query(sql, p = []) {
      if (sql.startsWith("SELECT")) return { rows: sessions.filter((s) => !/^\d{6}$/.test(s.code)) };
      if (sql.startsWith("UPDATE")) {
        if (sessions.some((s) => s.code === p[0])) return { rows: [] };
        const s = sessions.find((x) => x.id === p[1]); s.code = p[0]; return { rows: [{ id: s.id }] };
      }
      return { rows: [] };
    },
    async end() {}
  });
  assert.equal((await runMultiCamRecode({ requestContext: {} }, connect, json)).status, 403);
  const dry = await runMultiCamRecode({}, connect, json);
  assert.equal(dry.body.toRecode, 2);
  assert.equal(sessions[0].code, "ABCDEFGHJK", "a dry run changes nothing");
  const picks = [906059, 906059, 123456, 4321];
  const applied = await runMultiCamRecode({ mode: "apply" }, connect, json, () => picks.shift());
  assert.equal(applied.status, 200);
  assert.equal(applied.body.recoded, 2);
  assert.deepEqual(sessions.map((s) => s.code), ["123456", "004321", "906059"], "a clash with an existing code picks again");
});
