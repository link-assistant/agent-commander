// Run in the package directory. Use the same size budgets as the JS and Rust templates.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { createHash } from "node:crypto";
import { packageMetadata, readRegistry, registryGet } from "./registry.mjs";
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
  pause,
) {
  // Once the immutable version is visible, only retry its archive.
  let metadata;
  try {
    await readRegistry(
      lang,
      async (signal) => {
        metadata ??= await packageMetadata(
          lang,
          name,
          version,
          request,
          signal,
        );
        const response = await registryGet(metadata.url, request, signal);
        const hash = createHash(lang === "js" ? "sha512" : "sha256");
        let bytes = 0;
        let contentBytes = 0;
        await pipeline(
          response.body,
          async function* (stream) {
            for await (const chunk of stream) {
              bytes += chunk.length;
              if (bytes > limits[lang]) checkSize(lang, bytes);
              hash.update(chunk);
              yield chunk;
            }
          },
          createGunzip(),
          async (stream) => {
            for await (const chunk of stream) contentBytes += chunk.length;
          },
        );
        if (!contentBytes) throw new Error("Empty package");
        checkSize(lang, bytes);
        if (
          hash.digest(lang === "js" ? "base64" : "hex") !== metadata.checksum
        ) {
          throw new Error("Archive checksum mismatch");
        }
        console.log("Anonymous download verified for " + metadata.url);
      },
      { publishing: true, pause },
    );
  } catch (error) {
    throw new Error(
      `Could not verify ${metadata?.url ?? name + "@" + version}: ${error.message}`,
      { cause: error },
    );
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
