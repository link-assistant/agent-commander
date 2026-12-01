/**
 * Fail loudly when a command-stream command exits with a non-zero status.
 *
 * command-stream resolves `await $\`cmd\`` even when `cmd` fails (its
 * `errexit` setting is off by default), so a bare `await $\`...\`` in a
 * release script silently ignores failures. Issue #72: `changeset version`
 * exited with code 1 (`spawn deno ENOENT`) and the release went on to commit
 * a half-applied version bump.
 *
 * Usage:
 *   await checked($`npx changeset version`, 'changeset version');
 *   const { stdout } = await checked(
 *     $`git rev-parse HEAD`.run({ capture: true }),
 *     'git rev-parse HEAD',
 *   );
 *
 * Set CHECKED_COMMAND_DEBUG=1 to log every command result.
 */

export class CommandFailedError extends Error {
  constructor(description, code, stderr) {
    const detail = typeof stderr === "string" ? stderr.trim() : "";
    super(
      `${description} failed with exit code ${code}${detail ? `: ${detail}` : ""}`,
    );
    this.name = "CommandFailedError";
    this.description = description;
    this.code = code;
  }
}

/**
 * Read the exit status of a command-stream result.
 * @param {{code?: number|null, exitCode?: number|null}} result
 * @returns {number|null}
 */
export function exitCodeOf(result) {
  if (!result || typeof result !== "object") return null;
  if (typeof result.code === "number") return result.code;
  if (typeof result.exitCode === "number") return result.exitCode;
  return null;
}

/**
 * Throw unless the result describes a successful (exit 0) command.
 * A result without any exit status is treated as a failure, because a
 * missing status cannot prove that the command succeeded.
 * @template T
 * @param {T} result
 * @param {string} description
 * @returns {T}
 */
export function assertCommandSucceeded(result, description) {
  const code = exitCodeOf(result);
  if (process.env.CHECKED_COMMAND_DEBUG) {
    console.error(`[checked-command] ${description}: exit ${code}`);
  }
  if (code !== 0) {
    throw new CommandFailedError(description, code, result?.stderr);
  }
  return result;
}

/**
 * Await a command-stream runner (or any promise of a result) and assert
 * that it exited with status 0.
 * @param {PromiseLike<any>} runner
 * @param {string} description
 */
export async function checked(runner, description) {
  return assertCommandSucceeded(await runner, description);
}
