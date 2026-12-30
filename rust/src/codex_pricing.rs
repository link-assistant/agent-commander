use crate::result_metadata::{PricingInfo, ResultMetadata};
use crate::tools::{codex, usage};
use serde_json::Value;
use std::collections::HashMap;

/// Caller-supplied USD rates for one million Codex tokens.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CodexTokenPrice {
    /// Uncached input tokens.
    pub input: f64,
    /// Cached input tokens.
    pub cached_input: f64,
    /// Output tokens, including any reasoning tokens counted as output by Codex.
    pub output: f64,
}

pub fn apply_estimate(
    metadata: &mut ResultMetadata,
    prices: &HashMap<String, CodexTokenPrice>,
    requested_model: Option<&str>,
    stdout: &str,
) {
    let model = metadata.observed_model.as_ref().map_or_else(
        || requested_model.map(codex::map_model_to_id),
        |id| Some(id.clone()),
    );
    let Some(price) = model.as_ref().and_then(|id| prices.get(id)) else {
        if !prices.is_empty() {
            metadata.accounting["warnings"] = serde_json::json!(["unknown-model"]);
        }
        return;
    };
    let Some(tokens) = metadata.stream_token_usage.as_ref() else {
        return;
    };
    let (Some(input), Some(output)) = (
        tokens["inputTokens"].as_f64(),
        tokens["outputTokens"].as_f64(),
    ) else {
        return;
    };
    let cached = tokens["cacheReadTokens"].as_f64().unwrap_or_default();
    let counts = [input, cached, output];
    let rates = [price.input, price.cached_input, price.output];
    if !counts
        .iter()
        .chain(&rates)
        .all(|value| value.is_finite() && *value >= 0.0)
    {
        return;
    }

    // The extractor also returns zero counters when Codex reports no usage.
    if counts.iter().all(|count| *count == 0.0) {
        let messages = codex::parse_output(stdout);
        let reported = usage::records("codex", &messages).iter().any(|record| {
            usage::INPUT
                .iter()
                .chain(usage::OUTPUT)
                .any(|key| record.get(key).and_then(Value::as_u64).is_some())
        });
        if !reported {
            return;
        }
    }

    let total_cost_usd: f64 = counts
        .iter()
        .zip(rates)
        .map(|(count, rate)| (count / 1_000_000.0) * rate)
        .sum();
    if total_cost_usd.is_finite() {
        metadata.accounting["estimated"] = Value::from(total_cost_usd);
        metadata.public_pricing_estimate = Some(total_cost_usd);
        metadata.pricing_info = Some(PricingInfo {
            total_cost_usd,
            source: "token-estimate".into(),
        });
    }
}
