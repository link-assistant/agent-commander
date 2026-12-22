//! Pi coding agent CLI and JSON event stream.
use super::shell::escape_arg;
use crate::{command_builder::AgentCommandOptions, resolve_gateway};
use serde_json::json;

pub struct Pi;
impl super::Tool for Pi {
    fn name(&self) -> &'static str {
        "pi"
    }
    fn display_name(&self) -> &'static str {
        "Pi coding agent"
    }
    fn executable(&self) -> &'static str {
        "pi"
    }
    fn supports_json_output(&self) -> bool {
        true
    }
    fn supports_json_input(&self) -> bool {
        false
    }
    fn supports_system_prompt(&self) -> bool {
        true
    }
    fn supports_resume(&self) -> bool {
        false
    }
    fn default_model(&self) -> &'static str {
        "auto"
    }
}

pub(crate) fn interactive(o: &AgentCommandOptions) -> bool {
    o.tool == "pi"
        && !o.json
        && o.prompt.is_none()
        && o.prompt_file.is_none()
        && o.system_prompt.is_none()
}

pub fn build_command(o: &AgentCommandOptions) -> String {
    const PROVIDER: &str = "agent_commander_gateway";
    let mut args = vec![escape_arg(o.executable.as_deref().unwrap_or("pi"))];
    if o.json {
        args.push("--mode json".into());
    } else if !interactive(o) {
        args.push("--print".into());
    }
    if o.launch.gateway.is_some() {
        args.push(format!("--provider {PROVIDER}"));
    }
    if let Some(model) = &o.model {
        args.push(format!("--model {}", escape_arg(model)));
    }
    if let Some(system) = &o.system_prompt {
        args.push(format!("--system-prompt {}", escape_arg(system)));
    }
    args.extend(o.extra_args.iter().map(|arg| escape_arg(arg)));
    if let Some(file) = &o.prompt_file {
        args.push(format!("< {}", escape_arg(file)));
    } else if let Some(prompt) = &o.prompt {
        args.push(escape_arg(prompt));
    }
    let command = args.join(" ");
    let Some(gateway) = &o.launch.gateway else {
        return command;
    };
    let model = o
        .model
        .as_deref()
        .filter(|id| !id.trim().is_empty())
        .expect("The API gateway for pi needs a model (--model).");
    let (url, token) = resolve_gateway(gateway, "pi").expect("validated gateway");
    let config = json!({"providers":{(PROVIDER):{
        "api":"openai-completions", "baseUrl":url, "apiKey":format!("${token}"),
        "models":[{"id":model}]
    }}});
    // Stage inside the execution environment so detached and Docker runs own
    // their directory. The credential itself stays in the child environment.
    format!(
        r#"(PI_CODING_AGENT_DIR=$(mktemp -d /tmp/agent-commander-pi.XXXXXXXX) || exit 1; export PI_CODING_AGENT_DIR; trap 'rm -rf -- "$PI_CODING_AGENT_DIR"' EXIT; (umask 077 && printf '%s' {} > "$PI_CODING_AGENT_DIR/models.json") || exit 1; {command})"#,
        escape_arg(&config.to_string())
    )
}

pub fn extract_session_id(output: &str) -> Option<String> {
    crate::streaming::parse_json_records(output)
        .iter()
        .find(|event| event["type"] == "session")?["id"]
        .as_str()
        .map(str::to_owned)
}
