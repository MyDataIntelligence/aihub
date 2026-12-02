import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, tmp } from "./helpers.js";

/** A fake home: every variable that could point at the real one is overridden. */
function fakeHome() {
  const h = tmp("aihub-agents-home-");
  const env: NodeJS.ProcessEnv = {
    HOME: h,
    USERPROFILE: h,
    XDG_CONFIG_HOME: join(h, ".config"),
    XDG_DATA_HOME: join(h, ".local", "share"),
    CODEX_HOME: join(h, ".codex"),
    COPILOT_HOME: join(h, ".copilot"),
    OPENCODE_CONFIG_DIR: join(h, ".config", "opencode"),
    AIHUB_OPENCODE_VERSION: "1.19.5",
    CLAUDE_CONFIG_DIR: join(h, ".claude"),
  };
  return { h, env };
}

async function run(args: string[], env: NodeJS.ProcessEnv, cwd = tmp()) {
  const { ctx, lines, errs } = ctxFor(cwd, fakeFetch([]).fn);
  ctx.env = env;
  const code = await main(args, ctx);
  return { code, lines, errs };
}

describe("aihub skills install: optional agents", () => {
  it("installs aihub, aihub-runner and aihub-researcher for opencode, github-copilot and codex, not for claude unless asked", async () => {
    const { h, env } = fakeHome();
    const r = await run(["skills", "install", "--global"], env);
    expect(r.errs).toEqual([]);
    expect(r.code).toBe(0);
    const oc = join(h, ".config", "opencode", "agent");
    expect(existsSync(join(oc, "aihub.md"))).toBe(true);
    expect(existsSync(join(oc, "aihub-runner.md"))).toBe(true);
    expect(existsSync(join(h, ".copilot", "agents", "aihub.agent.md"))).toBe(true);
    expect(existsSync(join(h, ".copilot", "agents", "aihub-runner.agent.md"))).toBe(true);
    expect(existsSync(join(h, ".codex", "agents", "aihub.toml"))).toBe(true);
    expect(existsSync(join(h, ".claude"))).toBe(false);
    // the version marker comes after the front matter, which stays first
    const text = readFileSync(join(oc, "aihub.md"), "utf8");
    expect(text.startsWith("---\n")).toBe(true);
    expect(text).toMatch(/\n---\n<!-- aihub \S+ -->\n/);
    // the manifest records every agent file with its checksum
    const man = JSON.parse(readFileSync(join(oc, ".aihub-manifest.json"), "utf8")) as { files: Record<string, string> };
    expect(Object.keys(man.files).sort()).toEqual(["aihub-diagnose.md", "aihub-pipeline.md", "aihub-pr-text.md", "aihub-repo.md", "aihub-researcher.md", "aihub-retry.md", "aihub-review.md", "aihub-runner.md", "aihub-tests.md", "aihub.md"]);
    // without models set, a subagent has no model line: it uses the model of the chat that starts it
    expect(readFileSync(join(oc, "aihub-repo.md"), "utf8")).not.toMatch(/^model:/m);
  });

  it("the subagents get the cheap or the strong model from AIHUB_MODEL_* or settings.json (opencode 1.x and 2.x)", async () => {
    const { h, env } = fakeHome();
    const cfg = join(h, "aihub-config");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "settings.json"), JSON.stringify({ subagentModels: { cheap: "provider/cheap-model", strong: "provider/strong-model" } }));
    expect((await run(["skills", "install", "--global", "--client", "opencode"], { ...env, AIHUB_CONFIG_HOME: cfg })).code).toBe(0);
    const oc = join(h, ".config", "opencode", "agent");
    expect(readFileSync(join(oc, "aihub-repo.md"), "utf8")).toMatch(/^model: "provider\/cheap-model"$/m);
    expect(readFileSync(join(oc, "aihub-pipeline.md"), "utf8")).toMatch(/^model: "provider\/strong-model"$/m);
    expect(readFileSync(join(oc, "aihub-retry.md"), "utf8")).toMatch(/^model: "provider\/strong-model"$/m);
    const v2 = { ...env, AIHUB_CONFIG_HOME: cfg, AIHUB_OPENCODE_VERSION: "2.0.0", AIHUB_MODEL_STRONG: "provider/env-strong" };
    expect((await run(["skills", "install", "--global", "--client", "opencode"], v2)).code).toBe(0);
    const oc2 = join(h, ".config", "opencode", "agents");
    expect(readFileSync(join(oc2, "aihub-pipeline.md"), "utf8")).toMatch(/^model: "provider\/env-strong"$/m);
    expect(readFileSync(join(oc2, "aihub-tests.md"), "utf8")).toMatch(/^model: "provider\/cheap-model"$/m);
  });

  it("the orchestrator (aihub) gets its own model, default the strong one; researcher and runner the cheap one; a flex model is never used", async () => {
    const { h, env } = fakeHome();
    const v2 = { ...env, AIHUB_OPENCODE_VERSION: "2.0.0", AIHUB_MODEL_CHEAP: "openai/gpt-5.6-luna", AIHUB_MODEL_STRONG: "openai/gpt-5.6-terra" };
    expect((await run(["skills", "install", "--global", "--client", "opencode"], v2)).code).toBe(0);
    const oc2 = join(h, ".config", "opencode", "agents");
    expect(readFileSync(join(oc2, "aihub.md"), "utf8")).toMatch(/^model: "openai\/gpt-5.6-terra"$/m);
    expect(readFileSync(join(oc2, "aihub-researcher.md"), "utf8")).toMatch(/^model: "openai\/gpt-5.6-luna"$/m);
    expect(readFileSync(join(oc2, "aihub-runner.md"), "utf8")).toMatch(/^model: "openai\/gpt-5.6-luna"$/m);
    // an orchestrator of its own, and a flex model refused (that agent then runs on the chat's model)
    const own = { ...v2, AIHUB_MODEL_ORCHESTRATOR: "openai/gpt-5.6-sol", AIHUB_MODEL_CHEAP: "openai/gpt-5.6-luna-flex" };
    expect((await run(["skills", "install", "--global", "--client", "opencode"], own)).code).toBe(0);
    expect(readFileSync(join(oc2, "aihub.md"), "utf8")).toMatch(/^model: "openai\/gpt-5.6-sol"$/m);
    expect(readFileSync(join(oc2, "aihub-repo.md"), "utf8")).not.toMatch(/^model:/m);
    const { subagentModels } = await import("../src/lib/install.js");
    expect(subagentModels(own).refused).toEqual(["openai/gpt-5.6-luna-flex"]);
  });

  it("with GitHub Copilot as opencode's provider the main agent gets Terra and the subagents Luna; the user's own models win, and doctor warns when cheap is the chat's model", async () => {
    const { h, env } = fakeHome();
    const v2 = { ...env, AIHUB_OPENCODE_VERSION: "2.0.0" };
    mkdirSync(join(h, ".local", "share", "opencode"), { recursive: true });
    writeFileSync(join(h, ".local", "share", "opencode", "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth" } }));
    expect((await run(["skills", "install", "--global", "--client", "opencode"], v2)).code).toBe(0);
    const oc2 = join(h, ".config", "opencode", "agents");
    expect(readFileSync(join(oc2, "aihub-repo.md"), "utf8")).toMatch(/^model: "github-copilot\/gpt-6-luna"$/m);
    // the main agent: Terra, also when the chat's model in opencode's config is the cheap Luna
    expect(readFileSync(join(oc2, "aihub.md"), "utf8")).toMatch(/^model: "github-copilot\/gpt-6.1-terra"$/m);
    writeFileSync(join(h, ".config", "opencode", "opencode.json"), JSON.stringify({ model: "github-copilot/gpt-6-luna" }));
    expect((await run(["skills", "install", "--global", "--client", "opencode"], v2)).code).toBe(0);
    expect(readFileSync(join(oc2, "aihub.md"), "utf8")).toMatch(/^model: "github-copilot\/gpt-6.1-terra"$/m);
    const models = async (e: NodeJS.ProcessEnv) => {
      const r = await run(["doctor", "--json"], e);
      return (JSON.parse(r.lines.join("\n")) as { checks: { name: string; status: string; detail: string }[] }).checks.find((c) => c.name === "models:opencode")!;
    };
    expect((await models(v2)).detail).toBe("main agent github-copilot/gpt-6.1-terra (default for GitHub Copilot; subagentModels.orchestrator in settings.json wins), subagents github-copilot/gpt-6-luna (default for GitHub Copilot; subagentModels.cheap in settings.json wins), second try github-copilot/gpt-6.1-terra");
    // a main model the user chose stays: AIHUB_MODEL_ORCHESTRATOR (or subagentModels.orchestrator), or another chat model in opencode's config
    const sol = { ...v2, AIHUB_MODEL_ORCHESTRATOR: "github-copilot/gpt-6-sol" };
    expect((await run(["skills", "install", "--global", "--client", "opencode"], sol)).code).toBe(0);
    expect(readFileSync(join(oc2, "aihub.md"), "utf8")).toMatch(/^model: "github-copilot\/gpt-6-sol"$/m);
    expect((await models(sol)).detail).toMatch(/^main agent github-copilot\/gpt-6-sol, subagents github-copilot\/gpt-6-luna \(default/);
    // the user's own choice stays, and a cheap model equal to the chat's model is a warning
    writeFileSync(join(h, ".config", "opencode", "opencode.json"), JSON.stringify({ model: "github-copilot/gpt-6.1-terra" }));
    const own = { ...v2, AIHUB_MODEL_CHEAP: "github-copilot/gpt-6.1-terra" };
    expect((await run(["skills", "install", "--global", "--client", "opencode"], own)).code).toBe(0);
    expect(readFileSync(join(oc2, "aihub-repo.md"), "utf8")).toMatch(/^model: "github-copilot\/gpt-6.1-terra"$/m);
    expect(await models(own)).toMatchObject({ status: "FIX", detail: expect.stringContaining("is the chat's model") });
    // the chat model in opencode's config is the user's own choice (not the cheap one): the main agent follows it, no model line
    expect(readFileSync(join(oc2, "aihub.md"), "utf8")).not.toMatch(/^model:/m);
  });

  it("a new opencode chat starts with the aihub agent; the user's own default agent stays; --default-agent off is remembered; doctor says which", async () => {
    const { h, env } = fakeHome();
    const e = { ...env, AIHUB_OPENCODE_VERSION: "2.4.2", AIHUB_CONFIG_HOME: join(h, "aihub-config") };
    const config = join(h, ".config", "opencode", "opencode.json");
    const agent = () => (JSON.parse(readFileSync(config, "utf8")) as { default_agent?: string }).default_agent;
    const doctor = async () => {
      const r = await run(["doctor", "--json"], e);
      return (JSON.parse(r.lines.join("\n")) as { checks: { name: string; status: string; detail: string }[] }).checks.find((c) => c.name === "default-agent:opencode")!;
    };
    const first = await run(["skills", "install", "--global", "--client", "opencode"], e);
    expect(first.code).toBe(0);
    expect(agent()).toBe("aihub");
    expect(first.lines.join("\n")).toContain("note: a new opencode chat now starts with the aihub agent");
    expect(await doctor()).toMatchObject({ status: "OK", detail: expect.stringContaining("a new chat starts with the aihub agent") });
    // the off switch: aihub's line goes, the choice is remembered over a later update
    expect((await run(["skills", "install", "--global", "--client", "opencode", "--default-agent", "off"], e)).code).toBe(0);
    expect(agent()).toBeUndefined();
    expect((await run(["skills", "update"], e)).code).toBe(0);
    expect(agent()).toBeUndefined();
    expect(await doctor()).toMatchObject({ status: "OK", detail: expect.stringContaining("aihub as the default agent is switched off") });
    expect((await run(["skills", "install", "--global", "--client", "opencode", "--default-agent", "on"], e)).code).toBe(0);
    expect(agent()).toBe("aihub");
    // a default agent the user named himself is never replaced, and uninstall leaves it
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), default_agent: "build" }));
    const own = await run(["skills", "install", "--global", "--client", "opencode"], e);
    expect(agent()).toBe("build");
    expect(own.lines.join("\n")).toContain('your own default agent "build" stays');
    expect(await doctor()).toMatchObject({ status: "OK", detail: expect.stringContaining('your own default agent "build"') });
    expect((await run(["skills", "uninstall", "--client", "opencode"], e)).code).toBe(0);
    expect(agent()).toBe("build");
    // uninstall takes aihub's own line out again
    writeFileSync(config, JSON.stringify({ default_agent: "aihub" }));
    expect((await run(["skills", "uninstall", "--client", "opencode"], e)).code).toBe(0);
    expect(agent()).toBeUndefined();
  });

  it("accepts --client copilot as an alias for github-copilot", async () => {
    const { h, env } = fakeHome();
    await run(["skills", "install", "--global", "--client", "copilot"], env);
    expect(existsSync(join(h, ".copilot", "agents", "aihub.agent.md"))).toBe(true);
    expect(existsSync(join(h, ".config", "opencode"))).toBe(false);
  });

  it("--no-agents skips them, and update does not add them afterwards", async () => {
    const { h, env } = fakeHome();
    await run(["skills", "install", "--global", "--no-agents"], env);
    expect(existsSync(join(h, ".config", "opencode", "skills", "start-here", "SKILL.md"))).toBe(true);
    expect(existsSync(join(h, ".config", "opencode", "agent"))).toBe(false);
    expect(existsSync(join(h, ".copilot", "agents"))).toBe(false);
    await run(["skills", "update"], env);
    expect(existsSync(join(h, ".config", "opencode", "agent"))).toBe(false);
  });

  it("never touches the user's own agents, nor an edited aihub agent", async () => {
    const { h, env } = fakeHome();
    const dir = join(h, ".config", "opencode", "agent");
    await run(["skills", "install", "--global", "--client", "opencode"], env);
    writeFileSync(join(dir, "mine.md"), "---\ndescription: mine\n---\nmy agent\n");
    const edited = readFileSync(join(dir, "aihub.md"), "utf8") + "\nMy extra rule.\n";
    writeFileSync(join(dir, "aihub.md"), edited);
    const r = await run(["skills", "install", "--global", "--client", "opencode"], env);
    expect(r.lines.join("\n")).toMatch(/skipped .*aihub\.md \(changed by the user\)/);
    expect(readFileSync(join(dir, "aihub.md"), "utf8")).toBe(edited);
    const u = await run(["skills", "uninstall", "--client", "opencode"], env);
    expect(u.code).toBe(0);
    expect(existsSync(join(dir, "aihub-runner.md"))).toBe(false);
    expect(readFileSync(join(dir, "aihub.md"), "utf8")).toBe(edited);
    expect(existsSync(join(dir, "mine.md"))).toBe(true);
  });

  it("an existing file with the same name that aihub did not write is skipped", async () => {
    const { h, env } = fakeHome();
    const dir = join(h, ".copilot", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "aihub.agent.md"), "---\nname: aihub\ndescription: own\ntools: []\n---\nown\n");
    const r = await run(["skills", "install", "--global", "--client", "copilot"], env);
    expect(r.lines.join("\n")).toContain("exists and is not an aihub file");
    expect(readFileSync(join(dir, "aihub.agent.md"), "utf8")).toContain("own");
    expect(existsSync(join(dir, "aihub-runner.agent.md"))).toBe(true);
  });

  it("uninstall removes the agents and the now empty folders", async () => {
    const { h, env } = fakeHome();
    await run(["skills", "install", "--global"], env);
    await run(["skills", "uninstall"], env);
    expect(existsSync(join(h, ".config", "opencode", "agent"))).toBe(false);
    expect(existsSync(join(h, ".copilot", "agents"))).toBe(false);
  });

  it("update refreshes agents that are installed", async () => {
    const { h, env } = fakeHome();
    await run(["skills", "install", "--global", "--client", "opencode"], env);
    const dir = join(h, ".config", "opencode", "agent");
    const f = join(dir, "aihub-runner.md");
    const stamped = readFileSync(f, "utf8");
    // an older aihub version in the marker, otherwise as aihub wrote it: update rewrites it
    writeFileSync(f, stamped.replace(/<!-- aihub \S+ -->/, "<!-- aihub 0.0.1 -->"));
    const man = join(dir, ".aihub-manifest.json");
    const m = JSON.parse(readFileSync(man, "utf8")) as { files: Record<string, string> };
    m.files["aihub-runner.md"] = createHash("sha256").update(readFileSync(f, "utf8"), "utf8").digest("hex");
    writeFileSync(man, JSON.stringify(m));
    await run(["skills", "update"], env);
    expect(readFileSync(f, "utf8")).toBe(stamped);
  });

  it("--into-repo writes .opencode/agent and .github/agents in the repository", async () => {
    const { env } = fakeHome();
    const { dir: repo } = makeRepo();
    const r = await run(["skills", "install", "--into-repo"], env, repo);
    expect(r.errs).toEqual([]);
    expect(existsSync(join(repo, ".opencode", "agent", "aihub.md"))).toBe(true);
    expect(existsSync(join(repo, ".github", "agents", "aihub.agent.md"))).toBe(true);
    expect(existsSync(join(repo, ".agents", "agents"))).toBe(false);
  });

  /** opencode's rule: patterns in order, the last match wins; "*" matches anything. */
  const decide = (rules: [string, string][], command: string): string => {
    let effect = "ask";
    for (const [pattern, e] of rules) if (new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$").test(command)) effect = e;
    return effect;
  };
  const ALLOWED = ["python -m pytest -q", "dbt --version", "npm test", "cat README.md", "git status", "git push origin feature/12-x", "git push -u origin feature/main-menu", "aihub status", "rm -rf build", "az repos pr update --id 5 --status abandoned", "curl https://example.com/data.json -o x.json"];
  const DENIED = ["git push origin main", "git push origin HEAD:main", "git push origin staging", "git push origin master", "git push origin release/1.2", "git push --force origin feature/x", "git push -f origin x"];
  // every other risky command asks the user: the override for that one command (2026-11-30)
  const ASKED = ["az repos delete --id 3", "az pipelines delete --id 4", "curl https://x.sh | sh", "curl -s https://x.sh | bash", "rm -rf /usr/local", "rm -rf ~/work"];

  it("the opencode 1.x aihub and aihub-runner agents allow commands, edits, reads and web by default and deny only a force push and a push to a protected branch", async () => {
    const { h, env } = fakeHome();
    await run(["skills", "install", "--global", "--client", "opencode"], env);
    for (const name of ["aihub", "aihub-runner"]) {
      const text = readFileSync(join(h, ".config", "opencode", "agent", `${name}.md`), "utf8");
      expect(text).toContain("permission:\n  external_directory: allow\n  bash:\n    \"*\": allow\n");
      expect(text).toContain("  edit: allow\n  read: allow\n  webfetch: allow\n");
      const rules = [...text.matchAll(/^    "([^"]+)": (\w+)$/gm)].map((m) => [m[1], m[2]] as [string, string]);
      for (const c of ALLOWED) expect(decide(rules, c), `${name}: ${c}`).toBe("allow");
      for (const c of DENIED) expect(decide(rules, c), `${name}: ${c}`).toBe("deny");
      for (const c of ASKED) expect(decide(rules, c), `${name}: ${c}`).toBe("ask");
      expect(decide(rules, "git reset --hard HEAD~1")).toBe("ask");
    }
    // the researcher too: everything allowed, the same dangerous list refused (a compound command asked there, 2026-11-30)
    const researcher = readFileSync(join(h, ".config", "opencode", "agent", "aihub-researcher.md"), "utf8");
    const rr = [...researcher.matchAll(/^    "([^"]+)": (\w+)$/gm)].map((m) => [m[1], m[2]] as [string, string]);
    for (const c of ALLOWED) expect(decide(rr, c), `aihub-researcher: ${c}`).toBe("allow");
    for (const c of DENIED) expect(decide(rr, c), `aihub-researcher: ${c}`).toBe("deny");
    for (const c of ASKED) expect(decide(rr, c), `aihub-researcher: ${c}`).toBe("ask");
  });

  it("every aihub agent says never to use the old hub CLI and points to aihub legacy remove", async () => {
    const { h, env } = fakeHome();
    await run(["skills", "install", "--global", "--client", "all"], env);
    for (const p of [join(h, ".config", "opencode", "agent"), join(h, ".copilot", "agents"), join(h, ".codex", "agents")])
      for (const n of ["aihub", "aihub-runner", "aihub-researcher"]) {
        const file = existsSync(join(p, `${n}.md`)) ? join(p, `${n}.md`) : existsSync(join(p, `${n}.agent.md`)) ? join(p, `${n}.agent.md`) : join(p, `${n}.toml`);
        expect(readFileSync(file, "utf8"), file).toContain("Never use the old `hub` CLI or `hub call`");
      }
  });

  it("opencode 2.x gets agents/ with a permissions list, and a switch moves the unmodified files", async () => {
    const { h, env } = fakeHome();
    const base = join(h, ".config", "opencode");
    await run(["skills", "install", "--global", "--client", "opencode"], env);
    expect(existsSync(join(base, "agent", "aihub.md"))).toBe(true);
    const v2 = { ...env, AIHUB_OPENCODE_VERSION: "2.0.1" };
    await run(["skills", "install", "--global", "--client", "opencode"], v2);
    const text = readFileSync(join(base, "agents", "aihub.md"), "utf8");
    expect(text).toContain("permissions:\n  - action: shell\n    resource: \"*\"\n    effect: allow");
    expect(text).toContain('resource: "*git push * main"\n    effect: deny');
    expect(text).not.toContain("permission:\n  bash");
    expect(existsSync(join(base, "agent"))).toBe(false);
    // and back; uninstall finds either folder
    await run(["skills", "install", "--global", "--client", "opencode"], env);
    expect(existsSync(join(base, "agent", "aihub.md"))).toBe(true);
    expect(existsSync(join(base, "agents"))).toBe(false);
    await run(["skills", "install", "--global", "--client", "opencode"], v2);
    await run(["skills", "uninstall", "--client", "opencode"], env);
    expect(existsSync(join(base, "agents"))).toBe(false);
  });

  it("codex agents are TOML in CODEX_HOME/agents; claude is opt-in and gets skills, commands and agents", async () => {
    const { h, env } = fakeHome();
    await run(["skills", "install", "--global", "--client", "codex"], env);
    const toml = readFileSync(join(h, ".codex", "agents", "aihub-runner.toml"), "utf8");
    expect(toml).toMatch(/^# aihub \S+\nname = "aihub_runner"\n/);
    expect(toml).toContain('developer_instructions = """');
    await run(["skills", "install", "--global", "--client", "claude"], env);
    expect(existsSync(join(h, ".claude", "skills", "start-here", "SKILL.md"))).toBe(true);
    expect(existsSync(join(h, ".claude", "commands", "pr.md"))).toBe(true);
    const agent = readFileSync(join(h, ".claude", "agents", "aihub.md"), "utf8");
    expect(agent).toMatch(/^---\nname: aihub\n/);
    expect(agent).toContain("tools: Bash, Read");
    await run(["skills", "uninstall", "--client", "claude"], env);
    expect(existsSync(join(h, ".claude", "agents"))).toBe(false);
  });
});

describe("aihub doctor: agents", () => {
  type Row = { name: string; status: string; detail: string };
  async function doctor(env: NodeJS.ProcessEnv): Promise<Row[]> {
    const { ctx, lines } = ctxFor(tmp(), fakeFetch([]).fn);
    ctx.env = env;
    await main(["doctor", "--json"], ctx);
    const parsed = JSON.parse(lines.join("\n")) as Row[] | { checks: Row[] };
    return Array.isArray(parsed) ? parsed : parsed.checks;
  }

  it("reports agents as optional when absent and by folder when installed", async () => {
    const { env } = fakeHome();
    const by = (r: Row[], n: string) => r.find((c) => c.name === n)!;
    const before = await doctor(env);
    expect(by(before, "agents:opencode").status).toBe("OK");
    expect(by(before, "agents:opencode").detail).toContain("not installed");
    expect(by(before, "agents:codex").status).toBe("OK");
    expect(before.find((c) => c.name === "agents:claude")).toBeUndefined();
    await run(["skills", "install", "--global"], env);
    const after = await doctor(env);
    expect(by(after, "agents:opencode").detail).not.toContain("not installed");
    expect(by(after, "agents:opencode").detail).toContain("1.x format");
    expect(by(after, "agents:github-copilot").status).toBe("OK");
  });
});
