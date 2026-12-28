//! Run with print, app-server or app-server-ws. Set CODEX_URL for WebSocket.
use agent_commander::connectors::ConnectorRegistry;
use serde_json::json;
use std::env;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let connector = env::args().nth(1).unwrap_or_else(|| "app-server".into());
    let mut options = json!({"tool":"codex","connector":connector,"readOnly":true});
    if connector == "app-server-ws" {
        options["endpoint"] = env::var("CODEX_URL")?.into();
        if env::var_os("CODEX_TOKEN").is_some() {
            options["tokenEnv"] = "CODEX_TOKEN".into();
        }
    } else if let Ok(path) = env::var("CODEX_BIN") {
        options["executable"] = path.into();
    }

    let mut connection = ConnectorRegistry::default().connect(options).await?;
    for prompt in ["Remember iris.", "What was the word?"] {
        let receipt = connection.send_message(prompt, "prompt").await?;
        println!("{}", receipt["status"]);
        loop {
            let event = connection.next_event().await?;
            match event["type"].as_str() {
                Some("request") => {
                    connection
                        .reply(event["requestId"].clone(), json!("reject"))
                        .await?;
                }
                Some("result") => println!("{}", event["text"]),
                Some("complete") => break,
                _ => {}
            }
        }
        if connector == "print" {
            break;
        }
    }
    connection.close().await?;
    Ok(())
}
