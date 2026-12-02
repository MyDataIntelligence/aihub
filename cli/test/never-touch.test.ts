import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withNeverTouch } from "../src/lib/install.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, write, type Route } from "./helpers.js";

// team.yaml fabric.neverTouchWorkspaces: aihub and agents never run, write, delete or read anything there (synthetic names only)
const BLOCKED = "orchestration-prd-test";
const BLOCKED_ID = "99999999-9999-9999-9999-999999999999";
const DEV_ID = "11111111-1111-1111-1111-111111111111";
const TEAM = `version: 1
fabric:
  neverTouchWorkspaces: [${BLOCKED}]
  workspaces:
    - { name: DEV-test-project, environment: dev }
    - { name: ${BLOCKED}, environment: dev, branches: ["main"] }
  environments:
    PRD:
      branch: main
      workspace: ${BLOCKED}
      deployedBy: { pipeline: cd-orchestration, stage: DeployPrd }
`;

function world(): { fn: typeof fetch; calls: { method: string; url: string }[] } {
  const routes: Route[] = [
    { match: /\/v1\/workspaces$/, respond: () => ({ body: { value: [{ id: BLOCKED_ID, displayName: BLOCKED }, { id: DEV_ID, displayName: "DEV-test-project" }] } }) },
    { match: new RegExp(`/workspaces/${DEV_ID}/items`), respond: () => ({ body: { value: [{ id: "item-1", displayName: "nb_orders", type: "Notebook" }] } }) },
    { match: /.*/, respond: () => ({ body: { value: [] } }) },
  ];
  return fakeFetch(routes) as unknown as { fn: typeof fetch; calls: { method: string; url: string }[] };
}

function repo(): string {
  const { dir } = makeRepo();
  write(dir, ".agents/skills/_shared/references/team.yaml", TEAM);
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "team"]);
  return dir;
}

const env = { AIHUB_FABRIC_TOKEN: "synthetic-token", AIHUB_POLL_MS: "0" };
const touchesBlocked = (calls: { url: string }[]) => calls.filter((c) => c.url.includes(BLOCKED_ID) || c.url.includes(BLOCKED));

describe("fabric.neverTouchWorkspaces: a hard block", () => {
  const dir = repo();

  it.each([
    ["read: items", ["fabric", "items", "--workspace", BLOCKED]],
    ["read: logs", ["fabric", "logs", "--workspace", BLOCKED, "--item", "nb_orders"]],
    ["read: sql", ["fabric", "sql", "--workspace", BLOCKED, "--item", "lh", "--query", "SELECT 1"]],
    ["run, with --allow-env and --override", ["fabric", "run", "--workspace", BLOCKED, "--item", "nb_orders", "--allow-env", "prd", "--override"]],
    ["write: item update", ["fabric", "item", "update", "--workspace", BLOCKED, "--item", "nb_orders", "--type", "Notebook", "--definition-dir", "x", "--allow-env", "dev"]],
    ["delete, with --yes and --override", ["fabric", "item", "delete", "--workspace", BLOCKED, "--item", "nb_orders", "--yes", "--override"]],
    ["by id", ["fabric", "items", "--workspace", BLOCKED_ID]],
    ["by link", ["fabric", "items", "--workspace", `https://app.fabric.microsoft.com/groups/${BLOCKED_ID}/list`]],
    ["abfss path in a query on another workspace", ["fabric", "sql", "--workspace", "DEV-test-project", "--item", "lh", "--query", `SELECT * FROM delta.\`abfss://${BLOCKED}@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Tables/t\``]],
  ])("%s: refused before any call inside that workspace, also for an agent", async (_what, argv) => {
    for (const agent of [false, true]) {
      const { fn, calls } = world();
      const { ctx, errs } = ctxFor(dir, fn);
      ctx.env = { ...env, ...(agent ? { OPENCODE: "1" } : {}) };
      expect(await main(argv, ctx)).toBe(1);
      expect(errs.join("\n")).toMatch(/is in team\.yaml fabric\.neverTouchWorkspaces: aihub and agents never run, write, delete or read anything there, also not with --override or --allow-env/);
      expect(touchesBlocked(calls)).toEqual([]);
    }
  });

  it("is never offered: not in a did-you-mean, not in the workspace list", async () => {
    const { fn } = world();
    const { ctx, errs, lines } = ctxFor(dir, fn);
    ctx.env = env;
    expect(await main(["fabric", "items", "--workspace", "orchestration-prd"], ctx)).toBe(1);
    expect(errs.join("\n")).toContain("not found");
    expect(errs.join("\n")).not.toContain(BLOCKED);
    expect(await main(["fabric", "workspaces"], ctx)).toBe(0);
    expect(lines.join("\n")).toContain("DEV-test-project");
    expect(lines.join("\n")).not.toContain(BLOCKED);
    expect(lines.join("\n")).toContain("1 workspace(s) not shown: team.yaml fabric.neverTouchWorkspaces");
  });

  it("a branch rule that names it is refused with the reason, never swapped silently for another workspace", async () => {
    const { fn, calls } = world();
    const { ctx, errs } = ctxFor(dir, fn);
    ctx.env = env;
    expect(await main(["fabric", "items"], ctx)).toBe(1);
    expect(errs.join("\n")).toContain(`'${BLOCKED}' is in team.yaml fabric.neverTouchWorkspaces`);
    expect(calls).toEqual([]);
  });

  it("another workspace works as before", async () => {
    const { fn } = world();
    const { ctx, lines } = ctxFor(dir, fn);
    ctx.env = env;
    expect(await main(["fabric", "items", "--workspace", "DEV-test-project"], ctx)).toBe(0);
    expect(lines.join("\n")).toContain("nb_orders");
  });

  it("an agent never starts the pipeline that deploys it (team.yaml environments.deployedBy)", async () => {
    const { fn, calls } = world();
    const { ctx, errs } = ctxFor(dir, fn);
    ctx.env = { ...ctx.env, OPENCODE: "1" };
    expect(await main(["pipeline", "run", "--name", "cd-orchestration"], ctx)).toBe(1);
    expect(errs.join("\n")).toMatch(/pipeline 'cd-orchestration' deploys a Fabric workspace in team\.yaml fabric\.neverTouchWorkspaces \(fabric\.environments\.PRD\): an agent never starts it/);
    expect(calls).toEqual([]);
  });
});

describe("fabric.neverTouchWorkspaces: the opencode shell net", () => {
  it("aihub team set writes the list and a deny rule last in opencode's bash rules", async () => {
    const dir = repo();
    const home = mkdtempSync(join(tmpdir(), "aihub-nt-home-"));
    const xdg = join(home, ".config");
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    const cfg = join(xdg, "opencode", "opencode.json");
    writeFileSync(cfg, JSON.stringify({ permission: { bash: { "*": "allow" } } }));
    const { ctx, lines } = ctxFor(dir, world().fn);
    ctx.env = { ...ctx.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, AIHUB_OPENCODE_VERSION: "2.0.0" };
    expect(await main(["team", "set", "fabric.neverTouchWorkspaces", `${BLOCKED}, ${BLOCKED_ID}`], ctx)).toBe(0);
    expect(lines.join("\n")).toContain(`aihub never runs, writes, deletes or reads anything in ${BLOCKED}, ${BLOCKED_ID}; opencode denies shell commands that name them`);
    expect(readFileSync(join(dir, ".agents/skills/_shared/references/team.yaml"), "utf8")).toContain(`neverTouchWorkspaces: [ ${BLOCKED}, ${BLOCKED_ID} ]`);
    const bash = Object.entries(JSON.parse(readFileSync(cfg, "utf8")).permission.bash as Record<string, string>);
    expect(bash).toEqual([["*", "allow"], [`*${BLOCKED}*`, "deny"], [`*${BLOCKED_ID}*`, "deny"]]);
    expect(existsSync(cfg)).toBe(true);
  });

  it("the aihub agents get the same deny after their own allow (1.x and 2.x files)", () => {
    const v2 = "---\nmode: primary\npermissions:\n  - action: shell\n    resource: \"*\"\n    effect: allow\n---\nbody\n";
    expect(withNeverTouch(v2, [BLOCKED])).toBe(`---\nmode: primary\npermissions:\n  - action: shell\n    resource: "*"\n    effect: allow\n  - action: shell\n    resource: "*${BLOCKED}*"\n    effect: deny\n---\nbody\n`);
    const v1 = "---\npermission:\n  bash:\n    \"*\": allow\n  edit: allow\n---\n";
    expect(withNeverTouch(v1, [BLOCKED])).toBe(`---\npermission:\n  bash:\n    "*": allow\n    "*${BLOCKED}*": deny\n  edit: allow\n---\n`);
  });
});
