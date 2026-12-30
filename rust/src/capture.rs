//! Byte-counted tails and an optional local, owner-only spool.
use serde::Serialize;
use std::{
    collections::VecDeque,
    fs::{File, OpenOptions},
    io::{self, Write},
    path::PathBuf,
};

const LIMIT: usize = 8 * 1024 * 1024;

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capture {
    pub bytes: usize,
    pub offset: usize,
    pub truncated: bool,
    pub dropped_records: usize,
    pub files: Vec<PathBuf>,
    pub errors: Vec<String>,
}

struct Rotation {
    root: PathBuf,
    file: Option<File>,
    position: usize,
    size: usize,
}
impl Rotation {
    fn write(&mut self, stats: &mut Capture, mut chunk: &[u8]) -> io::Result<()> {
        while !chunk.is_empty() {
            if self.file.is_none() || self.position == self.size {
                let offset = stats.bytes - chunk.len();
                if self.file.is_none() {
                    let mut builder = tempfile::Builder::new();
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        builder.permissions(std::fs::Permissions::from_mode(0o700));
                    }
                    self.root = builder.prefix("capture-").tempdir_in(&self.root)?.keep();
                }
                let path = self.root.join(offset.to_string());
                let mut open = OpenOptions::new();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    open.mode(0o600);
                }
                self.file = Some(open.write(true).create_new(true).open(&path)?);
                stats.files.push(path);
                self.position = 0;
                if stats.files.len() > 3 {
                    std::fs::remove_file(&stats.files[0])?;
                    stats.files.remove(0);
                }
            }
            let count = (self.size - self.position).min(chunk.len());
            if let Some(file) = &mut self.file {
                file.write_all(&chunk[..count])?;
            }
            self.position += count;
            chunk = &chunk[count..];
        }
        Ok(())
    }
}

pub struct Tail {
    data: VecDeque<u8>,
    limit: usize,
    pub stats: Capture,
    storage: Option<Rotation>,
    records: VecDeque<Vec<u8>>,
    pending: Vec<u8>,
    discard: bool,
    retained: usize,
}
impl Default for Tail {
    fn default() -> Self {
        Self::new(
            LIMIT,
            std::env::var_os("AGENT_COMMANDER_CAPTURE_DIR").map(PathBuf::from),
        )
    }
}
impl Tail {
    fn new(limit: usize, directory: Option<PathBuf>) -> Self {
        Self {
            limit,
            records: VecDeque::new(),
            pending: Vec::new(),
            discard: false,
            retained: 0,
            data: VecDeque::new(),
            stats: Capture::default(),
            storage: directory.map(|root| Rotation {
                root,
                file: None,
                position: 0,
                size: limit,
            }),
        }
    }
    pub fn extend_from_slice(&mut self, chunk: &[u8]) {
        self.track(chunk);
        self.stats.bytes += chunk.len();
        if let Some(storage) = &mut self.storage {
            if storage.write(&mut self.stats, chunk).is_err() {
                self.storage = None;
                self.stats.errors.push("storage".into());
            }
        }
        let incoming = &chunk[chunk.len().saturating_sub(self.limit)..];
        self.data
            .drain(..(self.data.len() + incoming.len()).saturating_sub(self.limit));
        self.data.extend(incoming);
        if self.stats.bytes > self.limit {
            self.stats.truncated = true;
            while self.data.front().is_some_and(|b| b & 0xc0 == 0x80) {
                self.data.pop_front();
            }
        }
        self.stats.offset = self.stats.bytes - self.data.len();
    }
    // A large diagnostic line must not evict a previous terminal JSONL event.
    fn track(&mut self, chunk: &[u8]) {
        for part in chunk.split_inclusive(|b| *b == b'\n') {
            let end = part.ends_with(b"\n");
            if !self.discard {
                if self.pending.len() + part.len() > self.limit.min(4 * 1024 * 1024) {
                    self.pending.clear();
                    self.stats.dropped_records += 1;
                    self.discard = true;
                } else {
                    self.pending.extend_from_slice(part);
                }
            }
            if end {
                self.discard = false;
                if matches!(
                    self.pending.iter().find(|b| !b.is_ascii_whitespace()),
                    Some(b'{' | b'[')
                ) && serde_json::from_slice::<serde::de::IgnoredAny>(&self.pending).is_ok()
                {
                    self.retained += self.pending.len();
                    self.records.push_back(std::mem::take(&mut self.pending));
                    while self.retained > self.limit || self.records.len() > 4096 {
                        if let Some(old) = self.records.pop_front() {
                            self.retained -= old.len();
                            self.stats.dropped_records += 1;
                        }
                    }
                }
                self.pending.clear();
            }
        }
    }
    pub fn evidence(&self) -> Option<String> {
        if !self.stats.truncated || self.records.is_empty() {
            return None;
        }
        let mut data = Vec::with_capacity(self.retained + self.pending.len());
        for record in &self.records {
            data.extend(record);
        }
        data.extend(&self.pending);
        Some(String::from_utf8_lossy(&data).into_owned())
    }
    pub fn text(&mut self) -> String {
        String::from_utf8_lossy(self.data.make_contiguous()).into_owned()
    }
}

pub(crate) fn mark_incomplete(
    meta: &mut crate::ResultMetadata,
    usage: &mut Option<serde_json::Value>,
) {
    meta.accounting["coverage"] = serde_json::json!("partial");
    meta.accounting["estimated"] = serde_json::Value::Null;
    meta.public_pricing_estimate = None;
    meta.pricing_info = None;
    if let Some(value) = usage.as_mut().filter(|v| v.is_object()) {
        value["costCoverage"] = serde_json::json!("partial");
        value["totalCost"] = serde_json::Value::Null;
        meta.stream_token_usage = Some(value.clone());
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keeps_terminal_across_giant_line() {
        let mut tail = Tail::new(128, None);
        tail.extend_from_slice(b"{\"type\":\"turn.failed\"}\n");
        for _ in 0..64 {
            tail.extend_from_slice(&[b'x'; 64]);
        }
        assert!(tail.evidence().unwrap().contains("turn.failed"));
        assert_eq!(tail.stats.dropped_records, 1);
    }
    #[test]
    fn utf8_tail_and_rotation() {
        let dir = tempfile::tempdir().unwrap();
        let mut tail = Tail::new(6, Some(dir.path().to_owned()));
        for byte in "012345678901234567a🍐🍐b".bytes() {
            tail.extend_from_slice(&[byte]);
        }
        assert_eq!(tail.text(), "🍐b");
        assert_eq!(tail.stats.bytes, 28);
        assert_eq!(tail.stats.offset, 23);
        assert_eq!(tail.stats.files.len(), 3);
        assert_eq!(
            std::fs::read(&tail.stats.files[2]).unwrap(),
            &"🍐b".as_bytes()[1..]
        );
    }
    #[test]
    fn storage_errors_do_not_stop_capture() {
        let mut tail = Tail::new(4, Some(PathBuf::from("/dev/null")));
        tail.extend_from_slice(b"abcde");
        assert_eq!(tail.stats.errors, ["storage"]);
        assert_eq!(tail.text(), "bcde");
    }
}
