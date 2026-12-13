---
bump: patch
---

### Fixed
- Automatically compact oversized Claude JSON Schemas by sharing repeated subschemas with `$defs` and `$ref`.
- Allow `web_access` to compose with Claude's native tool lists and deny rules, including tool-less runs with `--tools ""`.
