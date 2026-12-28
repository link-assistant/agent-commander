//! Links Notation configuration for independent calls and reusable scopes.
//!
//! ```
//! use agent_commander::config::ConfigScope;
//! use serde_json::json;
//! use std::path::Path;
//! let scope = ConfigScope {
//!     no_config: true,
//!     inline: vec!["defaults timeout-ms 60s".into()],
//!     ..Default::default()
//! };
//! let settings = scope.resolve("claude", Path::new("."), &json!({"json": false}))?;
//! assert_eq!(settings.inspect()["values"]["timeout-ms"], 60000);
//! let (controller, start) = settings.agent()?;
//! # Ok::<(),String>(())
//! ```

mod adapter;
mod arguments;
pub use arguments::normalize_arguments;
mod cli;
mod document;
mod object;
pub(crate) mod schema;

pub(crate) use adapter::connector_command;
pub use cli::{configure_start, StartAction};

use crate::{Agent, AgentStartOptions};
use indexmap::IndexMap;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    env, fmt, fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

/// Sources for a group of calls. Each resolution reads its own immutable snapshot.
/// Existing `agent(AgentOptions)` callers opt in by using this type instead.
#[derive(Default, Clone)]
pub struct ConfigScope {
    /// Disable user, project and environment discovery.
    pub no_config: bool,
    /// Explicitly trust the configuration under the supplied working directory.
    pub trust_project_config: bool,
    /// Explicit files, in order, including when discovery is disabled.
    pub files: Vec<PathBuf>,
    /// Profile name to apply after file settings.
    pub profile: Option<String>,
    /// Independent in-memory LiNo documents, in order.
    pub inline: Vec<String>,
    /// Optional registered or caller-supplied adapter extensions for this scope.
    pub tool_overrides: crate::ToolOverrides,
}

#[derive(Clone, Serialize)]
struct Source {
    source: String,
    line: usize,
}

impl Source {
    fn new(source: &str, line: usize) -> Self {
        Self {
            source: source.into(),
            line,
        }
    }
}

impl fmt::Display for Source {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.source, self.line)
    }
}

struct Record {
    profile: Option<String>,
    tool: Option<String>,
    key: String,
    value: Value,
    at: Source,
}

/// Resolved per-call settings and origin information. Formatting is redacted.
pub struct EffectiveConfig {
    tool: String,
    cwd: String,
    settings: IndexMap<String, (Value, Source)>,
    overrides: crate::ToolOverrides,
}

impl fmt::Debug for EffectiveConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.inspect().fmt(f)
    }
}

fn canonical(tool: &str) -> &str {
    if tool == "antigravity" {
        "agy"
    } else {
        tool
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn global_file() -> Option<PathBuf> {
    let root = env_path("XDG_CONFIG_HOME")
        .filter(|p| p.is_absolute())
        .or_else(|| {
            if cfg!(windows) {
                env_path("APPDATA").filter(|p| p.is_absolute()).or_else(|| {
                    env_path("USERPROFILE")
                        .filter(|p| p.is_absolute())
                        .map(|p| p.join(".config"))
                })
            } else {
                env_path("HOME").filter(|p| p.is_absolute()).map(|p| {
                    p.join(if cfg!(target_os = "macos") {
                        "Library/Application Support"
                    } else {
                        ".config"
                    })
                })
            }
        })?;
    Some(root.join("agent-commander/config.lino"))
}

fn read_file(path: &Path, optional: bool) -> Result<Vec<Record>, String> {
    if path == Path::new("-") {
        return Err("configuration requires a file path, stdin is reserved for the agent".into());
    }
    let source = path.to_string_lossy();
    match fs::read_to_string(path) {
        Ok(text) => document::parse(&text, &source),
        Err(error) if optional && error.kind() == ErrorKind::NotFound => Ok(vec![]),
        Err(error) => Err(format!("{source}: {error}")),
    }
}

/// Parse, resolve and type-check one independent file without discovery or launch.
pub fn check_config(path: &Path) -> Result<(), String> {
    read_file(path, false).map(|_| ())
}

impl ConfigScope {
    fn documents(&self, cwd: &Path) -> Result<Vec<Vec<Record>>, String> {
        let mut docs = vec![];
        if !self.no_config {
            if let Some(path) = global_file() {
                docs.push(read_file(&path, true)?);
            }
            if self.trust_project_config {
                docs.push(read_file(&cwd.join(".agent-commander/config.lino"), true)?);
            }
            let overlay = lino_arguments::getenv("AGENT_COMMANDER_CONFIG", "");
            if !overlay.is_empty() {
                let path = PathBuf::from(overlay);
                docs.push(read_file(&path, false)?);
            }
        }
        for path in &self.files {
            docs.push(read_file(path, false)?);
        }
        Ok(docs)
    }

    fn layers(&self, tool: &str, cwd: &Path) -> Result<EffectiveConfig, String> {
        let mut result = EffectiveConfig {
            tool: canonical(tool).into(),
            cwd: cwd.to_string_lossy().into_owned(),
            settings: IndexMap::new(),
            overrides: self.tool_overrides.clone(),
        };
        let docs = self.documents(cwd)?;
        let inline = self
            .inline
            .iter()
            .enumerate()
            .map(|(i, text)| document::parse(text, &format!("inline:{}", i + 1)))
            .collect::<Result<Vec<_>, _>>()?;
        for doc in &docs {
            result.layer(doc, None);
        }
        if let Some(name) = &self.profile {
            let selected = docs
                .iter()
                .chain(&inline)
                .flatten()
                .filter(|r| r.profile.as_ref() == Some(name))
                .collect::<Vec<_>>();
            if selected.is_empty() {
                return Err("Unknown configuration profile".into());
            }
            result.layer(selected, Some(name));
        }
        for doc in &inline {
            result.layer(doc, None);
        }
        Ok(result)
    }

    /// Merge CLI-style explicit keys from a JSON object, preserving false, zero
    /// and list values. Null resets a setting. No files or processes are created.
    pub fn resolve(
        &self,
        tool: &str,
        cwd: &Path,
        explicit: &Value,
    ) -> Result<EffectiveConfig, String> {
        let mut effective = self.layers(tool, cwd)?;
        for (key, value) in explicit
            .as_object()
            .ok_or("explicit options must be a JSON object")?
        {
            let values = match value {
                Value::Array(items) if schema::LISTS.contains(&key.as_str()) => items
                    .iter()
                    .map(|v| {
                        v.as_str()
                            .map(str::to_owned)
                            .ok_or("expected list of strings")
                    })
                    .collect::<Result<Vec<_>, _>>()?,
                Value::Object(_) if matches!(key.as_str(), "json-schema" | "mcp-config") => {
                    vec![crate::notation::stringify_line(value)?]
                }
                Value::String(s) => vec![s.clone()],
                Value::Number(_) | Value::Bool(_) => vec![value.to_string()],
                Value::Null => vec![],
                _ => return Err(format!("api: {key}: invalid value")),
            };
            let refs = values.iter().map(String::as_str).collect::<Vec<_>>();
            let typed = schema::typed(key, &refs, Some(&effective.tool), values.is_empty())
                .map_err(|e| format!("api: {key}: {e}"))?;
            effective.set(key, typed, Source::new("api", 0));
        }
        effective.finish()
    }

    /// Resolve and construct an agent with its per-call start options.
    pub fn agent(
        &self,
        tool: &str,
        cwd: &Path,
        explicit: &Value,
    ) -> Result<(Agent, AgentStartOptions), String> {
        self.resolve(tool, cwd, explicit)?.agent()
    }
}

impl EffectiveConfig {
    fn layer<'a>(
        &mut self,
        doc: impl IntoIterator<Item = &'a Record> + Clone,
        profile: Option<&str>,
    ) {
        for specific in [false, true] {
            for r in doc.clone() {
                if r.profile.as_deref() != profile {
                    continue;
                }
                if r.tool.is_some() == specific && r.tool.as_ref().is_none_or(|t| t == &self.tool) {
                    self.set(&r.key, r.value.clone(), r.at.clone());
                }
            }
        }
    }

    fn set(&mut self, key: &str, value: Value, at: Source) {
        let (key, value) = if key == "permission-mode" {
            (
                "approve-each",
                if value.is_null() {
                    Value::Null
                } else {
                    Value::Bool(true)
                },
            )
        } else {
            (key, value)
        };
        if value.is_null() {
            self.settings.shift_remove(key);
        } else {
            if value == true {
                if let Some(other) = schema::other_result_format(key) {
                    self.settings
                        .insert(other.into(), (Value::Bool(false), at.clone()));
                }
            }
            self.settings.insert(key.into(), (value, at));
        }
    }

    fn get(&self, key: &str) -> &Value {
        self.settings.get(key).map_or(&Value::Null, |p| &p.0)
    }

    fn finish(mut self) -> Result<Self, String> {
        if !crate::is_tool_supported(&self.tool) && self.overrides.build_command.is_none() {
            return Err(
                "Unknown tool, select a registered adapter or supply tool_overrides.build_command"
                    .into(),
            );
        }
        // These tools distinguish planning from hard read-only protection.
        // Check independent assignments before deriving implied permissions.
        if matches!(self.tool.as_str(), "agy" | "agent") && self.get("plan-only") == true {
            if let Some((Value::Bool(true), source)) = self.settings.get("read-only") {
                return Err(format!(
                    "{source}: read-only cannot be weakened by plan-only"
                ));
            }
        }
        let http = self.settings.contains_key("endpoint");
        let protocol = match self.get("connector").as_str() {
            Some("app-server") => "json-rpc",
            Some("rpc") => "rpc",
            _ if http => "http",
            _ => "stdio",
        };
        for (key, value) in [
            ("json", json!(false)),
            ("read-only", json!(false)),
            ("plan-only", json!(false)),
            ("approve-each", json!(false)),
            ("isolation", json!("none")),
            ("connector", json!("cli")),
            ("transport", json!(if http { "http" } else { "stdio" })),
            ("protocol", json!(protocol)),
        ] {
            self.settings
                .entry(key.into())
                .or_insert_with(|| (value, Source::new("default", 0)));
        }
        for (key, required) in [
            ("plan-only", "read-only"),
            ("result-json", "json"),
            ("result-lino", "json"),
        ] {
            if self.get(key) == true && self.get(required) != true {
                self.settings
                    .insert(required.into(), self.settings[key].clone());
            }
        }
        self.options()?;
        Ok(self)
    }

    /// Return redacted JSON with a source and one-based line for each setting.
    pub fn inspect(&self) -> Value {
        let mut result = json!({"values":{},"sources":{}});
        for (key, (value, at)) in &self.settings {
            result["values"][key] = if schema::sensitive(key, value) {
                json!("[REDACTED]")
            } else {
                value.clone()
            };
            result["sources"][key] = json!(at);
        }
        result
    }

    /// Create an independent controller and the matching start options.
    pub fn agent(&self) -> Result<(Agent, AgentStartOptions), String> {
        let (options, start) = self.options()?;
        Ok((Agent::new(options)?, start))
    }
}
