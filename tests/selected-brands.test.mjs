import test from "node:test";
import assert from "node:assert/strict";
import { accessFromClaims, encodeScope, decodeScope, selectedBrands, canAccessBrand } from "../apps/web/lib/brand-access.ts";
const ids = ["elettro","silverback-music","stashbox","artist"];
const groups = ["delegated-admin","brand-silverback-music","brand-stashbox"];
const access = (names) => accessFromClaims("editor@example.com",names,"owner@example.com",ids);
test("a selected unsupported brand never expands to all campaign brands", () => {
  assert.deepEqual(selectedBrands(access(["owner"]),["elettro"],"silverback-music"),[]);
  assert.deepEqual(selectedBrands(access(groups),ids,"silverback-music"),["silverback-music"]);
});
test("delegated scope round trips without owner privileges", () => {
  const who = decodeScope(encodeScope(access(groups)),"editor@example.com","owner@example.com");
  assert.equal(who.owner,false);
  assert.equal(who.delegated,true);
  assert.deepEqual(selectedBrands(who,ids,"all"),["silverback-music","stashbox"]);
  assert.equal(canAccessBrand(who,"elettro"),false);
  assert.deepEqual(selectedBrands(who,ids,"elettro"),[]);
  assert.deepEqual(selectedBrands(who,ids,"unknown"),[]);
});
test("role alone grants nothing and an artist requires a separate grant", () => {
  assert.deepEqual(selectedBrands(access(["delegated-admin"]),ids),[]);
  assert.deepEqual(selectedBrands(access([...groups,"brand-artist"]),ids),ids.slice(1));
  assert.equal(access(["brand-stashbox"]).delegated,undefined);
  assert.deepEqual(selectedBrands(access(["owner"]),ids),ids);
});
