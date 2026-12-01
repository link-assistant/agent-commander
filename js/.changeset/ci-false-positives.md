---
'agent-commander': patch
---

Fix CI/CD false positives and false negatives (#72): release scripts now fail on
command errors instead of committing a half-applied version bump, changesets
formats with Prettier instead of spawning Deno, ESLint fails on any warning,
`npm audit` fails on high advisories, the vulnerable `cross-spawn@7.0.6` pinned
by command-stream is overridden with `^7.1.2`, and the node-pty install script
that `captureAgentTui` needs is approved explicitly in `allowScripts`
(and denied for Deno, which cannot build it), which removes the install-script
warnings of npm and Deno.
