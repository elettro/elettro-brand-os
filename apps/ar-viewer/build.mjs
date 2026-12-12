// Assembles dist/ exactly as it will sit in the bucket root:
//   viewer/*          this app (index.html, viewer.js, logic.js, viewer.css, A-Frame fork)
//   external/xr       8th Wall engine binary (npm @8thwall/engine-binary; face tracking files left out, AR doesn't use them)
//   lens/*            lens pages that run without 8th Wall (Jump Meter: /lens/jump-meter/, served at jump.elettro.com; ar.elettro.com does not link to it)
//   external/mediapipe MediaPipe Tasks Vision (npm @mediapipe/tasks-vision) + the pose model, for the lens pages
//   external/xrextras 8th Wall xrextras (vendored: the npm build lays its resources out differently from the one we phone-tested)
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "dist");
const require = createRequire(import.meta.url);

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "viewer"), { recursive: true });
for (const f of ["index.html", "viewer.js", "logic.js", "sheet.js", "viewer.css"]) cpSync(join(here, "src", f), join(dist, "viewer", f));
// Cache-bust the files that change with every deploy (phones cache them hard).
const v = Date.now().toString(36);
const indexPath = join(dist, "viewer", "index.html");
writeFileSync(indexPath, readFileSync(indexPath, "utf8").replace('/viewer/viewer.css"', `/viewer/viewer.css?v=${v}"`).replace('/viewer/viewer.js"', `/viewer/viewer.js?v=${v}"`));
const jsPath = join(dist, "viewer", "viewer.js");
writeFileSync(jsPath, readFileSync(jsPath, "utf8").replace('"/viewer/logic.js"', `"/viewer/logic.js?v=${v}"`).replace('"/viewer/sheet.js"', `"/viewer/sheet.js?v=${v}"`));
cpSync(join(here, "vendor", "8frame-1.5.0.min.js"), join(dist, "viewer", "8frame-1.5.0.min.js"));
cpSync(join(here, "vendor", "xrextras"), join(dist, "external", "xrextras"), { recursive: true });

// Lens pages (/lens/<name>/, e.g. the Jump Meter) and the MediaPipe pose tracker they use, served from the AR host
// itself rather than a third-party CDN. The pages fall back to the CDN when these files are missing.
cpSync(join(here, "src", "lens"), join(dist, "lens"), { recursive: true });
for (const page of ["jump-meter"]) {
  const p = join(dist, "lens", page, "index.html");
  writeFileSync(p, readFileSync(p, "utf8").replace(/(\/lens\/[a-z-]+\/[a-z-]+\.(?:js|css))"/g, `$1?v=${v}"`));
  const js = join(dist, "lens", page, "jump.js");
  writeFileSync(js, readFileSync(js, "utf8").replace('"./jump-core.js"', `"./jump-core.js?v=${v}"`));
}
const mp = dirname(require.resolve("@mediapipe/tasks-vision")) // its exports hide package.json;
mkdirSync(join(dist, "external", "mediapipe", "wasm"), { recursive: true });
// .js, not .mjs: S3 uploads guess the content type from the extension and module scripts need a JavaScript one.
cpSync(join(mp, "vision_bundle.mjs"), join(dist, "external", "mediapipe", "vision_bundle.js"));
for (const f of ["vision_wasm_internal.js", "vision_wasm_internal.wasm"]) cpSync(join(mp, "wasm", f), join(dist, "external", "mediapipe", "wasm", f));
const POSE_MODEL = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";
try {
  const r = await fetch(POSE_MODEL);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  writeFileSync(join(dist, "external", "mediapipe", "pose_landmarker_lite.task"), Buffer.from(await r.arrayBuffer()));
} catch (e) {
  console.warn("pose model not downloaded (the lens will load it from Google's CDN):", e.message);
}

const engine = join(dirname(require.resolve("@8thwall/engine-binary/package.json")), "dist");
cpSync(engine, join(dist, "external", "xr"), {
  recursive: true,
  filter: (src) => !/xr-face\.js$|face-[a-z-]+\.tflite$/.test(basename(src))
});
console.log("built", dist);
