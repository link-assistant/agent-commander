import { mapModelToId } from './tools/codex.mjs';
import { hasCodexUsage } from './tools/usage.mjs';

export function estimateCodexCost({
  pricing,
  observedModel,
  model,
  usage,
  messages,
}) {
  const modelId = observedModel ?? (model ? mapModelToId({ model }) : null);
  if (!modelId || !pricing || !Object.hasOwn(pricing, modelId) || !usage) {
    return null;
  }
  const rates = pricing[modelId];
  if (!rates) {
    return null;
  }
  const prices = [rates.input, rates.cachedInput, rates.output];
  const tokens = [
    usage.inputTokens,
    usage.cacheReadTokens ?? 0,
    usage.outputTokens,
  ];
  if (
    ![...prices, ...tokens].every(
      (value) => Number.isFinite(value) && value >= 0
    ) ||
    (!tokens.some(Boolean) && !hasCodexUsage(messages))
  ) {
    return null;
  }

  const cost = tokens.reduce(
    (total, count, index) => total + (count / 1_000_000) * prices[index],
    0
  );
  return Number.isFinite(cost) ? cost : null;
}
