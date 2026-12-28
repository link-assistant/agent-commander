import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { classify } from "./detect-code-changes.mjs";

const packages = {
  js: { dir: "js/.changeset", manifest: "js/package.json" },
  rust: { dir: "rust/changelog.d", manifest: "rust/Cargo.toml" },
};

export function parseFragment(lang, content, file) {
  const match = content
    .replaceAll("\r\n", "\n")
    .match(/^---[ \t]*\n([^\n]+)\n---[ \t]*\n([\s\S]+)$/);
  const header =
    lang === "js"
      ? /^(?:agent-commander|'agent-commander'|"agent-commander"):\s+(major|minor|patch)$/
      : /^bump:\s+(major|minor|patch)$/;
  const type = match?.[1].trim().match(header)?.[1];
  const description = match?.[2].trim();
  if (!type || !description) {
    throw new Error(
      file + " needs major, minor or patch frontmatter and release notes",
    );
  }
  return { type, description };
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trimEnd();
}

function version(lang, text) {
  if (lang === "js") return JSON.parse(text).version;
  return text.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
}

export function validate(lang, base, head = "HEAD", requireOne = false) {
  const { dir, manifest } = packages[lang];
  const pending = existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter(({ name }) => name.endsWith(".md") && name !== "README.md")
        .map((entry) => {
          const file = dir + "/" + entry.name;
          if (!entry.isFile())
            throw new Error("Expected a regular file at " + file);
          parseFragment(lang, readFileSync(file, "utf8"), file);
          return file;
        })
    : [];
  let added = pending;
  if (base !== undefined) {
    if (
      !/^[0-9a-f]{40}$/i.test(base) ||
      !/^(?:HEAD|[0-9a-f]{40})$/i.test(head)
    ) {
      throw new Error("Missing or invalid comparison commit");
    }
    git("merge-base", "--is-ancestor", base, head);
    const diff = (...options) =>
      git("diff", "--name-only", "-z", ...options, base, head, "--")
        .split("\0")
        .filter(Boolean);
    const paths = diff("--no-renames");
    const additions = new Set(diff("--diff-filter=A"));
    added = pending.filter((file) => additions.has(file));
    const needsFragment =
      lang === "js"
        ? classify(paths)["any-js-code-changed"]
        : paths.some((path) =>
            /^rust\/(src\/|tests\/|Cargo\.toml$)/.test(path),
          );
    const manifests = lang === "js" ? [manifest, "package.json"] : [manifest];
    for (const file of manifests.filter((path) => paths.includes(path))) {
      const before = version(lang, git("show", base + ":" + file));
      const after = version(lang, git("show", head + ":" + file));
      if (!after || before !== after)
        throw new Error("Leave version bumps to release automation");
    }
    if (needsFragment && !added.length)
      throw new Error("Add a release note in " + dir);
  }
  if (requireOne && added.length !== 1)
    throw new Error("Expected exactly one new changeset");
  console.log(
    "Validated " + pending.length + " pending release notes in " + dir,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  validate(process.argv[2], process.env.COMPARE_BASE);
}
