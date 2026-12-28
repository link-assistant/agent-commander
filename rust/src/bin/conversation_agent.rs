//! Portable session archive and handoff commands.
#[tokio::main(flavor = "current_thread")]
async fn main() -> std::process::ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args = agent_commander::config::normalize_arguments(&args).unwrap_or_else(|error| {
        eprintln!("Error: {error}");
        std::process::exit(1)
    });
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    match agent_commander::conversation_with_reader(&args, tokio::io::stdin()).await {
        Ok(result) => {
            print!("{result}");
            std::process::ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}");
            std::process::ExitCode::FAILURE
        }
    }
}
