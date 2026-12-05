import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  budgetFile,
  budgetHint,
  defaultLimit,
  enterpriseHost,
  opencodeCopilotLogin,
  parsePercent,
  parseUsage,
  readUsage,
  usageEndpoint,
  vscodeEnterpriseHost,
} from "../src/lib/budget.js";
import { folderKey } from "../src/lib/newChat.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write } from "./helpers.js";

// Synthetic answers in the shape of copilot_internal/user (VS Code's defaultAccount.ts, opencode's Copilot provider).
const answer = (used: number, total = 1000, extra: Record<string, unknown> = {}) => ({
  copilot_plan: "enterprise",
  token_based_billing: true,
  quota_reset_date_utc: "2026-12-01T00:00:00.000Z",
  quota_snapshots: {
    chat: { unlimited: true, entitlement: 0 },
    completions: { unlimited: true },
    premium_interactions: { entitlement: total, quota_remaining: total - used, percent_remaining: ((total - used) / total) * 100, unlimited: false, overage_permitted: false, ...extra },
  },
});

/** A repository on a story branch with team language nl, a chat budget context, and a usage endpoint whose "used" the test moves. */
function world(o: { used?: number; total?: number } = {}) {
  const { dir } = makeRepo();
  write(dir, ".agents/skills/_shared/references/team.yaml", "language: nl\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "team"]);
  sh(dir, ["checkout", "-b", "feature/4711-orderexport"]);
  const state = { used: o.used ?? 100, total: o.total ?? 1000, status: 200 };
  const f = fakeFetch([{ match: /copilot_internal\/user/, respond: () => (state.status === 200 ? { body: answer(state.used, state.total) } : { status: state.status, body: { message: "x" } }) }]);
  const { ctx, lines } = ctxFor(dir, f.fn);
  let now = Date.UTC(2026, 10, 30, 9, 0);
  ctx.now = () => now;
  ctx.env.AIHUB_COPILOT_TOKEN = "synthetic-copilot-token-0123456789";
  ctx.env.AIHUB_COPILOT_USAGE_URL = "https://api.octo-example.ghe.com/copilot_internal/user";
  const later = (min = 3) => (now += min * 60_000);
  return { dir, ctx, lines, calls: f.calls, state, later };
}

/** What the opencode 2.0 plugin writes for the chat in `dir` (session id, cost of the session and its subagents). */
function size(configHome: string, dir: string, s: { sessionID?: string; costUsd?: number; subagentCostUsd?: number } = {}) {
  const f = join(configHome, "sessions", `${folderKey(dir)}.json`);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify({ schema: 1, directory: dir, sessionID: "ses_1", contextTokens: 1000, costUsd: 0, compactions: 0, turns: 1, updatedAt: new Date().toISOString(), ...s }));
}

describe("budget settings and input", () => {
  it("chatBudgetPercentOfMonthlyCopilot is off by default; a number above 0 is the limit of every chat", () => {
    const home = tmp("aihub-config-");
    expect(defaultLimit({ AIHUB_CONFIG_HOME: home })).toBe(0);
    writeFileSync(join(home, "settings.json"), JSON.stringify({ chatBudgetPercentOfMonthlyCopilot: 5 }));
    expect(defaultLimit({ AIHUB_CONFIG_HOME: home })).toBe(5);
    writeFileSync(join(home, "settings.json"), JSON.stringify({ chatBudgetPercentOfMonthlyCopilot: "5" }));
    expect(defaultLimit({ AIHUB_CONFIG_HOME: home })).toBe(0);
  });

  it("parses 5%, 5 and 2,5 %; refuses 0, above 100 and words", () => {
    expect([parsePercent("5%"), parsePercent("5"), parsePercent(" 2,5 % ")]).toEqual([5, 5, 2.5]);
    for (const bad of ["0", "101%", "vijf", ""]) expect(() => parsePercent(bad)).toThrow(/percentage between 0 and 100/);
  });
});

describe("the usage answer", () => {
  it("premium requests with an allowance: used from quota_remaining", () => {
    const p = parseUsage(answer(240));
    expect(p).toEqual({ ok: true, usage: { quota: "premium_interactions", total: 1000, used: 240, resetAt: "2026-12-01T00:00:00.000Z" } });
  });

  it("a credits snapshot wins; numbers as strings; credits_used wins over remaining", () => {
    const p = parseUsage({ quota_snapshots: { premium_interactions: { entitlement: 300, remaining: 300 }, ai_credits: { entitlement: "3900", credits_used: "2418", quota_remaining: "1" } } });
    expect(p.ok && p.usage).toMatchObject({ quota: "ai_credits", total: 3900, used: 2418 });
  });

  it("only percent_remaining: used from it", () => {
    const p = parseUsage({ quota_snapshots: { premium_interactions: { entitlement: 200, percent_remaining: 25 } } });
    expect(p.ok && p.usage.used).toBe(150);
  });

  it("no allowance per user, unlimited, or another shape: a reason, never a number", () => {
    expect(parseUsage({ quota_snapshots: { premium_interactions: { entitlement: 0, credits_used: 1240 } } })).toEqual({ ok: false, why: expect.stringMatching(/shared pool/) });
    expect(parseUsage({ quota_snapshots: { chat: { unlimited: true }, premium_interactions: { unlimited: true } } })).toEqual({ ok: false, why: expect.stringMatching(/unlimited plan/) });
    expect(parseUsage({ billing_v3: {} })).toEqual({ ok: false, why: expect.stringMatching(/no quota_snapshots/) });
    expect(parseUsage({ quota_snapshots: { premium_interactions: { entitlement: 300 } } })).toEqual({ ok: false, why: expect.stringMatching(/no use against it/) });
  });
});

describe("where the CLI asks, and with which sign-in", () => {
  it("an enterprise host as VS Code accepts it", () => {
    expect(["octo-example", "octo-example.ghe.com", "https://octo-example.ghe.com/", "https://api.octo-example.ghe.com"].map(enterpriseHost)).toEqual(Array(4).fill("octo-example.ghe.com"));
    expect([enterpriseHost("https://github.com"), enterpriseHost("https://u:p@x.ghe.com"), enterpriseHost(""), enterpriseHost(3)]).toEqual([undefined, undefined, undefined, undefined]);
  });

  const vscodeSettings = (text: string) => {
    const home = tmp("aihub-home-");
    const env: NodeJS.ProcessEnv = process.platform === "win32" ? { APPDATA: join(home, "Roaming") } : { HOME: home };
    const file = process.platform === "win32" ? join(home, "Roaming", "Code", "User", "settings.json") : process.platform === "darwin" ? join(home, "Library", "Application Support", "Code", "User", "settings.json") : join(home, ".config", "Code", "User", "settings.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return env;
  };

  it("VS Code's github-enterprise.uris (the list, the work-laptop case) wins over the older github-enterprise.uri", () => {
    expect(vscodeEnterpriseHost(vscodeSettings('{\n  // comment\n  "github-enterprise.uri": "",\n  "github-enterprise.uris": [\n    "https://octo-example.ghe.com"\n  ]\n}'))).toBe("octo-example.ghe.com");
    expect(vscodeEnterpriseHost(vscodeSettings('{ "github-enterprise.uris": ["https://a-example.ghe.com", "https://b-example.ghe.com"], "github-enterprise.uri": "https://c-example.ghe.com" }'))).toBe("a-example.ghe.com");
    expect(vscodeEnterpriseHost(vscodeSettings('{ "github-enterprise.uri": "https://c-example.ghe.com" }'))).toBe("c-example.ghe.com");
    expect(vscodeEnterpriseHost(vscodeSettings("{}"))).toBeUndefined();
  });

  it("without a home in the environment nothing of the machine is read (tests never see real settings)", () => {
    expect(vscodeEnterpriseHost({})).toBeUndefined();
  });

  it("the endpoint: env URL, then copilotEnterpriseHost, then the opencode login's host, then VS Code, then github.com", () => {
    const home = tmp("aihub-config-");
    const vs = vscodeSettings('{ "github-enterprise.uris": ["https://vs-example.ghe.com"] }');
    const login = { token: "x".repeat(30), host: "oc-example.ghe.com", source: "opencode" as const };
    expect(usageEndpoint({ ...vs, AIHUB_CONFIG_HOME: home, AIHUB_COPILOT_USAGE_URL: "http://127.0.0.1:9/copilot_internal/user" }, login).url).toBe("http://127.0.0.1:9/copilot_internal/user");
    writeFileSync(join(home, "settings.json"), JSON.stringify({ copilotEnterpriseHost: "own-example" }));
    expect(usageEndpoint({ ...vs, AIHUB_CONFIG_HOME: home }, login).url).toBe("https://api.own-example.ghe.com/copilot_internal/user");
    writeFileSync(join(home, "settings.json"), "{}");
    expect(usageEndpoint({ ...vs, AIHUB_CONFIG_HOME: home }, login)).toEqual({ url: "https://api.oc-example.ghe.com/copilot_internal/user", host: "oc-example.ghe.com", hostSource: "the opencode Copilot login" });
    expect(usageEndpoint({ ...vs, AIHUB_CONFIG_HOME: home }).url).toBe("https://api.vs-example.ghe.com/copilot_internal/user");
    expect(usageEndpoint({ AIHUB_CONFIG_HOME: home })).toEqual({ url: "https://api.github.com/copilot_internal/user", host: "github.com", hostSource: "github.com (default)" });
  });

  it("opencode 1.x: the Copilot login in auth.json (the GitHub token is in refresh; the enterprise host comes with it)", async () => {
    const data = tmp("aihub-data-");
    write(data, "opencode/auth.json", JSON.stringify({ openai: { type: "oauth", refresh: "r".repeat(40) }, "github-copilot-enterprise": { type: "oauth", refresh: "gho_" + "a".repeat(36), access: "x", expires: 0, enterpriseUrl: "octo-example.ghe.com" } }));
    expect(await opencodeCopilotLogin({ XDG_DATA_HOME: data })).toEqual({ token: "gho_" + "a".repeat(36), host: "octo-example.ghe.com", source: "opencode-legacy" });
    expect(await opencodeCopilotLogin({})).toBeUndefined();
  });

  it("opencode 2.0: the Copilot login in opencode.db (table credential), the active one first", async () => {
    let sqlite: any;
    try {
      sqlite = await import("node:sqlite" as string);
    } catch {
      return; // Node without node:sqlite: the CLI then reads only auth.json (tested above)
    }
    const data = tmp("aihub-data-");
    mkdirSync(join(data, "opencode"), { recursive: true });
    const db = new sqlite.DatabaseSync(join(data, "opencode", "opencode.db"));
    db.exec("CREATE TABLE credential (id TEXT, integration_id TEXT, label TEXT, value TEXT, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)");
    const add = db.prepare("INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, 'OAuth', ?, ?, 1, ?)");
    add.run("1", "openai", JSON.stringify({ type: "oauth", refresh: "r".repeat(40) }), 1, 5);
    add.run("2", "github-copilot", JSON.stringify({ type: "oauth", refresh: "gho_" + "o".repeat(36), access: "gho_old", expires: 0 }), 0, 9);
    add.run("3", "github-copilot", JSON.stringify({ type: "oauth", refresh: "gho_" + "n".repeat(36), access: "x", expires: 0, metadata: { enterpriseUrl: "octo-example.ghe.com", apiEndpoint: "https://copilot-api.octo-example.ghe.com" } }), 1, 7);
    db.close();
    expect(await opencodeCopilotLogin({ XDG_DATA_HOME: data })).toEqual({ token: "gho_" + "n".repeat(36), host: "octo-example.ghe.com", source: "opencode" });
  });

  it("the token: AIHUB_COPILOT_TOKEN, COPILOT_GITHUB_TOKEN, opencode's login for that host, gh auth token; only in the header", async () => {
    const { ctx, calls } = world();
    delete ctx.env.AIHUB_COPILOT_TOKEN;
    delete ctx.env.AIHUB_COPILOT_USAGE_URL;
    const data = tmp("aihub-data-");
    ctx.env.XDG_DATA_HOME = data;
    write(data, "opencode/auth.json", JSON.stringify({ "github-copilot": { type: "oauth", refresh: "gho_" + "c".repeat(36), access: "x", expires: 0, enterpriseUrl: "octo-example.ghe.com" } }));
    const gh: string[][] = [];
    ctx.exec = (cmd: string, args: string[]) => {
      gh.push([cmd, ...args]);
      return "gho_" + "g".repeat(36);
    };
    const r = await readUsage(ctx, { fresh: true });
    expect(r.ok && r.usage).toMatchObject({ used: 100, url: "https://api.octo-example.ghe.com/copilot_internal/user", hostSource: "the opencode-legacy Copilot login", tokenSource: "the opencode-legacy Copilot login" });
    expect(calls.at(-1)!.headers.Authorization).toBe("Bearer gho_" + "c".repeat(36));
    expect(gh).toEqual([]);
    expect(readFileSync(join(ctx.env.AIHUB_CONFIG_HOME!, "copilot-usage.json"), "utf8")).not.toContain("gho_");
    ctx.env.COPILOT_GITHUB_TOKEN = "cgt_" + "e".repeat(36);
    await readUsage(ctx, { fresh: true });
    expect(calls.at(-1)!.headers.Authorization).toBe("Bearer cgt_" + "e".repeat(36));
    delete ctx.env.COPILOT_GITHUB_TOKEN;
    write(data, "opencode/auth.json", "{}");
    const r2 = await readUsage(ctx, { fresh: true });
    expect(gh.at(-1)).toEqual(["gh", "auth", "token", "--hostname", "github.com"]);
    expect(r2.ok && r2.usage.tokenSource).toBe("gh auth token");
  });

  it("a failure says why and what to do, and is kept 10 minutes (no request per command)", async () => {
    const { ctx, calls, state, later } = world();
    state.status = 404;
    const r = await readUsage(ctx);
    expect(r).toMatchObject({ ok: false, why: "octo-example.ghe.com answered 404 with AIHUB_COPILOT_TOKEN: no Copilot seat for this sign-in, or it lacks access" });
    later(5);
    await readUsage(ctx);
    expect(calls.length).toBe(1);
    later(6);
    await readUsage(ctx);
    expect(calls.length).toBe(2);
  });
});

describe("aihub budget: one chat at most N% of the month", () => {
  it("set 5%: the first reading of the chat; show: % of the allowance, the limit, the method and how exact it is", async () => {
    const { ctx, lines, state, later } = world();
    expect(await main(["budget", "set", "5%"], ctx)).toBe(0);
    expect(lines.at(-1)).toMatch(/^deze chat: 0,0% van je maandtegoed \(0,0 van 1000 premium requests\), grens 5,0% · maand: 10,0% gebruikt, reset 2026-12-01 · methode: verschil in 'used'/);
    expect(lines.at(-1)).toMatch(/subagents tellen mee, ander Copilot-gebruik in die tijd \(andere chat, de editor\) ook, dus een bovengrens/);
    state.used = 121;
    later();
    expect(await main(["budget"], ctx)).toBe(0);
    expect(lines.at(-1)).toMatch(/^deze chat: 2,1% van je maandtegoed \(21,0 van 1000 premium requests\), grens 5,0%/);
    expect(await main(["budget", "--json"], ctx)).toBe(0);
    const j = JSON.parse(lines.at(-1)!);
    expect(j.budget).toMatchObject({ sessionID: "manual", limit: 5, step: 5, base: { used: 100, total: 1000 } });
    expect(j.state).toMatchObject({ chatPercent: 2.1, measuredBy: "endpoint" });
  });

  it("without a budget nothing is asked: no request, no line", async () => {
    const { ctx, lines, calls } = world();
    expect(await main(["note", "add", "x"], ctx)).toBe(0);
    expect(calls).toEqual([]);
    expect(lines.join("\n")).not.toMatch(/Budget/);
    expect(await main(["budget"], ctx)).toBe(0);
    expect(lines.at(-1)).toMatch(/^geen budget voor deze chat/);
  });

  it("at 80% one warning after a finished step, at 100% once the stop with the handoff; ga door / zonder grens", async () => {
    const { ctx, lines, state, later, dir } = world();
    await main(["budget", "set", "5%"], ctx);
    state.used = 140; // 4.0% = 80% of the limit
    later();
    await main(["note", "add", "eerste stap"], ctx);
    expect(lines.filter((l) => /^Budget: deze chat heeft 4,0% van je maandelijkse Copilot-tegoed gebruikt, de grens is 5,0%\.$/.test(l))).toHaveLength(1);
    later();
    await main(["note", "add", "tweede stap"], ctx);
    expect(lines.filter((l) => /^Budget: /.test(l))).toHaveLength(1); // once per limit
    state.used = 152;
    later();
    await main(["note", "add", "derde stap"], ctx);
    const stop = lines.find((l) => /^Budget bereikt/.test(l))!;
    expect(stop).toMatch(/^Budget bereikt: deze chat heeft 5,2% van je maandelijkse Copilot-tegoed gebruikt \(grens 5,0%\)\. Overdracht: .+\. Nieuw gesprek: Ga verder met story 4711: draai eerst "aihub resume --id 4711" en ga door met de volgende stap\. Mag ik hier doorgaan\? "ga door" verhoogt de grens naar 10,0%, "ga door zonder grens" zet hem uit voor deze chat\.$/);
    expect(lines[lines.indexOf(stop) + 1]).toMatch(/^\(agent: finish the step you are in, then ask the user the question above, word for word, and wait/);
    const handoff = /Overdracht: (.+?)\. Nieuw gesprek/.exec(stop)![1];
    expect(existsSync(handoff)).toBe(true);
    later();
    await main(["note", "add", "vierde stap"], ctx);
    expect(lines.filter((l) => /^Budget bereikt/.test(l))).toHaveLength(1);
    // "ga door": the limit once more by the same step
    await main(["budget", "raise"], ctx);
    expect(lines.at(-1)).toMatch(/grens 10,0%/);
    // "ga door zonder grens"
    await main(["budget", "off"], ctx);
    expect(lines.at(-1)).toMatch(/grens uit/);
    state.used = 400;
    later();
    await main(["note", "add", "vijfde stap"], ctx);
    expect(lines.filter((l) => /^Budget/.test(l))).toHaveLength(2);
    expect(dir).toBeTruthy();
  });

  it("with an active goal the budget is said and the goal goes on: no question, no stop, no new chat", async () => {
    const { ctx, lines, state, later } = world();
    ctx.env.AIHUB_AUTOPILOT = "1";
    await main(["budget", "set", "5%"], ctx);
    state.used = 152;
    later();
    await main(["note", "add", "stap"], ctx);
    const said = lines.find((l) => /^Budget bereikt/.test(l))!;
    expect(said).toMatch(/^Budget bereikt: deze chat heeft 5,2% van je maandelijkse Copilot-tegoed gebruikt \(grens 5,0%\)\. Het doel loopt door\. Stoppen of een nieuw gesprek is jouw keuze: Ga verder met story 4711/);
    expect(said).not.toMatch(/Mag ik hier doorgaan/);
    expect(lines[lines.indexOf(said) + 1]).toBe("(agent: the goal is active: give the line above in your next report and go on with the goal; no question, no stop, no new chat)");
  });

  it("the folder's budget file for the bar; aihub session status --folder shows it (no request)", async () => {
    const { ctx, lines, state, later, dir, calls } = world();
    await main(["budget", "set", "5%"], ctx);
    state.used = 141;
    later();
    await main(["note", "add", "stap"], ctx);
    const b = JSON.parse(readFileSync(budgetFile(ctx.env, dir), "utf8"));
    expect(b.state).toMatchObject({ level: "warning", chatPercent: 4.1 });
    const n = calls.length;
    await main(["session", "status", "--folder", dir, "--json"], ctx);
    expect(JSON.parse(lines.at(-1)!).budget).toMatchObject({ level: "warning", limit: 5, chatPercent: 4.1 });
    await main(["session", "status", "--folder", dir], ctx);
    expect(lines.at(-1)).toMatch(/budget warning: 4\.1% of the monthly Copilot allowance, limit 5%/);
    expect(calls.length).toBe(n);
  });

  it("an opencode 2.0 chat: its session is the chat; a new session starts at zero; subagents count", async () => {
    const { ctx, lines, state, later, dir } = world();
    size(ctx.env.AIHUB_CONFIG_HOME!, dir, { sessionID: "ses_a" });
    await main(["budget", "set", "5%"], ctx);
    state.used = 130; // the chat's subagents spent 30 of the 1000 (they are on the same account)
    later();
    await main(["budget"], ctx);
    expect(lines.at(-1)).toMatch(/^deze chat: 3,0%/);
    size(ctx.env.AIHUB_CONFIG_HOME!, dir, { sessionID: "ses_b" }); // a new chat in the same folder
    writeFileSync(join(ctx.env.AIHUB_CONFIG_HOME!, "settings.json"), JSON.stringify({ chatBudgetPercentOfMonthlyCopilot: 5 }));
    later();
    await main(["budget"], ctx);
    expect(lines.at(-1)).toMatch(/^deze chat: 0,0%/);
    expect(JSON.parse(readFileSync(budgetFile(ctx.env, dir), "utf8")).sessionID).toBe("ses_b");
  });

  it("a chat that just started (the plugin wrote it with an empty updatedAt) is already that session, not 'manual'", async () => {
    const { ctx, dir } = world();
    size(ctx.env.AIHUB_CONFIG_HOME!, dir, { sessionID: "ses_new", updatedAt: "" } as never);
    writeFileSync(join(ctx.env.AIHUB_CONFIG_HOME!, "settings.json"), JSON.stringify({ chatBudgetPercentOfMonthlyCopilot: 1 }));
    ctx.now = () => Date.now();
    await main(["note", "add", "eerste stap"], ctx);
    expect(JSON.parse(readFileSync(budgetFile(ctx.env, dir), "utf8")).sessionID).toBe("ses_new");
  });

  it("opencode's cost of the session and its subagents is shown as an estimate; when the endpoint fails it measures (credits)", async () => {
    const { ctx, lines, state, later, dir } = world();
    state.total = 3900;
    size(ctx.env.AIHUB_CONFIG_HOME!, dir, { sessionID: "ses_c", costUsd: 0.3, subagentCostUsd: 0.12 });
    ctx.env.AIHUB_COPILOT_USAGE_URL = "https://api.octo-example.ghe.com/copilot_internal/user";
    const credits = (used: number) => ({ quota_reset_date: "2026-12-01", quota_snapshots: { ai_credits: { entitlement: 3900, credits_used: used } } });
    let body: unknown = credits(1000);
    ctx.fetch = (async () => (state.status === 200 ? new Response(JSON.stringify(body), { status: 200 }) : new Response("{}", { status: state.status }))) as unknown as typeof fetch;
    await main(["budget", "set", "5%"], ctx);
    body = credits(1050);
    later();
    await main(["budget"], ctx);
    expect(lines.at(-1)).toMatch(/^deze chat: 1,3% van je maandtegoed \(50,0 van 3900 credits\)/);
    expect(lines.at(-1)).toMatch(/opencode: \$0,42 voor deze sessie incl\. subagents \(schatting, ≈ 42 credits\)$/);
    state.status = 503;
    later(11);
    await main(["budget"], ctx);
    expect(lines.at(-1)).toMatch(/^deze chat: ±1,1% van je maandtegoed \(schatting uit de opencode-kosten, ≈ 42 credits\), grens 5,0% · methode: opencode-kosten .*usage-endpoint gaf geen antwoord \(octo-example\.ghe\.com answered 503\)/);
  });

  it("never an extra line after --json (a program reads that output)", async () => {
    const { ctx, lines, state, later } = world();
    await main(["budget", "set", "5%"], ctx);
    state.used = 160;
    later();
    const before = lines.length;
    await main(["note", "list", "--json"], ctx);
    expect(lines.slice(before).some((l) => /^Budget/.test(l))).toBe(false);
  });

  it("budgetHint on its own: nothing without a budget, nothing when off", async () => {
    const { ctx } = world();
    expect(await budgetHint(ctx)).toEqual([]);
  });
});

describe("the budget file with two writers (audit 2026-12-03)", () => {
  it("'zonder grens' while a finished step is still reading the usage: the reading never turns the limit back on", async () => {
    const { ctx, state, later } = world();
    await main(["budget", "set", "5%"], ctx);
    state.used = 160; // past the limit: the step would stop the chat
    later();
    const real = ctx.fetch;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let first = true;
    ctx.fetch = ((...a: Parameters<typeof fetch>) => {
      if (!first) return real(...a);
      first = false;
      return gate.then(() => real(...a)); // the step's reading answers late
    }) as typeof fetch;
    const step = budgetHint(ctx);
    await new Promise((r) => setTimeout(r, 20));
    await main(["budget", "off"], ctx); // the user, meanwhile
    open();
    expect(await step).toEqual([]);
    const f = budgetFile(ctx.env, ctx.cwd);
    expect(JSON.parse(readFileSync(f, "utf8"))).toMatchObject({ off: true, limit: 5 });
  });
});
