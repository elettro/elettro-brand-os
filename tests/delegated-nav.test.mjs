import test from "node:test";
import assert from "node:assert/strict";
import { accessFromClaims, encodeScope, decodeScope, DELEGATED_SECTIONS, canHostMultiCam } from "../apps/web/lib/brand-access.ts";
const enabled = ["stashbox", "elettro", "silverback-music"];
const groups = ["delegated-admin", "brand-stashbox", "brand-silverback-music"];
const email = "editor@example.org";
const owner = "owner@example.org";
const session = decodeScope(encodeScope(accessFromClaims(email, groups, owner, enabled)), email, owner);
test("delegated login retains all four sections without owner privileges", () => {
  assert.equal(session.delegated, true);
  assert.equal(session.owner, false);
  assert.deepEqual([...DELEGATED_SECTIONS].sort(), ["/analytics","/holidays","/multicam","/spotlight"]);
});
test("host actions stay inside enabled brand grants", () => {
  for (const brand of ["stashbox","silverback-music"]) assert.equal(canHostMultiCam(session,brand,enabled), true);
  assert.equal(canHostMultiCam(session,"elettro",enabled),false);
  assert.equal(canHostMultiCam(session,"stashbox",[]),false);
  assert.equal(canHostMultiCam({owner:false,brands:["stashbox"]},"stashbox",enabled),false);
  assert.equal(canHostMultiCam({owner:true,brands:[]},"elettro",enabled),true);
});
