At 454b633e495d842b9911106d26b712f3a43e50f6 two files excluded from PR code detection are direct inputs of the JS test suite.

- `tests/temp-cleanup.test.js:14` imports `examples/universal-app/compat/temp-rimraf/index.cjs`.
- `tests/release-badge.test.js:61` reads `docs/case-studies/issue-3/original-format-release-notes.mjs` to exercise its guard.

### Reproduce

In a disposable checkout with a clean worktree run the following commands. Use either file above.

```sh
git switch -c test-input
echo '// fixture edit' >> examples/universal-app/compat/temp-rimraf/index.cjs
git commit -am 'Change one test input'
git switch -
git merge --no-ff --no-edit test-input
GITHUB_EVENT_NAME=pull_request GITHUB_OUTPUT='' node scripts/detect-code-changes.mjs
```

For both inputs I observed `any-code-changed=false` on a two-parent merge with just that path in the diff. A control change to `tests/control.test.js` returned true. The example sets `js-changed=true`, which checks syntax. The case study sets it to false. Neither opens the PR test gate in `.github/workflows/release.yml:326`. Pushes do run the tests, so a failed assertion may first appear after merge.

### Workaround and suggested change

Run `npm test` locally or include a change to the corresponding test. Consider a package-relative set of test inputs before filtering ignored directories in `scripts/detect-code-changes.mjs`. Emit a separate test-input output and include it in the test job condition so fixture changes need no package release. Alternatively move both fixtures into the test tree and import them from there. Add one merge-diff regression for each input, with an unrelated archived example as the negative control. A similar downstream problem is covered in [agent-commander PR 119](https://github.com/link-assistant/agent-commander/pull/119).
