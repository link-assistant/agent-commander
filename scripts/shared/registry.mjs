// Anonymous reads only. Never replay a publish because a read was inconclusive.
import { setTimeout as delay } from "node:timers/promises";
import { HttpError, isTransient } from "./github-api.mjs";

export async function registryGet(url, request, signal) {
  const response = await request(url, {
    headers: {
      "cache-control": "no-cache",
      "user-agent":
        "agent-commander-release-check (+https://github.com/link-assistant/agent-commander)",
    },
    redirect: "error",
    signal,
  });
  if (
    process.env.PACKAGE_CHECK_DEBUG === "1" ||
    process.env.RUNNER_DEBUG === "1"
  ) {
    console.error(`[registry] GET ${url} HTTP ${response.status}`);
  }
  if (response.status === 200) return response;
  await response.body?.cancel();
  const denied = [401, 403].includes(response.status);
  throw new HttpError(
    response.status,
    denied ? "anonymous access denied" : "",
    { path: url },
  );
}

// Use one deadline across metadata and download. The JS template has seen
// 874s of lag. Leave time in the 30-minute writer jobs for setup and release.
export async function readRegistry(
  lang,
  read,
  { publishing = false, pause = delay } = {},
) {
  const minutes = lang === "js" ? 25 : 10;
  const deadline = performance.now() + minutes * 60000;
  const attempts = publishing ? (lang === "js" ? 53 : 23) : 3;
  let wait = 2000;
  for (let attempt = 1; ; attempt++) {
    try {
      const remaining = Math.max(1, Math.floor(deadline - performance.now()));
      return await read(AbortSignal.timeout(Math.min(15000, remaining)));
    } catch (error) {
      const pending = publishing && error.status === 404;
      const transient =
        isTransient(error) ||
        error.status === 408 ||
        error instanceof SyntaxError;
      if (!pending && !transient) throw error;
      const reason = pending ? "not yet visible" : "availability unknown";
      if (attempt >= attempts || performance.now() + wait >= deadline) {
        throw new Error(
          `${error.path ?? lang} ${reason} after ${attempt} attempts (${error.message})`,
          { cause: error },
        );
      }
      console.log(
        `Registry check ${attempt}: ${reason} (${error.message}). Retrying in ${wait / 1000}s.`,
      );
      await pause(wait);
      wait = Math.min(wait * 2, 30000);
    }
  }
}

export async function packageMetadata(lang, name, version, request, signal) {
  const npm = lang === "js";
  const registry = npm
    ? "https://registry.npmjs.org"
    : "https://crates.io/api/v1/crates";
  const response = await registryGet(
    `${registry}/${name}/${version}`,
    request,
    signal,
  );
  const data = await response.json();
  if (npm) {
    const url = `${registry}/${name}/-/${name}-${version}.tgz`;
    if (
      data?.name === name &&
      data.version === version &&
      data.dist?.tarball === url &&
      /^sha512-[A-Za-z0-9+/]{86}==$/.test(data.dist.integrity)
    ) {
      return { url, checksum: data.dist.integrity.slice(7) };
    }
  } else {
    const crate = data?.version;
    if (
      crate?.crate === name &&
      crate.num === version &&
      crate.yanked === false &&
      /^[a-f0-9]{64}$/.test(crate.checksum)
    ) {
      return {
        url: `https://static.crates.io/crates/${name}/${name}-${version}.crate`,
        checksum: crate.checksum,
      };
    }
  }
  throw new Error(`Invalid registry metadata for ${name}@${version}`);
}
