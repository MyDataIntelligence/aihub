import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { describe, expect, it } from "vitest";
import { withFileLock } from "../src/lib/fileLock.js";
import { addJob, readJob, setState, type Board, type Machine } from "../src/lib/jobs.js";
import { readState, withStateLock, writeState } from "../src/lib/e2e/state.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";

/**
 * The protocol of the jobs board when several writers meet: the key lock (two starts on one key, never both), the rev of a
 * job file and of the run state (no lost update, a stale write is refused), the owner of a job (a subagent writes only its
 * own), and the goal follow-up of the opencode 2.0 plugin (only to the run's own session, never to a subagent's).
 */

const here = dirname(fileURLToPath(import.meta.url));
const plugin2 = join(here, "..", "..", "plugins", "opencode2", "aihub-run-state.js");
const NOW = Date.parse("2026-11-29T10:00:00Z");
const BIG: Machine = { cores: 64, freeBytes: 1e12 };
const board = (): Board => ({ dir: mkdtempSync(join(tmpdir(), "aihub-proto-")), label: "test" });

/** The lib bundled once as CommonJS, so plain node processes can call it at the same time. */
function bundle(entry: string, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "aihub-proto-bundle-"));
  const out = join(dir, `${name}.cjs`);
  buildSync({ entryPoints: [join(here, "..", "src", "lib", entry)], bundle: true, platform: "node", format: "cjs", outfile: out, logLevel: "silent" });
  return out;
}

function runAll(scripts: { file: string; args: string[] }[]): Promise<string[]> {
  return Promise.all(
    scripts.map(
      (s, n) =>
        new Promise<string>((done, fail) => {
          const c = spawn(process.execPath, [s.file, ...s.args], { stdio: ["ignore", "pipe", "pipe"] });
          let out = "";
          let err = "";
          c.stdout.on("data", (d) => (out += d));
          c.stderr.on("data", (d) => (err += d));
          c.on("error", fail);
          c.on("close", (code) => (code === 0 ? done(out.trim()) : fail(new Error(`writer ${n} exited ${code}: ${err}`))));
        }),
    ),
  );
}

/** A pid that certainly belongs to no process any more: a child that has already exited. */
const deadPid = (): number => Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);

describe("the key lock: two jobs start on the same key at the same moment", () => {
  it("two processes that start T1 and T2 on repo:a at the same millisecond: exactly one runs, the other stays queued with the reason (20 rounds)", async () => {
    const lib = bundle("jobs.ts", "jobs");
    const dir = mkdtempSync(join(tmpdir(), "aihub-proto-scripts-"));
    const script = join(dir, "start.cjs");
    // both wait for the same moment, then start their own job; the result is what setState says
    writeFileSync(
      script,
      `const j = require(${JSON.stringify(lib)}); const [dir, id, at] = process.argv.slice(2); while (Date.now() < Number(at)) {} ` +
        `const c = j.setState({ dir, label: "t" }, id, "running", {}, Date.now(), { cores: 64, freeBytes: 1e12 }); process.stdout.write(c.started ? "started" : "held:" + c.held);`,
    );
    for (let round = 0; round < 20; round++) {
      const b = board();
      addJob(b, { task: "repo-a: build", key: "repo:a" }, NOW, BIG);
      addJob(b, { task: "repo-a: review", key: "repo:a" }, NOW, BIG);
      const at = String(Date.now() + 400);
      const out = await runAll([
        { file: script, args: [b.dir, "T1", at] },
        { file: script, args: [b.dir, "T2", at] },
      ]);
      expect(out.filter((o) => o === "started"), `round ${round}: ${out.join(" | ")}`).toHaveLength(1);
      const held = out.find((o) => o.startsWith("held:"))!;
      expect(held).toMatch(/^held:repo:a is busy with T[12]$/);
      const states = [readJob(b, "T1")!.state, readJob(b, "T2")!.state].sort();
      expect(states).toEqual(["queued", "running"]);
      // no lock is left behind
      expect(readdirSync(b.dir).filter((f) => f.endsWith(".lock"))).toEqual([]);
    }
  }, 120_000);

  it("a lock left by a process that is gone, or one older than 10 s, is taken over; a live writer's fresh lock is waited for and then named", async () => {
    const b = board();
    addJob(b, { task: "repo-a: build", key: "repo:a" }, NOW, BIG);
    addJob(b, { task: "repo-b: build", key: "repo:b" }, NOW, BIG);
    const lock = join(b.dir, "_key-repo_a.lock");
    writeFileSync(lock, `${deadPid()} ${Date.now()} x`);
    const t0 = Date.now();
    expect(setState(b, "T1", "running", {}, NOW, BIG).started).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(existsSync(lock)).toBe(false);
    // old: a live pid (this very process) but written a minute ago: a writer that hung
    const lockB = join(b.dir, "_key-repo_b.lock");
    writeFileSync(lockB, `${process.pid} ${Date.now() - 60_000} y`);
    utimesSync(lockB, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(setState(b, "T2", "running", {}, NOW, BIG).started).toBe(true);
    // a fresh lock of a live process: nothing is written, the message says who holds it
    const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
    try {
      const f = join(b.dir, "held.lock");
      writeFileSync(f, `${c.pid} ${Date.now()} z`);
      expect(() => withFileLock(f, "job T9", () => "ran")).toThrow(new RegExp(`job T9 is being written by another process \\(pid ${c.pid}\\).*nothing was changed`));
    } finally {
      c.kill();
    }
  }, 30_000);
});

describe("the rev of a job file: no 'the last one wins'", () => {
  it("every write raises rev; a write with an older --rev is refused with what changed, and the newest rev is accepted", async () => {
    const b = board();
    expect(addJob(b, { task: "repo-a: build" }, NOW, BIG).job.rev).toBe(1);
    expect(setState(b, "T1", "running", {}, NOW + 1, BIG).job.rev).toBe(2);
    setState(b, "T1", undefined, { last: "heartbeat" }, NOW + 2, BIG);
    expect(readJob(b, "T1")!.rev).toBe(3);
    expect(() => setState(b, "T1", undefined, { last: "my old view", rev: 2 }, NOW + 3, BIG)).toThrow('T1 changed since you read it (you read rev 2, it is rev 3 now: running, "heartbeat"); nothing was changed');
    expect(readJob(b, "T1")).toMatchObject({ rev: 3, last: "heartbeat" });
    expect(setState(b, "T1", undefined, { last: "seen the heartbeat", rev: 3 }, NOW + 4, BIG).job.rev).toBe(4);
    // the same through the command line
    const { ctx, errs } = ctxFor(mkdtempSync(join(tmpdir(), "aihub-proto-cwd-")), fakeFetch([]).fn);
    ctx.now = () => NOW;
    ctx.env = { ...ctx.env, AIHUB_BOARD: "rev-demo" };
    expect(await main(["jobs", "add", "--task", "repo-a: build"], ctx)).toBe(0);
    expect(await main(["jobs", "update", "--job", "T1", "--last", "one"], ctx)).toBe(0);
    expect(await main(["jobs", "done", "--job", "T1", "--result", "late", "--rev", "1"], ctx)).toBe(1);
    expect(errs.at(-1)).toContain("T1 changed since you read it (you read rev 1, it is rev 2 now");
    expect(await main(["jobs", "done", "--job", "T1", "--result", "pushed", "--rev", "2"], ctx)).toBe(0);
    expect(await main(["jobs", "update", "--job", "T1", "--rev", "x"], ctx)).toBe(1);
    expect(errs.at(-1)).toContain("--rev is the rev you read");
  });

  it("8 processes x 25 writes on one job at the same time: rev ends at 201 (none lost) and every writer's field is there", async () => {
    const b = board();
    addJob(b, { task: "repo-a: build" }, NOW, BIG);
    const lib = bundle("jobs.ts", "jobs");
    const dir = mkdtempSync(join(tmpdir(), "aihub-proto-scripts-"));
    const script = join(dir, "write.cjs");
    writeFileSync(
      script,
      `const j = require(${JSON.stringify(lib)}); const [dir, n, at] = process.argv.slice(2); while (Date.now() < Number(at)) {} ` +
        `for (let i = 0; i < 25; i++) j.setState({ dir, label: "t" }, "T1", undefined, n === "0" ? { todo: "w0-" + i } : { last: "w" + n + "-" + i }, Date.now(), { cores: 64, freeBytes: 1e12 });`,
    );
    const at = String(Date.now() + 600);
    await runAll(Array.from({ length: 8 }, (_, n) => ({ file: script, args: [b.dir, String(n), at] })));
    const j = readJob(b, "T1")!;
    expect(j.rev).toBe(1 + 8 * 25);
    // the writer of todo and the writers of last never wiped each other's field
    expect(j.todo).toBe("w0-24");
    expect(j.last).toMatch(/^w[1-7]-24$/);
  }, 60_000);
});

describe("the rev of the run state: the CLI and the opencode plugin share one lock", () => {
  it("a write from an old read is refused; every write raises rev", () => {
    const file = join(tmp("aihub-proto-run-"), ".aihub-run-5.json");
    expect(writeState(file, { schema: 1, id: 5 })).toBe(1);
    const a = readState<{ rev?: number; label?: string }>(file, {});
    expect(writeState(file, { ...a, label: "first" })).toBe(2);
    expect(() => writeState(file, { ...a, label: "from the old read" })).toThrow(".aihub-run-5.json changed since it was read (rev 1, now rev 2); nothing was written");
    expect(readState<{ label?: string; rev?: number }>(file, {})).toMatchObject({ label: "first", rev: 2 });
  });

  it("4 CLI processes and 4 plugin-style processes each count 25 up in the same run file: 200, rev 200", async () => {
    const file = join(tmp("aihub-proto-run-"), ".aihub-run-6.json");
    writeFileSync(file, JSON.stringify({ schema: 1, id: 6, running: true, n: 0 }));
    const lib = bundle(join("e2e", "state.ts"), "state");
    const dir = mkdtempSync(join(tmpdir(), "aihub-proto-scripts-"));
    const cli = join(dir, "cli.cjs");
    writeFileSync(
      cli,
      `const s = require(${JSON.stringify(lib)}); const [file, at] = process.argv.slice(2); while (Date.now() < Number(at)) {} ` +
        `for (let i = 0; i < 25; i++) s.withStateLock(file, () => { const cur = s.readState(file, {}); cur.n = (cur.n || 0) + 1; s.writeState(file, cur); });`,
    );
    const plug = join(dir, "plugin.mjs");
    writeFileSync(
      plug,
      `import { readFileSync, renameSync, writeFileSync } from "node:fs"; const { withRunLock } = await import(${JSON.stringify(pathToFileURL(plugin2).href)}); ` +
        `const [file, at] = process.argv.slice(2); while (Date.now() < Number(at)) {} let ok = 0; ` +
        `while (ok < 25) { if (withRunLock(file, () => { const r = JSON.parse(readFileSync(file, "utf8")); r.n = (r.n || 0) + 1; r.rev = (Number(r.rev) || 0) + 1; writeFileSync(file + ".p" + process.pid, JSON.stringify(r)); renameSync(file + ".p" + process.pid, file); })) ok++; }`,
    );
    const at = String(Date.now() + 800);
    await runAll([...Array.from({ length: 4 }, () => ({ file: cli, args: [file, at] })), ...Array.from({ length: 4 }, () => ({ file: plug, args: [file, at] }))]);
    const r = JSON.parse(readFileSync(file, "utf8"));
    expect(r.n).toBe(200);
    expect(r.rev).toBe(200);
    expect(existsSync(`${file}.lock`)).toBe(false);
  }, 60_000);

  it("story progress and goal raise the rev of the run state", async () => {
    const { ctx } = ctxFor(mkdtempSync(join(tmpdir(), "aihub-proto-progress-")), fakeFetch([]).fn);
    ctx.now = () => NOW;
    expect(await main(["story", "progress", "--id", "41", "--step", "1", "--label", "Bouwen"], ctx)).toBe(0);
    expect(await main(["story", "progress", "--id", "41", "--step", "2", "--label", "Testen"], ctx)).toBe(0);
    const { stateFile } = await import("../src/lib/e2e/state.js");
    const file = stateFile(ctx, 41, "run");
    expect(readState<{ rev?: number; step?: number }>(file, {})).toMatchObject({ rev: 2, step: 2 });
    // a read does not write and takes no lock
    expect(await main(["story", "progress", "--id", "41"], ctx)).toBe(0);
    expect(readState<{ rev?: number }>(file, {}).rev).toBe(2);
    withStateLock(file, () => undefined);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });
});

describe("the owner of a job: a subagent (AIHUB_JOB) writes only its own job", () => {
  it("another job is refused with what the subagent can do; its own job, reading the board and the orchestrator always work", async () => {
    const { ctx, lines, errs } = ctxFor(mkdtempSync(join(tmpdir(), "aihub-proto-owner-")), fakeFetch([]).fn);
    ctx.now = () => NOW;
    const go = (a: string[], job?: string) => {
      ctx.env = { ...ctx.env, AIHUB_BOARD: "owner-demo", AIHUB_JOB: job ?? "" };
      return main(["jobs", ...a], ctx);
    };
    expect(await go(["add", "--task", "repo-a: build", "--agent", "aihub-repo", "--key", "repo:a"])).toBe(0);
    expect(await go(["add", "--task", "repo-a: tests", "--agent", "aihub-tests"])).toBe(0);
    expect(await go(["start"], "T1")).toBe(0);
    // T1's subagent touches T2: a fact with what it can do, nothing changed
    for (const a of [["update", "--job", "T2", "--last", "I did it"], ["done", "--job", "T2", "--result", "x"], ["start", "--job", "T2"], ["update", "--job", "T2", "--state", "failed"]]) {
      expect(await go(a, "T1"), a.join(" ")).toBe(1);
      expect(errs.at(-1)).toContain("T2 is not your job: you run as T1 (AIHUB_JOB=T1) and T2 belongs to aihub-tests; nothing was changed.");
      expect(errs.at(-1)).toContain("aihub jobs update --job T1 --last");
    }
    expect(await go(["list", "--json"], "T1")).toBe(0);
    const seen = JSON.parse(lines.at(-1)!).jobs as { id: string; state: string; last?: string; rev: number }[];
    expect(seen.find((j) => j.id === "T2")).toMatchObject({ state: "queued", rev: 1 });
    expect(seen.find((j) => j.id === "T2")!.last).toBeUndefined();
    // its own job
    expect(await go(["update", "--last", "tests green"], "T1")).toBe(0);
    expect(await go(["done", "--result", "pushed"], "T1")).toBe(0);
    // clearing the board is the orchestrator's
    expect(await go(["clear"], "T1")).toBe(1);
    expect(errs.at(-1)).toContain("clearing the board is for the orchestrator: you run as T1 (AIHUB_JOB=T1); nothing was removed");
    // the orchestrator (no AIHUB_JOB) changes any job
    expect(await go(["update", "--job", "T2", "--todo", "after T1"])).toBe(0);
    expect(await go(["clear"])).toBe(0);
    expect(lines.at(-1)).toBe("removed 1 done job(s) from the board owner-demo");
  });

  it("in the lib: `by` is checked against the job, a job without `by` is anyone's (the orchestrator, the user's answer)", () => {
    const b = board();
    addJob(b, { task: "repo-a: build" }, NOW, BIG);
    addJob(b, { task: "repo-b: build", agent: "aihub-repo" }, NOW, BIG);
    expect(() => setState(b, "T2", undefined, { last: "x", by: "T1" }, NOW, BIG)).toThrow("T2 is not your job: you run as T1 (AIHUB_JOB=T1) and T2 belongs to aihub-repo");
    expect(() => setState(b, "T1", undefined, { last: "x", by: "T2" }, NOW, BIG)).toThrow("T1 belongs to the orchestrator");
    expect(setState(b, "T2", undefined, { last: "mine", by: "T2" }, NOW, BIG).job.last).toBe("mine");
    expect(setState(b, "T1", undefined, { last: "orchestrator" }, NOW, BIG).job.last).toBe("orchestrator");
  });
});

describe("the opencode 2.0 plugin: the goal follow-up goes to the run's own session only", () => {
  type Act = { send: (sessionID: string, text: string) => void; later: (ms: number, fn: () => void) => void };
  const load = async () => (await import(pathToFileURL(plugin2).href)) as { onEvent: (d: string, s: Set<string>, e: unknown, a?: Act) => void };
  const setup = (over: Record<string, unknown> = {}) => {
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-9.json"), JSON.stringify({ schema: 1, id: 9, running: true, step: 2, total: 6, label: "Bouwen", steps: [], goal: { text: "PR with every criterion proven", state: "active" }, autopilot: true, ...over }));
    const sent: { to: string; text: string }[] = [];
    const act: Act = { send: (to, text) => void sent.push({ to, text }), later: (_ms, fn) => fn() };
    return { dir, sent, act, seen: new Set<string>(["ses_main", "ses_child"]) };
  };
  const run = (dir: string) => JSON.parse(readFileSync(join(dir, ".aihub-run-9.json"), "utf8"));
  const ended = (sessionID: string, id?: string) => ({ type: "session.execution.succeeded", ...(id ? { id } : {}), data: { sessionID } });

  it("a subagent's session that ends gets no follow-up and does not make the run wait; the main session does get it", async () => {
    const m = await load();
    const t = setup({ session: "ses_main" });
    m.onEvent(t.dir, t.seen, ended("ses_child", "e1"), t.act);
    m.onEvent(t.dir, t.seen, ended("ses_child", "e2"), t.act);
    expect(t.sent).toEqual([]);
    const after = run(t.dir);
    expect(after.waiting).toBeUndefined();
    expect(after.nudge).toBeUndefined();
    m.onEvent(t.dir, t.seen, ended("ses_main", "e3"), t.act);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].to).toBe("ses_main");
    expect(t.sent[0].text).toContain("The goal is not reached yet");
    expect(run(t.dir).nudge.count).toBe(1);
  });

  it("a run that does not know its session yet keeps the follow-up of before; every plugin write raises rev", async () => {
    const m = await load();
    const t = setup({ rev: 4 });
    m.onEvent(t.dir, t.seen, ended("ses_child", "e1"), t.act);
    expect(t.sent.map((s) => s.to)).toEqual(["ses_child"]);
    expect(run(t.dir).rev).toBe(5);
    expect(existsSync(join(t.dir, ".aihub-run-9.json.lock"))).toBe(false);
  });
});
