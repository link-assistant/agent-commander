import { inspectConnectorConfig } from '../connectors/config.mjs';
import { mergeLayers } from './layers.mjs';
import {
  effectiveOptions,
  explicitOptions,
  describeSettings,
} from './options.mjs';
import { validateConfig } from './validate.mjs';

export { checkConfig } from './layers.mjs';

/** Resolve once per invocation. The empty path preserves legacy launch behavior. */
export function resolveConfig(options, source = 'api', inspect = false) {
  const settings = mergeLayers(
    options,
    explicitOptions(options, source),
    inspect
  );
  if (!settings) {
    if (source === 'cli') {
      return {
        ...options,
        json: options.json || options.resultJson || false,
        readOnly: options.readOnly || options.planOnly || false,
      };
    }
    return options;
  }
  if (!['cli', 'app-server', 'rpc'].includes(settings.get('connector').value)) {
    return inspect
      ? inspectConnectorConfig(options, source)
      : { useConnectorHost: true };
  }
  const effective = effectiveOptions(options, settings);
  if (effective.resultLino) {
    effective.resultJson = true;
  }
  validateConfig(effective, settings);
  return inspect ? describeSettings(settings) : effective;
}

/** Return redacted values and their provenance without launching a process. */
export function inspectConfig(options) {
  if (!options.tool) {
    throw new Error('tool is required');
  }
  return resolveConfig(options, 'api', true);
}

/** Keep scope documents independent, lower priority than invocation documents. */
export function scopedOptions(scope, call) {
  const result = { ...scope, ...call };
  for (const key of ['configFiles', 'configLino']) {
    result[key] = [scope[key] ?? [], call[key] ?? []].flat();
  }
  if (scope.toolOptions || call.toolOptions) {
    result.toolOptions = { ...scope.toolOptions, ...call.toolOptions };
  }
  return result;
}
