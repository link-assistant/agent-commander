use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

const WEB_TOOLS: [&str; 2] = ["webfetch", "websearch"];

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub enum PermissionPolicy {
    Action(String),
    Rules(IndexMap<String, PermissionRule>),
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub enum PermissionRule {
    Action(String),
    Targets(IndexMap<String, String>),
}

pub fn check_args(tool: &str, enabled: Option<bool>, args: &[String]) -> Result<(), String> {
    if enabled.is_none() {
        return Ok(());
    }
    let conflicts: &[&str] = match tool {
        "agent" => &["--disable-tools", "--permission"],
        "claude" => &[
            "--tools",
            "--disallowedTools",
            "--disallowed-tools",
            "--restricted",
        ],
        "codex" => &["--search"],
        "opencode" => &["--attach", "--continue", "--dir", "--session", "-c", "-s"],
        _ => &[],
    };
    for arg in args {
        let flag = arg.split('=').next().unwrap_or_default();
        if flag == "--" || conflicts.contains(&flag) {
            return Err(format!(
                "web_access conflicts with the native argument {flag}"
            ));
        }
    }
    Ok(())
}

pub fn check_opencode_resume(
    tool: &str,
    enabled: Option<bool>,
    resume: Option<&str>,
) -> Result<(), String> {
    if tool == "opencode" && enabled.is_some() && resume.is_some() {
        return Err("OpenCode cannot enforce web_access when resuming a session".into());
    }
    Ok(())
}

fn policy(current: &str, rules: &[(&str, &str)]) -> Result<String, String> {
    let mut policy = if current.is_empty() {
        IndexMap::new()
    } else {
        match serde_json::from_str(current)
            .map_err(|error| format!("Invalid web permission JSON: {error}"))?
        {
            PermissionPolicy::Rules(object) => object,
            PermissionPolicy::Action(action) => {
                IndexMap::from_iter([("*".into(), PermissionRule::Action(action))])
            }
        }
    };
    // Permission rules use the last match. Keep exact tool names after wildcard rules.
    for (name, action) in rules {
        policy.shift_remove(*name);
        policy.insert((*name).into(), PermissionRule::Action((*action).into()));
    }
    serde_json::to_string(&policy).map_err(|error| error.to_string())
}

const fn action(enabled: bool) -> &'static str {
    if enabled {
        "allow"
    } else {
        "deny"
    }
}

pub const fn env_names(tool: &str) -> &'static [&'static str] {
    match tool.as_bytes() {
        b"agent" => &[
            "LINK_ASSISTANT_AGENT_PERMISSION",
            "LINK_ASSISTANT_AGENT_DISABLE_TOOLS",
        ],
        b"opencode" => &["OPENCODE_PERMISSION", "OPENCODE_ENABLE_EXA"],
        _ => &[],
    }
}

pub fn overrides(
    tool: &str,
    enabled: bool,
    read_only: bool,
    env: impl Fn(&str) -> String,
) -> Result<Vec<(String, String)>, String> {
    let mut output = Vec::new();
    if tool == "agent" {
        let [permission, disabled] = [env_names(tool)[0], env_names(tool)[1]];
        let perm = policy(&env(permission), &[("webfetch", action(enabled))])?;
        let disabled_tools = env(disabled);
        let mut tools: Vec<_> = disabled_tools
            .split(',')
            .map(str::trim)
            .filter(|id| {
                !id.is_empty() && !WEB_TOOLS.iter().any(|tool| id.eq_ignore_ascii_case(tool))
            })
            .collect();
        if !enabled {
            tools.extend(WEB_TOOLS);
        }
        output.push((permission.into(), perm));
        output.push((disabled.into(), tools.join(",")));
    } else if tool == "opencode" {
        let [permission, exa] = [env_names(tool)[0], env_names(tool)[1]];
        let mut rules = vec![
            ("webfetch", action(enabled)),
            ("websearch", action(enabled)),
        ];
        if read_only {
            rules.extend([("edit", "deny"), ("bash", "deny"), ("task", "deny")]);
        }
        output.push((permission.into(), policy(&env(permission), &rules)?));
        if enabled {
            output.push((exa.into(), "true".into()));
        }
    }
    Ok(output)
}

pub fn native_env(name: &str, extra_env: &[(String, String)], unset: &[String]) -> String {
    extra_env
        .iter()
        .rev()
        .find(|(key, _)| key == name)
        .map_or_else(
            || {
                if unset.iter().any(|key| key == name) {
                    String::new()
                } else {
                    std::env::var(name).unwrap_or_default()
                }
            },
            |(_, value)| value.clone(),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_permission_order_and_appends_web_overrides() {
        let current = r#"{"read":{"src/*":"allow","*":"deny"},"webfetch":"allow","*":"ask"}"#;
        let expected = r#"{"read":{"src/*":"allow","*":"deny"},"*":"ask","webfetch":"deny","websearch":"deny"}"#;
        assert_eq!(
            policy(current, &[("webfetch", "deny"), ("websearch", "deny")]).unwrap(),
            expected
        );
    }

    #[test]
    fn rejects_opencode_launches_with_a_separate_policy() {
        for flag in ["--dir=custom", "--attach=http://localhost:4096", "-c"] {
            let args = [flag.to_owned()];
            assert!(check_args("opencode", Some(false), &args).is_err());
            assert!(check_args("opencode", None, &args).is_ok());
        }
        assert!(check_opencode_resume("opencode", Some(true), Some("session-id")).is_err());
    }
}
