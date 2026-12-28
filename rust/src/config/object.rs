//! Feed readable codec documents through the same schema as ordered relations.
use super::{canonical, schema, Record, Source};
use crate::notation;
use lino_arguments::to_kebab_case;
use serde_json::Value;
use std::collections::HashMap;

// The codec returns decoded values. Retain the indented property path so two
// tools with the same setting still report their own source lines.
fn property_lines(text: &str) -> HashMap<Vec<String>, usize> {
    let mut lines = HashMap::new();
    let mut parents = Vec::<(usize, String)>::new();
    for (index, line) in text.lines().enumerate() {
        let trimmed = line.trim_start();
        let Some((key, _)) = trimmed.split_once(char::is_whitespace) else {
            continue;
        };
        let indent = line.len() - trimmed.len();
        while parents.last().is_some_and(|(n, _)| *n >= indent) {
            parents.pop();
        }
        parents.push((indent, key.trim_matches('"').into()));
        lines.insert(
            parents.iter().map(|(_, name)| name.clone()).collect(),
            index + 1,
        );
    }
    lines
}

fn fields(keys: &[&str], value: &Value) -> Result<Vec<String>, String> {
    let mut parts = keys.iter().map(|key| (*key).to_owned()).collect::<Vec<_>>();
    if value.is_null() || value.as_array().is_some_and(Vec::is_empty) {
        parts.insert(0, "reset".into());
    } else if matches!(keys[0], "json-schema" | "mcp-config") && value.is_object() {
        parts.push(notation::stringify_line(value)?);
    } else {
        for item in value
            .as_array()
            .map_or_else(|| std::slice::from_ref(value), Vec::as_slice)
        {
            parts.push(match item {
                Value::String(s) => s.clone(),
                Value::Number(_) | Value::Bool(_) => item.to_string(),
                _ => return Err(format!("{} expects scalar values", keys[0])),
            });
        }
    }
    Ok(parts)
}

#[derive(Clone, Copy)]
enum Group {
    Root,
    Settings,
    Tool,
    Profile,
    Native,
    Env,
}

#[derive(Clone, Copy, Default)]
struct Scope<'a> {
    tool: Option<&'a str>,
    profile: Option<&'a str>,
}

struct Object<'a> {
    source: &'a str,
    lines: HashMap<Vec<String>, usize>,
    records: Vec<Record>,
}

impl Object<'_> {
    fn location(&self, path: &[String]) -> Source {
        Source::new(self.source, self.lines.get(path).copied().unwrap_or(1))
    }

    fn visit(
        &mut self,
        value: &Value,
        path: &[String],
        scope: Scope<'_>,
        group: Group,
    ) -> Result<(), String> {
        let fields_map = value
            .as_object()
            .ok_or_else(|| format!("{}: expected a settings object", self.location(path)))?;
        for (name, item) in fields_map {
            let mut next = path.to_vec();
            next.push(name.clone());
            let at = self.location(&next);
            let key = to_kebab_case(name);
            match (group, key.as_str()) {
                (Group::Profile | Group::Tool, _) if name.is_empty() => {
                    return Err(format!("{at}: empty scope name"))
                }
                (Group::Profile, _) => self.visit(
                    item,
                    &next,
                    Scope {
                        profile: Some(name),
                        ..scope
                    },
                    Group::Settings,
                )?,
                (Group::Tool, _) => self.visit(
                    item,
                    &next,
                    Scope {
                        tool: Some(canonical(name)),
                        ..scope
                    },
                    Group::Settings,
                )?,
                (Group::Root, "schema") => {
                    if item != 1 && item != "1" {
                        return Err(format!("{at}: expected schema 1"));
                    }
                }
                (Group::Root, "profile" | "profiles") => {
                    self.visit(item, &next, scope, Group::Profile)?;
                }
                (Group::Root | Group::Settings, "tool" | "tools") if scope.tool.is_none() => {
                    self.visit(item, &next, scope, Group::Tool)?;
                }
                (Group::Root, "defaults") => self.visit(item, &next, scope, Group::Settings)?,
                (Group::Root | Group::Settings, "native") => {
                    self.visit(item, &next, scope, Group::Native)?;
                }
                (Group::Native, _) if name == "env" => {
                    self.visit(item, &next, scope, Group::Env)?;
                }
                _ => {
                    let keys: &[&str] = match group {
                        Group::Native => &["native", name],
                        Group::Env => &["native", "env", name],
                        _ => &[&key],
                    };
                    let parts = fields(keys, item).map_err(|e| format!("{at}: {e}"))?;
                    let refs = parts.iter().map(String::as_str).collect::<Vec<_>>();
                    let (key, value) =
                        schema::setting(&refs, scope.tool).map_err(|e| format!("{at}: {e}"))?;
                    self.records.push(Record {
                        key,
                        value,
                        at,
                        tool: scope.tool.map(str::to_owned),
                        profile: scope.profile.map(str::to_owned),
                    });
                }
            }
        }
        Ok(())
    }
}

pub(super) fn parse(text: &str, source: &str) -> Result<Vec<Record>, String> {
    let value = notation::parse(text)
        .map_err(|_| format!("{source}:1: invalid configuration object or duplicate property"))?;
    let mut doc = Object {
        source,
        lines: property_lines(text),
        records: vec![],
    };
    doc.visit(&value, &[], Scope::default(), Group::Root)?;
    Ok(doc.records)
}
