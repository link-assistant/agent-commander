//! Inspect every built-in adapter without starting a process.
//! Run with `cargo run --example config` from the Rust package.
use agent_commander::config::ConfigScope;
use serde_json::json;
use std::path::Path;

fn main() -> Result<(), String> {
    let scope = ConfigScope {
        no_config: true,
        inline: vec!["defaults timeout-ms 2m\ndefaults json true".into()],
        ..Default::default()
    };
    for tool in [
        "codex",
        "claude",
        "opencode",
        "qwen",
        "gemini",
        "agent",
        "agy",
        "antigravity",
        "pi",
    ] {
        let mut call = scope.clone();
        call.inline.push("defaults timeout-ms 1m".into());
        let options = json!({"prompt": "Explain this repository"});
        let config = call.resolve(tool, Path::new("."), &options)?;
        let report = config.inspect();
        println!(
            "{tool} {} {}",
            report["values"]["timeout-ms"], report["sources"]["timeout-ms"]
        );
        // Use config.agent()? to construct a controller with these same options.
    }
    Ok(())
}
