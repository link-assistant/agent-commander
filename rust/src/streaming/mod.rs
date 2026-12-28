//! Commander LiNo streams and native JSON record utilities.

pub mod input_stream;
pub mod json_records;
pub mod ndjson;
pub mod output_stream;

pub use input_stream::JsonInputStream;
pub use json_records::{parse_json_records, JsonRecordEvent, JsonRecordScanner};
pub use ndjson::{parse_ndjson, parse_ndjson_line, stringify_ndjson, stringify_ndjson_line};
pub use output_stream::{JsonOutputStream, ParseError};

/// Read LiNo or JSON Lines. Use JsonOutputStream::new for native JSON scans.
pub fn create_output_stream() -> JsonOutputStream {
    let mut stream = JsonOutputStream::new();
    stream.lino = true;
    stream
}

/// Write LiNo lines. Use JsonInputStream::new for native JSON.
pub fn create_input_stream(compact: bool) -> JsonInputStream {
    let mut stream = JsonInputStream::new(compact);
    stream.lino = true;
    stream
}

// Tests are in rust/tests/streaming_tests.rs
