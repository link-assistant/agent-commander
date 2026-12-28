import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function updateCargoToml(version, cwd = process.cwd()) {
  const path = join(cwd, "Cargo.toml");
  const manifest = readFileSync(path, "utf8");
  writeFileSync(
    path,
    manifest.replace(/^(version\s*=\s*")[^"]+(")/m, `$1${version}$2`),
  );
  // Let Cargo update the root package entry before staging the release.
  // --no-deps would skip lockfile resolution.
  execFileSync("cargo", ["metadata", "--format-version", "1"], {
    cwd,
    stdio: ["ignore", "ignore", "inherit"],
  });
}
