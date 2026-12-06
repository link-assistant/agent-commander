use crate::tools::shell::escape_arg;
use crate::web_access::{PermissionPolicy, PermissionRule};
use crate::{build_agent_command, start_command_with_env, AgentCommandOptions};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Deserialize)]
struct Config {
    permission: Option<PermissionPolicy>,
    #[serde(default)]
    agent: BTreeMap<String, AgentConfig>,
}

#[derive(Deserialize)]
struct AgentConfig {
    #[serde(default)]
    disable: bool,
    permission: Option<PermissionPolicy>,
}

fn matches_tool(pattern: &str, name: &str) -> bool {
    let name = name.as_bytes();
    let mut matched = [false; "websearch".len() + 1];
    matched[0] = true;
    for symbol in pattern.bytes() {
        if symbol == b'*' {
            for index in 1..=name.len() {
                matched[index] |= matched[index - 1];
            }
        } else {
            for (index, letter) in name.iter().enumerate().rev() {
                let literal = if cfg!(windows) {
                    symbol.eq_ignore_ascii_case(letter)
                } else {
                    symbol == *letter
                };
                matched[index + 1] = matched[index] && (symbol == b'?' || literal);
            }
            matched[0] = false;
        }
    }
    matched[name.len()]
}

fn permits(policy: Option<&PermissionPolicy>, name: &str, action: &str, fallback: bool) -> bool {
    if let Some(PermissionPolicy::Action(current)) = policy {
        return current == action;
    }
    if let Some(PermissionPolicy::Rules(rules)) = policy {
        for (pattern, rule) in rules.iter().rev() {
            if !matches_tool(pattern, name) {
                continue;
            }
            match rule {
                PermissionRule::Action(current) => return current == action,
                PermissionRule::Targets(targets) => {
                    for (target, current) in targets.iter().rev() {
                        if current != action {
                            return false;
                        }
                        if target == "*" {
                            return true;
                        }
                    }
                }
            }
        }
    }
    fallback
}

fn verify_config(config: &Config, enabled: bool) -> Result<(), String> {
    let action = if enabled { "allow" } else { "deny" };
    for name in ["webfetch", "websearch"] {
        if !permits(config.permission.as_ref(), name, action, false) {
            return Err(format!(
                "OpenCode's resolved permissions override web_access for {name}"
            ));
        }
        for (agent, options) in &config.agent {
            if !options.disable && !permits(options.permission.as_ref(), name, action, true) {
                return Err(format!(
                    "OpenCode agent \"{agent}\" overrides web_access for {name}"
                ));
            }
        }
    }
    Ok(())
}

pub async fn verify(
    options: &AgentCommandOptions,
    env: &[(String, String)],
    timeout: Option<Duration>,
) -> Result<(), String> {
    let Some(enabled) = options.launch.web_access else {
        return Ok(());
    };
    if options.tool != "opencode" || options.overrides.build_command.is_some() {
        return Ok(());
    }
    // Agent-specific policies come after OPENCODE_PERMISSION in OpenCode.
    // Inspect the native configuration before sending a prompt.
    let mut probe = options.clone();
    if options.isolation == "docker" {
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        probe.container_name = Some(format!(
            "commander-policy-{}-{}",
            std::process::id(),
            timestamp.as_nanos()
        ));
    } else {
        probe.isolation = "none".into();
    }
    probe.detached = false;
    probe.docker_tty = false;
    probe.docker.keep_container = false;
    probe.docker_cid_file = None;
    probe.overrides.build_command = Some(Arc::new(|options| {
        let executable = options.executable.as_deref().unwrap_or("opencode");
        format!("{} debug config", escape_arg(executable))
    }));

    // Debug output can contain credentials. Only expose the outcome of the check.
    let error = || "OpenCode could not verify web_access with opencode debug config".to_owned();
    let command = build_agent_command(&probe);
    let limit = Duration::from_secs(15);
    let mut handle = start_command_with_env(&command, false, false, env)
        .await
        .map_err(|_| error())?
        .with_deadline(
            timeout.unwrap_or(limit).min(limit),
            Duration::from_secs(1),
            None,
            env.to_vec(),
        );
    if handle.wait_for_exit().await.map_err(|_| error())? != 0 || handle.timed_out() {
        return Err(error());
    }
    let config = serde_json::from_str(handle.get_output().0).map_err(|_| error())?;
    verify_config(&config, enabled)
}
