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
    if tool == "claude" {
        return claude_args(enabled, args).map(|_| ());
    }
    let conflicts: &[&str] = match tool {
        "agent" => &["--disable-tools", "--permission"],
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

const CLAUDE_WEB_TOOLS: [&str; 2] = ["WebSearch", "WebFetch"];

fn denies_claude_web_tool(rule: &str) -> bool {
    let mut depth = 0_usize;
    rule.split(|character: char| match character {
        '(' => {
            depth += 1;
            false
        }
        ')' => {
            depth = depth.saturating_sub(1);
            false
        }
        ',' => depth == 0,
        _ => character.is_whitespace() && depth == 0,
    })
    .any(|rule| {
        let name = rule.split('(').next().unwrap_or_default();
        let pattern = name
            .split('*')
            .map(regex::escape)
            .collect::<Vec<_>>()
            .join(".*");
        regex::RegexBuilder::new(&format!(r"\A{pattern}\z"))
            .case_insensitive(true)
            .build()
            .is_ok_and(|glob| CLAUDE_WEB_TOOLS.iter().any(|tool| glob.is_match(tool)))
    })
}

pub fn claude_args(enabled: Option<bool>, extra_args: &[String]) -> Result<Vec<String>, String> {
    let Some(enabled) = enabled else {
        return Ok(extra_args.to_vec());
    };
    let marker = extra_args
        .iter()
        .position(|value| value == "--")
        .unwrap_or(extra_args.len());
    let (options, positional) = extra_args.split_at(marker);
    let mut args = options.iter().map(String::as_str).peekable();
    let mut result = Vec::new();
    let mut allowed = Vec::new();
    let mut denied = Vec::new();
    let mut saw_tools = false;
    let mut tool_less = true;
    while let Some(argument) = args.next() {
        let (flag, inline) = argument
            .split_once('=')
            .map_or((argument, None), |(flag, value)| (flag, Some(value)));
        let conflict = || format!("web_access conflicts with the native argument {flag}");
        if flag == "--restricted" {
            return Err(conflict());
        }
        let merge_allow = enabled && matches!(flag, "--allowedTools" | "--allowed-tools");
        let is_deny = matches!(flag, "--disallowedTools" | "--disallowed-tools");
        if flag != "--tools" && !merge_allow && !is_deny {
            result.push(argument.to_owned());
            continue;
        }
        let mut values: Vec<_> = inline.into_iter().collect();
        while args.peek().is_some_and(|value| !value.starts_with('-')) {
            values.extend(args.next());
        }
        if values.is_empty() {
            return Err(conflict());
        }
        if flag == "--tools" {
            let tools: Vec<_> = values
                .iter()
                .flat_map(|value| value.split(|c: char| c == ',' || c.is_whitespace()))
                .filter(|value| !value.is_empty())
                .collect();
            if enabled
                && tools != ["default"]
                && !CLAUDE_WEB_TOOLS.iter().all(|tool| tools.contains(tool))
            {
                return Err(conflict());
            }
            // Keep a deny rule unless every list is explicitly empty, regardless
            // of how Claude combines repeated options.
            saw_tools = true;
            tool_less &= values == [""];
            result.push(argument.to_owned());
            result.extend(
                values
                    .into_iter()
                    .skip(usize::from(inline.is_some()))
                    .map(str::to_owned),
            );
        } else if merge_allow {
            allowed.extend(values);
        } else {
            if enabled && values.iter().any(|rule| denies_claude_web_tool(rule)) {
                return Err(conflict());
            }
            denied.extend(values);
        }
    }
    let web_tools = CLAUDE_WEB_TOOLS.join(",");
    if enabled {
        result.push("--allowedTools".into());
        result.extend(allowed.into_iter().map(str::to_owned));
        result.push(web_tools);
    } else if !saw_tools || !tool_less {
        denied.push(&web_tools);
    }
    if !denied.is_empty() {
        result.push("--disallowedTools".into());
        result.extend(denied.into_iter().map(str::to_owned));
    }
    result.extend_from_slice(positional);
    Ok(result)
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
        // Preserve native JSON scalar parsing and permission-rule order.
        let decoded = if current.trim_start().starts_with('(') {
            let value =
                crate::notation::parse(current).map_err(|_| "Invalid web permission document")?;
            serde_json::from_value(value)
        } else {
            serde_json::from_str(current)
        };
        match decoded.map_err(|_| "Invalid web permission document")? {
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
        let lino = crate::notation::stringify(&serde_json::from_str(current).unwrap()).unwrap();
        for input in [current, &lino] {
            assert_eq!(
                policy(input, &[("webfetch", "deny"), ("websearch", "deny")]).unwrap(),
                expected
            );
        }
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
