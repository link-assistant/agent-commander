While comparing registry checks for [agent-commander 117](https://github.com/link-assistant/agent-commander/pull/117), I reproduced a false positive in [check_release.py](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/blob/d22a817e26884b15314a2244057d44caa358c09f/scripts/check_release.py). Both the release decision and the wait discard the response body after decoding it. Even an unrelated version with no files counts as present.

Run from scripts/ on d22a817. This makes no requests.

```sh
python3 - <<'PY'
from unittest.mock import patch
import check_release as release
wrong = {"info": {"name": "other", "version": "9.9.9"}, "urls": []}
with patch.object(release, "request_json", return_value=(200, wrong)):
    print(release.pypi_release_exists("demo", "1.2.3"))
    release.wait_for_pypi("demo", "1.2.3")
PY
```

Observed True followed by “PyPI now serves demo==1.2.3”. The install smoke test provides a second check only when that job runs. As a workaround inspect info and download the exact version anonymously before relying on the gate. Share a validator across both calls that compares normalized distribution names and versions and requires usable files. Treat conflicting metadata as unknown, never as authorization to publish again. Keep 404 and transient reads separate.
