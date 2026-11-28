import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { helpTakesAgentFlag, opencodeTakesAgentFlag } from "../src/lib/clients.js";
import { planOpen, resumeArgs } from "../src/lib/open.js";

const help = (name: string) => readFileSync(join(__dirname, "fixtures", name), "utf8");

describe("opencode with and without --agent on its chat", () => {
  it("1.x lists --agent on the chat; the 2.0 preview does not (its `agent` command and `run --agent` do not count)", () => {
    expect(helpTakesAgentFlag(help("opencode-help-1.19.6.txt"))).toBe(true);
    expect(helpTakesAgentFlag(help("opencode-help-2.0-preview.txt"))).toBe(false);
    expect(helpTakesAgentFlag("  opencode agent               manage agents")).toBe(false);
  });

  it("AIHUB_OPENCODE_AGENT_FLAG overrides the probe", () => {
    expect(opencodeTakesAgentFlag({ AIHUB_OPENCODE_AGENT_FLAG: "0" })).toBe(false);
    expect(opencodeTakesAgentFlag({ AIHUB_OPENCODE_AGENT_FLAG: "1" })).toBe(true);
  });

  it("Fix from a toast: 1.x gets --agent aihub, the 2.0 preview the same command without it", () => {
    const ev = { id: "e1", repo: "C:\Users\test-user\test-project", client: "opencode" as const, message: "m", prompt: "/fix https://x/_build/results?buildId=1", agent: "aihub", at: 1 };
    expect(resumeArgs(ev)).toEqual(["opencode", "--agent", "aihub", "--prompt", ev.prompt]);
    expect(resumeArgs(ev, false)).toEqual(["opencode", "--prompt", ev.prompt]);
    expect(resumeArgs({ ...ev, session: "ses_1" }, false)).toEqual(["opencode", "--session", "ses_1", "--prompt", ev.prompt]);
    expect(planOpen(ev, "win32", true, false).text).not.toContain("--agent");
    expect(planOpen(ev, "win32", true, true).text).toContain("'--agent' 'aihub'");
    // Claude Code is not opencode: its --agent stays
    expect(resumeArgs({ ...ev, client: "claude" }, false)).toEqual(["claude", "--continue", "--agent", "aihub", ev.prompt]);
  });
});
