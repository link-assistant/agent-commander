// Run a real `codex exec` against a local mock Responses endpoint and report
// which web search tools Codex sends (issue #74). Usage:
//   [CODEX_BIN=/path/to/codex] node experiments/issue-74-codex-mock-responses.mjs \
//     [--no-standalone] [--web-access=true|false] [extra codex args...]
// Set START_AGENT_BIN to also exercise a start-agent CLI against the mock.
// Reports whether the first /responses request offers the standalone
// `web.run` tool or the hosted `web_search` tool.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildArgs } from "../js/src/tools/codex.mjs";

const extra = process.argv.slice(2);
const webAccessArg = extra.find((arg) => arg.startsWith("--web-access="));
const webAccess = webAccessArg?.endsWith("true");
const requests = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    requests.push({ method: req.method, url: req.url, body });
    if (req.url.endsWith("/responses")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const id = "resp-1";
      res.end(
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id } })}\n\n` +
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}\n\n`,
      );
      return;
    }
    res.writeHead(404).end();
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const gateway = {
  baseUrl: `http://127.0.0.1:${port}/v1`,
  tokenEnv: "MOCK_GATEWAY_TOKEN",
  standaloneWebSearch: !extra.includes("--no-standalone"),
};
// `buildArgs` starts with `exec`; the experiment adds it back below.
const codexArgs = [
  ...buildArgs({ prompt: "hi", gateway, webAccess }).slice(1),
  ...extra.filter((arg) => arg !== "--no-standalone" && arg !== webAccessArg),
  ...(webAccess === undefined ? ["-c", 'web_search="live"'] : []),
  "hi",
];
const home = mkdtempSync(join(tmpdir(), "codex-home-"));
const startAgent = process.env.START_AGENT_BIN;
const args = startAgent
  ? [
      "--tool",
      "codex",
      "--working-directory",
      process.cwd(),
      "--prompt",
      "hi",
      "--gateway-base-url",
      gateway.baseUrl,
      "--gateway-token-env",
      gateway.tokenEnv,
      webAccess ? "--web-access" : "--no-web-access",
    ]
  : ["exec", ...codexArgs];
const child = spawn(startAgent || process.env.CODEX_BIN || "codex", args, {
  env: { ...process.env, CODEX_HOME: home, MOCK_GATEWAY_TOKEN: "mock" },
  stdio: ["ignore", "pipe", "pipe"],
});
let stderr = "";
child.stderr.on("data", (d) => (stderr += d));
child.stdout.resume();
const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
await new Promise((resolve) => child.on("exit", resolve));
clearTimeout(timer);
server.close();
rmSync(home, { recursive: true, force: true });
const first = requests.find((r) => r.url.endsWith("/responses"));
if (!first) {
  console.log("no /responses request; stderr tail:", stderr.slice(-800));
  process.exit(1);
}
const body = JSON.parse(first.body);
if (process.env.DUMP_REQUEST)
  writeFileSync(process.env.DUMP_REQUEST, first.body);
// Codex sends tools either in `tools` or as `additional_tools` input items
// (namespaces nest further tools); collect every tool name.
const collect = (tools, prefix = "") =>
  (tools || []).flatMap((tool) =>
    tool.type === "namespace"
      ? collect(tool.tools, `${tool.name}.`)
      : [`${prefix}${tool.name || tool.type}`],
  );
const names = [
  ...collect(body.tools),
  ...(body.input || [])
    .filter((item) => item.type === "additional_tools")
    .flatMap((item) => collect(item.tools)),
];
// Code mode (codex >= 0.17x) nests tools in the `exec` description as
// `web__run`; otherwise `web.run` is a `web` namespace with a `run` tool.
const serialized = JSON.stringify(body);
const webRun =
  names.includes("web.run") || serialized.includes("### `web__run`");
const hostedWebSearch = names.includes("web_search");
console.log(
  `model=${body.model} standaloneWebSearch=${gateway.standaloneWebSearch} extra=${JSON.stringify(extra)}`,
);
console.log(
  `web.run (standalone): ${webRun}; hosted web_search: ${hostedWebSearch}`,
);
if (webAccess !== undefined && (webRun !== webAccess || hostedWebSearch)) {
  process.exitCode = 1;
}
