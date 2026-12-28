//! start-agent CLI command
//! Start an agent with specified configuration

#[path = "start_agent/run_result.rs"]
mod run_result;

use agent_commander::{
    agent,
    config::{configure_start, StartAction},
    show_start_agent_help,
};

fn fail(message: String) -> ! {
    eprintln!("Error: {message}");
    std::process::exit(1)
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(code) = agent_commander::connectors::run_connector_cli(&args) {
        std::process::exit(code);
    }
    let (options, start_options, result_json) = match configure_start(&args) {
        Ok(StartAction::Help) => return show_start_agent_help(),
        Ok(StartAction::Print(value)) => {
            println!("{value}");
            return;
        }
        Ok(StartAction::Run {
            options,
            start,
            result_json,
        }) => (options, start, result_json),
        Err(error) => fail(error),
    };
    let mut controller = agent(*options).unwrap_or_else(|e| fail(e));
    let wait = !start_options.detached && !start_options.dry_run;
    if let Err(e) = controller.start(start_options).await {
        eprintln!("Error: {}", e);
        std::process::exit(1);
    }

    // If not detached, wait for completion
    if wait {
        match controller.stop(Default::default()).await {
            Ok(result) => {
                if result_json {
                    let response = run_result::response(&result);
                    println!("{response}");
                    if response["success"] == false {
                        std::process::exit(result.exit_code.unwrap_or(124).max(1));
                    }
                }
                if result.error_type.as_deref() == Some("timeout") {
                    eprintln!("The agent exceeded its run deadline.");
                }
                if result.metadata.terminated_after_result && result.metadata.success {
                    std::process::exit(0);
                }
                std::process::exit(result.exit_code.unwrap_or(124));
            }
            Err(e) => {
                eprintln!("Error: {}", e);
                std::process::exit(1);
            }
        }
    }
}
