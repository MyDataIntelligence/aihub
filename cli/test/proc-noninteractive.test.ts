import { describe, expect, it } from "vitest";
import { spawnSync } from "../src/lib/proc.js";

const envOf = (o: Record<string, unknown> = {}) =>
  String(spawnSync(process.execPath, ["-e", "console.log([process.env.GIT_TERMINAL_PROMPT, process.env.GCM_INTERACTIVE, process.env.AZURE_EXTENSION_USE_DYNAMIC_INSTALL].join('|'))"], { encoding: "utf8", ...o }).stdout).trim();

describe("a hidden child process never waits for a prompt nobody sees", () => {
  it("git, the credential manager and az get their non-interactive settings; a caller's own value and a visible process keep theirs", () => {
    expect(envOf()).toBe("0|never|yes_without_prompt");
    expect(envOf({ env: { ...process.env, GIT_TERMINAL_PROMPT: "1" } })).toBe("1|never|yes_without_prompt");
    const visible = envOf({ windowsHide: false, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    expect(visible).toBe("||");
  });
});
