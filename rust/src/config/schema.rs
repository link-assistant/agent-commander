//! Shared vocabulary for file, inline, CLI and API values.
use crate::tools::{
    launch_options::{validate_max_output_tokens, validate_temperature},
    shell::is_valid_env_name,
};
use serde_json::{json, Value};

pub fn other_result_format(key: &str) -> Option<&'static str> {
    match key {
        "result-lino" => Some("result-json"),
        "result-json" => Some("result-lino"),
        _ => None,
    }
}

pub const BOOLS: &[&str] = &[
    "strict-mcp-config",
    "json",
    "result-json",
    "result-lino",
    "verbose",
    "replay-user-messages",
    "read-only",
    "plan-only",
    "approve-each",
    "fork-session",
    "skip-default-safety-flags",
    "dry-run",
    "detached",
    "attached",
    "docker-keep-container",
    "gateway-standalone-web-search",
    "live-input",
    "fail-fast-on-auth-error",
    "web-access",
];
pub(super) const LISTS: &[&str] = &[
    "add-dir",
    "attach",
    "input-file",
    "tool-arg",
    "tool-env",
    "docker-arg",
    "native.arg",
];
const STRINGS: &[&str] = &[
    "prompt",
    "prompt-file",
    "system-prompt",
    "append-system-prompt",
    "model",
    "fallback-model",
    "reasoning-effort",
    "reasoning-summary",
    "service-tier",
    "mcp-config",
    "json-schema",
    "resume",
    "session-id",
    "tool-executable",
    "screen-name",
    "container-name",
    "docker-image",
    "docker-network",
    "docker-memory",
    "docker-cpus",
    "gateway-base-url",
    "gateway-router",
    "gateway-token-env",
    "endpoint",
];

pub fn known(key: &str) -> bool {
    STRINGS.contains(&key)
        || BOOLS.contains(&key)
        || LISTS.contains(&key)
        || matches!(
            key,
            "isolation"
                | "permission-mode"
                | "sandbox"
                | "approval-mode"
                | "connector"
                | "protocol"
                | "transport"
                | "timeout-ms"
                | "close-timeout-ms"
                | "background-wait-ms"
                | "temperature"
                | "max-output-tokens"
        )
}

pub(super) fn sensitive(key: &str, value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        let lower = s.to_ascii_lowercase();
        [
            "http://", "https://", "secret", "password", "token", "bearer ", "apikey", "api-key",
            "api_key",
        ]
        .iter()
        .any(|&v| lower.contains(v))
    }) || (key.starts_with("native.") && key != "native.agents.max_concurrent_threads_per_session")
        || matches!(
            key,
            "tool-arg"
                | "tool-env"
                | "docker-arg"
                | "prompt"
                | "system-prompt"
                | "append-system-prompt"
                | "mcp-config"
                | "json-schema"
                | "gateway-token-env"
                | "gateway-base-url"
                | "gateway-router"
                | "endpoint"
        )
}

fn duration(value: &str, allow_zero: bool) -> Result<Value, String> {
    let (digits, factor) = [("ms", 1), ("s", 1000), ("m", 60_000), ("h", 3_600_000)]
        .iter()
        .find_map(|(unit, scale)| value.strip_suffix(unit).map(|v| (v, *scale)))
        .unwrap_or((value, 1));
    digits
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(factor))
        .filter(|&n| {
            (n > 0 || allow_zero)
                && n <= crate::run_deadline::MAX_TIMER_MS
                && digits.bytes().all(|c| c.is_ascii_digit())
        })
        .map(Value::from)
        .ok_or_else(|| "invalid duration (use integer milliseconds, ms, s, m or h)".into())
}

fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

fn native_key(key: &str, tool: Option<&str>) -> Result<(), String> {
    if tool.is_none() {
        return Err("native settings require a tool".into());
    }
    if let Some(name) = key.strip_prefix("native.env.") {
        if !is_valid_env_name(name) {
            return Err("invalid environment variable name".into());
        }
    } else if key != "native.arg"
        && (tool != Some("codex")
            || !key
                .strip_prefix("native.")
                .is_some_and(|name| name.split('.').all(identifier)))
    {
        return Err("use native arg or native env (only Codex supports config keys)".into());
    }
    Ok(())
}

pub(super) fn setting(fields: &[&str], tool: Option<&str>) -> Result<(String, Value), String> {
    let (clearing, fields) = fields
        .strip_prefix(&["reset"])
        .map_or((false, fields), |rest| (true, rest));
    let (key, values) = match fields {
        ["native", "env", name, rest @ ..] => (format!("native.env.{name}"), rest),
        ["native", name, rest @ ..] if *name != "env" && !name.starts_with("env.") => {
            (format!("native.{name}"), rest)
        }
        [key, rest @ ..] if known(key) && *key != "native.arg" => ((*key).into(), rest),
        [key, ..] if identifier(key) && key.len() <= 64 => {
            return Err(format!("unknown setting {key}"))
        }
        [_, ..] => return Err("unknown setting [invalid]".into()),
        [] => return Err("missing setting".into()),
    };
    let value = typed(&key, values, tool, clearing).map_err(|e| format!("{key}: {e}"))?;
    Ok((key, value))
}

pub(super) fn typed(
    key: &str,
    fields: &[&str],
    tool: Option<&str>,
    reset: bool,
) -> Result<Value, String> {
    if key.starts_with("native.") {
        native_key(key, tool)?;
    } else if !known(key) {
        return Err("unknown setting".into());
    }
    if reset {
        return if fields.is_empty() {
            Ok(Value::Null)
        } else {
            Err("reset takes a key only".into())
        };
    }
    if fields.is_empty() || fields.iter().any(|v| v.contains('\0')) {
        return Err("expected a value without NUL characters".into());
    }
    if LISTS.contains(&key) {
        if fields.iter().any(|v| v.is_empty()) {
            return Err("expected nonempty values".into());
        }
        if key == "tool-env"
            && !fields
                .iter()
                .all(|v| v.split_once('=').is_some_and(|(k, _)| is_valid_env_name(k)))
        {
            return Err("expected NAME=value".into());
        }
        return Ok(json!(fields));
    }
    let [value] = fields else {
        return Err("expected one value".into());
    };
    let value = *value;
    if BOOLS.contains(&key) || (key == "sandbox" && matches!(value, "true" | "false")) {
        return value
            .parse::<bool>()
            .map(Value::Bool)
            .map_err(|_| "expected true or false".into());
    }
    if key.starts_with("native.env.") {
        return Ok(value.into());
    }
    if value.is_empty() && !key.ends_with("prompt") {
        return Err("expected a nonempty value".into());
    }
    let choices: &[&str] = match key {
        "timeout-ms" | "close-timeout-ms" | "background-wait-ms" => {
            return duration(value, key != "timeout-ms")
        }
        "max-output-tokens" | "native.agents.max_concurrent_threads_per_session" => {
            let n = value.parse().map_err(|_| "expected positive integer")?;
            validate_max_output_tokens(n)?;
            return Ok(Value::from(n));
        }
        "temperature" => {
            let n: f64 = value.parse().map_err(|_| "expected number")?;
            validate_temperature(n)?;
            return Ok(Value::from(n));
        }
        "screen-name"
            if !value
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)) =>
        {
            return Err("invalid screen name".into())
        }
        "reasoning-effort" if !identifier(value) => return Err("invalid level name".into()),
        "json-schema" if !crate::notation::parse(value).is_ok_and(|v| v.is_object()) => {
            return Err("expected a JSON Schema object".into())
        }
        "gateway-token-env" if !is_valid_env_name(value) => {
            return Err("invalid environment variable name".into())
        }
        "endpoint"
            if ["/", "unix://", "ws://", "wss://"]
                .iter()
                .any(|prefix| value.starts_with(prefix))
                && !value.contains(['@', '\\', '?', '#'])
                && !value.contains(char::is_whitespace) =>
        {
            return Ok(value.into())
        }
        "gateway-base-url" | "gateway-router" | "endpoint" => {
            if value.contains(['@', '\\']) {
                return Err("expected HTTP(S) URL without credentials, query or fragment".into());
            }
            crate::normalize_gateway(&crate::GatewayOptions::with_base_url(value, "TOKEN"), None)
                .map_err(|_| "expected HTTP(S) URL without credentials, query or fragment")?;
            return Ok(value.into());
        }
        "isolation" => &["none", "screen", "docker"],
        "connector" | "protocol" | "transport" if !value.split('.').all(identifier) => {
            return Err("invalid identifier".into())
        }
        "permission-mode" => &["ask"],
        "approval-mode" => &["never", "on-request", "on-failure", "untrusted"],
        "sandbox" => &["read-only", "workspace-write", "danger-full-access"],
        _ if key.starts_with("native.") => {
            return Ok(serde_json::from_str::<Value>(value)
                .ok()
                .filter(|v| v.is_boolean() || v.is_number())
                .unwrap_or_else(|| value.into()));
        }
        _ => return Ok(value.into()),
    };
    if !choices.contains(&value) {
        return Err(format!("expected one of {}", choices.join(", ")));
    }
    Ok(value.into())
}
