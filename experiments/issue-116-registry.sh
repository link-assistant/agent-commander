#!/usr/bin/env bash
# Run against the pinned template checkouts described in the issue 116 inventory.
# Both registry checks and writes are simulated.
set -euo pipefail
cd "${1:?Pass the template scratch directory}"
(
  cd js
  node --input-type=module <<'JS'
import { publishWithRetry } from "./scripts/publish-retry.mjs";
let writes = 0;
const events = [];
const result = await publishWithRetry({
  publish: async () => {
    events.push("publish");
    return ++writes === 1
      ? { success: false, error: new Error("ECONNRESET") }
      : { success: false, output: "Cannot publish over previously staged version" };
  },
  verify: async () => {
    events.push("verify");
    return true; // The first write reached the registry.
  },
  sleepFn: async () => {},
});
console.log({ events, success: result.success });
JS
)
(
  cd python/scripts
  python3 - <<'PY'
from unittest.mock import patch
import check_release as release

wrong = {"info": {"name": "other", "version": "9.9.9"}, "urls": []}
with patch.object(release, "request_json", return_value=(200, wrong)):
    print("pypi_release_exists:", release.pypi_release_exists("demo", "1.2.3"))
    release.wait_for_pypi("demo", "1.2.3")
PY
)
