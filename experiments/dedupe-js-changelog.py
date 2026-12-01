#!/usr/bin/env python3
"""Remove CHANGELOG paragraphs that a later release repeated (issue #72).

From 0.12.0 to 0.15.0, `changeset version` crashed (`spawn deno ENOENT`) after
it wrote the CHANGELOG but before it deleted the merged changeset. Each later
release then re-merged the leftover changeset, so every section repeats the
text of earlier releases. This keeps each paragraph only under the oldest
release that contains it. Usage: dedupe-js-changelog.py js/CHANGELOG.md
"""
import re
import sys

path = sys.argv[1]
text = open(path, encoding="utf-8").read()
parts = re.split(r"(?m)^(?=## )", text)
head, sections = parts[0], parts[1:]


def blocks_of(body):
    lines = [line.rstrip() for line in body.split("\n")]
    blocks, cur = [], []
    for line in lines:
        if line.strip() == "":
            if cur:
                blocks.append(cur)
                cur = []
        else:
            cur.append(line)
    if cur:
        blocks.append(cur)
    return blocks


def norm(block):
    return "\n".join(re.sub(r"^(- |  )", "", l) for l in block).strip()


seen = set()
out = []
for section in reversed(sections):  # oldest first
    title, _, body = section.partition("\n")
    blocks = blocks_of(body)
    kept = []
    for block in blocks:
        n = norm(block)
        if block[0].startswith("### ") or n not in seen:
            kept.append(block)
        seen.add(n)
    # The first paragraph after a "### " heading starts the bullet.
    fixed, after_heading = [], False
    for block in kept:
        if block[0].startswith("### "):
            after_heading = True
        elif after_heading:
            if block[0].startswith("  ") and not block[0].startswith("  - "):
                block = ["- " + block[0][2:]] + block[1:]
            after_heading = False
        fixed.append(block)
    rendered = title + "\n\n" + "\n\n".join("\n".join(b) for b in fixed) + "\n\n"
    out.append(rendered)

result = head + "".join(reversed(out))
open(path, "w", encoding="utf-8").write(result.rstrip("\n") + "\n")
