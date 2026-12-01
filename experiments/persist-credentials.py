"""Add `persist-credentials: false` to checkouts of jobs that do not push (issue #72)."""
import re, sys, pathlib
PUSHING = {"rust-release", "manual-release", "js-release", "instant-release"}
for path in sys.argv[1:]:
    p = pathlib.Path(path); out = []; job = None
    lines = p.read_text().split("\n"); i = 0
    while i < len(lines):
        line = lines[i]; out.append(line)
        m = re.match(r"^  ([A-Za-z0-9_-]+):$", line)
        if m: job = m.group(1)
        m = re.match(r"^(\s*)- uses: actions/checkout@\S+", line)
        if m and job not in PUSHING:
            ind = m.group(1) + "  "
            if i + 1 < len(lines) and lines[i + 1].strip() == "with:":
                out.append(lines[i + 1]); out.append(ind + "  persist-credentials: false"); i += 1
            else:
                out.append(ind + "with:"); out.append(ind + "  persist-credentials: false")
        i += 1
    p.write_text("\n".join(out)); print(path, "done")
