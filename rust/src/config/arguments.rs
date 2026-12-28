//! Expand a leading LiNo argument document before the command-specific parser.
use crate::notation;
use lino_arguments::to_kebab_case;
use serde_json::Value;

fn argument(result: &mut Vec<String>, name: &str, item: &Value) -> Result<(), String> {
    let raw = match item {
        Value::Bool(value) => {
            result.push(if *value {
                format!("--{name}")
            } else {
                format!("--no-{name}")
            });
            return Ok(());
        }
        Value::Null => return Ok(()),
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        _ => notation::stringify_line(item)?,
    };
    if raw.starts_with("--") || raw.is_empty() {
        result.push(format!("--{name}={raw}"));
    } else {
        result.extend([format!("--{name}"), raw]);
    }
    Ok(())
}

/// Accept an object with CLI keys or a list of raw strings. Only a leading
/// document is expanded so prompt text and native arguments stay opaque.
pub fn normalize_arguments(args: &[String]) -> Result<Vec<String>, String> {
    let Some(first) = args.first() else {
        return Ok(vec![]);
    };
    let (text, skip) = if first == "--args-lino" {
        (
            args.get(1)
                .ok_or("--args-lino requires a document")?
                .as_str(),
            2,
        )
    } else if let Some(text) = first.strip_prefix("--args-lino=") {
        (text, 1)
    } else if first.trim_start().starts_with('(') {
        (first.as_str(), 1)
    } else {
        return Ok(args.to_vec());
    };
    let mut result = vec![];
    match notation::parse(text).map_err(|_| "Invalid --args-lino document")? {
        Value::Array(items) => {
            for item in items {
                let Value::String(s) = item else {
                    return Err("--args-lino requires argument strings".into());
                };
                result.push(s);
            }
        }
        Value::Object(fields) => {
            for (key, value) in fields {
                let name = to_kebab_case(&key);
                if !name.starts_with(|c: char| c.is_ascii_lowercase())
                    || !name
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
                {
                    return Err("Invalid --args-lino key".into());
                }
                if let Value::Array(items) = &value {
                    if name != "sessions" {
                        for item in items {
                            argument(&mut result, &name, item)?;
                        }
                        continue;
                    }
                }
                argument(&mut result, &name, &value)?;
            }
        }
        _ => return Err("--args-lino requires an object or a list of argument strings".into()),
    }
    result.extend_from_slice(&args[skip..]);
    Ok(result)
}
