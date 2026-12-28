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

use crate::{
    build_prompt_file_content, input_files, json_schema_arg, should_create_prompt_file, Agent,
    AgentCommandOptions,
};
use std::time::{SystemTime, UNIX_EPOCH};

impl Agent {
    pub(crate) async fn ensure_prompt_temp_dir(&mut self) -> Result<PathBuf, String> {
        if let Some(dir) = &self.prompt_temp_dir {
            return Ok(dir.clone());
        }
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_nanos();
        let dir = create_prompt_temp_dir(&std::env::temp_dir(), nanos).await?;
        self.prompt_temp_dir = Some(dir.clone());
        Ok(dir)
    }

    /// Write system prompts and the JSON Schema to owner-only files so they
    /// stay out of `ps` / `/proc/<pid>/cmdline` and argv limits (issue #60).
    pub(crate) async fn move_inline_values_to_files(
        &mut self,
        options: &mut AgentCommandOptions,
        checked_claude_schema: Option<String>,
    ) -> Result<(), String> {
        let claude = options.tool == "claude";
        let schema_tool = matches!(options.tool.as_str(), "claude" | "codex" | "qwen");
        let mut files: Vec<(&str, String)> = Vec::new();
        if claude {
            if let Some(text) = options.system_prompt.clone().filter(|t| !t.is_empty()) {
                files.push(("system-prompt.txt", text));
            }
            if let Some(text) = options
                .append_system_prompt
                .clone()
                .filter(|t| !t.is_empty())
            {
                files.push(("append-system-prompt.txt", text));
            }
        }
        // A LiNo document may contain credentials. Give native path-capable
        // tools the converted file in the same private directory as the prompt.
        if matches!(options.tool.as_str(), "claude" | "qwen")
            && options.launch.mcp_config != self.options.launch.mcp_config
        {
            if let Some(document) = options.launch.mcp_config.take() {
                files.push(("mcp.json", document));
            }
        }
        if let Some(schema) = checked_claude_schema {
            files.push(("schema.json", schema));
        } else if schema_tool && options.launch.json_schema_file.is_none() {
            if let Some(schema) = options.launch.json_schema.take() {
                files.push(("schema.json", json_schema_arg(&schema)));
            }
        }
        if files.is_empty() {
            return Ok(());
        }
        let dir = self.ensure_prompt_temp_dir().await?;
        for (name, content) in files {
            let path = dir.join(name);
            write_prompt_file(&path, &content).await?;
            let path = path.to_string_lossy().into_owned();
            match name {
                "system-prompt.txt" => options.launch.system_prompt_file = Some(path),
                "append-system-prompt.txt" => {
                    options.launch.append_system_prompt_file = Some(path);
                }
                "mcp.json" => {
                    if options.isolation == "docker" {
                        options
                            .docker
                            .args
                            .extend(["-v".into(), format!("{path}:{path}:ro")]);
                    }
                    options.launch.mcp_config = Some(path);
                }
                _ => options.launch.json_schema_file = Some(path),
            }
        }
        Ok(())
    }

    pub(crate) async fn prepare_prompt_file(
        &mut self,
        dry_run: bool,
        prompt: Option<&str>,
        input_notice: &str,
    ) -> Result<Option<String>, String> {
        if !should_create_prompt_file(&self.options, dry_run)
            && (dry_run || input_notice.is_empty())
        {
            return Ok(self.options.prompt_file.clone());
        }

        let temp_dir = self.ensure_prompt_temp_dir().await?;
        let prompt_file = temp_dir.join("prompt.txt");
        if let Some(source) = &self.options.prompt_file {
            let source = Path::new(&self.options.working_directory).join(source);
            input_files::append_input_notice(&source, &prompt_file, input_notice).await?;
        } else {
            let content = build_prompt_file_content(
                &self.options.tool,
                prompt,
                self.options.system_prompt.as_deref(),
            );
            write_prompt_file(&prompt_file, &content).await?;
        }

        Ok(Some(prompt_file.to_string_lossy().into_owned()))
    }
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
