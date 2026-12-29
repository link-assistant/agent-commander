Comparing release checks for [agent-commander 117](https://github.com/link-assistant/agent-commander/pull/117) surfaced a visibility gap in [wait-for-crate.rs](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/blob/fd2360a303c49fbc7d665995f39765dbeede90eb/scripts/wait-for-crate.rs#L143-L178). The sparse index checks version and optional name but ignores yanked. An exact version match returns Published before the API fallback. The API validator also ignores yanked. A yanked record may still be downloadable but cannot satisfy fresh resolution.

Minimal regression case for the existing tests module at fd2360a, derived by source inspection. Run with the existing rust-script test harness.

```rust
#[test]
fn yanked_is_not_available_for_new_consumers() {
    let line = r#"{"name":"demo","vers":"1.2.3","yanked":true}"#;
    assert_ne!(index_body_has_version(line, "demo", "1.2.3"), Ok(true));
}
```

The current equality check sets found to true for that line. Workaround is to check the exact crates.io version record and require yanked=false before announcing a release. Consider a distinct yanked verdict for both registry sources, check it before returning Published, and test both the sparse and fallback paths. A yanked version remains reserved, so this verdict should never authorize republishing it.
