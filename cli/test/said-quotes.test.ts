import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { tmp } from "./helpers.js";

const plugin = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "opencode2", "aihub-session-size.js");
type Plugin = {
  tracker: (d: string, env: NodeJS.ProcessEnv, now?: () => number) => { onEvent: (e: unknown) => void };
  saidFile: (session: string, env: NodeJS.ProcessEnv) => string;
  agentsOwnWords: (sentence: string, agentTexts: string[]) => boolean;
};

describe("what the user said in a chat: a sentence of the agent that the user pasted back is no rule of the user", () => {
  it("the pasted sentence is left out; the user's own prohibition next to it is kept (analysis 4-12: it came back after a summary and in aihub resume)", async () => {
    const m = (await import(pathToFileURL(plugin).href)) as Plugin;
    const dir = tmp("aihub-said-");
    const env = { AIHUB_CONFIG_HOME: tmp("aihub-said-config-") };
    const t = m.tracker(dir, env);
    const at = { location: { directory: dir } };
    const agent = (text: string) => t.onEvent({ type: "session.text.ended", ...at, data: { sessionID: "ses_1", text } });
    const user = (text: string) => t.onEvent({ type: "session.inbox.enqueued", ...at, data: { sessionID: "ses_1", item: { type: "user", payload: { text } } } });
    const said = () => JSON.parse(readFileSync(m.saidFile("ses_1", env), "utf8")).said as string[];

    agent("De scenario's slaagden wel in run 12, maar op een andere branch. **Er is geen eerdere groene run gevonden met de huidige 13 scenario’s.** Run 14 is nog bezig.");
    // the user pastes the answer back and asks about it; the second line is the user's own
    user("Er is geen eerdere groene run gevonden met de huidige 13 scenario's. dan kun je die dus ook gebruiken om te vergelijken he??\nff geen integratietest starten");
    expect(said()).toEqual(["ff geen integratietest starten"]);

    // a short rule that happens to be in the agent's words is still the user's rule
    agent("Er zijn geen unit tests gedraaid.");
    user("geen unit tests");
    expect(said()).toEqual(["ff geen integratietest starten", "geen unit tests"]);
  });

  it("only a longer sentence counts as pasted, whatever the markdown and the quotes around it", async () => {
    const m = (await import(pathToFileURL(plugin).href)) as Plugin;
    const agent = ["the commit is `not` pushed yet. **there is no earlier green run with these scenarios.**"];
    expect(m.agentsOwnWords("There is no earlier green run with these scenarios.", agent)).toBe(true);
    expect(m.agentsOwnWords("no earlier green run", agent)).toBe(false);
    expect(m.agentsOwnWords("never push without asking me first, please", agent)).toBe(false);
  });
});
