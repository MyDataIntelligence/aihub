import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { opencodeServiceRuns } from "../src/lib/opencodePermission.js";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, tmp } from "./helpers.js";
import { permissionState, skillsPattern } from "../src/lib/opencodePermission.js";

async function router(args: string[], env: NodeJS.ProcessEnv) {
  const { ctx, lines, errs } = ctxFor(tmp(), fakeFetch([]).fn);
  ctx.env = env;
  const code = await main(args, ctx);
  return { code, lines, errs };
}

function fakeHome() {
  const h = tmp("aihub-home-");
  // the aihub config folder inside the fake home too, so every command of a test (also doctor) sees the same folders
  const env: NodeJS.ProcessEnv = { HOME: h, USERPROFILE: h, AIHUB_CONFIG_HOME: join(h, ".config", "aihub") };
  const cfgDir = join(h, ".config", "opencode");
  const proposals = `${join(h, ".config", "aihub", "stories", "proposals").split("\\").join("/")}/**`;
  return { h, env, cfgDir, cfg: join(cfgDir, "opencode.json"), pattern: skillsPattern(join(cfgDir, "skills")), proposals };
}

const read = (f: string) => JSON.parse(readFileSync(f, "utf8"));

describe("aihub skills install --client opencode sets a scoped external_directory permission", () => {
  it("creates opencode.json with an allow for the skills folder only", async () => {
    const t = fakeHome();
    const r = await router(["skills", "install", "--client", "opencode"], t.env);
    expect(r.code).toBe(0);
    expect(r.lines.join("\n")).toContain("permission");
    expect(read(t.cfg).permission.external_directory).toEqual({ [t.pattern]: "allow", [t.proposals]: "allow" });
    expect(t.proposals.endsWith("/aihub/stories/proposals/**")).toBe(true);
    expect(t.pattern.endsWith("/skills/**")).toBe(true);
    expect(JSON.stringify(read(t.cfg))).not.toContain('"external_directory":"allow"');
  });

  it("keeps the other keys, turns a string rule into the * rule, and is idempotent", async () => {
    const t = fakeHome();
    mkdirSync(t.cfgDir, { recursive: true });
    writeFileSync(t.cfg, JSON.stringify({ model: "openai/x", permission: { bash: "ask", external_directory: "ask" } }));
    await router(["skills", "install", "--client", "opencode"], t.env);
    const once = read(t.cfg);
    expect(once.model).toBe("openai/x");
    expect(once.permission.bash).toBe("ask");
    expect(once.permission.external_directory).toEqual({ "*": "ask", [t.pattern]: "allow", [t.proposals]: "allow" });
    const r2 = await router(["skills", "install", "--client", "opencode"], t.env);
    expect(read(t.cfg)).toEqual(once);
    expect(r2.lines.join("\n")).toMatch(/permission\n\s+created 0, updated 0, unchanged 1/);
  });

  it("does not edit a config with comments; it says what to add", async () => {
    const t = fakeHome();
    mkdirSync(t.cfgDir, { recursive: true });
    const text = '{\n  // my notes\n  "model": "x"\n}\n';
    writeFileSync(t.cfg, text);
    const r = await router(["skills", "install", "--client", "opencode"], t.env);
    expect(readFileSync(t.cfg, "utf8")).toBe(text);
    expect(r.lines.join("\n")).toContain('add "permission": {"external_directory"');
    expect(permissionState(t.env).state).toBe("unreadable");
  });

  it("an existing global allow is left alone", async () => {
    const t = fakeHome();
    mkdirSync(t.cfgDir, { recursive: true });
    writeFileSync(t.cfg, JSON.stringify({ permission: { external_directory: "allow" } }));
    await router(["skills", "install", "--client", "opencode"], t.env);
    expect(read(t.cfg).permission.external_directory).toBe("allow");
  });

  it("uninstall removes only our rule", async () => {
    const t = fakeHome();
    mkdirSync(t.cfgDir, { recursive: true });
    writeFileSync(t.cfg, JSON.stringify({ permission: { external_directory: { "/other/**": "allow" } } }));
    await router(["skills", "install", "--client", "opencode"], t.env);
    expect(Object.keys(read(t.cfg).permission.external_directory).sort()).toEqual(["/other/**", t.pattern, t.proposals].sort());
    await router(["skills", "uninstall", "--client", "opencode"], t.env);
    expect(read(t.cfg).permission.external_directory).toEqual({ "/other/**": "allow" });
  });

  it("uninstall deletes the permission block it created, and --dry-run writes nothing", async () => {
    const t = fakeHome();
    await router(["skills", "install", "--client", "opencode", "--dry-run"], t.env).catch(() => undefined);
    expect(existsSync(t.cfg)).toBe(false);
    await router(["skills", "install", "--client", "opencode"], t.env);
    await router(["skills", "uninstall", "--client", "opencode"], t.env);
    expect(read(t.cfg).permission).toBeUndefined();
  });

  it("OPENCODE_CONFIG_DIR is honoured", async () => {
    const t = fakeHome();
    const dir = join(tmp(), "oc");
    const env = { ...t.env, OPENCODE_CONFIG_DIR: dir };
    await router(["skills", "install", "--client", "opencode"], env);
    expect(read(join(dir, "opencode.json")).permission.external_directory[skillsPattern(join(dir, "skills"))]).toBe("allow");
    expect(existsSync(t.cfg)).toBe(false);
  });
});

describe("aihub doctor reports the opencode permission", () => {
  async function doctor(env: NodeJS.ProcessEnv) {
    const { dir } = makeRepo();
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    ctx.env = { ...ctx.env, ...env };
    await main(["doctor"], ctx);
    return lines.join("\n");
  }

  it("FIX before the permission exists, OK after the install", { timeout: 60_000 }, async () => {
    const t = fakeHome();
    await router(["skills", "install", "--client", "opencode"], t.env);
    writeFileSync(t.cfg, JSON.stringify({ model: "x" })); // the permission is gone
    expect(await doctor(t.env)).toMatch(/FIX\s+permission:opencode: opencode will ask before a skill reads its templates .* -> aihub skills install --client opencode/);
    await router(["skills", "install", "--client", "opencode"], t.env);
    expect(await doctor(t.env)).toMatch(/OK\s+permission:opencode: skills folder may be read without a prompt/);
  });

  it("no opencode skills installed: no permission check", async () => {
    const t = fakeHome();
    expect(await doctor(t.env)).not.toContain("permission:opencode");
  });
});

describe("opencode 2.0 summarises a chat at about 150K tokens", () => {
  it("install sets the input limit of Luna and Terra (GitHub Copilot) to 150K + reserved; a small window and the user's own limit stay; doctor says it", { timeout: 60_000 }, async () => {
    const t = fakeHome();
    const env = { ...t.env, AIHUB_OPENCODE_VERSION: "2.0.0", AIHUB_OPENCODE_COMPACTION: "150k" };
    // opencode's cached model list (models.dev)
    mkdirSync(join(t.h, ".cache", "opencode"), { recursive: true });
    const big = { context: 1_050_000, input: 922_000, output: 128_000 };
    writeFileSync(join(t.h, ".cache", "opencode", "models.json"), JSON.stringify({ "github-copilot": { models: { "gpt-6-luna": { limit: big }, "gpt-6.1-terra": { limit: big }, "claude-sonnet-4.6": { limit: { context: 200_000, input: 168_000, output: 32_000 } } } } }));
    mkdirSync(t.cfgDir, { recursive: true });
    const ownTerra = { context: 1_050_000, input: 300_000, output: 128_000 };
    writeFileSync(t.cfg, JSON.stringify({ model: "github-copilot/claude-sonnet-4.6", provider: { "github-copilot": { models: { "gpt-6.1-terra": { limit: ownTerra } } } } }));
    expect((await router(["skills", "install", "--client", "opencode"], env)).code).toBe(0);
    const models = read(t.cfg).provider["github-copilot"].models;
    expect(models["gpt-6-luna"].limit).toEqual({ context: 1_050_000, input: 170_000, output: 128_000 });
    expect(models["gpt-6.1-terra"].limit).toEqual(ownTerra); // the user's own
    expect(models["claude-sonnet-4.6"]).toBeUndefined(); // a 200K window: never a compaction on every turn
    expect(read(t.cfg).model).toBe("github-copilot/claude-sonnet-4.6");
    expect(await doctorOf(env)).toMatch(/OK\s+compaction:opencode: summarised at about 150K tokens: github-copilot\/gpt-6-luna, github-copilot\/gpt-6.1-terra \(own limit\), github-copilot\/claude-sonnet-4.6 \(window too small, left alone\)/);
    // Luna's limit gone (an older install): doctor says what to run
    const cfg = read(t.cfg);
    delete cfg.provider["github-copilot"].models["gpt-6-luna"];
    writeFileSync(t.cfg, JSON.stringify(cfg));
    expect(await doctorOf(env)).toMatch(/FIX\s+compaction:opencode: opencode summarises github-copilot\/gpt-6-luna only near the model's window, not at about 150K tokens -> aihub skills install --client opencode/);
  });
});

describe("opencode 2.4 keeps no models.json (live check 2.0.5)", () => {
  it("install reads the windows from the service's model list (opencode api GET /api/model) and sets the 150K limit", { timeout: 60_000 }, async () => {
    const t = fakeHome();
    const list = { data: [{ providerID: "opencode", id: "seaglass-alpha-free", limit: { context: 1_048_576, output: 131_072 } }, { providerID: "opencode", id: "big-pickle", limit: { context: 200_000, input: 160_000, output: 32_000 } }] };
    const env = { ...t.env, AIHUB_OPENCODE_VERSION: "2.4.2", AIHUB_OPENCODE_COMPACTION: "150k", AIHUB_OPENCODE_MODEL_LIST: JSON.stringify(list) };
    mkdirSync(t.cfgDir, { recursive: true });
    writeFileSync(t.cfg, JSON.stringify({ model: "opencode/seaglass-alpha-free" }));
    expect((await router(["skills", "install", "--client", "opencode"], env)).code).toBe(0);
    expect(read(t.cfg).provider.opencode.models["seaglass-alpha-free"].limit).toEqual({ context: 1_048_576, input: 170_000, output: 131_072 });
    expect(await doctorOf(env)).toMatch(/OK\s+compaction:opencode: summarised at about 150K tokens: opencode\/seaglass-alpha-free$/m);
  });

  it("no models.json and no answer from the service: doctor says FIX, not OK; a limit set before still counts", { timeout: 60_000 }, async () => {
    const t = fakeHome();
    const env = { ...t.env, AIHUB_OPENCODE_VERSION: "2.4.2", AIHUB_OPENCODE_COMPACTION: "150k", AIHUB_OPENCODE_MODEL_LIST: "" };
    mkdirSync(t.cfgDir, { recursive: true });
    writeFileSync(t.cfg, JSON.stringify({ model: "opencode/seaglass-alpha-free" }));
    expect((await router(["skills", "install", "--client", "opencode"], env)).code).toBe(0);
    expect(read(t.cfg).provider).toBeUndefined(); // nothing known, nothing set
    expect(await doctorOf(env)).toMatch(/FIX\s+compaction:opencode: no 150K limit for opencode\/seaglass-alpha-free: opencode's model list could not be read /);
    writeFileSync(t.cfg, JSON.stringify({ model: "opencode/seaglass-alpha-free", provider: { opencode: { models: { "seaglass-alpha-free": { limit: { context: 1_048_576, input: 170_000, output: 131_072 } } } } } }));
    expect(await doctorOf(env)).toMatch(/OK\s+compaction:opencode: summarised at about 150K tokens: opencode\/seaglass-alpha-free$/m);
  });
});

describe("a models.json an older opencode left behind (chats grew to 700K while doctor said OK)", () => {
  // the stale file knows other models, not the team's
  function staleHome(chatModel: string) {
    const t = fakeHome();
    mkdirSync(join(t.h, ".cache", "opencode"), { recursive: true });
    writeFileSync(join(t.h, ".cache", "opencode", "models.json"), JSON.stringify({ "github-copilot": { models: { "gpt-5.3-codex": { limit: { context: 400_000, input: 272_000, output: 128_000 } } } } }));
    mkdirSync(t.cfgDir, { recursive: true });
    writeFileSync(t.cfg, JSON.stringify({ model: chatModel }));
    return t;
  }
  const big = { context: 1_050_000, input: 922_000, output: 128_000 };

  it("the service is asked for the models the file misses; Luna and Terra get the 150K limit also when nobody knows them; any other unknown model is a FIX", { timeout: 60_000 }, async () => {
    // the service knows the chat's model and Luna
    const t = staleHome("github-copilot/gpt-6.2-sol");
    const list = { data: [{ providerID: "github-copilot", id: "gpt-6.2-sol", limit: big }, { providerID: "github-copilot", id: "gpt-6-luna", limit: big }] };
    const env = { ...t.env, AIHUB_OPENCODE_VERSION: "2.4.2", AIHUB_OPENCODE_COMPACTION: "150k", AIHUB_OPENCODE_MODEL_LIST: JSON.stringify(list) };
    expect((await router(["skills", "install", "--client", "opencode"], env)).code).toBe(0);
    const want = { context: 1_050_000, input: 170_000, output: 128_000 };
    const models = read(t.cfg).provider["github-copilot"].models;
    expect(models["gpt-6.2-sol"].limit).toEqual(want);
    expect(models["gpt-6-luna"].limit).toEqual(want);
    expect(models["gpt-6.1-terra"].limit).toEqual(want); // in neither list: the team's model has a known window
    expect(await doctorOf(env)).toMatch(/OK\s+compaction:opencode: summarised at about 150K tokens: github-copilot\/gpt-6-luna, github-copilot\/gpt-6.2-sol, github-copilot\/gpt-6.1-terra$/m);

    // the service does not answer: the chat's model stays unknown, and doctor does not call that OK
    const u = staleHome("github-copilot/gpt-6.2-sol");
    const silent = { ...u.env, AIHUB_OPENCODE_VERSION: "2.4.2", AIHUB_OPENCODE_COMPACTION: "150k", AIHUB_OPENCODE_MODEL_LIST: "" };
    expect((await router(["skills", "install", "--client", "opencode"], silent)).code).toBe(0);
    expect(Object.keys(read(u.cfg).provider["github-copilot"].models).sort()).toEqual(["gpt-6-luna", "gpt-6.1-terra"]);
    const doctor = await doctorOf(silent);
    expect(doctor).toMatch(/FIX\s+compaction:opencode: no 150K limit for github-copilot\/gpt-6.2-sol: not in opencode's model list.* -> start opencode once/);
    expect(doctor).not.toMatch(/OK\s+compaction:opencode/);
  });
});

async function doctorOf(env: NodeJS.ProcessEnv) {
  const { dir } = makeRepo();
  const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
  ctx.env = { ...ctx.env, ...env };
  await main(["doctor"], ctx);
  return lines.join("\n");
}

describe("opencode's background service is never started for the model list", () => {
  it("runs only when its state file names a living process", () => {
    const state = tmp("aihub-oc-state-");
    expect(opencodeServiceRuns({ XDG_STATE_HOME: state })).toBe(false);
    mkdirSync(join(state, "opencode"));
    writeFileSync(join(state, "opencode", "service.json"), JSON.stringify({ pid: 2147483646, url: "http://127.0.0.1:1" }));
    expect(opencodeServiceRuns({ XDG_STATE_HOME: state })).toBe(false);
    writeFileSync(join(state, "opencode", "service.json"), JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:1" }));
    expect(opencodeServiceRuns({ XDG_STATE_HOME: state })).toBe(true);
  });
});

describe("opencode compaction: late by default, manual on request (settings.json opencodeCompaction)", () => {
  it("late: aihub's old 150K limit goes, the user's own limit and other keys stay; doctor says it", { timeout: 60_000 }, async () => {
    const t = fakeHome();
    const env = { ...t.env, AIHUB_OPENCODE_VERSION: "2.4.2", AIHUB_OPENCODE_MODEL_LIST: "" };
    mkdirSync(t.cfgDir, { recursive: true });
    const aihub = { context: 1_050_000, input: 170_000, output: 128_000 };
    const own = { context: 1_050_000, input: 300_000, output: 128_000 };
    writeFileSync(t.cfg, JSON.stringify({ provider: { "github-copilot": { models: { "gpt-6-luna": { limit: aihub }, "gpt-6.1-terra": { limit: own }, "gpt-6.2-sol": { limit: aihub, name: "Sol" } } } } }));
    expect((await router(["skills", "install", "--client", "opencode"], env)).code).toBe(0);
    const models = read(t.cfg).provider["github-copilot"].models;
    expect(models["gpt-6-luna"]).toBeUndefined();
    expect(models["gpt-6.1-terra"].limit).toEqual(own);
    expect(models["gpt-6.2-sol"]).toEqual({ name: "Sol" });
    expect(read(t.cfg).compaction?.auto).toBeUndefined();
    expect(await doctorOf(env)).toMatch(/OK\s+compaction:opencode: opencode summarises near the model's window/);
    // an old limit back (an install from before this version): doctor says what to run
    const cfg = read(t.cfg);
    cfg.provider["github-copilot"].models["gpt-6-luna"] = { limit: aihub };
    writeFileSync(t.cfg, JSON.stringify(cfg));
    expect(await doctorOf(env)).toMatch(/FIX\s+compaction:opencode: github-copilot\/gpt-6-luna still summarises at about 150K tokens \(aihub's old limit\) -> aihub skills install --client opencode/);
  });

  it("manual: compaction.auto is false, so only /compact summarises", { timeout: 60_000 }, async () => {
    const t = fakeHome();
    const env = { ...t.env, AIHUB_OPENCODE_VERSION: "2.4.2", AIHUB_OPENCODE_MODEL_LIST: "" };
    mkdirSync(join(t.h, ".config", "aihub"), { recursive: true });
    writeFileSync(join(t.h, ".config", "aihub", "settings.json"), JSON.stringify({ opencodeCompaction: "manual" }));
    expect((await router(["skills", "install", "--client", "opencode"], env)).code).toBe(0);
    expect(read(t.cfg).compaction).toEqual({ auto: false });
    expect(await doctorOf(env)).toMatch(/OK\s+compaction:opencode: opencode summarises only when you ask \(\/compact\)/);
  });
});

describe("i-have-adhd (third party, MIT): on for everyone in opencode, always on; off per person", () => {
  it("skills install puts the upstream files, the loader and the flag; settings.json iHaveAdhd false takes them away", { timeout: 60_000 }, async () => {
    const t = fakeHome();
    const env = { ...t.env, AIHUB_OPENCODE_VERSION: "2.4.2", AIHUB_OPENCODE_MODEL_LIST: "" };
    expect((await router(["skills", "install", "--client", "opencode"], env)).code).toBe(0);
    const vendor = join(t.cfgDir, "vendor", "i-have-adhd");
    const skill = readFileSync(join(vendor, "skills", "i-have-adhd", "SKILL.md"), "utf8");
    expect(skill.startsWith("---\nname: i-have-adhd\n")).toBe(true); // unchanged: no aihub stamp before the front matter
    expect(existsSync(join(vendor, "LICENSE"))).toBe(true);
    expect(existsSync(join(vendor, ".opencode", "plugins", "i-have-adhd.mjs"))).toBe(true);
    expect(readFileSync(join(t.cfgDir, "plugin", "i-have-adhd.js"), "utf8")).toContain("'../vendor/i-have-adhd/.opencode/plugins/i-have-adhd.mjs'");
    expect(existsSync(join(t.cfgDir, ".i-have-adhd-always"))).toBe(true);
    // off for this person: the next install takes it all away, aihub's own plugin stays
    mkdirSync(join(t.h, ".config", "aihub"), { recursive: true });
    writeFileSync(join(t.h, ".config", "aihub", "settings.json"), JSON.stringify({ iHaveAdhd: false }));
    expect((await router(["skills", "install", "--client", "opencode"], env)).code).toBe(0);
    expect(existsSync(join(vendor, "skills", "i-have-adhd", "SKILL.md"))).toBe(false);
    expect(existsSync(join(t.cfgDir, "plugin", "i-have-adhd.js"))).toBe(false);
    expect(existsSync(join(t.cfgDir, ".i-have-adhd-always"))).toBe(false);
  });
});
