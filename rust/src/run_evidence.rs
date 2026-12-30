//! External evidence stays separate from CLI verdicts.
use crate::ResultMetadata;
use serde_json::{json, Value};
#[cfg(unix)]
use std::{fs, io::Read, path::Path};

fn termination(facts: &Value, code: Option<i64>, signal: Option<&str>) -> Option<&'static str> {
    if facts["manualStop"] == true {
        return Some("manual-stop");
    }
    if facts["mainOomKilled"] == true && facts["mainAlive"] != true {
        return Some("main-oom");
    }
    if facts["mainAlive"] == true && facts["oomEvents"].as_u64().is_some_and(|v| v > 0) {
        return Some("surviving-oom");
    }
    if facts["executed"] == false && facts["wrapperExitCode"] == 124 {
        return Some("pre-execution-timeout");
    }
    if signal == Some("SIGKILL") || code == Some(137) {
        return Some("unknown-sigkill");
    }
    if code.is_some_and(|c| c != 0) {
        return Some("child-error");
    }
    if facts["wrapperExitCode"].as_i64().is_some_and(|v| v != 0) {
        return Some("wrapper-error");
    }
    None
}

fn provider(meta: &ResultMetadata, facts: &Value) -> Option<&'static str> {
    let status = facts["httpStatus"].as_i64().or(meta.api_error_status);
    if facts["malformed"] == true {
        return Some("malformed");
    }
    if meta.limit_reached {
        return Some("quota");
    }
    if matches!(status, Some(401 | 403)) || meta.error_type.as_deref() == Some("auth_refused") {
        return Some("login");
    }
    if facts["modelUnavailable"] == true {
        return Some("model-unavailable");
    }
    if matches!(status, Some(429 | 500..)) || facts["networkFailure"] == true {
        return Some("transient");
    }
    if facts["providerError"] == true {
        return Some("provider-error");
    }
    None
}

/// Return allowlisted process and provider facts. An uncertain send is never safe to replay.
pub fn assess_evidence(meta: &ResultMetadata, facts: &Value) -> Value {
    let code = facts["childExitCode"]
        .as_i64()
        .or_else(|| meta.exit_code.map(i64::from));
    let signal = facts["signal"].as_str().or(meta.signal.as_deref());
    let stop = termination(facts, code, signal);
    let kind = provider(meta, facts);
    let mut missing = Vec::new();
    if stop == Some("unknown-sigkill") {
        missing.push("kill-source");
    }
    let deadline = facts["resetEpochSeconds"]
        .as_i64()
        .or(meta.limit_resets_at)
        .filter(|v| *v > 0);
    if kind == Some("quota") && deadline.is_none() {
        missing.push("reset-deadline");
    }
    let safe = facts["accepted"] == false || facts["executed"] == false;
    json!({"stop":stop,"provider":kind,"childExitCode":code,"wrapperExitCode":facts["wrapperExitCode"].as_i64(),
        "signal":signal,"resetAt":deadline,"missing":missing,
        "retrySafe":safe && matches!(kind,Some("transient"|"quota")) && stop.is_none(),
        "error":meta.error_message.as_deref().map(safe_error)})
}

pub(crate) fn safe_error(error: &str) -> String {
    static SECRET: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?i)(bearer|basic|token|password|api[_-]?key|secret)\b["'\s:=]+[^\s,"']+|(?:https?|wss?)://[^/\s]+@"#).expect("constant pattern")
    });
    SECRET
        .replace_all(error, "[redacted]")
        .chars()
        .take(512)
        .collect()
}

/// Load a bounded owner-only v1 file only when all four producer bindings match.
#[cfg(unix)]
pub fn verified_session_facts(path: &Path, expected: &Value) -> Option<Value> {
    use rustix::fs::{open, Mode, OFlags};
    use std::os::unix::fs::MetadataExt;
    let file = fs::File::from(
        open(
            path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK,
            Mode::empty(),
        )
        .ok()?,
    );
    let stat = file.metadata().ok()?;
    if !stat.is_file()
        || stat.mode() & 0o077 != 0
        || stat.len() > 1_048_576
        || stat.uid() != rustix::process::getuid().as_raw()
    {
        return None;
    }
    let record: Value = serde_json::from_reader(file.take(1_048_577)).ok()?;
    if record["schema"] != 1
        || !["attemptId", "writerId", "sessionId", "accountId"]
            .iter()
            .all(|key| {
                expected[*key]
                    .as_str()
                    .is_some_and(|v| !v.is_empty() && record[*key] == v)
            })
    {
        return None;
    }
    Some(json!({"limitReached":record["limitReached"]==true,"resetAt":record["resetAt"].as_i64()}))
}

pub(crate) fn apply_run_facts(meta: &mut ResultMetadata, options: &crate::AgentOptions) {
    if let Some(error) = &mut meta.error_message {
        for value in [
            options.prompt.as_ref(),
            options.system_prompt.as_ref(),
            options.append_system_prompt.as_ref(),
        ]
        .into_iter()
        .flatten()
        .chain(
            options
                .extra_env
                .iter()
                .chain(options.env.iter().flatten())
                .filter(|(key, _)| {
                    let name = key.to_ascii_uppercase();
                    ["TOKEN", "SECRET", "PASSWORD", "API_KEY", "AUTHORIZATION"]
                        .iter()
                        .any(|key| name.contains(key))
                })
                .map(|(_, value)| value),
        )
        .filter(|s| !s.is_empty())
        {
            *error = error.replace(value, "[redacted]");
        }
    }
    meta.accounting["billed"] = json!(options
        .billed_cost_usd
        .filter(|c| c.is_finite() && *c >= 0.));
    meta.accounting["pricingVersion"] = json!(options.pricing_version);
    if meta.attempt_id.is_none() {
        meta.attempt_id.clone_from(&options.attempt_id);
    }
    if let Some(expected) = &options.session_evidence {
        #[cfg(unix)]
        apply_bound_facts(meta, expected);
        #[cfg(not(unix))]
        let _ = expected;
        return;
    }
    let rollout = crate::CodexRolloutOptions::for_run_env(&options.extra_env, &options.unset_env);
    crate::codex_rollout::apply_codex_rollout_usage_limit(meta, &rollout);
    crate::codex_rollout::apply_codex_rollout_usage_windows(meta, &rollout);
    crate::codex_rollout::apply_codex_rollout_context_usage(meta, &rollout);
    crate::claude_transcript::apply_claude_transcript_usage_limit(
        meta,
        &crate::ClaudeTranscriptOptions::for_run_env(
            &options.working_directory,
            &options.extra_env,
            &options.unset_env,
        ),
    );
}

#[cfg(unix)]
fn apply_bound_facts(meta: &mut ResultMetadata, expected: &Value) {
    if meta.success
        || meta.limit_reached
        || expected["sessionId"].as_str() != meta.session_id.as_deref()
        || meta
            .attempt_id
            .as_ref()
            .is_some_and(|id| expected["attemptId"] != *id)
    {
        return;
    }
    let Some(facts) = expected["file"]
        .as_str()
        .and_then(|file| verified_session_facts(Path::new(file), expected))
    else {
        return;
    };
    if facts["limitReached"] == true {
        meta.limit_reached = true;
        meta.limit_source = Some("verified-session".into());
        meta.limit_resets_at = facts["resetAt"].as_i64();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replay() {
        let data: Vec<Value> =
            serde_json::from_str(include_str!("../tests/fixtures/run-evidence.json")).unwrap();
        assert_eq!(data.len(), 13);
        for case in data {
            let meta = ResultMetadata {
                error_message: Some("Bearer secret-value".into()),
                ..Default::default()
            };
            let evidence = assess_evidence(&meta, &case[0]);
            assert_eq!(evidence["stop"], case[1]);
            assert_eq!(evidence["provider"], case[2]);
            assert_eq!(evidence["retrySafe"], case[3]);
            assert!(!evidence.to_string().contains("secret-value"));
        }
    }
    #[cfg(unix)]
    #[test]
    fn session_binding() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let mut expected = json!({"sessionId":"thread","attemptId":"new","writerId":"launch","schema":1,"accountId":"owner"});
        fs::write(file.path(), expected.to_string()).unwrap();
        assert!(verified_session_facts(file.path(), &expected).is_some());
        expected["file"] = json!(file.path());
        let mut meta = ResultMetadata {
            attempt_id: Some("old".into()),
            session_id: Some("thread".into()),
            ..Default::default()
        };
        apply_bound_facts(&mut meta, &expected);
        assert!(!meta.limit_reached);
        expected["limitReached"] = json!(true);
        fs::write(file.path(), expected.to_string()).unwrap();
        meta.attempt_id = Some("new".into());
        apply_bound_facts(&mut meta, &expected);
        assert_eq!(meta.limit_source.as_deref(), Some("verified-session"));
        expected["accountId"] = json!("wrong");
        assert!(verified_session_facts(file.path(), &expected).is_none());
    }
}
