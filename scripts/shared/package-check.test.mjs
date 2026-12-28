import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { checkSize, limits, verifyPublic } from "./package-check.mjs";

for (const lang of ["js", "rust"]) {
  test(lang + " archive budget checks the compressed size", () => {
    checkSize(lang, limits[lang]);
    for (const size of [undefined, 0, -1, limits[lang] + 1]) {
      assert.throws(() => checkSize(lang, size), /Invalid archive size/);
    }
  });

  test(
    lang + " requires anonymous access to the exact published archive",
    async () => {
      const expected =
        lang === "js"
          ? "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz"
          : "https://static.crates.io/crates/pkg/pkg-1.0.0.crate";
      let count = 0;
      const check = (fetch) =>
        verifyPublic(lang, "pkg", "1.0.0", fetch, async () => {});
      await check(async (url, options) => {
        assert.equal(url, expected);
        assert.equal(options.headers, undefined);
        return ++count === 1
          ? new Response(null, { status: 404 })
          : new Response(gzipSync("package"));
      });
      assert.equal(count, 2);
      await assert.rejects(
        check(async () => new Response("html")),
        /Could not verify/,
      );
      await assert.rejects(
        check(async () => new Response(null, { status: 403 })),
        /denied/,
      );
      await assert.rejects(
        check(async () => new Response(null, { status: 503 })),
        /503/,
      );
    },
  );
}
