import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, sh, tmp } from "./helpers.js";

// PR text that went through a double-quoted PowerShell string: "`aihub ...`" arrives as BEL + "ihub ..." (`a is the bell)
const PR_BASE = "/ferron-org/test-project/_apis/git/repositories/test-repo/pullrequests";
const existing = {
  pullRequestId: 42,
  title: "t",
  status: "active",
  description: "## Beschrijving\n\nEerste.\n\n## Tests\n\nn.v.t.\n",
  sourceRefName: "refs/heads/feature/1234-zoekfunctie",
  targetRefName: "refs/heads/main",
};

function world() {
  const dir = tmp();
  sh(dir, ["init", "-b", "main"]);
  sh(dir, ["config", "remote.origin.url", "https://dev.azure.com/ferron-org/test-project/_git/test-repo"]);
  const { fn, calls } = fakeFetch([
    { match: new RegExp(PR_BASE + "/42\\?"), respond: () => ({ body: existing }) },
    { method: "PATCH", match: new RegExp(PR_BASE + "/42\\?"), respond: () => ({ body: {} }) },
  ]);
  return { dir, fn, calls };
}

describe("PR text a shell changed", () => {
  it("refuses text whose code formatting PowerShell cut off, and sends nothing", async () => {
    const { dir, fn, calls } = world();
    const { ctx, errs } = ctxFor(dir, fn);
    const code = await main(["pr", "update", "--pr", "42", "--section", "Beschrijving", "--append-text", "Exporteer met \u0007ihub export."], ctx);
    expect(code).not.toBe(0);
    expect(errs.join("\n")).toMatch(/--append-file|--body-file/);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("checks text from a file too: the restored `aihub test changed` is process noise", async () => {
    const { dir, fn, calls } = world();
    const f = join(dir, "tests.md");
    writeFileSync(f, "Ran \u0007ihub test changed --run`: alles groen.\n", "utf8");
    const { ctx, errs } = ctxFor(dir, fn);
    const code = await main(["pr", "update", "--pr", "42", "--section", "Tests", "--replace-file", f], ctx);
    expect(code).not.toBe(0);
    expect(errs.join("\n")).toMatch(/process noise/);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("keeps text with intact code formatting as written", async () => {
    const { dir, fn, calls } = world();
    const { ctx } = ctxFor(dir, fn);
    expect(await main(["pr", "update", "--pr", "42", "--section", "Beschrijving", "--append-text", "Exporteer met `aihub export`."], ctx)).toBe(0);
    expect(calls.find((c) => c.method === "PATCH")!.body.description).toContain("Exporteer met `aihub export`.");
  });
});
