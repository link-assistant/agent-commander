use crate::pdf_text::read_pdf_text;
use crate::{create_prompt_temp_dir, Agent, AgentCommandOptions};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::fs;
use tokio::io::AsyncWriteExt;

struct InputFile {
    source: PathBuf,
    name: String,
    text_name: Option<String>,
}

fn unique_name(names: &mut HashSet<String>, base: &str) -> String {
    let mut name = base.to_owned();
    let mut suffix = 2;
    while !names.insert(name.to_lowercase()) {
        name = format!("{suffix}-{base}");
        suffix += 1;
    }
    name
}

async fn file_plan(working_directory: &Path, paths: &[String]) -> Result<Vec<InputFile>, String> {
    let mut names = HashSet::new();
    let mut files = Vec::with_capacity(paths.len());
    for path in paths {
        if path.trim().is_empty() {
            return Err("input_files (--input-file) requires non-empty paths".into());
        }
        let source = working_directory.join(path);
        let metadata = fs::metadata(&source)
            .await
            .map_err(|error| format!("Cannot read input file {path}: {error}"))?;
        if !metadata.is_file() {
            return Err(format!("input_files expects regular files: {path}"));
        }
        let base = source.file_name().unwrap_or_default().to_string_lossy();
        let name = unique_name(&mut names, &base);
        files.push(InputFile {
            source,
            name,
            text_name: None,
        });
    }
    for file in &mut files {
        if Path::new(&file.name)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
        {
            file.text_name = Some(unique_name(&mut names, &format!("{}.txt", file.name)));
        }
    }
    Ok(files)
}

#[cfg(unix)]
async fn set_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).await
}

#[cfg(not(unix))]
async fn set_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    let mut permissions = fs::metadata(path).await?.permissions();
    permissions.set_readonly(mode & 0o200 == 0);
    fs::set_permissions(path, permissions).await
}

pub async fn remove(parent: &Path) -> std::io::Result<()> {
    let directory = parent.join("inputs");
    match set_mode(&directory, 0o700).await {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        result => result?,
    }
    #[cfg(not(unix))]
    if let Ok(mut entries) = fs::read_dir(&directory).await {
        while let Some(entry) = entries.next_entry().await? {
            set_mode(&entry.path(), 0o600).await?;
        }
    }
    fs::remove_dir_all(parent).await
}

async fn copy_files(directory: &Path, files: &mut [InputFile]) -> std::io::Result<()> {
    fs::create_dir(directory).await?;
    for file in files {
        let path = directory.join(&file.name);
        fs::copy(&file.source, &path).await?;
        set_mode(&path, 0o400).await?;
        if let Some(name) = &file.text_name {
            if let Some(text) = read_pdf_text(&path).await {
                let destination = directory.join(name);
                fs::write(&destination, text).await?;
                set_mode(&destination, 0o400).await?;
            } else {
                file.text_name = None;
            }
        }
    }
    set_mode(directory, 0o500).await
}

pub async fn append_input_notice(
    source: &Path,
    destination: &Path,
    notice: &str,
) -> Result<(), String> {
    async {
        let mut source = fs::File::open(source).await?;
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut output = options.open(destination).await?;
        tokio::io::copy(&mut source, &mut output).await?;
        output
            .write_all(format!("\n\n{notice}\n").as_bytes())
            .await?;
        output.flush().await
    }
    .await
    .map_err(|error: std::io::Error| error.to_string())
}

fn is_image(path: &Path) -> bool {
    let extension = path.extension().unwrap_or_default().to_string_lossy();
    matches!(
        extension.to_ascii_lowercase().as_str(),
        "gif" | "jpeg" | "jpg" | "png" | "webp"
    )
}

pub fn prompt_with_inputs(prompt: Option<&str>, notice: &str) -> Option<String> {
    match (prompt, notice) {
        (prompt, "") => prompt.map(str::to_owned),
        (None | Some(""), _) => Some(notice.to_owned()),
        (Some(prompt), _) => Some(format!("{prompt}\n\n{notice}")),
    }
}

impl Agent {
    pub(crate) async fn stage_input_files(
        &mut self,
        options: &mut AgentCommandOptions,
        dry_run: bool,
    ) -> Result<String, String> {
        let paths = std::mem::take(&mut options.launch.input_files);
        if paths.is_empty() {
            return Ok(String::new());
        }
        if (options.read_only || options.plan_only) && options.isolation != "docker" {
            return Err(
                "input_files with read_only requires Docker isolation to restrict filesystem access"
                    .into(),
            );
        }
        let working_directory =
            std::path::absolute(&options.working_directory).map_err(|error| error.to_string())?;
        let mut files = file_plan(&working_directory, &paths).await?;
        let parent = if dry_run {
            working_directory.join(".agent-commander-preview")
        } else {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|error| error.to_string())?
                .as_nanos();
            let parent = create_prompt_temp_dir(&working_directory, nanos).await?;
            self.input_parent = Some(parent.clone());
            parent
        };
        let directory = parent.join("inputs");
        if !dry_run {
            copy_files(&directory, &mut files)
                .await
                .map_err(|error| error.to_string())?;
        }

        let mut notice = String::from("Read-only input files for this run:");
        for file in files {
            let path = directory.join(file.name);
            let display = path.to_string_lossy().into_owned();
            notice.push_str("\n- ");
            notice.push_str(&serde_json::Value::String(display.clone()).to_string());
            if let Some(name) = file.text_name {
                let text = directory.join(name).to_string_lossy().into_owned();
                notice.push_str(&format!(" (PDF text: {})", serde_json::Value::String(text)));
            }
            if options.tool == "opencode" || (options.tool == "codex" && is_image(&path)) {
                options.launch.attachments.push(display);
            }
        }
        let directory = directory.to_string_lossy().into_owned();
        if options.tool == "claude" {
            options
                .launch
                .additional_directories
                .push(directory.clone());
        }
        options.launch.input_directory = Some(directory);
        Ok(notice)
    }
}
