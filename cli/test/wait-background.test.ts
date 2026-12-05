import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const plugin = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "opencode2", "aihub-run-state.js");
type Plugin = {
  WAIT_HINT: string;
  waitInBackground: (tools: unknown) => boolean;
  default: { setup: (ctx: unknown) => Promise<void> };
};

describe("a wait goes to the background at once (analysis 4-12: 18 waits blocked the chat 2 minutes each first)", () => {
  it("the shell tool's description gets one sentence, once; no shell tool or no tools: nothing", async () => {
    const m = (await import(pathToFileURL(plugin).href)) as Plugin;
    const tools = { shell: { description: "Runs a command." }, read: { description: "Reads a file." } };
    expect(m.waitInBackground(tools)).toBe(true);
    expect(tools.shell.description).toBe(`Runs a command.\n\n${m.WAIT_HINT}`);
    expect(tools.read.description).toBe("Reads a file.");
    // every model call runs the hook: the sentence is added once
    expect(m.waitInBackground(tools)).toBe(false);
    expect(tools.shell.description.split(m.WAIT_HINT)).toHaveLength(2);
    expect(m.waitInBackground({ bash: { description: "x" } })).toBe(true);
    expect(m.waitInBackground({ read: { description: "x" } })).toBe(false);
    expect(m.waitInBackground(undefined)).toBe(false);
    // advice, never a refusal
    expect(m.WAIT_HINT).not.toMatch(/never|refused|not allowed|must/i);
  });

  it("the plugin registers it as a context hook where opencode has one, and starts without it where it has none", async () => {
    const m = (await import(pathToFileURL(plugin).href)) as Plugin;
    const hooks: [string, (input: unknown) => Promise<void>][] = [];
    const events = { async *[Symbol.asyncIterator]() {} };
    await m.default.setup({ location: { directory: "C:/work" }, event: { subscribe: () => events }, session: { hook: async (name: string, fn: (input: unknown) => Promise<void>) => void hooks.push([name, fn]) } });
    expect(hooks.map((h) => h[0])).toEqual(["context"]);
    const input = { tools: { shell: { description: "Runs a command." } } };
    await hooks[0][1](input);
    expect(input.tools.shell.description).toContain("start it with background set to true");
    // an opencode without session.hook: the plugin still starts
    await expect(m.default.setup({ location: { directory: "C:/work" }, event: { subscribe: () => events }, session: {} })).resolves.toBeUndefined();
  });
});
