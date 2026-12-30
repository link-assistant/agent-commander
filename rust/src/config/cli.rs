//! Keep file/inline selection separate from the prompt input channel.
use super::{adapter, check_config, schema, ConfigScope, EffectiveConfig, Source};
use crate::{cli_parser::ParsedArgs, AgentOptions, AgentStartOptions};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// Result of resolving start-agent arguments, before launching a tool.
pub enum StartAction {
    /// Print help without reading configuration.
    Help,
    /// Print the installed crate version.
    Version,
    /// Use the registered connector host selected by scoped settings.
    Connector,
    /// Print the redacted configuration or standalone check result.
    Print(Value),
    /// Launch a new agent.
    Run {
        /// Resolved controller options, including native mappings.
        options: Box<AgentOptions>,
        /// Resolved run settings.
        start: AgentStartOptions,
        /// Emit a single response instead of streaming.
        result_json: bool,
        /// Print the response as Links Notation.
        result_lino: bool,
    },
}

const CONNECTION: &[&str] = &[
    "connector",
    "protocol",
    "transport",
    "endpoint",
    "sandbox",
    "approval-mode",
];

impl EffectiveConfig {
    fn cli(&mut self, parsed: &ParsedArgs) -> Result<(), String> {
        for (name, values) in &parsed.options {
            let key = if name == "isolated" {
                "isolation"
            } else {
                name
            };
            if !schema::known(key) {
                continue;
            }
            let values = if schema::LISTS.contains(&key) {
                values.as_slice()
            } else {
                values.last_chunk::<1>().map_or(&[][..], |a| a.as_slice())
            };
            let fields = values.iter().map(String::as_str).collect::<Vec<_>>();
            let value = schema::typed(key, &fields, Some(&self.tool), false)
                .map_err(|e| format!("cli:0: --{key}: {e}"))?;
            self.set(key, value, Source::new("cli", 0));
        }
        for name in &parsed.flags {
            let key = name.strip_prefix("no-").unwrap_or(name);
            if schema::BOOLS.contains(&key) {
                self.set(key, Value::Bool(name == key), Source::new("cli", 0));
            } else if schema::known(key) {
                return Err(format!("--{key} requires a value"));
            }
        }
        Ok(())
    }
}

fn check_start_options(parsed: &ParsedArgs) -> Result<(), String> {
    for key in parsed.flags.iter().chain(parsed.options.keys()) {
        if !schema::known(key)
            && !key
                .strip_prefix("no-")
                .is_some_and(|k| schema::BOOLS.contains(&k))
            && !matches!(
                key.as_str(),
                "config"
                    | "config-lino"
                    | "check-config"
                    | "no-config"
                    | "show-config"
                    | "trust-project-config"
                    | "profile"
                    | "format"
                    | "isolated"
                    | "tool"
                    | "working-directory"
                    | "help"
                    | "h"
                    | "version"
            )
        {
            let name = key.split('=').next().unwrap_or_default();
            return Err(format!("unknown option '--{name}'"));
        }
    }
    for arg in &parsed.positional {
        if arg.starts_with('-') && !matches!(arg.as_str(), "-" | "-v" | "-h") {
            let name = arg.split('=').next().unwrap_or_default();
            return Err(format!("unknown option '{name}'"));
        }
    }
    Ok(())
}

/// Resolve CLI arguments, including optional discovery. No agent is started.
pub fn configure_start(args: &[String]) -> Result<StartAction, String> {
    let parsed = crate::parse_args(args);
    // A connector selected in a settings file has its own strict parser.
    // Let that parser see its host-specific options when launching.
    let checked = check_start_options(&parsed);
    if !parsed.options.contains_key("tool")
        || !parsed.options.contains_key("working-directory")
        || ["help", "h", "version", "check-config", "show-config"]
            .iter()
            .any(|k| parsed.has_flag(k))
        || parsed
            .positional
            .iter()
            .any(|s| matches!(s.as_str(), "-h" | "-v"))
    {
        checked.clone()?;
    }
    if parsed.has_flag("version") || parsed.positional.iter().any(|arg| arg == "-v") {
        return Ok(StartAction::Version);
    }
    if parsed
        .get("format")
        .is_some_and(|v| !matches!(v.as_str(), "lino" | "json"))
    {
        return Err("--format expects lino or json".into());
    }
    if parsed.has_flag("help")
        || parsed.has_flag("h")
        || parsed.positional.iter().any(|arg| arg == "-h")
    {
        return Ok(StartAction::Help);
    }
    for key in ["config", "config-lino", "profile", "check-config", "format"] {
        if parsed.flags.iter().any(|name| name == key)
            || parsed.get_all(key).iter().any(String::is_empty)
        {
            return Err(format!("--{key} requires a value"));
        }
    }
    if let Some(path) = parsed.get("check-config") {
        check_config(Path::new(path))?;
        return Ok(StartAction::Print(json!({"valid":true})));
    }
    let scope = ConfigScope {
        no_config: parsed.has_flag("no-config"),
        trust_project_config: parsed.has_flag("trust-project-config"),
        files: parsed
            .get_all("config")
            .into_iter()
            .map(PathBuf::from)
            .collect(),
        inline: parsed.get_all("config-lino"),
        profile: parsed.get("profile").cloned(),
        ..Default::default()
    };
    let tool = parsed.get("tool").ok_or("--tool is required")?;
    let inspect = parsed.has_flag("show-config");
    let cwd = parsed
        .get("working-directory")
        .map(String::as_str)
        .or_else(|| inspect.then_some("."))
        .ok_or("--working-directory is required")?;
    let mut effective = scope.layers(tool, Path::new(cwd))?;
    if parsed
        .get("connector")
        .map(String::as_str)
        .or_else(|| effective.get("connector").as_str())
        .is_some_and(|id| !matches!(id, "cli" | "app-server" | "rpc"))
    {
        return Ok(StartAction::Connector);
    }
    checked?;
    let legacy = crate::cli_parser::start_options(parsed.clone());
    if !legacy.generation_option_errors.is_empty() {
        return Err(legacy.generation_option_errors.join("\n"));
    }
    if !inspect
        && effective.settings.is_empty()
        && !CONNECTION
            .iter()
            .chain(&[
                "live-input",
                "background-wait-ms",
                "fail-fast-on-auth-error",
                "no-attached",
                "no-fail-fast-on-auth-error",
            ])
            .any(|k| parsed.has_flag(k))
        && !parsed
            .options
            .keys()
            .any(|k| k != "web-access" && schema::BOOLS.contains(&k.as_str()))
    {
        let validation = crate::validate_start_agent_options(&legacy);
        if !validation.valid {
            return Err(validation.errors.join("\n"));
        }
        let env = adapter::environment(&legacy.tool_env)?;
        return Ok(StartAction::Run {
            start: adapter::run_options(&legacy),
            result_json: legacy.result_json,
            result_lino: parsed.get_bool("result-lino"),
            options: Box::new(adapter::controller_options(legacy, env)),
        });
    }
    effective.cli(&parsed)?;
    let effective = effective.finish()?;
    if inspect {
        return Ok(StartAction::Print(effective.inspect()));
    }
    let (options, start) = effective.options()?;
    Ok(StartAction::Run {
        options: Box::new(options),
        start,
        result_json: effective.get("result-json") == true,
        result_lino: effective.get("result-lino") == true,
    })
}
