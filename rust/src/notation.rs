//! Read and write commander documents and line-oriented records.
//!
//! The native tool protocols retain their original JSON framing. These helpers
//! operate at the public boundary and never read stdin or touch session files.

use lino_objects_codec::{decode_with_options, encode, encode_line, DecodeOptions, LinoValue};
use serde_json::{Map, Value};
use std::path::Path;

fn from_lino(value: LinoValue) -> Result<Value, String> {
    Ok(match value {
        LinoValue::Null => Value::Null,
        LinoValue::Bool(v) => Value::Bool(v),
        LinoValue::String(v) => Value::String(v),
        LinoValue::Int(v) => Value::from(v),
        LinoValue::Float(v) if v.is_finite() => Value::from(v),
        LinoValue::Float(_) => return Err("Expected a finite number".into()),
        LinoValue::Array(items) => {
            Value::Array(items.into_iter().map(from_lino).collect::<Result<_, _>>()?)
        }
        LinoValue::Object(fields) => Value::Object(
            fields
                .into_iter()
                .map(|(key, v)| Ok((key, from_lino(v)?)))
                .collect::<Result<Map<_, _>, String>>()?,
        ),
    })
}

fn to_lino(value: &Value) -> Result<LinoValue, String> {
    Ok(match value {
        Value::Null => LinoValue::Null,
        Value::Bool(v) => LinoValue::Bool(*v),
        Value::String(v) => LinoValue::String(v.clone()),
        Value::Number(n) if n.is_f64() => LinoValue::Float(n.as_f64().unwrap()),
        Value::Number(n) => LinoValue::Int(
            n.as_i64()
                .ok_or("Integer exceeds LiNo signed 64-bit range")?,
        ),
        Value::Array(items) => {
            LinoValue::Array(items.iter().map(to_lino).collect::<Result<_, _>>()?)
        }
        Value::Object(fields) => LinoValue::Object(
            fields
                .iter()
                .map(|(key, v)| Ok((key.clone(), to_lino(v)?)))
                .collect::<Result<_, String>>()?,
        ),
    })
}

/// Parse a LiNo object, list or scalar. JSON objects and arrays remain valid
/// inputs. Reject duplicate LiNo keys and bound nesting before recursive decoding.
pub fn parse(input: &str) -> Result<Value, String> {
    let input = input.trim();
    if input.is_empty() {
        return Err("Expected a nonempty LiNo document".into());
    }
    if input.starts_with(['{', '[']) {
        return serde_json::from_str(input).map_err(|e| e.to_string());
    }
    let options = DecodeOptions {
        readable_only: true,
        reject_duplicate_keys: true,
        max_depth: Some(64),
    };
    from_lino(decode_with_options(input, options).map_err(|e| e.to_string())?)
}

/// Serialize an indented Links Notation document.
pub fn stringify(value: &Value) -> Result<String, String> {
    Ok(encode(&to_lino(value)?))
}

/// Serialize one record for a stream, without a trailing line feed.
pub fn stringify_line(value: &Value) -> Result<String, String> {
    Ok(encode_line(&to_lino(value)?))
}

/// Read line-oriented LiNo or JSON records. Blank lines are skipped.
pub fn parse_lines(text: &str) -> Result<Vec<Value>, String> {
    text.lines()
        .enumerate()
        .filter(|(_, s)| !s.trim().is_empty())
        .map(|(n, s)| parse(s).map_err(|e| format!("line {}: {e}", n + 1)))
        .collect()
}

/// Dispatch a codec request from an embedded command worker.
#[doc(hidden)]
pub fn worker_request(request: &Value) -> Result<Value, String> {
    let data = &request["data"];
    match request["op"].as_str() {
        Some("parse") => parse(data.as_str().ok_or("Expected document text")?),
        Some("stringify") => stringify_line(data).map(Value::String),
        _ => Err("Unknown notation operation".into()),
    }
}

fn is_lino_path(value: &str) -> bool {
    Path::new(value)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("lino"))
}

fn read_setting(value: &str, cwd: &str) -> Result<Value, String> {
    let contents;
    let text = if value.trim_start().starts_with('(') {
        value
    } else {
        let path = Path::new(cwd).join(value);
        if !path.is_file() {
            return Err(format!("Expected a regular .lino file: {}", path.display()));
        }
        contents =
            std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        &contents
    };
    parse(text).map_err(|_| "Invalid Links Notation setting".into())
}

/// Resolve a LiNo server document relative to the tool's working directory.
/// Legacy paths and JSON literals pass through to the native CLI unchanged.
pub(crate) fn mcp_arg(value: &str, cwd: &str) -> Result<String, String> {
    if !value.trim_start().starts_with('(') && !is_lino_path(value) {
        return Ok(value.into());
    }
    let config = read_setting(value, cwd)?;
    if !config["mcpServers"].is_object() {
        return Err("--mcp-config requires an mcpServers object".into());
    }
    Ok(config.to_string())
}

/// Convert explicit LiNo documents before staging private native JSON files.
pub(crate) fn native_launch(
    original: &crate::LaunchOptions,
    cwd: &str,
) -> Result<crate::LaunchOptions, String> {
    let mut launch = original.clone();
    if let Some(config) = &original.mcp_config {
        launch.mcp_config = Some(mcp_arg(config, cwd)?);
    }
    if let Some(path) = original
        .json_schema_file
        .as_deref()
        .filter(|p| is_lino_path(p))
    {
        let schema = read_setting(path, cwd)?;
        if !schema.is_object() {
            return Err("--schema requires a LiNo object".into());
        }
        launch.json_schema = Some(schema.to_string());
        launch.json_schema_file = None;
    }
    Ok(launch)
}
