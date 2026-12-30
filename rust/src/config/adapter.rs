//! Convert resolved values to the same launch fields as the CLI.
use super::{schema, EffectiveConfig};
use crate::{
    cli_parser::{start_options, ParsedArgs},
    escape_arg, openai_compatible_gateway, AgentOptions, AgentStartOptions, LaunchOptions,
    StartAgentOptions,
};
use serde_json::Value;
use std::time::Duration;

pub(super) fn controller_options(
    options: StartAgentOptions,
    extra_env: Vec<(String, String)>,
) -> AgentOptions {
    AgentOptions {
        tool: options.tool.unwrap_or_default(),
        working_directory: options.working_directory.unwrap_or_default(),
        prompt: options.prompt,
        prompt_file: options.prompt_file,
        system_prompt: options.system_prompt,
        append_system_prompt: options.append_system_prompt,
        model: options.model,
        fallback_model: options.fallback_model,
        resume: options.resume,
        verbose: options.verbose,
        replay_user_messages: options.replay_user_messages,
        session_id: options.session_id,
        fork_session: options.fork_session,
        json: options.json,
        read_only: options.read_only,
        plan_only: options.plan_only,
        approve_each: options.approve_each,
        executable: options.tool_executable,
        extra_args: options.tool_args,
        extra_env,
        skip_default_safety_flags: options.skip_default_safety_flags,
        isolation: options.isolation,
        screen_name: options.screen_name,
        container_name: options.container_name,
        docker: options.docker,
        launch: LaunchOptions {
            reasoning_effort: options.reasoning_effort,
            reasoning_summary: options.reasoning_summary,
            service_tier: options.service_tier,
            max_output_tokens: options.max_output_tokens,
            temperature: options.temperature,
            mcp_config: options.mcp_config,
            strict_mcp_config: options.strict_mcp_config,
            additional_directories: options.additional_directories,
            attachments: options.attachments,
            input_files: options.input_files,
            web_access: options.web_access,
            json_schema: options.json_schema,
            gateway: options.gateway,
            ..Default::default()
        },
        ..Default::default()
    }
}

pub(super) fn run_options(options: &StartAgentOptions) -> AgentStartOptions {
    AgentStartOptions {
        dry_run: options.dry_run,
        detached: options.detached,
        attached: options.attached && !options.result_json,
        timeout: options.timeout,
        close_timeout: options.close_timeout,
    }
}

pub(super) fn environment(entries: &[String]) -> Result<Vec<(String, String)>, String> {
    entries
        .iter()
        .map(|s| {
            s.split_once('=')
                .map(|(k, v)| (k.to_owned(), v.to_owned()))
                .ok_or_else(|| "Invalid --tool-env value. Use KEY=VALUE.".to_owned())
        })
        .collect()
}

pub fn connector_command(o: &AgentOptions, detached: bool) -> Result<Option<String>, String> {
    if o.connector.is_none() {
        return Ok(None);
    }
    if detached || !matches!(o.isolation.as_str(), "" | "none") {
        return Err("Stdio connectors require a foreground run without isolation".into());
    }
    let args = crate::stdio_connector::connector_args(o)?;
    let executable = o.executable.as_deref().unwrap_or(&o.tool);
    let args = args
        .iter()
        .map(|s| escape_arg(s))
        .collect::<Vec<_>>()
        .join(" ");
    Ok(Some(format!(
        "cd -- {} && exec {} {args}",
        escape_arg(&o.working_directory),
        escape_arg(executable)
    )))
}

impl EffectiveConfig {
    fn error(&self, key: &str, error: &str) -> String {
        self.settings.get(key).map_or_else(
            || format!("{key}: {error}"),
            |(_, at)| format!("{at}: {key}: {error}"),
        )
    }

    fn adapter_error(&self, error: &str) -> String {
        let key = self
            .settings
            .keys()
            .filter(|k| error.contains(&format!("--{k}")))
            .max_by_key(|k| k.len())
            .or_else(|| {
                self.settings.keys().find(|k| {
                    (error.contains("gateway") && k.starts_with("gateway-"))
                        || (error.contains("web_access") && *k == "web-access")
                })
            });
        key.map_or_else(|| error.into(), |k| self.error(k, error))
    }

    fn safety(&self, o: &AgentOptions) -> Result<(), String> {
        if o.read_only && o.approve_each {
            return Err(self.error("approve-each", "conflicts with read-only or plan-only"));
        }
        if o.read_only
            && o.tool == "codex"
            && (o.sandbox.as_deref().is_some_and(|m| m != "read-only")
                || o.approval_mode.as_deref().is_some_and(|m| m != "never"))
        {
            return Err(self.error("read-only", "requires read-only sandbox and never approval"));
        }
        let restricted = o.read_only || o.approve_each || o.launch.web_access.is_some();
        let remote = self.settings.contains_key("endpoint");
        if remote
            && (restricted || o.launch.gateway.is_some() || o.launch.max_output_tokens.is_some())
        {
            return Err(self.error(
                "endpoint",
                "cannot apply restrictions, gateway or output budget to a shared server",
            ));
        }
        if restricted
            || remote
            || o.sandbox.as_deref().is_some_and(|s| s != "false")
            || o.approval_mode.is_some()
        {
            for (key, (_, at)) in &self.settings {
                if (key.starts_with("native.")
                    && key != "native.agents.max_concurrent_threads_per_session")
                    || (key == "tool-executable" && at.line > 0)
                    || matches!(key.as_str(), "tool-arg" | "tool-env" | "docker-arg")
                {
                    let message = "raw options cannot be combined with enforced restrictions or a shared endpoint";
                    return Err(self.error(key, message));
                }
            }
        }
        Ok(())
    }

    fn capabilities(&self, o: &AgentOptions) -> Result<(), String> {
        if o.tool != "claude" {
            for key in [
                "append-system-prompt",
                "fallback-model",
                "verbose",
                "replay-user-messages",
                "session-id",
                "fork-session",
            ] {
                if !self.get(key).is_null() && self.get(key) != false {
                    return Err(self.error(key, &format!("unsupported for {}", o.tool)));
                }
            }
        }
        if o.tool == "pi" && o.resume.is_some() {
            return Err(self.error("resume", "unsupported for pi"));
        }
        if o.live_input && !crate::supports_live_input(&o.tool) {
            return Err(self.error("live-input", &crate::live_input_unsupported_error(&o.tool)));
        }
        if o.read_only && !crate::supports_read_only(&o.tool) && !(o.plan_only && o.tool == "agy") {
            return Err(self.error(
                if o.plan_only {
                    "plan-only"
                } else {
                    "read-only"
                },
                &crate::read_only_unsupported_error(&o.tool),
            ));
        }
        if o.approve_each && !crate::supports_ask(&o.tool) {
            return Err(self.error("approve-each", &crate::ask_unsupported_error(&o.tool)));
        }
        if let Some((value, _)) = self.settings.get("sandbox") {
            if !((o.tool == "codex" && value.is_string())
                || (o.tool == "gemini" && value.is_boolean()))
            {
                return Err(
                    self.error("sandbox", "expected a Codex sandbox mode or Gemini boolean")
                );
            }
        }
        if o.approval_mode.is_some() && o.tool != "codex" {
            return Err(self.error("approval-mode", "supported only for Codex"));
        }
        if o.read_only && o.isolation != "docker" && !o.launch.input_files.is_empty() {
            return Err(self.error(
                "input-file",
                "read-only staged input requires Docker isolation",
            ));
        }
        let capabilities = self
            .overrides
            .launch_capabilities
            .unwrap_or_else(|| crate::launch_capabilities(&o.tool));
        crate::check_launch_options_against(&o.tool, &o.launch, &capabilities)
            .map_err(|e| self.adapter_error(&e))?;
        crate::web_access::check_opencode_resume(&o.tool, o.launch.web_access, o.resume.as_deref())
            .map_err(|e| self.error("web-access", &e))?;
        if o.tool == "codex" {
            if let Some(mcp) = &o.launch.mcp_config {
                crate::notation::mcp_arg(mcp, &o.working_directory)
                    .and_then(|arg| crate::codex_mcp_servers_override(&arg))
                    .map_err(|_| {
                        self.error("mcp-config", "expected an object containing mcpServers")
                    })?;
            }
        }
        if let Some(gateway) = &o.launch.gateway {
            // The provider model can come from the existing native configuration.
            // Validate on a private copy, without reading or printing credentials.
            let mut env = Vec::new();
            if let Some(name) = openai_compatible_gateway::config_variable(&o.tool, Some(gateway)) {
                let value = o
                    .extra_env
                    .iter()
                    .rev()
                    .find(|(key, _)| key == name)
                    .map(|(_, value)| value.clone())
                    .or_else(|| std::env::var(name).ok());
                if let Some(value) = value {
                    env.push((name.to_owned(), value));
                }
            }
            openai_compatible_gateway::prepare(
                &o.tool,
                Some(gateway),
                o.model.as_deref(),
                &mut env,
            )
            .map_err(|error| self.error("gateway-token-env", &error))?;
        }
        Ok(())
    }

    fn connection(&self, o: &AgentOptions, detached: bool) -> Result<(), String> {
        let endpoint = self.settings.contains_key("endpoint");
        if endpoint
            && (o.tool != "opencode"
                || o.connector.is_some()
                || !self
                    .get("endpoint")
                    .as_str()
                    .is_some_and(|url| url.starts_with("http://") || url.starts_with("https://")))
        {
            return Err(self.error("endpoint", "expected an OpenCode CLI HTTP(S) URL"));
        }
        let transport = if endpoint { "http" } else { "stdio" };
        if self.get("transport") != transport {
            return Err(self.error("transport", "unsupported transport for this connection"));
        }
        let protocol = match o.connector.as_deref() {
            Some("app-server") => "json-rpc",
            Some("rpc") => "rpc",
            _ => transport,
        };
        if self.get("protocol") != protocol {
            return Err(self.error(
                "protocol",
                &format!("expected {protocol} for this connector"),
            ));
        }
        connector_command(o, detached).map_err(|e| self.error("connector", &e))?;
        Ok(())
    }

    /// Translate to native launch options. The return value includes private
    /// arguments and environment values. Use `inspect` for logging instead.
    pub fn options(&self) -> Result<(AgentOptions, AgentStartOptions), String> {
        let mut args = ParsedArgs::default();
        args.options.insert("tool".into(), vec![self.tool.clone()]);
        args.options
            .insert("working-directory".into(), vec![self.cwd.clone()]);
        let mut extra_args = vec![];
        let mut extra_env = vec![];
        let mut redact = false;
        for (key, (value, at)) in &self.settings {
            // Raw arguments and embedded configuration can carry credentials
            // even when supplied directly by the caller (line zero).
            let private_arg = key.starts_with("native.")
                || matches!(
                    key.as_str(),
                    "tool-arg" | "docker-arg" | "mcp-config" | "json-schema" | "endpoint"
                );
            redact |= (at.line > 0 || private_arg)
                && schema::sensitive(key, value)
                && !matches!(key.as_str(), "tool-env" | "gateway-token-env");
            if let Some(name) = key.strip_prefix("native.env.") {
                extra_env.push((name.into(), value.as_str().unwrap_or_default().into()));
            } else if let Some(name) = key.strip_prefix("native.") {
                if name == "arg" {
                    extra_args.extend(strings(value));
                } else {
                    extra_args.extend([
                        "-c".into(),
                        format!("{name}={}", crate::to_toml_value(value)?),
                    ]);
                }
            } else if key == "endpoint" {
                extra_args.extend(["--attach".into(), value.as_str().unwrap_or_default().into()]);
            } else if value.is_boolean() && key != "web-access" {
                if value == true {
                    args.flags.push(key.clone());
                } else if key == "gateway-standalone-web-search" {
                    args.flags.push(format!("no-{key}"));
                }
            } else {
                args.options.insert(key.clone(), strings(value));
            }
        }
        let options = start_options(args);
        let validation = crate::validate_start_agent_options(&options);
        if let Some(error) = validation.errors.first() {
            return Err(self.adapter_error(error));
        }
        let mut start = run_options(&options);
        start.attached &= self.get("attached") != false;
        extra_env.extend(environment(&options.tool_env)?);
        let mut o = controller_options(options, extra_env);
        extra_args.append(&mut o.extra_args);
        o.extra_args = extra_args;
        o.redact_command = redact;
        o.tool_overrides = self.overrides.clone();
        o.connector = self
            .get("connector")
            .as_str()
            .filter(|&s| s != "cli")
            .map(str::to_owned);
        o.approval_mode = self.get("approval-mode").as_str().map(str::to_owned);
        o.sandbox = strings(self.get("sandbox")).pop();
        o.background_wait = self
            .get("background-wait-ms")
            .as_u64()
            .map(Duration::from_millis);
        o.live_input = self.get("live-input") == true;
        o.fail_fast_on_auth_error = self.get("fail-fast-on-auth-error").as_bool();
        self.safety(&o)?;
        self.capabilities(&o)?;
        self.connection(&o, start.detached)?;
        Ok((o, start))
    }
}

fn strings(value: &Value) -> Vec<String> {
    match value {
        Value::Null => vec![],
        Value::String(text) => vec![text.clone()],
        Value::Array(items) => items
            .iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect(),
        _ => vec![value.to_string()],
    }
}
