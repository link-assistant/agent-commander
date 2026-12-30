//! Run the same embedded maintenance tool as the npm distribution.
use agent_commander::{config::normalize_arguments, notation};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, BufReader, Write},
    process::{Command, ExitCode, Stdio},
};

// Keep the embedded worker out of argv (Linux has a per-argument limit).
const WORKER: &str = concat!(
    include_str!("../monitor_args.py"),
    "\n",
    include_str!("../monitor_os.py"),
    "\n",
    include_str!("../monitor_evidence.py"),
    "\n",
    include_str!("../monitor_report.py"),
    "\n",
    include_str!("../monitor_timeline.py"),
    "\n",
    include_str!("../monitor_view.py"),
    "\n",
    include_str!("../monitor_inventory.py"),
    "\n",
    include_str!("../monitor.py")
);

fn main() -> io::Result<ExitCode> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let args = normalize_arguments(&args).map_err(io::Error::other)?;
    let mut child = Command::new("python3")
        .args([
            "-I",
            "-c",
            &format!("import sys;exec(sys.stdin.buffer.read({}))", WORKER.len()),
            "--host-notation",
        ])
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    // Keep the worker's watch mode streaming. Only private codec requests are
    // framed as JSON. Report data, help text and diagnostics pass through.
    let mut writer = child.stdin.take().expect("piped stdin");
    writer.write_all(WORKER.as_bytes())?;
    let reader = BufReader::new(child.stdout.take().expect("piped stdout"));
    let mut output = io::stdout().lock();
    for line in reader.lines() {
        let line = line?;
        if let Some(request) = line.strip_prefix("@notation ") {
            let request: Value = serde_json::from_str(request)?;
            let reply = match notation::worker_request(&request) {
                Ok(value) => json!({"value":value}),
                Err(error) => json!({"error":error}),
            };
            writeln!(writer, "{reply}")?;
        } else {
            writeln!(output, "{line}")?;
        }
    }
    Ok(match child.wait()?.code() {
        Some(0) => ExitCode::SUCCESS,
        Some(2) => ExitCode::from(2),
        _ => ExitCode::FAILURE,
    })
}
