//! Run the same embedded maintenance tool as the npm distribution.
fn main() -> std::io::Result<std::process::ExitCode> {
    let result = std::process::Command::new("python3")
        .args(["-I", "-c", include_str!("../monitor.py")])
        .args(std::env::args_os().skip(1))
        .status()?;
    Ok(if result.success() {
        std::process::ExitCode::SUCCESS
    } else {
        std::process::ExitCode::FAILURE
    })
}
