#!/usr/bin/env node
// start-agent --tool opencode --working-directory . --prompt "Read README.md" --result-json | node examples/read-run-result.mjs
import { json } from "node:stream/consumers";

const response = await json(process.stdin);
const { message } = response.choices[0];
const results = new Map(
  response.tool_results.map((result) => [result.tool_call_id, result]),
);

// Only display the audit trail in a trusted environment. Never replay calls.
for (const call of message.tool_calls) {
  const { status, output } = results.get(call.id);
  console.log(call.function.name, JSON.parse(call.function.arguments), status, output);
}
console.log(response.status, message.content);
process.exitCode = response.success ? 0 : 1;
