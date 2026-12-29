import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { checkSize, limits, verifyPublic } from "./package-check.mjs";

const archive = gzipSync("package");
const digest = (algorithm, format) =>
  createHash(algorithm).update(archive).digest(format);

for (const lang of ["js", "rust"]) {
  const npm = lang === "js";
  const tarball = npm
    ? "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz"
    : "https://static.crates.io/crates/pkg/pkg-1.0.0.crate";
  const metadata = npm
    ? "https://registry.npmjs.org/pkg/1.0.0"
    : "https://crates.io/api/v1/crates/pkg/1.0.0";
  const document = npm
    ? {
        name: "pkg",
        version: "1.0.0",
        dist: { tarball, integrity: "sha512-" + digest("sha512", "base64") },
      }
    : {
        version: {
          crate: "pkg",
          num: "1.0.0",
          yanked: false,
          checksum: digest("sha256", "hex"),
        },
      };
  const check = (request, pause = async () => {}) =>
    verifyPublic(lang, "pkg", "1.0.0", request, pause);

  test(lang + " archive budget checks the compressed size", () => {
    checkSize(lang, limits[lang]);
    for (const size of [undefined, 0, -1, limits[lang] + 1]) {
      assert.throws(() => checkSize(lang, size), /Invalid archive size/);
    }
  });

  test(
    lang + " waits through registry and archive propagation (#116)",
    async () => {
      let elapsed = 0;
      let downloads = 0;
      await check(
        async (url, options) => {
          assert.equal(options.redirect, "error");
          assert.ok(options.signal);
          assert.equal(
            new Headers(options.headers).has("authorization"),
            false,
          );
          if (elapsed < 75000) return new Response(null, { status: 404 });
          if (url === metadata) return Response.json(document);
          assert.equal(url, tarball);
          return ++downloads === 1
            ? new Response(null, { status: 404 })
            : new Response(archive);
        },
        async (ms) => {
          assert.ok(ms > 0 && ms <= 30000);
          elapsed += ms;
        },
      );
      assert.equal(downloads, 2);
    },
  );

  test(
    lang + " bounds propagation and distinguishes outages from absence",
    async () => {
      for (const status of [404, 503]) {
        let elapsed = 0;
        await assert.rejects(
          check(
            async () => new Response(null, { status }),
            async (ms) => {
              elapsed += ms;
              assert.ok(elapsed < 30 * 60000);
            },
          ),
          new RegExp("HTTP " + status),
        );
        assert.ok(elapsed >= (npm ? 874000 : 300000));
      }
    },
  );

  test(
    lang + " rejects denials and corrupt or mismatched packages immediately",
    async () => {
      const never = async () => assert.fail("permanent failure retried");
      for (const status of [401, 403]) {
        await assert.rejects(
          check(async () => new Response(null, { status }), never),
          /denied/,
        );
      }
      for (const body of ["html", gzipSync(""), gzipSync("wrong")]) {
        await assert.rejects(
          check(
            async (url) =>
              url === metadata ? Response.json(document) : new Response(body),
            never,
          ),
          /Could not verify/,
        );
      }
      const wrong = structuredClone(document);
      if (npm) wrong.version = "9.9.9";
      else wrong.version.yanked = true;
      await assert.rejects(
        check(async () => Response.json(wrong), never),
        /metadata/,
      );
    },
  );

  test(
    lang + " verifies automatic and instant releases before announcing them",
    () => {
      const source = readFileSync(
        new URL("../../.github/workflows/" + lang + ".yml", import.meta.url),
        "utf8",
      );
      const releases = source
        .split(/\n  [\w-]+:\r?\n/)
        .filter((job) => job.includes("Create GitHub Release"));
      assert.equal(releases.length, 2);
      for (const job of releases) {
        const verify = job.indexOf("package-check.mjs verify " + lang);
        assert.ok(job.indexOf("Publish to ") > 0);
        assert.ok(verify > job.indexOf("Publish to "));
        assert.ok(job.includes("if: steps.verify.outcome == 'success'"));
        assert.ok(
          job.includes(
            "if: steps." +
              (npm ? "publish" : "publish-crate") +
              ".outcome == 'success'",
          ),
        );
        assert.ok(verify < job.indexOf("Create GitHub Release"));
      }
    },
  );
}
