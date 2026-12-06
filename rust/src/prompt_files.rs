//! Private, collision-resistant files used by one run.

use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::AsyncWriteExt;

static PROMPT_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// Names tried before a prompt directory is given up
const PROMPT_DIR_ATTEMPTS: usize = 16;

/// Create a new directory for a prompt file under `parent`.
///
/// The name holds the pid, the clock and a per-process sequence, because
/// controllers started in parallel can read the same clock tick (macOS clocks
/// are coarse). A name that already exists, such as a leftover from a reused
/// pid, is skipped.
pub async fn create_prompt_temp_dir(parent: &Path, nanos: u128) -> Result<PathBuf, String> {
    for _ in 0..PROMPT_DIR_ATTEMPTS {
        let sequence = PROMPT_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = parent.join(format!(
            "agent-commander-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        #[cfg(unix)]
        let result = tokio::fs::DirBuilder::new().mode(0o700).create(&dir).await;
        #[cfg(not(unix))]
        let result = tokio::fs::create_dir(&dir).await;
        match result {
            Ok(()) => return Ok(dir),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Err(format!(
        "could not create a prompt directory in {}",
        parent.display()
    ))
}

/// Write a new, owner-only prompt file and return once all of it is on disk.
pub async fn write_prompt_file(path: &Path, content: &str) -> Result<(), String> {
    let mut open_options = tokio::fs::OpenOptions::new();
    open_options.write(true).create_new(true);
    #[cfg(unix)]
    {
        open_options.mode(0o600);
    }
    let mut file = open_options.open(path).await.map_err(|e| e.to_string())?;
    file.write_all(content.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    // tokio writes at most 2 MiB per background operation and `write_all`
    // returns once the last one is queued; `flush` waits for it to finish.
    file.flush().await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod prompt_dir_tests {
    use super::{create_prompt_temp_dir, write_prompt_file, PROMPT_DIR_SEQUENCE};
    use std::sync::atomic::Ordering;

    #[tokio::test]
    async fn prompt_dirs_are_unique_within_one_clock_tick() {
        let parent = tempfile::tempdir().expect("parent directory");
        let first = create_prompt_temp_dir(parent.path(), 7).await.unwrap();
        let second = create_prompt_temp_dir(parent.path(), 7).await.unwrap();
        assert_ne!(first, second);
        assert!(first.is_dir() && second.is_dir());
    }

    #[tokio::test]
    async fn existing_prompt_dir_names_are_skipped() {
        let parent = tempfile::tempdir().expect("parent directory");
        let next = PROMPT_DIR_SEQUENCE.load(Ordering::Relaxed);
        for sequence in next..next + 3 {
            std::fs::create_dir(parent.path().join(format!(
                "agent-commander-{}-9-{sequence}",
                std::process::id()
            )))
            .unwrap();
        }
        let dir = create_prompt_temp_dir(parent.path(), 9).await.unwrap();
        assert!(dir.is_dir());
        assert_eq!(std::fs::read_dir(parent.path()).unwrap().count(), 4);
    }

    /// A tokio `File` writes at most 2 MiB per background operation, so a
    /// larger prompt must be complete before the agent is spawned to read it.
    #[tokio::test]
    async fn large_prompt_files_are_complete_when_written() {
        let parent = tempfile::tempdir().expect("parent directory");
        let content = "x".repeat(3 * 1024 * 1024 + 37);
        for attempt in 0..20 {
            let path = parent.path().join(format!("prompt-{attempt}.txt"));
            write_prompt_file(&path, &content).await.unwrap();
            assert_eq!(
                std::fs::metadata(&path).unwrap().len(),
                content.len() as u64,
                "attempt {attempt}"
            );
        }
    }
}
