import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { flushPerf, startPerf } from "../src/lib/perf.js";
import { ctxFor, fakeFetch, makeRepo, sh, write } from "./helpers.js";

// every git process costs about half a second on a laptop with antivirus: one section update must not start a process per template path
const PR_BASE = "/ferron-org/test-project/_apis/git/repositories/test-repo/pullrequests";

describe("aihub pr update is quick", () => {
  it("reads the target's template with a few git processes, not one or more per candidate path", async () => {
    const { dir } = makeRepo();
    write(dir, ".azuredevops/pull_request_template.md", "## Beschrijving\n\n## Tests\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "chore: sjabloon"]);
    sh(dir, ["push", "origin", "main"]);
    sh(dir, ["checkout", "-b", "feature/1234-export"]);
    const existing = { pullRequestId: 42, title: "t", status: "active", description: "## Beschrijving\n\nEerste.\n\n## Tests\n\nn.v.t.\n", sourceRefName: "refs/heads/feature/1234-export", targetRefName: "refs/heads/main" };
    const { fn, calls } = fakeFetch([
      { match: new RegExp(PR_BASE + "/42\\?"), respond: () => ({ body: existing }) },
      { method: "PATCH", match: new RegExp(PR_BASE + "/42\\?"), respond: () => ({ body: {} }) },
    ]);
    const { ctx } = ctxFor(dir, fn);
    const log = mkdtempSync(join(tmpdir(), "aihub-perf-"));
    startPerf({ AIHUB_PERF_LOG: log }, ["pr", "update"]);
    expect(await main(["pr", "update", "--pr", "42", "--section", "Beschrijving", "--append-text", "De export slaat lege dagen niet meer over."], ctx)).toBe(0);
    flushPerf();
    startPerf({}, []);
    const procs = readdirSync(log)
      .flatMap((f) => readFileSync(join(log, f), "utf8").split("\n").filter(Boolean))
      .map((l) => JSON.parse(l) as { type: string; cmd?: string; sub?: string })
      .filter((l) => l.type === "cli.proc" && l.cmd === "git");
    expect(calls.find((c) => c.method === "PATCH")!.body.description).toContain("De export slaat lege dagen niet meer over.");
    const template = procs.filter((p) => p.sub === "show" || p.sub === "ls-tree");
    expect(template.length).toBeLessThanOrEqual(2);
    expect(procs.length).toBeLessThanOrEqual(14); // was 30 with a git show per candidate template path
  });
});
