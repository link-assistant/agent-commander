// Reproduces issues #67, #68 and #69 without a real tool or API key:
//   node experiments/issue-70-api-status.mjs
import {
  agent,
  buildNormalizedResultMetadata,
  getTool,
  jsonSchemaArg,
} from "../js/src/index.mjs";

// #67: a codex 401 used to leave apiErrorStatus null.
const message = 'unexpected status 401 Unauthorized: {"error":"bad token"}';
const codex = buildNormalizedResultMetadata({
  tool: "codex",
  exitCode: 1,
  plainOutput: [
    { type: "turn.started" },
    { type: "turn.failed", error: { message } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n"),
  toolConfig: getTool({ toolName: "codex" }),
});
console.log("#67 codex apiErrorStatus:", codex.apiErrorStatus);

// #68: the zod 4 dialect declaration used to reach `claude --json-schema`.
console.log(
  "#68 schema argument:",
  jsonSchemaArg({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
  }),
);

// #69: claude retrying a 401 used to run until the caller's timeout.
const retry = {
  type: "system",
  subtype: "api_retry",
  error_status: 401,
  attempt: 1,
  max_retries: 10,
  error: "authentication_failed",
};
const controller = agent({
  tool: "claude",
  workingDirectory: "/tmp",
  prompt: "hi",
  json: true,
  handleSignals: false,
  failFastOnAuthError: true,
  toolOverrides: {
    buildCommand: () => `printf '%s\\n' '${JSON.stringify(retry)}'; sleep 30`,
  },
});
const started = Date.now();
await controller.start({ attached: false });
const { metadata } = await controller.stop();
console.log(
  `#69 stopped after ${Date.now() - started} ms:`,
  metadata.errorType,
  metadata.apiErrorStatus,
  metadata.errorMessage,
);
