"""Compare the three pinned recursive template trees and this checkout.

Run at the project root with python3 experiments/issue-105-compare.py DIR [OUTPUT_DIR].
DIR contains js.json, rust.json, python.json from GitHub's recursive trees
endpoint and the matching extracted tarballs under js/, rust/ and python/.
The script reads files without executing template code.
"""
import gzip
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

source = Path(sys.argv[1])
dest = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("dev/log/issues/105/pulls/106")
dest.mkdir(parents=True, exist_ok=True)
templates = {
    "js": "454b633e495d842b9911106d26b712f3a43e50f6",
    "rust": "fd2360a303c49fbc7d665995f39765dbeede90eb",
    "python": "d22a817e26884b15314a2244057d44caa358c09f",
}
local = {}
for row in subprocess.check_output(["git", "ls-files", "-s", "-z"]).decode().split("\0"):
    if row:
        meta, path = row.split("\t", 1)
        if not path.startswith(str(dest) + "/"):
            local[path] = meta.split()[1]


def family(path):
    name = path.lower().replace("_", "-")
    if name.startswith(".github/workflows/"):
        return "workflow"
    if not name.startswith((".github/", "scripts/")):
        return name.partition("/")[0] if "/" in name else "root"
    for group, pattern in (
        ("runner recovery", "unacquired|rerun"),
        ("archive transport", "artifact|extract"),
        ("target specific", "desktop|docker|buildx|pages|javascript-first|preview|pypi|python-dependencies"),
        ("security", "secre|codeql|security|depend|audit|zizmor|deprecat"),
        ("documentation", "link|lychee|web-archive|docs|markdown"),
        ("comparison", "detect|comparison|fresh-merge|source-guard"),
        ("registry", "publish|registry|preflight|wait-for|smoke-test|crate-size|tarball|dist-size"),
        ("release", "version|changelog|change[s-]et|release|bump|push-|git-config|git-output"),
        ("quality", "lint|format|syntax|file-size|line-limit|check-ci|status|budget|workflow"),
    ):
        if re.search(pattern, name):
            return group
    return "tooling"


def record(repo, path, blob):
    candidates = [path, repo + "/" + path]
    if path.startswith("scripts/"):
        candidates += ["scripts/" + group + "/" + Path(path).name for group in (repo, "shared")]
    match = next((candidate for candidate in candidates if candidate in local), None)
    state = "same" if local.get(match) == blob else ("differs" if match else "no path match")
    return "\t".join([repo, path, blob, family(path), match or "-", state])


rows = ["repository\tpath\tblob\tarea\tlocal_path\tcontents"]
for lang, commit in templates.items():
    tree = json.loads((source / (lang + ".json")).read_text())
    assert tree["sha"] == commit and not tree["truncated"]
    for node in tree["tree"]:
        if node["type"] == "tree":
            continue
        path = node["path"]
        data = (source / lang / path).read_bytes()
        blob = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
        assert blob == node["sha"], path
        rows.append(record(lang, path, blob))
for path, blob in local.items():
    rows.append(record("local", path, blob))
inventory = ("\n".join(rows) + "\n").encode()
(dest / "inventory.tsv.gz").write_bytes(gzip.compress(inventory, mtime=0))
print(f"Checked {len(rows) - 1 - len(local)} template files and {len(local)} local paths")
