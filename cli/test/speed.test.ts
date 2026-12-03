import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { worktreeRootOf } from "../src/lib/repoSet.js";
import { countTrace, type FetchProbe, type SpeedFacts } from "../src/lib/speed.js";
import type { Runner } from "../src/lib/perfApply.js";

const dir = (...p: string[]) => {
  const d = join(mkdtempSync(join(tmpdir(), "aihub-speed-")), ...p);
  mkdirSync(d, { recursive: true });
  return d;
};

const facts = (over: Partial<SpeedFacts> = {}): SpeedFacts => {
  const repo = dir("src", "test-project");
  return {
    platform: "win32",
    osBuild: 26200,
    aihubStartMs: 1400,
    gitStartMs: 480,
    repo,
    fetch: { processes: 33, helperProcesses: 30, ms: 3100, ok: true },
    signIn: { on: false, tokenAtHand: true, azureDevOpsOrigin: true },
    defender: { mode: "Normal", realtime: true, managedByPolicy: false },
    devDrives: [],
    places: { repos: [repo], npmCache: dir("cache", "npm"), pipCache: dir("cache", "pip"), aihubConfig: dir("cfg", "aihub"), aihubHome: dir("home", ".aihub") },
    home: "C:\\Users\\dev",
    ...over,
  };
};

async function speed(args: string[], hooks: { facts: () => SpeedFacts; probe?: (r: string, s: boolean, n: boolean) => FetchProbe; run?: Runner }, env: NodeJS.ProcessEnv) {
  const lines: string[] = [];
  const ctx = { cwd: ".", env, fetch, out: (l: string) => lines.push(l), err: (l: string) => lines.push(`ERR ${l}`), speed: hooks } as never;
  const code = await main(["speed", ...args], ctx);
  return { code, text: lines.join("\n") };
}

const envOf = () => ({ AIHUB_HOME: dir("aihub-home"), AIHUB_CONFIG_HOME: dir("aihub-config") });
const settings = (env: { AIHUB_CONFIG_HOME: string }) => JSON.parse(readFileSync(join(env.AIHUB_CONFIG_HOME, "settings.json"), "utf8")) as Record<string, unknown>;

describe("aihub speed check", () => {
  it("says per point what was measured and what helps, without a user name in the paths", async () => {
    const f = facts({ places: { ...facts().places, repos: ["C:\\Users\\dev\\source\\test-project"] } });
    const r = await speed(["check"], { facts: () => f }, envOf());
    expect(r.code, r.text).toBe(0);
    expect(r.text).toMatch(/git start\s+480 ms\n\s+-> slow/);
    expect(r.text).toMatch(/git fetch\s+33 processes, of which 30 for signing in \(Git Credential Manager\), 3\.1 s\n\s+-> aihub speed fix: git signs in with aihub's own token/);
    expect(r.text).toMatch(/antivirus\s+Microsoft Defender, real-time on\n\s+-> aihub speed fix --defender: \d folder\(s\)/);
    expect(r.text).toMatch(/Dev Drive\s+none\n\s+-> create one yourself: Settings > System > Storage/);
    expect(r.text).toContain("repository   ~\\source\\test-project");
    expect(r.text).not.toContain("C:\\Users\\dev");
  });

  it("sends the user to IT when another antivirus is in charge", async () => {
    const r = await speed(["check"], { facts: () => facts({ defender: { mode: "Passive", realtime: false, managedByPolicy: true } }) }, envOf());
    expect(r.text).toMatch(/another antivirus is in charge \(Defender: Passive\)\n\s+-> aihub cannot add exclusions there: ask IT/);
  });
});

describe("aihub speed fix: git signs in with aihub's token", () => {
  it("only shows the plan without --yes; with --yes tests the token, switches it on, measures again; --undo puts it back", async () => {
    const env = envOf();
    const f = facts();
    const calls: string[] = [];
    const probe = (_r: string, signIn: boolean, noHelper: boolean): FetchProbe => (calls.push(`${signIn}/${noHelper}`), { processes: 3, helperProcesses: 0, ms: 600, ok: true });
    const plan = await speed(["fix"], { facts: () => f, probe }, env);
    expect(plan.text).toMatch(/would change \(nothing changed yet\)/);
    expect(plan.text).toContain("aihub speed fix --yes");
    expect(calls).toEqual([]);
    const done = await speed(["fix", "--yes"], { facts: () => f, probe }, env);
    expect(done.code, done.text).toBe(0);
    expect(calls).toEqual(["true/true", "true/false"]); // the token alone first, then the normal fetch
    expect(done.text).toContain("git fetch before: 33 processes (30 for signing in), 3100 ms; now: 3 processes (0 for signing in), 600 ms");
    expect(settings(env).gitSignInWithAihubToken).toBe(true);
    const undo = await speed(["fix", "--undo", "--yes"], { facts: () => f }, env);
    expect(undo.text).toContain("aihub settings put back: gitSignInWithAihubToken");
    expect(settings(env).gitSignInWithAihubToken).toBeUndefined();
  });

  it("keeps it off when Azure DevOps refuses the token, and switches it back off when the fetch fails with it", async () => {
    const env = envOf();
    const refused = await speed(["fix", "--yes"], { facts: () => facts(), probe: () => ({ processes: 3, helperProcesses: 0, ms: 400, ok: false, error: "Authentication failed" }) }, env);
    expect(refused.text).toMatch(/not switched on, Azure DevOps refused the token \(Authentication failed\)/);
    let n = 0;
    const second = await speed(["fix", "--yes"], { facts: () => facts(), probe: () => (n++ ? { processes: 3, helperProcesses: 0, ms: 400, ok: false, error: "timeout" } : { processes: 3, helperProcesses: 0, ms: 400, ok: true }) }, env);
    expect(second.text).toContain("switched back off, the fetch failed with it (timeout)");
    expect(settings(env).gitSignInWithAihubToken).toBe(false);
  });
});

describe("aihub speed fix --defender", () => {
  it("excludes only narrow folders with one administrator command, checks them, and --undo removes exactly those", async () => {
    const env = envOf();
    const f = facts({ signIn: { on: true, tokenAtHand: true, azureDevOpsOrigin: true }, places: { ...facts().places, repos: [...facts().places.repos, "C:\\", "C:\\Users\\dev"] } });
    const ran: [string, boolean][] = [];
    const run: Runner = (c, admin) => (ran.push([c, admin]), { ok: true, output: "" });
    const plan = await speed(["fix", "--defender"], { facts: () => f, run }, env);
    expect(plan.text).toMatch(/WARNING: malware inside them is no longer caught\. Only do this if your employer's security policy allows it/);
    expect(ran).toEqual([]);
    const done = await speed(["fix", "--defender", "--yes"], { facts: () => f, run }, env);
    expect(done.code, done.text).toBe(0);
    expect(ran).toHaveLength(1); // one UAC prompt
    const [cmd, admin] = ran[0];
    expect(admin).toBe(true);
    expect(cmd).toMatch(/^Add-MpPreference -ExclusionPath '.+'; \$x = @\(\(Get-MpPreference\)\.ExclusionPath\)/);
    expect(cmd).not.toMatch(/ExclusionProcess|ExclusionExtension|'C:\\'|'C:\\Users\\dev'/);
    for (const p of [f.places.npmCache, f.places.pipCache, f.places.aihubConfig, f.places.repos[0]]) expect(cmd).toContain(`'${p}'`);
    expect(done.text).toContain("excluded and checked with Get-MpPreference");
    await speed(["fix", "--undo", "--yes"], { facts: () => f, run }, env);
    expect(ran[1][0]).toMatch(/^Remove-MpPreference -ExclusionPath /);
    expect(ran[1][1]).toBe(true);
  });

  it("says 'ask IT' when the exclusions do not take (managed centrally)", async () => {
    const r = await speed(["fix", "--defender", "--yes"], { facts: () => facts({ signIn: { on: true, tokenAtHand: true, azureDevOpsOrigin: true } }), run: () => ({ ok: false, output: "administrator command exit code 3" }) }, envOf());
    expect(r.text).toMatch(/did not take: Defender is managed centrally\. Ask IT to exclude these folders/);
  });
});

describe("aihub speed fix with a Dev Drive", () => {
  it("puts new worktrees and the caches on it, and prints the move commands for a repository", async () => {
    const env = envOf();
    const f = facts({ devDrives: ["D:\\"], signIn: { on: true, tokenAtHand: true, azureDevOpsOrigin: true } });
    const ran: string[] = [];
    const r = await speed(["fix", "--yes"], { facts: () => f, run: (c) => (ran.push(c), { ok: true, output: "" }) }, env);
    expect(r.code, r.text).toBe(0);
    expect(settings(env).worktreesFolder).toBe("D:\\worktrees");
    expect(ran.some((c) => /^npm config set cache ".*caches.npm" --location=user$/.test(c))).toBe(true);
    expect(ran.some((c) => /^setx PIP_CACHE_DIR ".*caches.pip"$/.test(c))).toBe(true);
    expect(worktreeRootOf({}, undefined, env)).toMatch(/worktrees$/);
  });
});

describe("aihub speed: git's own settings for large repositories", () => {
  const big = { path: "C:\\git\\test-project-large", files: 12000, statusMs: 850, settings: {}, commitGraph: false, maintenance: false };
  const small = { path: "C:\\git\\test-project", files: 40, statusMs: 90, settings: {}, commitGraph: false, maintenance: false };
  const ok = { on: true, tokenAtHand: true, azureDevOpsOrigin: true };

  it("check names what is off in a large repository only, and the JSON gives the fix commands", async () => {
    const f = facts({ gitRepos: [big, small], signIn: ok, defender: { mode: "Passive", realtime: false, managedByPolicy: false } });
    const r = await speed(["check"], { facts: () => f }, envOf());
    expect(r.text).toMatch(/git status\s+test-project-large: 12000 files, git status 850 ms; off: FSMonitor, untracked cache, index v4 \(feature\.manyFiles\), commit-graph after fetch, commit-graph, git maintenance\n\s+-> aihub speed fix: switches them on in this repository \(FSMonitor runs one light background process per repository\)/);
    expect(r.text).toMatch(/git status\s+test-project: 40 files, git status 90 ms: fine/);
    // a small repository whose git status is slow only because every git start is slow (antivirus) is not "large"
    const slowStart = await speed(["check"], { facts: () => facts({ gitStartMs: 500, gitRepos: [{ ...small, statusMs: 700 }], signIn: ok }) }, envOf());
    expect(slowStart.text).toMatch(/git status 700 ms: fine/);
    const j = await speed(["check", "--json"], { facts: () => f }, envOf());
    expect(JSON.parse(j.text).fixes).toEqual(["aihub speed fix --yes"]);
    const none = await speed(["check", "--json"], { facts: () => facts({ gitRepos: [small], signIn: ok, defender: { mode: "Passive", realtime: false, managedByPolicy: false } }) }, envOf());
    expect(JSON.parse(none.text).fixes).toEqual([]);
  });

  it("fix switches them on per repository, measures git status again, and --undo takes back what it set", async () => {
    const env = envOf();
    const ran: string[] = [];
    const run: Runner = (c) => (ran.push(c), { ok: true, output: "" });
    const f = facts({ gitRepos: [{ ...big, settings: { "core.untrackedcache": "true" } }, small], signIn: ok });
    const r = await speed(["fix", "--yes"], { facts: () => f, run, statusMs: () => 120 }, env);
    expect(r.code, r.text).toBe(0);
    const q = '"C:\\git\\test-project-large"';
    expect(ran).toEqual([`git -C ${q} config core.fsmonitor true`, `git -C ${q} config feature.manyFiles true`, `git -C ${q} config fetch.writeCommitGraph true`, `git -C ${q} commit-graph write --reachable`, `git -C ${q} maintenance register`]);
    expect(r.text).toContain("git status before: 850 ms; now: 120 ms");
    ran.length = 0;
    await speed(["fix", "--undo", "--yes"], { facts: () => f, run }, env);
    expect(ran).toEqual([`git -C ${q} config --unset core.fsmonitor`, `git -C ${q} fsmonitor--daemon stop`, `git -C ${q} config --unset feature.manyFiles`, `git -C ${q} config --unset fetch.writeCommitGraph`, `git -C ${q} maintenance unregister`, `git -C ${q} config --unset maintenance.auto`, `git -C ${q} config --unset maintenance.strategy`]);
  });

  it("two repositories with the same folder name each keep their undo record, and an old-form record is still undone", async () => {
    const env = envOf();
    // written by an older aihub: the id was the folder name only
    const old = { id: "speed:git:test-project-old", title: "old", scope: "user", at: "2026-11-01T00:00:00.000Z", apply: [], revert: ["git -C old config --unset core.untrackedCache"] };
    writeFileSync(join(env.AIHUB_HOME, "perf-advisor.json"), JSON.stringify({ applied: [old] }), "utf8");
    const ran: string[] = [];
    const run: Runner = (c) => (ran.push(c), { ok: true, output: "" });
    const f = facts({ gitRepos: [{ ...big, path: "C:\\a\\test-project-large" }, { ...big, path: "C:\\b\\test-project-large" }], signIn: ok });
    await speed(["fix", "--yes"], { facts: () => f, run, statusMs: () => 120 }, env);
    ran.length = 0;
    await speed(["fix", "--undo", "--yes"], { facts: () => f, run }, env);
    expect(ran).toContain("git -C old config --unset core.untrackedCache");
    expect(ran).toContain('git -C "C:\\a\\test-project-large" maintenance unregister');
    expect(ran).toContain('git -C "C:\\b\\test-project-large" maintenance unregister');
  });
});

describe("counting the processes of a fetch from git's trace files", () => {
  it("counts git processes, the Credential Manager program and the git calls it makes", () => {
    const d = dir("trace");
    const ev = (sid: string, argv: string[], children: string[][] = []) =>
      [{ event: "version", sid }, { event: "start", sid, argv }, ...children.map((c) => ({ event: "child_start", sid, child_class: "dashed", argv: c }))].map((e) => JSON.stringify(e)).join("\n");
    writeFileSync(join(d, "1"), ev("a", ["git.exe", "fetch", "origin"], [["git", "remote-https", "origin"]]));
    writeFileSync(join(d, "2"), ev("a/b", ["git", "remote-https", "origin"], [["git-remote-https", "origin"]]));
    writeFileSync(join(d, "3"), ev("a/b/c", ["git-remote-https", "origin"], [["git credential-manager get"]]));
    writeFileSync(join(d, "4"), ev("a/b/c/d", ["git.exe", "credential-manager", "get"], [["git-credential-manager", "get"]]));
    for (let i = 0; i < 5; i++) writeFileSync(join(d, `g${i}`), ev(`a/b/c/d/e/${i}`, ["git.exe", "config", "--null", "--list"]));
    expect(countTrace(d)).toEqual({ processes: 10, helperProcesses: 7 });
  });
});

describe("aihub speed fix: one change that fails does not stop the others (audit 2026-12-03)", () => {
  const big = { path: "C:\\git\\test-project-large", files: 12000, statusMs: 850, settings: {}, commitGraph: true, maintenance: true };
  const ok = { on: true, tokenAtHand: true, azureDevOpsOrigin: true };

  it("a cache that cannot move still lets the git settings run; a half-applied change is recorded and can be undone", async () => {
    const env = envOf();
    const ran: string[] = [];
    // npm is not on the PATH here; the second git setting fails after the first one ran
    const run: Runner = (c) => (ran.push(c), /^npm /.test(c) || /feature\.manyFiles true/.test(c) ? { ok: false, output: "failed" } : { ok: true, output: "" });
    const f = facts({ devDrives: ["D:\\"], gitRepos: [big], signIn: ok });
    const r = await speed(["fix", "--yes"], { facts: () => f, run, statusMs: () => 120 }, env);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toMatch(/npm cache -> .*: stopped \(npm config set cache .* failed: failed\)/);
    expect(ran.some((c) => /^setx PIP_CACHE_DIR/.test(c))).toBe(true);
    expect(ran.some((c) => /config core\.fsmonitor true/.test(c))).toBe(true);
    expect(r.text).toMatch(/git settings in .*test-project-large: stopped \(.*2 command\(s\) before it ran and stay, undo/);
    ran.length = 0;
    const u = await speed(["fix", "--undo", "--yes"], { facts: () => f, run: (c) => (ran.push(c), /PIP_CACHE_DIR/.test(c) ? { ok: false, output: "denied" } : { ok: true, output: "" }) }, env);
    expect(u.code, u.text).toBe(0);
    expect(u.text).toMatch(/pip cache -> .*: not put back \(.*denied\); it stays recorded/);
    expect(ran.some((c) => /config --unset core\.fsmonitor/.test(c))).toBe(true);
  });
});
