import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { connectionsReadOnly } from "../apps/web/lib/connection-permissions.ts";

test("Connections exception is specific to one account and brand", () => {
  assert.equal(connectionsReadOnly("Amee@SilverbackMusic.net", "stashbox"), true);
  assert.equal(connectionsReadOnly("amee@silverbackmusic.net", "silverback-music"), false);
  assert.equal(connectionsReadOnly("other@example.com", "stashbox"), false);
});

test("each Connections handler checks management or owner access", () => {
  const root = new URL("../apps/web/app/api/connections/", import.meta.url);
  const files = readdirSync(root, { recursive: true }).filter(p => p.endsWith("route.ts"));
  assert.ok(files.includes("disconnect/route.ts"));
  for (const path of files) {
    const source = readFileSync(new URL(path, root), "utf8");
    assert.match(source, /await (?:authenticated|canManageConnections)\(/, path);
  }
});

test("every network card honors the brand lock, including in All brands", () => {
  const page = readFileSync(new URL("../apps/web/app/connections/page.tsx", import.meta.url), "utf8");
  const cards = page.match(/<article [^>]+>/g);
  assert.ok(cards.length >= 13);
  for (const card of cards) assert.ok(card.includes("inert={locked(b.id)}"));
  const review = readFileSync(new URL("../apps/web/app/api/planner/review/route.ts", import.meta.url), "utf8");
  assert.ok(review.includes('body.action === "queue-custom" && connectionsReadOnly(who.email, body.brand)'));
});
