//! Execute commands while continuously draining both process pipes.
use crate::capture::{Capture, Tail};
use crate::monitor_record::Record;
use crate::run_deadline::{IsolationTarget, TimedChild};
use crate::stdio_connector::Protocol;
use std::sync::atomic::{AtomicBool, Ordering};
use std::{
    io,
    process::{ExitStatus, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    task::JoinHandle,
    time::Instant,
};

/// Time a process group may keep running after `terminate` before `SIGKILL`.
pub const DEFAULT_KILL_AFTER: Duration = Duration::from_secs(5);
/// Time the pipes may stay open after the wrapper shell exited.
///
/// A grandchild that inherited stdout (`(sleep 600 &)`) otherwise holds
/// `wait_for_exit` open forever (hive-mind#3015).
pub const DEFAULT_PIPE_DRAIN: Duration = Duration::from_secs(5);

/// Command execution result.
#[derive(Debug, Clone, Default)]
pub struct ExecutionResult {
    pub exit_code: i32,
    /// Signal that ended the process (`SIGKILL`), also inferred from 128 + N
    pub signal: Option<String>,
    pub capture: [Capture; 2],
    pub stdout: String,
    pub stderr: String,
    pub command: String,
}

const SIGNALS: &[(i32, &str)] = &[
    (1, "SIGHUP"),
    (2, "SIGINT"),
    (3, "SIGQUIT"),
    (4, "SIGILL"),
    (5, "SIGTRAP"),
    (6, "SIGABRT"),
    (8, "SIGFPE"),
    (9, "SIGKILL"),
    (11, "SIGSEGV"),
    (13, "SIGPIPE"),
    (14, "SIGALRM"),
    (15, "SIGTERM"),
    #[cfg(target_os = "linux")]
    (7, "SIGBUS"),
    #[cfg(target_os = "linux")]
    (10, "SIGUSR1"),
    #[cfg(target_os = "linux")]
    (12, "SIGUSR2"),
];

/// Name of a signal number (`9` is `SIGKILL`).
pub fn signal_name(number: i32) -> Option<&'static str> {
    SIGNALS
        .iter()
        .find(|(value, _)| *value == number)
        .map(|(_, name)| *name)
}

/// Signal named by a shell exit code of 128 + N (`137` is `SIGKILL`).
pub fn signal_from_exit_code(exit_code: i32) -> Option<&'static str> {
    if exit_code > 128 {
        signal_name(exit_code - 128)
    } else {
        None
    }
}

/// Exit code and signal of a status; a signal becomes 128 + N.
pub fn normalize_exit(status: ExitStatus) -> (i32, Option<&'static str>) {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(number) = status.signal() {
            return (128 + number, signal_name(number));
        }
    }
    let code = status.code().unwrap_or(1);
    (code, signal_from_exit_code(code))
}

type Buffer = Arc<Mutex<Tail>>;
type Reader = JoinHandle<io::Result<()>>;

/// Join pipe readers until `deadline`; returns whether all finished. A
/// finished reader is taken out, so it is never polled again.
async fn join_readers(
    readers: &mut [Option<Reader>],
    deadline: Option<Instant>,
) -> io::Result<bool> {
    for slot in readers.iter_mut() {
        let Some(reader) = slot.as_mut() else {
            continue;
        };
        let joined = match deadline {
            None => reader.await,
            Some(deadline) => match tokio::time::timeout_at(deadline, reader).await {
                Ok(joined) => joined,
                Err(_) => return Ok(false),
            },
        };
        *slot = None;
        joined.map_err(io::Error::other)??;
    }
    Ok(true)
}

fn read_buffer(buffer: &Buffer) -> String {
    buffer.lock().unwrap_or_else(|e| e.into_inner()).text()
}

async fn drain<R: AsyncRead + Unpin>(
    mut pipe: R,
    buffer: Buffer,
    mut attached: bool,
    stderr: bool,
    mut record: Option<Record>,
) -> io::Result<()> {
    let mut chunk = [0; 8192];
    loop {
        let Ok(count) = pipe.read(&mut chunk).await else {
            buffer
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .stats
                .errors
                .push("read".into());
            break;
        };
        if count == 0 {
            break;
        }
        if let Some(record) = &mut record {
            record.write(&chunk[..count]);
        }
        buffer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .extend_from_slice(&chunk[..count]);
        if attached {
            let result = if stderr {
                tokio::io::stderr().write_all(&chunk[..count]).await
            } else {
                tokio::io::stdout().write_all(&chunk[..count]).await
            };
            if result.is_err() {
                attached = false;
                buffer
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .stats
                    .errors
                    .push("display".into());
            }
        }
    }
    Ok(())
}

/// Run `kill -<signal> -- -<pgid>`; `0` checks whether the group exists.
#[cfg(unix)]
pub(crate) async fn kill_group(pgid: u32, signal: &str) -> io::Result<std::process::Output> {
    // bash's kill builtin is available wherever our executor is supported.
    let signal = signal.trim_start_matches("SIG");
    Command::new("bash")
        .arg("-c")
        .arg(format!("kill -{signal} -- -{pgid}"))
        .stdin(Stdio::null())
        .output()
        .await
}

/// Whether any process in the group led by `pgid` is alive.
///
/// The wrapper shell can exit while the agent it started still runs in the
/// same group (hive-mind#3015). A group the caller may not signal is alive.
pub async fn is_process_group_alive(pgid: u32) -> bool {
    #[cfg(unix)]
    {
        match kill_group(pgid, "0").await {
            Ok(output) if output.status.success() => true,
            Ok(output) => String::from_utf8_lossy(&output.stderr)
                .to_lowercase()
                .contains("not permitted"),
            Err(_) => false,
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pgid;
        false
    }
}

/// Execute a command, or return the command without spawning in dry-run mode.
pub async fn execute_command(
    command: &str,
    dry_run: bool,
    attached: bool,
) -> io::Result<ExecutionResult> {
    if dry_run {
        println!("Dry run - command that would be executed:\n{}", command);
        return Ok(ExecutionResult {
            command: command.into(),
            ..Default::default()
        });
    }
    let mut handle = start_command(command, attached).await?;
    let exit_code = handle.wait_for_exit().await?;
    let (stdout, stderr, _) = handle.get_output();
    Ok(ExecutionResult {
        exit_code,
        signal: handle.signal().map(String::from),
        capture: handle.capture(),
        stdout: stdout.into(),
        stderr: stderr.into(),
        command: command.into(),
    })
}

/// Non-blocking process handle. Pipe readers run immediately after spawning.
pub struct ProcessHandle {
    pub command: String,
    child: RunningChild,
    pid: Option<u32>,
    readers: Option<(Reader, Reader)>,
    stdout_buffer: Buffer,
    stderr_buffer: Buffer,
    pipe_drain: Option<Duration>,
    stdout: String,
    stderr: String,
    exit_code: Option<i32>,
    pub(crate) child_exit_code: Option<i32>,
    signal: Option<&'static str>,
    stdin: Option<ChildStdin>,
    protocol_success: Option<Arc<AtomicBool>>,
    launch: Option<serde_json::Value>,
}
enum RunningChild {
    Direct(Child),
    Timed(TimedChild),
}

impl ProcessHandle {
    pub(crate) fn with_deadline(
        mut self,
        timeout: Duration,
        grace: Duration,
        target: Option<IsolationTarget>,
        env: Vec<(String, String)>,
    ) -> Self {
        if let RunningChild::Direct(child) = self.child {
            let readers = self
                .readers
                .as_ref()
                .map(|(stdout, stderr)| [stdout.abort_handle(), stderr.abort_handle()]);
            self.child =
                RunningChild::Timed(TimedChild::new(child, timeout, grace, target, env, readers));
        }
        self
    }

    pub(crate) fn set_deadline_grace(&self, grace: Duration) {
        if let RunningChild::Timed(child) = &self.child {
            *child
                .grace
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = grace;
        }
    }

    pub(crate) const fn has_deadline(&self) -> bool {
        matches!(self.child, RunningChild::Timed(_))
    }

    pub(crate) fn timed_out(&self) -> bool {
        matches!(&self.child, RunningChild::Timed(child) if child.expired())
    }

    /// Bound the wait for open pipes after the wrapper exits; `None` waits
    /// until every holder closes them.
    #[must_use]
    pub const fn with_pipe_drain(mut self, pipe_drain: Option<Duration>) -> Self {
        self.pipe_drain = pipe_drain;
        self
    }

    /// Process id of the wrapper shell, which also leads the process group.
    pub const fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// Wait for process completion and all output, preserving exact bytes as UTF-8.
    ///
    /// Ends a piped stdin first: nothing can write while this borrows the
    /// handle, and a tool reading stdin would otherwise never exit.
    pub async fn wait_for_exit(&mut self) -> io::Result<i32> {
        if let Some(code) = self.exit_code {
            return Ok(code);
        }
        self.end_stdin();
        let status = match &mut self.child {
            RunningChild::Direct(child) => child.wait().await?,
            RunningChild::Timed(child) => (&mut child.task).await.map_err(io::Error::other)??,
        };
        if let Some(mut launch) = self.launch.take() {
            let (exit, signal) = normalize_exit(status);
            launch["exitCode"] = serde_json::json!(exit);
            launch["signal"] = serde_json::json!(signal);
            crate::monitor_record::journal(launch, "exit");
        }
        if let Some((stdout, stderr)) = self.readers.take() {
            let mut readers = [Some(stdout), Some(stderr)];
            let deadline = self.pipe_drain.map(|limit| Instant::now() + limit);
            if !join_readers(&mut readers, deadline).await? {
                // A grandchild still holds the pipes: stop the group, then
                // keep what was read.
                #[cfg(unix)]
                if let Some(pid) = self.pid {
                    if is_process_group_alive(pid).await {
                        let _ = kill_group(pid, "KILL").await;
                    }
                }
                let grace = Some(Instant::now() + Duration::from_millis(500));
                if !join_readers(&mut readers, grace).await? {
                    for reader in readers.iter().flatten() {
                        reader.abort();
                    }
                }
            }
        }
        // Redirected descendants may outlive both pipe readers.
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            if is_process_group_alive(pid).await {
                let _ = kill_group(pid, "TERM").await;
                tokio::time::sleep(Duration::from_millis(250)).await;
                let _ = kill_group(pid, "KILL").await;
            }
        }
        self.stdout = read_buffer(&self.stdout_buffer);
        self.stderr = read_buffer(&self.stderr_buffer);
        let (mut code, signal) = normalize_exit(status);
        self.child_exit_code = Some(code);
        // A clean child exit alone is insufficient for a protocol turn.
        if code == 0
            && self
                .protocol_success
                .as_ref()
                .is_some_and(|flag| !flag.load(Ordering::Relaxed))
        {
            code = 1;
        }
        self.exit_code = Some(code);
        self.signal = signal;
        Ok(code)
    }

    /// Terminate the command and its Unix process group with `SIGTERM`,
    /// escalating to `SIGKILL` after [`DEFAULT_KILL_AFTER`].
    pub async fn terminate(&mut self) -> io::Result<()> {
        self.terminate_with("SIGTERM", Some(DEFAULT_KILL_AFTER))
            .await
            .map(|_| ())
    }

    /// Send `signal` to the process group while any member is alive, even
    /// after the wrapper shell exited. Unless the signal is `SIGKILL`,
    /// `kill_after` sends `SIGKILL` to a group that is still alive then.
    ///
    /// Returns whether a signal was sent.
    pub async fn terminate_with(
        &mut self,
        signal: &str,
        kill_after: Option<Duration>,
    ) -> io::Result<bool> {
        #[cfg(unix)]
        {
            let Some(pid) = self.pid else {
                return Ok(false);
            };
            if !is_process_group_alive(pid).await {
                return Ok(false);
            }
            let output = kill_group(pid, signal).await?;
            if std::env::var_os("AGENT_COMMANDER_DEBUG").is_some() {
                eprintln!(
                    "Cancel process group {pid}: {} {}",
                    output.status,
                    String::from_utf8_lossy(&output.stderr)
                );
            }
            if !output.status.success() && is_process_group_alive(pid).await {
                return Err(io::Error::other(
                    String::from_utf8_lossy(&output.stderr).into_owned(),
                ));
            }
            let is_kill = matches!(signal.trim_start_matches("SIG"), "KILL" | "9");
            if let (Some(delay), false) = (kill_after, is_kill) {
                tokio::spawn(async move {
                    tokio::time::sleep(delay).await;
                    if is_process_group_alive(pid).await {
                        let _ = kill_group(pid, "KILL").await;
                    }
                });
            }
            Ok(true)
        }
        #[cfg(not(unix))]
        {
            let _ = (signal, kill_after);
            if self.try_wait()? {
                return Ok(false);
            }
            match &mut self.child {
                RunningChild::Direct(child) => child.start_kill()?,
                RunningChild::Timed(child) => child.cancel.notify_one(),
            }
            Ok(true)
        }
    }

    /// Get collected output after waiting for completion.
    pub fn get_output(&self) -> (&str, &str, Option<i32>) {
        (&self.stdout, &self.stderr, self.exit_code)
    }
    /// Stdout read so far, also while the process runs.
    /// Capture evidence in stdout, stderr order, independent of process status.
    pub fn capture(&self) -> [Capture; 2] {
        [&self.stdout_buffer, &self.stderr_buffer]
            .map(|b| b.lock().unwrap_or_else(|e| e.into_inner()).stats.clone())
    }
    pub(crate) fn evidence(&self) -> Option<String> {
        self.stdout_buffer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .evidence()
    }
    pub fn peek_stdout(&self) -> String {
        read_buffer(&self.stdout_buffer)
    }
    pub(crate) fn output_lengths(&self) -> (usize, usize) {
        let len = |b: &Buffer| b.lock().unwrap_or_else(|e| e.into_inner()).stats.bytes;
        (len(&self.stdout_buffer), len(&self.stderr_buffer))
    }
    pub(crate) fn peek_stderr(&self) -> String {
        read_buffer(&self.stderr_buffer)
    }
    /// Signal that ended the process, after waiting for completion.
    pub const fn signal(&self) -> Option<&'static str> {
        self.signal
    }
    /// Whether the wrapper process has exited, without waiting for it.
    pub fn try_wait(&mut self) -> io::Result<bool> {
        Ok(self.exit_code.is_some()
            || match &mut self.child {
                RunningChild::Direct(child) => child.try_wait()?.is_some(),
                RunningChild::Timed(child) => child.task.is_finished(),
            })
    }
    /// Check whether completion has been collected.
    pub const fn has_exited(&self) -> bool {
        self.exit_code.is_some()
    }
    /// Whether stdin is piped and still open (see [`start_command_with_stdin`]).
    pub const fn has_stdin(&self) -> bool {
        self.stdin.is_some()
    }
    /// Write to the piped stdin and flush.
    ///
    /// Fails when stdin was not piped, was ended, or the process exited
    /// (`BrokenPipe`).
    pub async fn write_stdin(&mut self, data: &str) -> io::Result<()> {
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "stdin is not open"))?;
        stdin.write_all(data.as_bytes()).await?;
        stdin.flush().await
    }
    /// Close the piped stdin (end of input). Returns whether it was open.
    pub fn end_stdin(&mut self) -> bool {
        self.stdin.take().is_some()
    }
}

/// Start a command and drain stdout/stderr concurrently, with optional console output.
pub async fn start_command(command: &str, attached: bool) -> io::Result<ProcessHandle> {
    spawn_command(command, attached, false, None, None, None)
}

/// Like [`start_command`], with stdin piped for
/// [`ProcessHandle::write_stdin`] (live input, stream-json frames).
pub async fn start_command_with_stdin(command: &str, attached: bool) -> io::Result<ProcessHandle> {
    spawn_command(command, attached, true, None, None, None)
}

/// Like [`start_command`], with an explicit child environment that replaces
/// the inherited one (issue #60: values stay off the command line).
pub async fn start_command_with_env(
    command: &str,
    attached: bool,
    pipe_stdin: bool,
    env: &[(String, String)],
) -> io::Result<ProcessHandle> {
    spawn_command(command, attached, pipe_stdin, Some(env), None, None)
}

pub(crate) fn start_monitored(
    command: &str,
    attached: bool,
    pipe_stdin: bool,
    env: &[(String, String)],
    tool: &str,
) -> io::Result<ProcessHandle> {
    spawn_command(command, attached, pipe_stdin, Some(env), None, Some(tool))
}

pub(crate) async fn start_connector(
    command: &str,
    attached: bool,
    env: &[(String, String)],
    options: &crate::AgentOptions,
) -> io::Result<ProcessHandle> {
    let protocol = Protocol::new(options).await?;
    spawn_command(
        command,
        attached,
        true,
        Some(env),
        Some(protocol),
        Some(&options.tool),
    )
}

// Read LF-framed JSON, forwarding the original bytes to the usual buffers.
// The reader owns protocol stdin so stop() can safely wait for a pending
// handshake. On terminal notifications or failure, drop stdin and drain EOF.
async fn drain_connector(
    mut protocol: Protocol,
    mut stdin: ChildStdin,
    stdout: tokio::process::ChildStdout,
    buffer: Buffer,
    attached: bool,
    success: Arc<AtomicBool>,
    mut record: Option<Record>,
) -> io::Result<()> {
    let mut pipe = BufReader::new(stdout);
    let mut line = Vec::new();
    if protocol.start(&mut stdin).await.is_ok() {
        while (&mut pipe)
            .take(4 * 1024 * 1024 + 1)
            .read_until(b'\n', &mut line)
            .await?
            != 0
        {
            if let Some(record) = &mut record {
                record.write(&line);
            }
            buffer
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .extend_from_slice(&line);
            if attached {
                tokio::io::stdout().write_all(&line).await?;
            }
            if line.len() > 4 * 1024 * 1024 {
                break;
            }
            if !line.trim_ascii().is_empty() {
                match protocol.receive(&line, &mut stdin).await {
                    Ok(None) => {}
                    Ok(Some(done)) => {
                        success.store(done, Ordering::Relaxed);
                        break;
                    }
                    Err(_) => break,
                }
            }
            line.clear();
        }
    }
    drop(stdin);
    drain(pipe, buffer, attached, false, record).await
}

fn apply_env(command_builder: &mut Command, env: Option<&[(String, String)]>) {
    if let Some(env) = env {
        command_builder.env_clear();
        command_builder.envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    }
}

/// Keep the terminal descriptors for an interactive CLI. On Unix create a
/// session so the child can read the inherited TTY without a background
/// process group receiving SIGTTIN. Its PID still identifies the kill group.
pub(crate) fn start_interactive(
    command: &str,
    env: &[(String, String)],
) -> io::Result<ProcessHandle> {
    let mut builder = Command::new("bash");
    apply_env(&mut builder, Some(env));
    #[cfg(unix)]
    builder.args(["-c", r#"if command -v setsid >/dev/null; then exec setsid bash -c "$1"; else exec python3 -c 'import os,sys; os.setsid(); os.execvp("bash", ["bash", "-c", sys.argv[1]])' "$1"; fi"#, "bash"]);
    #[cfg(not(unix))]
    builder.arg("-c");
    let child = builder.arg(command).kill_on_drop(true).spawn()?;
    Ok(process_handle(command, child, true, None, None))
}

fn spawn_command(
    command: &str,
    attached: bool,
    pipe_stdin: bool,
    env: Option<&[(String, String)]>,
    protocol: Option<Protocol>,
    tool: Option<&str>,
) -> io::Result<ProcessHandle> {
    let mut command_builder = Command::new("bash");
    apply_env(&mut command_builder, env);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command_builder.as_std_mut().process_group(0);
    }
    let child = command_builder
        .arg("-c")
        .arg(command)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if pipe_stdin {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .kill_on_drop(true)
        .spawn()?;
    Ok(process_handle(command, child, attached, protocol, tool))
}

fn process_handle(
    command: &str,
    mut child: Child,
    attached: bool,
    protocol: Option<Protocol>,
    tool: Option<&str>,
) -> ProcessHandle {
    let mut stdin = child.stdin.take();
    let record = Record::new(child.id(), tool);
    let protocol_success = protocol.as_ref().map(|_| Arc::new(AtomicBool::new(false)));
    let pipes = child.stdout.take().zip(child.stderr.take());
    let stdout_buffer = Buffer::default();
    let stderr_buffer = Buffer::default();
    ProcessHandle {
        command: command.into(),
        pid: child.id(),
        child: RunningChild::Direct(child),
        launch: record.as_ref().map(Record::launch),
        readers: pipes.map(|(stdout, stderr)| {
            (
                if let (Some(protocol), Some(success)) = (protocol, &protocol_success) {
                    tokio::spawn(drain_connector(
                        protocol,
                        stdin.take().expect("protocol child stdin"),
                        stdout,
                        Arc::clone(&stdout_buffer),
                        attached,
                        Arc::clone(success),
                        record,
                    ))
                } else {
                    tokio::spawn(drain(
                        stdout,
                        Arc::clone(&stdout_buffer),
                        attached,
                        false,
                        record,
                    ))
                },
                tokio::spawn(drain(
                    stderr,
                    Arc::clone(&stderr_buffer),
                    attached,
                    true,
                    None,
                )),
            )
        }),
        stdout_buffer,
        stderr_buffer,
        pipe_drain: Some(DEFAULT_PIPE_DRAIN),
        stdout: String::new(),
        stderr: String::new(),
        exit_code: None,
        child_exit_code: None,
        signal: None,
        protocol_success,
        stdin,
    }
}

/// Start a detached command with all standard streams disconnected, in its
/// own process group (JS `spawn(..., { detached: true })`).
pub async fn execute_detached(command: &str) -> io::Result<Option<u32>> {
    execute_detached_with_env(command, None).await
}

/// Like [`execute_detached`], with an optional explicit child environment.
pub async fn execute_detached_with_env(
    command: &str,
    env: Option<&[(String, String)]>,
) -> io::Result<Option<u32>> {
    let mut command_builder = Command::new("bash");
    apply_env(&mut command_builder, env);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command_builder.as_std_mut().process_group(0);
    }
    let child = command_builder
        .arg("-c")
        .arg(command)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .stdin(Stdio::null())
        .spawn()?;
    Ok(child.id())
}
/// Signal cleanup callback.
pub type CleanupFn = Box<dyn Fn() + Send + Sync>;

/// Register a Ctrl+C cleanup callback in the current Tokio runtime.
/// Calling the returned function unregisters it without running cleanup.
pub fn setup_signal_handler<F>(cleanup_fn: F) -> impl Fn()
where
    F: Fn() + Send + Sync + 'static,
{
    let task = tokio::runtime::Handle::try_current().ok().map(|runtime| {
        runtime.spawn(async move {
            if tokio::signal::ctrl_c().await.is_ok() {
                cleanup_fn();
            }
        })
    });
    move || {
        if let Some(task) = &task {
            task.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_execute_command_dry_run() {
        let result = execute_command("echo hello", true, false).await.unwrap();
        assert_eq!(result.exit_code, 0);
        assert_eq!(result.command, "echo hello");
    }

    #[tokio::test]
    #[cfg(not(target_os = "windows"))]
    async fn test_execute_command_real() {
        let result = execute_command("echo hello", false, false).await.unwrap();
        assert_eq!(result.exit_code, 0);
        assert!(result.stdout.contains("hello"));
    }

    #[tokio::test]
    #[cfg(not(target_os = "windows"))]
    async fn test_start_command_and_wait() {
        let mut handle = start_command("echo hello", false).await.unwrap();
        let exit_code = handle.wait_for_exit().await.unwrap();
        assert_eq!(exit_code, 0);

        let (stdout, _, _) = handle.get_output();
        assert!(stdout.contains("hello"));
    }

    #[tokio::test]
    #[cfg(not(target_os = "windows"))]
    async fn test_execute_detached() {
        let pid = execute_detached("sleep 0.1").await.unwrap();
        assert!(pid.is_some());
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn test_execute_detached_leads_its_own_process_group() {
        // Like JS `spawn(..., { detached: true })`: Ctrl+C to the caller's
        // group must not reach the background agent.
        let pid = execute_detached("sleep 1").await.unwrap().unwrap();
        let output = tokio::process::Command::new("ps")
            .args(["-o", "pgid=", "-p", &pid.to_string()])
            .output()
            .await
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&output.stdout).trim(),
            pid.to_string()
        );
    }
}
