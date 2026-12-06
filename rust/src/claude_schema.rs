use crate::tools::launch_options::json_schema_arg;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

// Linux with 4 KiB pages reserves one byte of MAX_ARG_STRLEN for the NUL.
const MAX_SCHEMA_BYTES: u64 = 128 * 1024 - 1;

fn check_size(bytes: u64) -> Result<(), String> {
    if bytes > MAX_SCHEMA_BYTES {
        return Err(format!(
            "json_schema_too_large: Claude --json-schema is {bytes} bytes and must be at most {MAX_SCHEMA_BYTES} UTF-8 bytes. Reduce repeated schema definitions with $defs/$ref or use a tool that accepts a schema file directly."
        ));
    }
    Ok(())
}

pub fn checked_arg(schema: &str) -> Result<String, String> {
    let compact = json_schema_arg(schema);
    check_size(compact.len() as u64)?;
    Ok(compact)
}

pub fn check_file(path: &Path) -> Result<(), String> {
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
    check_size(
        arg_size().map_err(|error| {
            format!("Cannot read Claude schema file {}: {error}", path.display())
        })?,
    )
}
