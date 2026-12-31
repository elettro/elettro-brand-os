// Copies services/shared/secret-store.mjs into every folder that ships it (each Lambda zip holds only its own folder).
import { copyFileSync } from "node:fs";
const root = new URL("../", import.meta.url);
export const COPIES = [
  ...["ai", "bluesky", "dev-api", "dropbox-sync", "dropbox-upload", "gmb", "linkedin", "mastodon", "meta", "pinterest", "secret-store", "snapchat",
    "substack", "threads", "tiktok", "x", "youtube-upload"].map((name) => `services/${name}-lambda/secret-store.mjs`),
  "apps/web/lib/secret-store.mjs"
];
if (process.argv[1]?.endsWith("sync-secret-store.mjs")) {
  for (const copy of COPIES) copyFileSync(new URL("services/shared/secret-store.mjs", root), new URL(copy, root));
}
