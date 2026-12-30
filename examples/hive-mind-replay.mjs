// Offline shadow comparison. The existing adapter remains the only launcher.
// The recorded inputs contain synthetic IDs and no prompt text or credentials.
import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { URL } from "node:url";
import {
  assessEvidence,
  buildNormalizedResultMetadata,
  getTool,
} from "../js/src/index.mjs";

const cases = JSON.parse(
  readFileSync(
    new URL("../js/test/fixtures/hive-mind-parity.json", import.meta.url),
  ),
);
const comparisons = [];
for (const fixture of cases.metadata) {
  const { tool, events, expected } = fixture;
  const plainOutput = events.map(JSON.stringify).join("\n");
  const usage = getTool({ toolName: tool }).extractUsage?.({
    output: plainOutput,
  });
  const next = buildNormalizedResultMetadata({
    tool,
    parsedOutput: events,
    plainOutput,
    exitCode: 0,
    usage,
  });
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(next[key], value, fixture.name);
  }
  // Baseline helper verdicts captured with 0.26.0 in the issue reproducer.
  if (
    ["agent", "opencode", "pi", "agy"].includes(tool) &&
    fixture.name.includes(" explicit ")
  ) {
    comparisons.push({
      tool,
      previousSuccess: true,
      success: next.success,
      outcome: next.outcome,
      retrySafe: assessEvidence(next, { accepted: true }).retrySafe,
    });
  }
}
assert.equal(comparisons.length, 4);
for (const tool of ["agent", "opencode"]) {
  const step = {
    type: "step_finish",
    part: {
      id: "one",
      reason: "stop",
      cost: 0.25,
      tokens: { input: 10, output: 1 },
    },
  };
  const output = [step, step].map(JSON.stringify).join("\n");
  const usage = getTool({ toolName: tool }).extractUsage({ output });
  assert.equal(usage.totalCost, 0.25);
  assert.equal(usage.inputTokens, 10);
  comparisons.push({
    tool,
    previousUSD: 0.5,
    reportedUSD: usage.reportedCost,
    coverage: usage.costCoverage,
  });
}
console.log(JSON.stringify(comparisons, null, 2));
