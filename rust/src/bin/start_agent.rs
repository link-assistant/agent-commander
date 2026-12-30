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

fn print_document(value: &serde_json::Value, json: bool) {
    if json {
        println!("{value}");
    } else {
        let text = agent_commander::notation::stringify_line(value).unwrap_or_else(|e| fail(e));
        println!("{text}");
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args = agent_commander::config::normalize_arguments(&args).unwrap_or_else(|e| fail(e));
    if let Some(code) = agent_commander::connectors::run_connector_cli(&args) {
        std::process::exit(code);
    }
    let (options, start_options, result_json, result_lino) = match configure_start(&args) {
        Ok(StartAction::Version) => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            return;
        }
        Ok(StartAction::Help) => return show_start_agent_help(),
        Ok(StartAction::Connector) => {
            std::process::exit(agent_commander::connectors::run_configured_connector_cli(
                &args,
            ));
        }
        Ok(StartAction::Print(value)) => {
            let parsed = agent_commander::parse_args(&args);
            let json = parsed
                .get("format")
                .map_or_else(|| parsed.get_bool("json"), |v| v == "json");
            print_document(&value, json);
            return;
        }
        Ok(StartAction::Run {
            options,
            start,
            result_json,
            result_lino,
        }) => (options, start, result_json, result_lino),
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
                if result_json || result_lino {
                    let response = run_result::response(&result);
                    print_document(&response, result_json && !result_lino);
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
