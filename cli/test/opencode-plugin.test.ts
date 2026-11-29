import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const plugin = join(repo, "plugins", "opencode", "aihub-run-state.js");

type Hooks = { event: (a: { event: { type: string } }) => Promise<void> };
async function load(directory: string): Promise<Hooks> {
  const m = (await import(pathToFileURL(plugin).href)) as { AihubRunState: (a: { directory: string }) => Promise<Hooks> };
  return m.AihubRunState({ directory });
}
const run = (dir: string, id: number) => JSON.parse(readFileSync(join(dir, `.aihub-run-${id}.json`), "utf8"));

describe("the opencode plugin: the run state says when opencode waits for the user", () => {
  it("a permission prompt and a question mark the running run; the answer clears it", async () => {
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-7.json"), JSON.stringify({ schema: 1, id: 7, running: true, step: 3, total: 8, label: "Bouwen", steps: [] }));
    const h = await load(dir);
    await h.event({ event: { type: "permission.asked" } });
    expect(run(dir, 7)).toMatchObject({ waiting: true, waitingFor: "approval", step: 3 });
    await h.event({ event: { type: "permission.replied" } });
    expect(run(dir, 7).waiting).toBeUndefined();
    await h.event({ event: { type: "question.asked" } });
    expect(run(dir, 7)).toMatchObject({ waiting: true, waitingFor: "input" });
    await h.event({ event: { type: "question.rejected" } });
    expect(run(dir, 7).waiting).toBeUndefined();
  });

  it("reads a run file with a BOM (saved by an editor)", async () => {
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-6.json"), "\uFEFF" + JSON.stringify({ id: 6, running: true }));
    const h = await load(dir);
    await h.event({ event: { type: "permission.asked" } });
    expect(run(dir, 6).waitingFor).toBe("approval");
  });

  it("leaves a plan stop, a run that is not running, and other events alone", async () => {
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-8.json"), JSON.stringify({ id: 8, running: true, waiting: true, waitingFor: "plan", planFile: "p.md" }));
    writeFileSync(join(dir, ".aihub-run-9.json"), JSON.stringify({ id: 9, running: false }));
    const h = await load(dir);
    await h.event({ event: { type: "permission.replied" } });
    expect(run(dir, 8)).toMatchObject({ waiting: true, waitingFor: "plan" });
    await h.event({ event: { type: "permission.asked" } });
    expect(run(dir, 9).waiting).toBeUndefined();
    await h.event({ event: { type: "permission.asked" } });
    expect(run(dir, 8).waitingFor).toBe("plan"); // the agent's own plan stop stays what it is
    await load(join(dir, "missing")).then((x) => x.event({ event: { type: "permission.asked" } })); // no folder: nothing breaks
  });

  it("a session error gives the reason; the turn ending without a word is waiting for input; new work clears both", async () => {
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-5.json"), JSON.stringify({ id: 5, running: true, step: 2, total: 8, label: "build" }));
    const h = await load(dir);
    await h.event({ event: { type: "session.error", properties: { error: { name: "UnknownError", data: { message: "EPROTO: TLS handshake failed" } } } } } as never);
    expect(run(dir, 5)).toMatchObject({ running: true, error: "EPROTO: TLS handshake failed", step: 2 });
    await h.event({ event: { type: "session.idle" } });
    expect(run(dir, 5).waiting).toBeUndefined(); // an error keeps its reason, not "waiting"
    await h.event({ event: { type: "session.status", properties: { status: { type: "busy" } } } } as never);
    expect(run(dir, 5).error).toBeUndefined();
    await h.event({ event: { type: "session.status", properties: { status: { type: "idle" } } } } as never);
    expect(run(dir, 5)).toMatchObject({ waiting: true, waitingFor: "input", waitingBy: "idle" });
    await h.event({ event: { type: "session.status", properties: { status: { type: "busy" } } } } as never);
    expect(run(dir, 5).waiting).toBeUndefined();
  });

  it("aihub skills install puts the plugin in opencode's plugin folder, with the aihub marker as a JS comment", async () => {
    const h = tmp("aihub-home-");
    const { ctx } = ctxFor(tmp(), fakeFetch([]).fn);
    ctx.env = { HOME: h, USERPROFILE: h, AIHUB_CONFIG_HOME: join(h, ".config", "aihub"), AIHUB_OPENCODE_VERSION: "1.19.6" };
    expect(await main(["skills", "install", "--client", "opencode"], ctx)).toBe(0);
    const f = join(h, ".config", "opencode", "plugin", "aihub-run-state.js");
    expect(existsSync(f)).toBe(true);
    expect(readFileSync(f, "utf8")).toMatch(/^\/\/ aihub \S+\n/);
    expect(await main(["skills", "uninstall", "--client", "opencode"], ctx)).toBe(0);
    expect(existsSync(f)).toBe(false);
  });
});
