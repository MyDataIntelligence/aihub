import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aihubDir, ensureDir } from "./aihubDir.js";

/**
 * Local test runs as evidence: `aihub test changed --run` keeps the outcome of each command per branch in
 * `<git common dir>/aihub/test-results.json` (never in the working tree), so `pr create` / `pr update` put it in the test
 * table and, when the run named a criterion, the criteria table — honestly labelled as a local run with its command,
 * counts, time and commit.
 */

export interface LocalRun {
  command: string;
  exit: number;
  passed?: number;
  failed?: number;
  skipped?: number;
  durationMs: number;
  /** ISO time the run ended */
  at: string;
  /** the commit the run tested */
  head: string;
  branch: string;
  /** the changed files the tests were chosen for */
  files: string[];
  /** the acceptance criterion this run proves (test changed --run --criterion N) */
  criterion?: number;
  /** the git tree of the work that was tested (committed and uncommitted): the same tree needs no second run */
  tree?: string;
  /** the parallel workers it ran with (pytest -n, --maxWorkers): its time times this is the time of one worker */
  workers?: number;
}

interface Store {
  schema: 1;
  branches: Record<string, LocalRun[]>;
}

const file = (root: string) => aihubDir(root, "test-results.json");

function read(root: string): Store {
  try {
    const s = JSON.parse(readFileSync(file(root), "utf8")) as Store;
    return s?.branches ? s : { schema: 1, branches: {} };
  } catch {
    return { schema: 1, branches: {} };
  }
}

/** Counts from the summary line of pytest ("3 passed, 1 failed in 0.4s"), vitest/jest ("Tests  3 passed (3)") and dbt ("PASS=3 ... ERROR=1"). */
export function countsOf(output: string): { passed?: number; failed?: number; skipped?: number } {
  const text = output.replace(/\x1b\[[0-9;]*m/g, "");
  const dbt = /PASS=(\d+)\s+WARN=\d+\s+ERROR=(\d+)\s+SKIP=(\d+)/.exec(text);
  if (dbt) return { passed: Number(dbt[1]), failed: Number(dbt[2]), skipped: Number(dbt[3]) };
  const lines = text.split(/\r?\n/).filter((l) => /\b\d+ (passed|failed)\b/.test(l));
  const last = lines.filter((l) => /tests?\b|=====|passed in|failed in/i.test(l)).pop() ?? lines.pop();
  if (!last) return {};
  const n = (w: string) => {
    const m = new RegExp(`(\\d+) ${w}`).exec(last);
    return m ? Number(m[1]) : undefined;
  };
  return { passed: n("passed"), failed: n("failed"), skipped: n("skipped") };
}

export function recordLocalRun(root: string, run: LocalRun): void {
  const s = read(root);
  const list = (s.branches[run.branch] ?? []).filter((r) => r.command !== run.command || r.criterion !== run.criterion);
  s.branches[run.branch] = [...list, run].slice(-20);
  ensureDir(aihubDir(root));
  const tmp = `${file(root)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2), "utf8");
  renameSync(tmp, file(root));
}

/** The newest run of each command on this branch (a later run of the same command replaces the earlier one). */
export function localRuns(root: string, branch: string): LocalRun[] {
  return read(root).branches[branch] ?? [];
}

/** Every kept run of this repository, of all branches: how long a run here takes. */
export function allLocalRuns(root: string): LocalRun[] {
  return Object.values(read(root).branches).flat();
}

const seconds = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);

/** "3 passed, 1 failed" or the exit code when the runner printed no counts. */
export function outcomeOf(r: LocalRun, nl: boolean): string {
  const parts = [r.passed !== undefined ? `${r.passed} ${nl ? "geslaagd" : "passed"}` : "", r.failed ? `${r.failed} ${nl ? "mislukt" : "failed"}` : "", r.skipped ? `${r.skipped} ${nl ? "overgeslagen" : "skipped"}` : ""].filter(Boolean);
  return parts.join(", ") || (r.exit === 0 ? (nl ? "geslaagd (exit 0)" : "passed (exit 0)") : `${nl ? "mislukt" : "failed"} (exit ${r.exit})`);
}

/** "lokaal, pytest tests/test_a.py, 29-11 14:21, commit abc1234, 2s": the evidence cell of a local run. */
export function evidenceOf(r: LocalRun, nl: boolean): string {
  const d = new Date(r.at);
  const when = Number.isNaN(d.getTime()) ? r.at : `${String(d.getDate()).padStart(2, "0")}-${String(d.getMonth() + 1).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${nl ? "lokaal" : "local"}, \`${r.command}\`, ${when}, commit ${r.head.slice(0, 7)}, ${seconds(r.durationMs)}`;
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ").trim();

/** The test table of the local runs (gold columns), for a PR whose test section says "not run yet". Undefined without runs. */
export function localTestsTable(runs: LocalRun[], nl: boolean): string | undefined {
  if (!runs.length) return undefined;
  const head = nl ? ["Test", "Wat gecontroleerd", "Verwacht", "Werkelijk", "Bewijs"] : ["Test", "What was checked", "Expected", "Actual", "Evidence"];
  const rows = runs.map((r) => {
    const what = `${nl ? "tests voor" : "tests for"} ${r.files.slice(0, 4).join(", ")}${r.files.length > 4 ? ` (+${r.files.length - 4})` : ""}${r.criterion ? ` (${nl ? "criterium" : "criterion"} ${r.criterion})` : ""}`;
    return `| ${cell(r.command.replace(/^python -m /, "").split(" ")[0])} | ${cell(what)} | ${nl ? "alle tests slagen" : "all tests pass"} | ${cell(outcomeOf(r, nl))} | ${cell(evidenceOf(r, nl))} |`;
  });
  return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows].join("\n");
}

export const resultsFile = file;
