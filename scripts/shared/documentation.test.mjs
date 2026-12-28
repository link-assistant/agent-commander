// Check public guides offline. Archived incident reports deliberately preserve
// paths and links as they existed at the time of each investigation.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../../", import.meta.url);
const guides = readdirSync(new URL("docs/", root)).filter((name) =>
  name.endsWith(".md"),
);
for (const path of [
  "README.md",
  "CONTRIBUTING.md",
  "js/README.md",
  "rust/README.md",
  ...guides.map((name) => "docs/" + name),
]) {
  test(path + " has a title and valid local links", () => {
    const file = new URL(path, root);
    const text = readFileSync(file, "utf8");
    assert.match(text, /^# .+/m);
    assert.ok(text.trimEnd().split("\n").length <= 2500, "Split long guides");
    const prose = text.replace(/^```[^\n]*\n[\s\S]*?^```/gm, "");
    for (const [, target] of prose.matchAll(/\]\(([^\s)]+)\)/g)) {
      const url = new URL(target, file);
      if (url.protocol === "file:") assert.ok(existsSync(url), target);
    }
  });
}
