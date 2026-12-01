import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isJournaled } from "../src/lib/journal.js";
import { headOf, listFor, placeList, pointerFile, readList } from "../src/lib/todo.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";

const NOW = Date.parse("2026-12-01T10:00:00Z");

/** A folder that is no repository: the list belongs to the folder. No git anywhere in these tests. */
function world(dir = tmp("aihub-todo-")) {
  const c = ctxFor(dir, fakeFetch([]).fn);
  c.ctx.now = () => NOW;
  const go = async (...a: string[]) => {
    c.lines.length = 0;
    c.errs.length = 0;
    return main(["todo", ...a], c.ctx);
  };
  return { ...c, dir, go, text: () => c.lines.join("\n") };
}

/** A work tree as git leaves it on disk (only the files aihub reads): `.git/HEAD` names the branch. */
function fakeRepo(branch: string, dir = tmp("aihub-todo-repo-")) {
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
  return dir;
}

describe("aihub todo: what the user asked stays on the list", () => {
  it("four things in one message become four points in the order asked, in the user's words; the answer is the whole list and the next step", async () => {
    const w = world();
    expect(await w.go("add", "fix de datum in de export", "werk de PR-tekst bij", "draai de tests van orders", "zet de versie op 1.2", "--check", "pytest tests/test_export.py")).toBe(0);
    expect(w.lines.join("\n").split("\n")).toEqual([
      "plan: show this list to the user once, as it is, then work it down in this order without asking",
      expect.stringMatching(/^to-do .+: 0\/4 done, 4 open$/),
      "[ ] 1 fix de datum in de export (check: pytest tests/test_export.py)",
      "[ ] 2 werk de PR-tekst bij",
      "[ ] 3 draai de tests van orders",
      "[ ] 4 zet de versie op 1.2",
      'next: aihub todo start 1, then 2, 3, 4. Do not end your turn with open points: go on, or aihub todo wait <n> --why "<what it waits for>".',
    ]);
  });

  it("a message while the work runs is added and replaces nothing; the same words are not added twice", async () => {
    const w = world();
    await w.go("add", "fix de datum in de export", "werk de PR-tekst bij");
    expect(await w.go("next")).toBe(0);
    expect(w.text()).toContain("now 1, the user's words: fix de datum in de export");
    expect(await w.go("add", "en voeg ook een regel toe aan de changelog")).toBe(0);
    expect(w.text().split("\n")[0]).toBe("added 3, nothing replaced: tell the user in one line and go on");
    expect(w.text()).toContain("[>] 1 fix de datum in de export");
    expect(w.text()).toContain("[ ] 2 werk de PR-tekst bij");
    expect(w.text()).toContain("[ ] 3 en voeg ook een regel toe aan de changelog");
    expect(w.text()).toContain("next: go on with 1, then 2, 3;");
    // after a summary the agent adds the same thing again: once on the list
    expect(await w.go("add", "Werk de  PR-tekst bij")).toBe(0);
    expect(w.text()).toContain("note: 2 is on the list already (open): not added twice");
    expect(readList(listFor(w.ctx)).items).toHaveLength(3);
  });

  it('"instead of" replaces one point (dropped with the reason), "first this" goes before the open points', async () => {
    const w = world();
    await w.go("add", "a", "b", "c");
    await w.go("start", "1");
    expect(await w.go("add", "b maar dan in het Engels", "--instead", "2")).toBe(0);
    expect(w.text()).toContain("added 4 instead of 2");
    expect(w.text()).toContain("[-] 2 b - dropped: replaced by 4");
    expect(await w.go("add", "eerst de build repareren", "--first")).toBe(0);
    expect(readList(listFor(w.ctx)).items.map((i) => i.n)).toEqual([1, 2, 5, 3, 4]);
    expect(w.text()).toContain("next: go on with 1, then 5, 3, 4;");
  });

  it("done keeps the result, wait and drop need the reason, and the next step says when the turn may end", async () => {
    const w = world();
    await w.go("add", "a", "b", "c");
    expect(await w.go("done", "1", "--note", "test groen")).toBe(0);
    expect(w.text()).toContain("[x] 1 a - test groen");
    expect(await w.go("drop", "2")).toBe(1);
    expect(w.errs.join("\n")).toContain('aihub todo drop 2 --why "<the user\'s words>"');
    expect(await w.go("wait", "3")).toBe(1);
    expect(await w.go("wait", "3", "--why", "pipeline run 812 loopt nog")).toBe(0);
    expect(w.text()).toContain("[?] 3 c - waits: pipeline run 812 loopt nog");
    expect(w.text()).toContain("next: aihub todo start 2.");
    expect(await w.go("drop", "2", "--why", "de gebruiker: hoeft niet meer")).toBe(0);
    expect(w.text().split("\n").at(-1)).toBe("next: nothing you can do now; end your turn and name 3 as open, each with why.");
    expect(await w.go("done", "3", "--note", "run 812 groen")).toBe(0);
    expect(w.text().split("\n")[0]).toMatch(/: 2\/2 done$/);
    expect(w.text().split("\n").at(-1)).toBe("next: all points are closed: report per point, one line each, then end your turn.");
    expect(await w.go("done", "9")).toBe(1);
    expect(w.errs.join("\n")).toContain("no point 9 on the to-do list");
    expect(await w.go("clear")).toBe(0);
    expect(w.text()).toContain("removed 3 closed point(s)");
    // the numbers go on after a clear
    await w.go("add", "d");
    expect(w.text()).toContain("[ ] 4 d");
  });

  it("--file takes the list lines of a file, --json gives the items with the user's words in full", async () => {
    const w = world();
    const f = join(tmp(), "ask.md");
    writeFileSync(f, "# vraag\n\n- [ ] eerste punt\n- tweede punt\n1. derde punt\n");
    expect(await w.go("add", "--file", f, "--json")).toBe(0);
    const j = JSON.parse(w.lines[0]);
    expect(j).toMatchObject({ total: 3, done: 0, open: 3, waiting: 0, touched: [1, 2, 3], changed: true, current: { n: 1, text: "eerste punt" } });
    expect(j.items.map((i: { text: string }) => i.text)).toEqual(["eerste punt", "tweede punt", "derde punt"]);
  });

  it("a subagent (AIHUB_JOB) reads the list and cannot change it: a fact with what it does instead", async () => {
    const w = world();
    await w.go("add", "a", "--job", "T1");
    expect(w.text()).toContain("[ ] 1 a (job T1)");
    w.ctx.env = { ...w.ctx.env, AIHUB_JOB: "T1" };
    expect(await w.go("done", "1")).toBe(1);
    expect(w.errs.join("\n")).toContain("the to-do list is the main agent's");
    expect(await w.go("list")).toBe(0);
    expect(w.text()).toContain("[ ] 1 a (job T1)");
  });
});

describe("aihub todo: where the list is kept", () => {
  it("in the aihub config folder, never in the work folder; nothing is written when nothing changed; not journaled (no git process)", async () => {
    const w = world();
    await w.go("add", "a", "b");
    expect(readdirSync(w.dir)).toEqual([]);
    const file = listFor(w.ctx).file;
    expect(file.startsWith(w.ctx.env.AIHUB_CONFIG_HOME!)).toBe(true);
    const before = readFileSync(file, "utf8");
    const at = statSync(file).mtimeMs;
    w.ctx.now = () => NOW + 60_000;
    await w.go("start", "1");
    const started = readFileSync(file, "utf8");
    expect(started).not.toBe(before);
    await w.go("start", "1");
    await w.go("list");
    expect(readFileSync(file, "utf8")).toBe(started);
    expect(JSON.parse(started).rev).toBe(2);
    expect(statSync(file).mtimeMs).toBeGreaterThanOrEqual(at);
    for (const sub of ["add", "list", "next", "done"]) expect(isJournaled("todo", [sub, "x"])).toBe(false);
  });

  it("the branch comes from .git/HEAD (also of a linked worktree): a story branch has the story's list, every folder of that story the same one", async () => {
    const a = fakeRepo("feature/4711-export");
    expect(headOf(join(a))).toEqual({ root: a, branch: "feature/4711-export" });
    // a linked worktree: `.git` is a file that points to its git folder
    const b = tmp("aihub-todo-wt-");
    const gitDir = join(a, ".git", "worktrees", "b");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/feature/4711-export\n");
    writeFileSync(join(b, ".git"), `gitdir: ${gitDir}\n`);
    mkdirSync(join(b, "src"));
    expect(headOf(join(b, "src"))?.branch).toBe("feature/4711-export");
    const env = { AIHUB_CONFIG_HOME: tmp("aihub-config-") };
    expect(placeList(env, a).key).toBe("story-4711");
    expect(placeList(env, join(b, "src")).file).toBe(placeList(env, a).file);
    // no story on the branch: the folder's own list
    expect(placeList(env, fakeRepo("main")).key).toMatch(/^folder-[0-9a-f]{16}$/);
    // the set folder of a story (no repository itself)
    const set = tmp("aihub-todo-set-");
    writeFileSync(join(set, ".aihub-set.json"), JSON.stringify({ story: 4712, branch: "feature/4712-x", repos: [] }));
    expect(placeList(env, set).key).toBe("story-4712");
  });

  it("the list follows the chat into a story's worktree and moves to the story, where a new chat finds it", async () => {
    const main_ = fakeRepo("main");
    const w = world(main_);
    w.ctx.env = { ...w.ctx.env, OPENCODE_SESSION_ID: "ses_one" };
    await w.go("add", "a", "b");
    const first = listFor(w.ctx);
    expect(first.key).toMatch(/^folder-/);
    const p = JSON.parse(readFileSync(pointerFile(w.ctx.env, "ses_one"), "utf8"));
    expect(p).toMatchObject({ sessionID: "ses_one", key: first.key, total: 2, done: 0, open: 2, waiting: 0, current: { n: 1, text: "a" }, lines: ["[ ] 1 a", "[ ] 2 b"] });
    // the same chat goes on in the story's worktree
    w.ctx.cwd = fakeRepo("feature/4711-export");
    expect(await w.go("done", "1", "--note", "klaar")).toBe(0);
    expect(w.text()).toContain("to-do story 4711: 1/2 done, 1 open");
    expect(existsSync(first.file)).toBe(false);
    expect(readList(placeList(w.ctx.env, w.ctx.cwd)).items.map((i) => i.state)).toEqual(["done", "open"]);
    // a new chat (another session) in that story: the same list
    w.ctx.env = { ...w.ctx.env, OPENCODE_SESSION_ID: "ses_two" };
    expect(await w.go("list")).toBe(0);
    expect(w.text()).toContain("[ ] 2 b");
    // a chat without a session id of its own: the chat the plugin saw start an aihub command
    w.ctx.env = { ...w.ctx.env, OPENCODE_SESSION_ID: "" };
    mkdirSync(join(w.ctx.env.AIHUB_CONFIG_HOME!, "sessions"), { recursive: true });
    writeFileSync(join(w.ctx.env.AIHUB_CONFIG_HOME!, "sessions", "last-aihub-call.json"), JSON.stringify({ sessionID: "ses_three", directory: w.ctx.cwd, at: new Date(NOW - 5_000).toISOString() }));
    await w.go("start", "2");
    expect(JSON.parse(readFileSync(pointerFile(w.ctx.env, "ses_three"), "utf8"))).toMatchObject({ key: "story-4711", current: { n: 2, text: "b" } });
  });
});

describe("the to-do list in status, resume and the goal", () => {
  it("aihub session status shows the count and the current point; --json has todo", async () => {
    const w = world();
    await w.go("add", "a", "b", "c");
    await w.go("done", "1");
    await w.go("start", "2");
    w.lines.length = 0;
    expect(await main(["session", "status", "--folder", w.dir], w.ctx)).toBe(0);
    expect(w.lines.join("\n")).toMatch(/to-do .+: 1\/3 done, 1 in progress, 1 open; now 2: b/);
    w.lines.length = 0;
    expect(await main(["session", "status", "--folder", w.dir, "--json"], w.ctx)).toBe(0);
    expect(JSON.parse(w.lines[0]).todo).toMatchObject({ total: 3, done: 1, open: 2, waiting: 0, current: { n: 2, text: "b" } });
  });

  it("aihub resume in a new chat shows the points that are not closed, also without a handoff or a repository", async () => {
    const w = world();
    await w.go("add", "a", "b", "c");
    await w.go("done", "1", "--note", "klaar");
    await w.go("wait", "3", "--why", "run 812");
    w.lines.length = 0;
    expect(await main(["resume"], w.ctx)).toBe(0);
    expect(w.lines.join("\n").split("\n")).toEqual([
      expect.stringMatching(/^to-do .+: 1\/3 done, 1 open, 1 waiting$/),
      "  [ ] 2 b",
      "  [?] 3 c - waits: run 812",
      "  (aihub todo next: go on with the first open point; end only when no point is open)",
    ]);
  });

  it("an open point holds the goal open, like an open job", async () => {
    const set = join(tmp("aihub-sets-"), "task-zip");
    mkdirSync(set, { recursive: true });
    writeFileSync(join(set, ".aihub-set.json"), JSON.stringify({ story: 0, branch: "feature/zip", task: { id: "task-zip", title: "Zip" }, repos: [] }));
    const w = world(set);
    w.ctx.env = { ...w.ctx.env, AIHUB_AUTOPILOT: "" };
    expect(await main(["goal", "set", "--text", "Zip", "--criterion", "the zip is read"], w.ctx)).toBe(0);
    expect(await main(["goal", "criterion", "--n", "1", "--result", "pass", "--evidence", "test_read_zip"], w.ctx)).toBe(0);
    await w.go("add", "lees de zip", "vul de tabel");
    expect(w.text()).toContain("to-do task-zip: 0/2 done");
    w.lines.length = 0;
    expect(await main(["goal", "check"], w.ctx)).toBe(0);
    expect(w.lines[0]).toBe("goal not reached: 2 open point(s) on the to-do list (aihub todo list): Zip");
    await w.go("done", "1", "2");
    w.lines.length = 0;
    expect(await main(["goal", "check", "--json"], w.ctx)).toBe(0);
    expect(JSON.parse(w.lines[0])).toMatchObject({ reached: true, openJobs: 0 });
  });
});

describe("the user's own words (the opencode plugin keeps the chat's messages)", () => {
  /** The chat's messages as the plugin keeps them: `turn` is the turn of the agent a message came in. */
  const asks = (w: ReturnType<typeof world>, session: string, list: [turn: number, text: string][]) => {
    w.ctx.env = { ...w.ctx.env, OPENCODE_SESSION_ID: session };
    mkdirSync(join(w.ctx.env.AIHUB_CONFIG_HOME!, "sessions"), { recursive: true });
    const entries = list.map(([turn, text], i) => ({ at: new Date(NOW - 600_000 + i * 1000).toISOString(), turn, text }));
    writeFileSync(join(w.ctx.env.AIHUB_CONFIG_HOME!, "sessions", `asks-${session}.json`), JSON.stringify({ sessionID: session, asks: entries }));
  };
  const texts = (w: ReturnType<typeof world>) => readList(listFor(w.ctx)).items.map((i) => i.text);
  const A = "Voeg in calc.py een functie sub(a, b) toe die a - b teruggeeft, met een test test_sub in test_calc.py.";
  const B = "Zet in README.md onderaan de regel 'Licentie: MIT'.";
  const C = "Zet in het bestand VERSION de versie op 1.1.0.";
  const K = "Kleine correctie op de eerste taak: noem de functie subtract in plaats van sub, ook in de test (test_subtract).";
  const D = "Voeg aan CHANGELOG.md de regel '- 1.1.0: subtract toegevoegd' toe.";

  it("a point that rewords one message of the user becomes that message, word for word", async () => {
    const w = world();
    asks(w, "ses_1", [[1, C], [1, K]]);
    expect(await w.go("add", "Zet in VERSION de versie op 1.1.0", "Hernoem sub naar subtract, ook test_sub -> test_subtract")).toBe(0);
    expect(texts(w)).toEqual([C, K]);
    expect(w.text()).not.toContain("the user also asked");
  });

  it("one message with several asks stays split in the agent's points and is not added whole", async () => {
    const w = world();
    asks(w, "ses_1", [[1, "Vier dingen: 1) voeg in calc.py een functie sub toe. 2) voeg een test test_sub toe. 3) zet in README.md een regel Functies. 4) zet VERSION op 1.1.0."]]);
    expect(await w.go("add", "voeg in calc.py een functie sub toe", "voeg een test test_sub toe", "zet in README.md een regel Functies", "zet VERSION op 1.1.0")).toBe(0);
    expect(texts(w)).toEqual(["voeg in calc.py een functie sub toe", "voeg een test test_sub toe", "zet in README.md een regel Functies", "zet VERSION op 1.1.0"]);
  });

  it("asks that come one by one: the list starts at the second, and the first (what the agent was working on) goes on it too, first", async () => {
    const w = world();
    asks(w, "ses_1", [[1, A], [1, B]]);
    expect(await w.go("add", "Zet in README.md onderaan de regel 'Licentie: MIT'")).toBe(0);
    expect(w.text().split("\n")[0]).toBe('note: the user also asked this in the chat; added as 2 in the user\'s words: do it, or close it with what was done (aihub todo done <n> --note "<result>")');
    expect(texts(w)).toEqual([A, B]);
    // every later message of the user is on the list at the next aihub todo call, whether the agent adds it or not
    asks(w, "ses_1", [[1, A], [1, B], [1, C], [2, K], [3, D]]);
    expect(await w.go("done", "2", "--note", "sub en test_sub, 2 passed")).toBe(0);
    expect(texts(w)).toEqual([A, B, C, K, D]);
    expect(w.text()).toContain("added as 3, 4, 5 in the user's words");
    // nothing twice: the agent adds one of them itself afterwards
    expect(await w.go("add", "CHANGELOG.md: regel '- 1.1.0: subtract toegevoegd' toevoegen")).toBe(0);
    expect(texts(w)).toEqual([A, B, C, K, D]);
    expect(await w.go("list")).toBe(0);
    expect(w.text()).not.toContain("the user also asked");
  });

  it("a new chat on an existing list starts from now: its first message is no point, its later ones are", async () => {
    const w = world();
    await w.go("add", "a", "b");
    asks(w, "ses_new", [[1, 'Ga verder met map proj: draai eerst "aihub resume" en ga door met de volgende stap.']]);
    expect(await w.go("list")).toBe(0);
    expect(texts(w)).toEqual(["a", "b"]);
    asks(w, "ses_new", [[1, "Ga verder"], [1, D]]);
    // the helper wrote new times: only the message after the one the list saw counts
    expect(await w.go("next")).toBe(0);
    expect(texts(w)).toEqual(["a", "b", D]);
  });
});
