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
    pub fn text(&mut self) -> String {
        String::from_utf8_lossy(self.data.make_contiguous()).into_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
