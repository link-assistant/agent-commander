import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fetchCratesVersions,
  selectRustReleaseVersion,
} from "./release-registry.mjs";

test("only an explicit crates.io 404 means the crate is missing", async () => {
  const read = (fetchImpl) =>
    fetchCratesVersions("pkg", { fetchImpl, pause: async () => {} });
  assert.deepEqual(await read(() => new Response(null, { status: 404 })), []);
  for (const document of [
    {},
    { crate: { name: "pkg" }, versions: [{}] },
    { crate: { name: "pkg" }, versions: [] },
    { crate: { name: "other" }, versions: [{ num: "1.0.0", yanked: false }] },
  ]) {
    await assert.rejects(
      read(() => Response.json(document)),
      /Invalid crates.io/,
    );
  }
  let requests = 0;
  const versions = await read((url, options) => {
    assert.equal(url, "https://crates.io/api/v1/crates/pkg");
    assert.equal(options.redirect, "error");
    if (++requests === 1) return new Response(null, { status: 503 });
    return Response.json({
      crate: { name: "pkg" },
      versions: [
        { num: "1.0.0", yanked: false },
        { num: "1.0.1", yanked: true },
      ],
    });
  });
  // Even a yanked version cannot be reused for a new release.
  assert.deepEqual(versions, ["1.0.0", "1.0.1"]);
  assert.equal(
    selectRustReleaseVersion({
      currentVersion: "1.0.0",
      bumpType: "patch",
      publishedVersions: versions,
    }),
    "1.0.2",
  );
});
