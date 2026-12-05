import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** An error whose message is shown to the user as-is (one line, with the fix). */
export class AihubError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AihubError";
  }
}

/** Nothing happened before the time limit: the agent runs the same command again (its shell tool has a time limit). */
export const WAIT_AGAIN_EXIT = 6;

/**
 * "Still running": an answer, not a failure. The same command gives the same line until the thing ends, so it is never
 * counted as a repeated error (a pipeline of two hours once got "the same answer 2x: change the cause first, or go on
 * without it" on its second wait).
 */
export class WaitAgain extends AihubError {
  readonly exitCode = WAIT_AGAIN_EXIT;
}

/**
 * The same error for the same command in the same folder within 12 hours: said once in full; after that one short line
 * that it is the same answer again, so the agent stops retrying. A missing team.yaml block: fill it once or go on without
 * the command. Read and written only when a command fails (one small file in the temp folder).
 */
export function repeatedError(cwd: string, command: string, message: string, now: number, file = defaultRepeatFile()): string {
  // a wrong call answered with its usage line is help, not a failure: it never counts and never gets the "same answer" suffix
  if (/^usage:|\nusage:|^unknown subcommand /.test(message)) return message;
  const key = `${cwd}|${command}|${message}`;
  let seen: Record<string, { n: number; first: number }> = {};
  try {
    seen = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    /* no earlier errors */
  }
  for (const [k, v] of Object.entries(seen)) if (now - v.first > 12 * 3600_000) delete seen[k];
  const hit = (seen[key] = { n: (seen[key]?.n ?? 0) + 1, first: seen[key]?.first ?? now });
  try {
    writeFileSync(file, JSON.stringify(seen), { mode: 0o600 });
  } catch {
    /* the note is optional */
  }
  if (hit.n < 2) return message;
  const since = new Date(hit.first).toTimeString().slice(0, 5);
  const team = /team\.yaml|team setting/.test(message);
  const first = message.split(/: (?=add|list|set|ask|run)/)[0];
  return team
    ? `${first} (said ${hit.n}x since ${since}): running it again gives the same answer; fill it once (see the first time) or go on without \`aihub ${command}\``
    : `${message} (the same answer ${hit.n}x since ${since}: change the cause first, or go on without it)`;
}

// a test run (vitest) counts in a file of its own process: never in the user's file, never carried into the next run
const defaultRepeatFile = () => join(tmpdir(), process.env.VITEST ? `aihub-repeated-errors-test-${process.pid}.json` : "aihub-repeated-errors.json");
