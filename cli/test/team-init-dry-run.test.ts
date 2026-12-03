import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { TEAM_FILE } from "../src/lib/team.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp } from "./helpers.js";

describe("aihub team init --team-repo --dry-run", () => {
  it("reads and checks the team repository, but stores nothing", async () => {
    const team = makeRepo().dir;
    mkdirSync(dirname(join(team, TEAM_FILE)), { recursive: true });
    writeFileSync(join(team, TEAM_FILE), "language: en\n");
    sh(team, ["add", "."]);
    sh(team, ["commit", "-m", "team"]);
    const cfg = tmp("aihub-team-init-cfg-");
    const { ctx, lines, errs } = ctxFor(tmp(), fakeFetch([]).fn);
    ctx.env = { ...ctx.env, AIHUB_CONFIG_HOME: cfg };
    const code = await main(["team", "init", "--team-repo", team, "--everywhere", "--dry-run"], ctx);
    expect(errs.join(" ")).toBe("");
    expect(code).toBe(0);
    expect(lines.join(" ")).toContain("dry-run: would set the team repository");
    expect(existsSync(join(cfg, "team-source.json"))).toBe(false);
  });
});
