import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const registry = "https://registry.npmjs.org";

async function requestJson(fetchJson, url, method, token, service) {
  let response;
  try {
    response = await fetchJson(url, {
      method,
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error(
      `${service} could not be reached. Publishing credentials are unverified.`,
    );
  }
  if (!response.ok) {
    const outcome =
      response.status === 429 || response.status >= 500
        ? "Publishing credentials are unverified."
        : "Check the trusted publisher configuration and workflow permissions.";
    throw new Error(`${service} returned HTTP ${response.status}. ${outcome}`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error(
      `${service} returned an invalid response. Publishing credentials are unverified.`,
    );
  }
}

export async function checkNpmPublisher(packageName, env, fetchJson = fetch) {
  const {
    ACTIONS_ID_TOKEN_REQUEST_URL: url,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken,
  } = env;
  if (!url || !requestToken) {
    throw new Error(
      "GitHub Actions OIDC is unavailable. Grant the preflight job id-token: write.",
    );
  }

  const oidcUrl = new URL(url);
  oidcUrl.searchParams.set("audience", `npm:${new URL(registry).hostname}`);
  const oidc = await requestJson(
    fetchJson,
    oidcUrl,
    "GET",
    requestToken,
    "GitHub Actions OIDC",
  );
  if (typeof oidc?.value !== "string" || !oidc.value) {
    throw new Error("GitHub Actions OIDC did not return an ID token.");
  }

  // Use the same package-scoped exchange as npm publish. The issued token is
  // discarded here and the publishing job obtains a fresh one.
  const packagePath = encodeURIComponent(packageName).replace(/^%40/, "@");
  const exchangeUrl = new URL(
    `/-/npm/v1/oidc/token/exchange/package/${packagePath}`,
    registry,
  );
  const exchange = await requestJson(
    fetchJson,
    exchangeUrl,
    "POST",
    oidc.value,
    "npm OIDC exchange",
  );
  if (typeof exchange?.token !== "string" || !exchange.token) {
    throw new Error("npm OIDC exchange did not return a publish token.");
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { name } = JSON.parse(readFileSync("package.json", "utf8"));
  try {
    await checkNpmPublisher(name, process.env);
    console.log(`npm accepted the trusted publisher exchange for ${name}.`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
