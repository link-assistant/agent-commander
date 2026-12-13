use crate::tools::launch_options::json_schema_arg;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

// Linux with 4 KiB pages reserves one byte of MAX_ARG_STRLEN for the NUL.
const MAX_SCHEMA_BYTES: u64 = 128 * 1024 - 1;

fn check_size(bytes: u64, original_bytes: u64) -> Result<(), String> {
    if bytes > MAX_SCHEMA_BYTES {
        return Err(format!(
            "json_schema_too_large: Claude --json-schema is {original_bytes} bytes before compaction and {bytes} bytes after compaction and must be at most {MAX_SCHEMA_BYTES} UTF-8 bytes. Reduce repeated schema definitions with $defs/$ref or use a tool that accepts a schema file directly."
        ));
    }
    Ok(())
}

pub fn checked_arg(schema: &str) -> Result<String, String> {
    let compact = json_schema_arg(schema);
    let original_bytes = compact.len() as u64;
    if original_bytes <= MAX_SCHEMA_BYTES {
        return Ok(compact);
    }
    compact_schema_text(&compact, original_bytes)
}

fn compact_schema_text(text: &str, original_bytes: u64) -> Result<String, String> {
    let Ok(mut value) = serde_json::from_str(text) else {
        return check_size(original_bytes, original_bytes).map(|()| text.to_owned());
    };
    crate::compact_json_schema::compact(&mut value);
    let compact = value.to_string();
    check_size(compact.len() as u64, original_bytes)?;
    Ok(compact)
}

fn file_size(path: &Path) -> Result<u64, String> {
    let arg_size = || -> std::io::Result<u64> {
        let metadata = path.metadata()?;
        if !metadata.is_file() {
            return Err(std::io::Error::other("expected a regular file"));
        }
        let mut size = metadata.len();
        if size > MAX_SCHEMA_BYTES {
            // Bash command substitution strips trailing line feeds.
            let mut file = std::fs::File::open(path)?;
            let mut buffer = [0; 4096];
            while size > MAX_SCHEMA_BYTES {
                let count = usize::try_from(size.min(buffer.len() as u64)).unwrap();
                let offset = size - count as u64;
                file.seek(SeekFrom::Start(offset))?;
                file.read_exact(&mut buffer[..count])?;
                if let Some(last) = buffer[..count].iter().rposition(|byte| *byte != b'\n') {
                    return Ok(offset + last as u64 + 1);
                }
                size = offset;
            }
        }
        Ok(size)
    };
    arg_size()
        .map_err(|error| format!("Cannot read Claude schema file {}: {error}", path.display()))
}

pub fn check_file(path: &Path) -> Result<(), String> {
    let bytes = file_size(path)?;
    check_size(bytes, bytes)
}

// Only real runs can stage a private replacement of a caller-owned file.
pub fn compact_file(path: &Path) -> Result<Option<String>, String> {
    let bytes = file_size(path)?;
    if bytes <= MAX_SCHEMA_BYTES {
        return Ok(None);
    }
    let Ok(text) = std::fs::read_to_string(path) else {
        check_size(bytes, bytes)?;
        return Ok(None);
    };
    compact_schema_text(&text, bytes).map(Some)
}
