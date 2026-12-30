//! Versioned Codex CLI flags. The app-server uses typed turn parameters.
use crate::{AgentOptions, LaunchOptions};
use std::{process::Stdio, time::Duration};
use tokio::io::AsyncReadExt;

pub fn supported(version: &str) -> bool {
    let Some(v) = version.trim().strip_prefix("codex-cli ") else {
        return false;
    };
    let mut parts = v.split('.').map(str::parse::<u32>);
    matches!((parts.next(),parts.next(),parts.next(),parts.next()),(Some(Ok(major)),Some(Ok(minor)),Some(Ok(_)),None) if major>0 || minor>=180)
}

pub async fn negotiate(o: &AgentOptions, env: &[(String, String)], dry_run: bool) -> bool {
    if o.tool != "codex"
        || dry_run
        || o.isolation == "docker"
        || o.tool_overrides.build_command.is_some()
        || o.connector.as_deref().is_some_and(|name| name != "cli")
        || (o.launch.reasoning_effort.is_none()
            && o.launch.reasoning_summary.is_none()
            && o.launch.service_tier.is_none())
    {
        return false;
    }
    let probe = async {
        let mut command = tokio::process::Command::new(o.executable.as_deref().unwrap_or("codex"));
        let mut child = command
            .current_dir(&o.working_directory)
            .arg("--version")
            .env_clear()
            .envs(env.iter().map(|(k, v)| (k, v)))
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .ok()?;
        let mut version = String::new();
        child
            .stdout
            .take()?
            .take(8193)
            .read_to_string(&mut version)
            .await
            .ok()?;
        Some(version.len() <= 8192 && child.wait().await.ok()?.success() && supported(&version))
    };
    matches!(
        tokio::time::timeout(Duration::from_secs(5), probe).await,
        Ok(Some(true))
    )
}

pub fn flags(launch: &LaunchOptions, extra: &[String]) -> Result<Vec<String>, String> {
    let mut args = Vec::new();
    for (value, flag, key, valid) in [
        (
            &launch.reasoning_effort,
            "--effort",
            "model_reasoning_effort",
            &[][..],
        ),
        (
            &launch.reasoning_summary,
            "--reasoning-summary",
            "model_reasoning_summary",
            &["auto", "none", "concise", "detailed"][..],
        ),
        (
            &launch.service_tier,
            "--service-tier",
            "service_tier",
            &["default", "flex", "fast", "ultrafast"][..],
        ),
    ] {
        let Some(value) = value else {
            continue;
        };
        if (!valid.is_empty() && !valid.contains(&value.as_str()))
            || value.is_empty()
            || !value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "_-".contains(c))
        {
            return Err(format!("Invalid value for {flag}"));
        }
        if extra.iter().any(|arg| {
            arg == flag
                || arg.starts_with(&format!("{flag}="))
                || arg
                    .trim_start_matches("-c")
                    .trim_start_matches("--config=")
                    .starts_with(&format!("{key}="))
        }) {
            return Err(format!("Conflicting Codex setting for {flag}"));
        }
        if launch.native_codex_flags {
            args.extend([flag.to_owned(), value.clone()]);
        } else {
            args.extend(["-c".to_owned(), format!("{key}={value}")]);
        }
    }
    Ok(args)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::codex::{build_args, CodexBuildOptions};

    #[test]
    fn versioned_flags_on_fresh_and_resumed_turns() {
        for (version, native) in [
            ("codex-cli 0.179.0", false),
            ("codex-cli 0.180.0", true),
            ("wrapper 1.0.0", false),
            ("codex-cli 0.180.0-beta", false),
        ] {
            for resume in [None, Some("thread".into())] {
                let launch = LaunchOptions {
                    reasoning_effort: Some("high".into()),
                    reasoning_summary: Some("auto".into()),
                    service_tier: Some("fast".into()),
                    native_codex_flags: supported(version),
                    ..Default::default()
                };
                assert!(flags(&launch, &["--effort=low".into()]).is_err());
                let args = build_args(&CodexBuildOptions {
                    resume,
                    launch,
                    ..Default::default()
                });
                for flag in ["--effort", "--reasoning-summary", "--service-tier"] {
                    assert_eq!(args.iter().any(|v| v == flag), native);
                }
                assert_eq!(args.iter().any(|v| v == "service_tier=fast"), !native);
            }
        }
    }
}
