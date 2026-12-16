//! Antigravity headless print protocol.
use super::shell::escape_arg;
use crate::command_builder::AgentCommandOptions;
pub struct Agy(pub &'static str);
impl super::Tool for Agy {
    fn name(&self) -> &'static str {
        self.0
    }
    fn display_name(&self) -> &'static str {
        "Antigravity CLI"
    }
    fn executable(&self) -> &'static str {
        "agy"
    }
    fn supports_json_output(&self) -> bool {
        true
    }
    fn supports_json_input(&self) -> bool {
        false
    }
    fn supports_system_prompt(&self) -> bool {
        false
    }
    fn supports_resume(&self) -> bool {
        true
    }
    fn default_model(&self) -> &'static str {
        "auto"
    }
}
pub fn build_command(o: &AgentCommandOptions) -> String {
    let mut args = vec![
        "AGY_CLI_DISABLE_AUTO_UPDATE=true".into(),
        escape_arg(o.executable.as_deref().unwrap_or("agy")),
    ];
    if o.plan_only {
        args.push("--mode plan".into());
    } else if !o.skip_default_safety_flags {
        args.push("--dangerously-skip-permissions".into());
    }
    let model = o.model.as_deref().unwrap_or("auto");
    if model != "auto" {
        args.push(format!("--model {}", escape_arg(model)));
    }
    if let Some(level) = &o.launch.reasoning_effort {
        let effort = if level == "max" && model.starts_with("gemini-") {
            "xhigh"
        } else {
            level
        };
        args.push(format!("--effort {}", escape_arg(effort)));
    }
    if let Some(id) = &o.resume {
        args.push(format!("--conversation {}", escape_arg(id)));
    }
    for dir in &o.launch.additional_directories {
        args.push(format!("--add-dir {}", escape_arg(dir)));
    }
    if o.json {
        args.push("--output-format stream-json".into());
    }
    args.extend(o.extra_args.iter().map(|arg| escape_arg(arg)));
    let prefix = o
        .system_prompt
        .as_ref()
        .map(|p| escape_arg(&format!("{p}\n\n")))
        .unwrap_or_default();
    let prompt = match &o.prompt_file {
        Some(file) => format!("\"$(cat -- {})\"", escape_arg(file)),
        None => escape_arg(o.prompt.as_deref().unwrap_or_default()),
    };
    args.push(format!("--print={prefix}{prompt}"));
    args.join(" ")
}

pub fn extract_session_id(output: &str) -> Option<String> {
    crate::streaming::parse_json_records(output)
        .iter()
        .find_map(|event| {
            event["conversation_id"]
                .as_str()
                .or_else(|| event["result"]["conversation_id"].as_str())
                .map(str::to_owned)
        })
}
