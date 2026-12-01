/**
 * Table-driven helpers shared by the tools' `buildArgs` functions.
 */

/**
 * Pass an option value through unchanged.
 * @param {*} value - Option value
 * @returns {*} The same value
 */
export const asIs = (value) => value;

/**
 * Append flags for the truthy options of a table, in table order.
 * An entry `[key, flag]` is a switch: `flag` alone is appended. An entry
 * `[key, flag, toValue]` appends `flag` followed by `toValue(value)`.
 * @param {string[]} args - Arguments to extend
 * @param {Object} options - Option values
 * @param {Array<[string, string, Function?]>} table - Flag table
 * @returns {string[]} The same `args` array
 */
export function pushFlags(args, options, table) {
  for (const [key, flag, toValue] of table) {
    const value = options[key];
    if (!value) {
      continue;
    }
    if (toValue) {
      args.push(flag, toValue(value));
    } else {
      args.push(flag);
    }
  }
  return args;
}

/**
 * Append `flag value` once per value (variadic flags take one value each).
 * @param {string[]} args - Arguments to extend
 * @param {string} flag - Flag to repeat
 * @param {string[]} values - Values
 * @returns {string[]} The same `args` array
 */
export function pushRepeatedFlag(args, flag, values) {
  for (const value of values) {
    args.push(flag, value);
  }
  return args;
}

/**
 * Approval flags for tools with a `plan` approval mode and a `--yolo`
 * autonomous default (gemini, qwen).
 * @param {Object} options - Options
 * @param {boolean} [options.readOnly] - Use the `plan` approval mode
 * @param {boolean} [options.yolo] - Auto-approve all actions (default true)
 * @param {boolean} [options.skipDefaultSafetyFlags] - Do not add `--yolo`
 * @returns {string[]} Approval arguments
 */
export function planOrYoloArgs({
  readOnly = false,
  yolo = true,
  skipDefaultSafetyFlags = false,
}) {
  if (readOnly) {
    return ['--approval-mode', 'plan'];
  }
  // Auto-approve all tool calls for autonomous execution
  return yolo && !skipDefaultSafetyFlags ? ['--yolo'] : [];
}
