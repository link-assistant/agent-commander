// Run with Node and Ruby from the repository root. Pass an isolated
// installation of @actions/expressions (dist/index.js) as the argument.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const { Parser, Lexer, Evaluator, data } = await import(
  pathToFileURL(process.argv[2])
);

function evaluate(value, context) {
  const source = value.replace(/^\$\{\{|\}\}$/g, "").trim();
  const cancelled = {
    name: "cancelled",
    minArgs: 0,
    maxArgs: 0,
    call: () => new data.BooleanData(false),
  };
  const parsed = new Parser(
    new Lexer(source).lex().tokens,
    Object.keys(context),
    [cancelled],
  ).parse();
  const result = new Evaluator(
    parsed,
    JSON.parse(JSON.stringify(context), data.reviver),
    new Map([["cancelled", cancelled]]),
  ).evaluate();
  return JSON.parse(JSON.stringify(result, data.replacer));
}

const images = ["macos-15", "macos-26-intel", "macos-15-intel"];
for (const lang of ["js", "rust"]) {
  const job = JSON.parse(
    execFileSync("ruby", [
      "-ryaml",
      "-rjson",
      "-e",
      "puts YAML.safe_load_file(ARGV[0]).fetch('jobs').fetch(ARGV[1]).to_json",
      ".github/workflows/" + lang + ".yml",
      lang + "-test",
    ]),
  );
  for (const os of [images[0], "ubuntu-24.04", "windows-2025"]) {
    for (const actor of ["github-actions[bot]", "human"]) {
      const actual = images.map((_, i) =>
        evaluate(job["runs-on"], {
          matrix: { os },
          github: { triggering_actor: actor, run_attempt: String(i + 1) },
        }),
      );
      console.log(lang, os, actor, actual);
      assert.deepEqual(
        actual,
        os === images[0] && actor === "github-actions[bot]"
          ? images
          : [os, os, os],
      );
    }
  }
  if (lang !== "js") continue;
  for (const [event_name, full, expected] of [
    ["pull_request", false, 1],
    ["pull_request", true, 9],
    ["workflow_dispatch", false, 9],
    ["push", true, 9],
  ]) {
    const plan = evaluate(job.strategy.matrix, {
      github: { event_name },
      needs: { "detect-changes": { outputs: { "full-suite": String(full) } } },
    });
    const jobs = plan.os
      .flatMap((os) => plan.runtime.map((runtime) => ({ os, runtime })))
      .concat(plan.include || []);
    const suites = [];
    for (const matrix of jobs) {
      const steps = {};
      for (const step of job.steps) {
        if (step.name?.includes("Docker")) continue;
        const run = !step.if || evaluate(step.if, { matrix, steps });
        if (step.id) steps[step.id] = { outcome: run ? "success" : "skipped" };
        if (run && step.name?.startsWith("Run tests ("))
          suites.push(matrix.os + " " + step.name);
      }
    }
    console.log(event_name, full, jobs.length, "jobs", suites.length, "suites");
    assert.equal(new Set(suites).size, expected);
    assert.equal(
      jobs.filter((job) => job.os === images[0]).length,
      expected === 9 ? 1 : 0,
    );
  }
}
