// Run in the package directory. Use the same size budgets as the JS and Rust templates.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseCargoPackageInfo } from "../rust/release-registry.mjs";

export const limits = { js: 157 * 1024 * 1024, rust: 10 * 1024 * 1024 };

export function checkSize(lang, bytes, files = []) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > limits[lang]) {
    const largest = files.sort((a, b) => b.size - a.size).slice(0, 5);
    throw new Error(
      `Invalid archive size ${bytes} (limit ${limits[lang]} bytes). Largest files ${JSON.stringify(largest)}`,
    );
  }
  console.log(`Archive contains ${bytes} bytes (limit ${limits[lang]})`);
}

function measure(lang, name, version) {
  if (lang === "js") {
    const report = JSON.parse(
      execFileSync("npm", ["pack", "--json", "--dry-run", "--ignore-scripts"]),
    );
    const [pack] = Object.values(report);
    checkSize(lang, pack?.size, pack?.files);
  } else {
    execFileSync("cargo", ["package", "--locked", "--no-verify"], {
      stdio: "inherit",
    });
    checkSize(lang, statSync(`target/package/${name}-${version}.crate`).size);
  }
}

// Check the exact public archive with no registry credentials. Allow time
// for propagation after publication, without retrying permanent denials.
export async function verifyPublic(
  lang,
  name,
  version,
  request = fetch,
  pause = delay,
) {
  const url =
    lang === "js"
      ? `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`
      : `https://static.crates.io/crates/${name}/${name}-${version}.crate`;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await request(url, {
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (response.ok) {
        const gzip = createGunzip();
        let contentBytes = 0;
        await pipeline(response.body, gzip, async (stream) => {
          for await (const chunk of stream) contentBytes += chunk.length;
        });
        if (!contentBytes) throw new Error("Empty package");
        checkSize(lang, gzip.bytesWritten);
        console.log("Anonymous download verified for " + url);
        return;
      }
      await response.body?.cancel();
      if ([401, 403].includes(response.status))
        throw new Error("Anonymous download denied for " + url);
      throw new Error("HTTP " + response.status);
    } catch (error) {
      if (
        attempt === 4 ||
        error.message.startsWith("Anonymous download denied")
      ) {
        throw new Error(`Could not verify ${url}: ${error.message}`);
      }
      await pause(5000 * attempt);
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode, lang] = process.argv.slice(2);
  if (!Object.hasOwn(limits, lang)) throw new Error("Specify js or rust");
  const { name, version } =
    lang === "js"
      ? JSON.parse(readFileSync("package.json", "utf8"))
      : parseCargoPackageInfo(readFileSync("Cargo.toml", "utf8"));
  if (mode === "measure") measure(lang, name, version);
  else if (mode === "verify") await verifyPublic(lang, name, version);
  else throw new Error("Specify measure or verify");
}
