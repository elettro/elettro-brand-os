import test from "node:test";
import assert from "node:assert/strict";
import { runLinkTiktokVersions, tiktokVersionId, useTiktokVersions } from "../services/dev-api-lambda/tiktok-versions.mjs";
import { poolRejection, resolvePlannerSettings } from "../services/dev-api-lambda/planner-v2.mjs";
import { libraryAsset } from "../services/dev-api-lambda/library-publications.mjs";
import { frameRateOf, videoFrameRate, checkFrameRate } from "../services/tiktok-lambda/index.mjs";

const json = (status, body) => ({ status, body });
const OLD = "11111111-1111-4111-8111-111111111111", NEW = "22222222-2222-4222-8222-222222222222";
const row = (id, more = {}) => ({ id, brandId: "b1", kind: "video", tags: [], retiredAt: null, allowedDestinations: [], excludedDestinations: [], ...more });

function db(files) {
  const writes = [];
  return { writes, connect: async () => ({
    async query(sql, params) {
      if (sql.startsWith("SELECT")) return { rows: files[params[1]] ? [files[params[1]]] : [] };
      writes.push({ sql, params });
      return { rows: [], rowCount: 1 };
    }, async end() {} }) };
}
const item = { brandSlug: "therasbox", sourcePath: "/B/Clip.mp4", fps: 15, tiktokPath: "/B/Clip_tiktok-30fps.mp4" };

test("linking is IAM-only, a dry run by default, and only for clips under 23 fps", async () => {
  const d = db({ "/b/clip.mp4": row(OLD), "/b/clip_tiktok-30fps.mp4": row(NEW) });
  assert.equal((await runLinkTiktokVersions({ rawPath: "/x", items: [item] }, d.connect, json)).status, 403);
  assert.equal((await runLinkTiktokVersions({ items: [item] }, d.connect, json)).body.results[0].status, "would-link");
  assert.equal(d.writes.length, 0);
  assert.equal((await runLinkTiktokVersions({ items: [{ ...item, fps: 24 }] }, d.connect, json)).body.results[0].status, "rejected");
  assert.equal((await runLinkTiktokVersions({ items: [{ ...item, tiktokPath: "/B/none.mp4" }] }, d.connect, json)).body.results[0].status, "version-not-found");
});

test("apply tags both files, keeps the clip's own tags and restricts the 30 fps file to TikTok", async () => {
  const d = db({ "/b/clip.mp4": row(OLD, { tags: ["song:skunk", "fps:12", "under-23fps"] }), "/b/clip_tiktok-30fps.mp4": row(NEW) });
  const r = await runLinkTiktokVersions({ mode: "apply", items: [item] }, d.connect, json);
  assert.equal(r.body.results[0].status, "linked");
  const [, original, version] = d.writes;
  assert.deepEqual(original.params[1], ["song:skunk", "under-23fps", "fps:15", `tiktok-version:${NEW}`]);
  assert.deepEqual(version.params, [NEW, OLD, ["song:skunk", "tiktok-30fps", "fps:30", `tiktok-version-of:${OLD}`], []]);
  assert.match(version.sql, /"allowedDestinations"=ARRAY\['tiktok'\]/);
});

test("a clip kept off TikTok keeps its 30 fps file off TikTok", async () => {
  const d = db({ "/b/clip.mp4": row(OLD, { allowedDestinations: ["youtube"] }), "/b/clip_tiktok-30fps.mp4": row(NEW) });
  await runLinkTiktokVersions({ mode: "apply", items: [item] }, d.connect, json);
  assert.deepEqual(d.writes[2].params[3], ["tiktok"]);
});

test("the planner never picks a clip under 23 fps for TikTok, and the 30 fps file for nothing else", () => {
  const settings = resolvePlannerSettings({ planner: { sectors: [{ id: "a", match: {} }] } });
  const clip = { kind: "video", aspectRatioLabel: "9x16", durationMs: 20000 };
  const on = (destination, placement, more) => poolRejection({ ...clip, ...more }, { destination, placement }, settings);
  assert.equal(on("tiktok", "video", { tags: ["under-23fps"] }), "frame-rate");
  assert.notEqual(on("youtube", "short", { tags: ["under-23fps"] }), "frame-rate");
  assert.equal(on("tiktok", "video", { tags: ["tiktok-30fps"], allowedDestinations: ["tiktok"] }), null);
  assert.equal(on("youtube", "short", { tags: ["tiktok-30fps"], allowedDestinations: ["tiktok"] }), "destination");
});

test("a post scheduled or sent with the original goes out as the linked file", async () => {
  const linked = { id: NEW, filename: "new.mp4", sourcePath: "/b/new.mp4", fileSizeBytes: "9" };
  const client = { query: async (sql) => ({ rows: sql.includes("ANY($1::uuid[])") ? [linked] : [{ id: OLD, filename: "old.mp4", sourcePath: "/b/old.mp4", tags: [`tiktok-version:${NEW}`] }] }) };
  const posts = [{ brandId: "b1", placement: "video", assetTags: [`tiktok-version:${NEW}`], dropboxPath: "/b/old.mp4" }, { brandId: "b1", placement: "video", assetTags: [], dropboxPath: "/b/x.mp4" }];
  await useTiktokVersions(client, posts);
  assert.deepEqual(posts.map((p) => p.dropboxPath), ["/b/new.mp4", "/b/x.mp4"]);
  await useTiktokVersions({ query: async () => ({ rows: [] }) }, posts.slice(1));
  const asked = async (destination) => (await libraryAsset(client, { id: "b1" }, { id: OLD, destination })).body.asset;
  assert.equal((await asked("tiktok")).sourcePath, "/b/new.mp4");
  assert.equal((await asked("tiktok")).id, OLD);
  assert.equal((await asked(undefined)).sourcePath, "/b/old.mp4");
  assert.equal(tiktokVersionId(["tiktok-version:nope"]), null);
});

// A minimal MP4: ftyp, mdat, then moov last, as many exporters write it.
const box = (type, ...parts) => { const body = Buffer.concat(parts); const head = Buffer.alloc(8); head.writeUInt32BE(body.length + 8); head.write(type, 4, "latin1"); return Buffer.concat([head, body]); };
const u32 = (...n) => { const b = Buffer.alloc(n.length * 4); n.forEach((v, i) => b.writeUInt32BE(v, i * 4)); return b; };
const track = (type, frames, scale, delta) => box("trak", box("mdia", box("mdhd", u32(0, 0, 0, scale, frames * delta, 0)),
  box("hdlr", u32(0, 0), Buffer.from(type), u32(0, 0, 0)), box("minf", box("stbl", box("stts", u32(0, 1, frames, delta))))));
const movie = (frames, scale, delta) => Buffer.concat([box("ftyp", u32(0)), box("mdat", Buffer.alloc(500)), box("moov", box("mvhd", u32(0)), track("soun", 900, 48000, 1024), track("vide", frames, scale, delta))]);
const serve = (bytes) => async (_url, { headers }) => {
  const [, a, b] = /bytes=(\d+)-(\d+)/.exec(headers.range);
  return { status: 206, arrayBuffer: async () => bytes.subarray(Number(a), Number(b) + 1) };
};

test("the worker reads the frame rate from the file's headers and refuses what TikTok refuses", async () => {
  const fps = async (bytes, get = serve(bytes)) => videoFrameRate({ link: "x", size: bytes.length }, get);
  assert.equal(await fps(movie(300, 15360, 1024)), 15);
  assert.equal(Math.round((await fps(movie(300, 30000, 1001))) * 100) / 100, 29.97);
  assert.equal(await fps(Buffer.from("not a video at all, really")), null);
  assert.equal(await fps(movie(1, 1, 1), async () => ({ status: 200 })), null);
  assert.equal(frameRateOf(Buffer.alloc(0)), null);
  assert.throws(() => checkFrameRate(15), /15 frames per second; TikTok needs 23 to 60/);
  assert.throws(() => checkFrameRate(120), /TikTok needs/);
  for (const ok of [23.976, 24, 30, 60, null]) checkFrameRate(ok);
});
