import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run as refine } from "../src/commands/refine.js";
import { closedFile } from "../src/lib/idleChats.js";
import type { ApiRunner } from "../src/lib/opencodeApi.js";
import { addVersion, readRefinement, saveRefinement } from "../src/lib/refinement.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch } from "./helpers.js";
import { setup } from "./storiesWorld.js";

const NOW = Date.parse("2026-12-02T10:00:00Z");
const WRITER = "ses_writer1";
const OTHER = "ses_other1";
const FRESH = "ses_fresh1";

/** A fake `opencode api` (opencode 2.4): the sessions it knows, and every message it took, per session. */
function fakeOpencode(known: string[] = [WRITER, OTHER]) {
  const prompts: { session: string; text: string }[] = [];
  const sessions = new Set(known);
  let down = false;
  /** what the chat does the moment it takes a message (before the sending command ends) */
  const hooks: { onPrompt?: (session: string) => void } = {};
  const run: ApiRunner = (args) => {
    const [, method, path, , data] = args;
    if (down) return { status: 1, stdout: "", stderr: "connect ECONNREFUSED 127.0.0.1:4096" };
    const ok = (v: unknown) => ({ status: 0, stdout: JSON.stringify({ data: v }), stderr: "" });
    const m = /^\/api\/session\/(ses_[A-Za-z0-9]+)(\/prompt)?$/.exec(path);
    if (method === "POST" && path === "/api/session") {
      sessions.add(FRESH);
      return ok({ id: FRESH, title: (JSON.parse(data) as { title: string }).title });
    }
    if (m && !sessions.has(m[1])) return { status: 1, stdout: "", stderr: "HTTP 404 Not Found: session not found" };
    if (m && method === "POST" && m[2]) {
      prompts.push({ session: m[1], text: (JSON.parse(data) as { text: string }).text });
      hooks.onPrompt?.(m[1]);
      return ok({});
    }
    if (m && method === "GET") return ok({ id: m[1], title: `chat ${m[1]}`, location: { directory: "C:/work/test-project" }, time: { busy: 1, idle: 2 } });
    return ok([]);
  };
  return { run, prompts, sessions, hooks, stop: () => (down = true), start: () => (down = false) };
}

function world(session: string | undefined = WRITER) {
  const dir = mkdtempSync(join(tmpdir(), "aihub-refine-"));
  const t = ctxFor(dir, fakeFetch([]).fn);
  if (session) t.ctx.env.OPENCODE_SESSION_ID = session;
  let now = NOW;
  t.ctx.now = () => (now += 1000);
  const file = (name: string, value: unknown) => {
    const f = join(dir, name);
    writeFileSync(f, typeof value === "string" ? value : JSON.stringify(value), "utf8");
    return f;
  };
  const as = (s: string | undefined) => ({ ...t.ctx, env: { ...t.ctx.env, OPENCODE_SESSION_ID: s } });
  const last = () => JSON.parse(t.lines[t.lines.length - 1]) as { story: { status: string; currentVersion: number }; comments: { id: string; status: string; reason?: string; processedInVersion?: number }[]; refs: { version: number; sections: Record<string, { id: string; text: string }[]>; changes: { itemId: string; text: string }[] }[]; delivery?: { delivered: boolean; reason?: string; choices?: string[]; message?: string } };
  return { ...t, dir, file, as, last };
}

const V1 = {
  sections: {
    summary: ["Reports wants one current status per return."],
    criteria: [{ id: "ac-1", text: "mart_returns has one row per return number." }, { id: "ac-2", text: "The model is rebuilt in full on every run." }],
    tasks: [{ id: "task-1", repo: "test-project", text: "Add the model mart_returns." }],
    tests: [{ id: "test-1", criterion: "ac-1", text: "The unique test on the return number passes." }],
    questions: [{ id: "q-1", text: "Which statuses exist?", options: ["three", "four"] }],
  },
};

/** The agent in its chat wrote v1 of story 4827. */
async function withV1(w: ReturnType<typeof world>, api: ReturnType<typeof fakeOpencode>) {
  await refine(["ask", "--id", "4827", "--title", "Returns: one status per return"], w.ctx, api.run);
  await refine(["write", "--id", "4827", "--file", w.file("v1.json", V1)], w.ctx, api.run);
}

describe("aihub refine: a story's refinement as a review, tied to the chat that wrote it", () => {
  it("the whole loop stays in one chat: v1, comments, send, v2 with the comments processed, approve starts the run there", async () => {
    const w = world();
    const api = fakeOpencode();
    await refine(["ask", "--id", "4827", "--title", "Returns: one status per return"], w.ctx, api.run);
    expect(w.lines.join("\n")).toContain("aihub refine write --id 4827 --file");
    await refine(["write", "--id", "4827", "--file", w.file("v1.json", V1), "--json"], w.ctx, api.run);
    expect(w.last().story).toMatchObject({ status: "waiting_user", currentVersion: 1, session: { id: WRITER } });
    // a line without an id got one
    expect(w.last().refs[0].sections.summary[0].id).toBe("sum-1");

    // the user reviews from outside the chat (the Refine page): no session in the environment
    const page = w.as(undefined);
    await refine(["comment", "--id", "4827", "--item", "ac-2", "--kind", "change", "--text", "Make it incremental.", "--quote", "rebuilt in full"], page, api.run);
    await refine(["verdict", "--id", "4827", "--item", "ac-1", "--verdict", "approve"], page, api.run);
    await refine(["answer", "--id", "4827", "--item", "q-1", "--text", "four"], page, api.run);
    await refine(["send", "--id", "4827", "--json"], page, api.run);
    expect(w.last().delivery).toEqual({ delivered: true, session: WRITER });
    expect(w.last().story.status).toBe("waiting_agent");
    expect(w.last().comments.map((c) => c.status)).toEqual(["sent", "sent", "sent"]);
    // exactly one message, to the chat that wrote the refinement, with the user's words
    expect(api.prompts.map((p) => p.session)).toEqual([WRITER]);
    expect(api.prompts[0].text).toContain("Refine story 4827: process 2 open comments, write v2");
    expect(api.prompts[0].text).toContain('ac-2 (AC 2): change (about the words "rebuilt in full"): Make it incremental.');
    expect(api.prompts[0].text).toContain('the answer to "Which statuses exist?" is: four');

    // the agent writes v2: the changed line keeps its id, a new one gets the next number
    const v2 = { sections: { ...V1.sections, criteria: [V1.sections.criteria[0], { id: "ac-2", text: "The model is incremental." }, { text: "The first sign-up date is kept." }], questions: [] }, changes: [{ itemId: "ac-2", text: "From a full rebuild to incremental." }] };
    await refine(["write", "--id", "4827", "--file", w.file("v2.json", v2), "--json"], w.ctx, api.run);
    const after = w.last();
    expect(after.story).toMatchObject({ status: "waiting_user", currentVersion: 2 });
    expect(after.refs[1].sections.criteria.map((c) => c.id)).toEqual(["ac-1", "ac-2", "ac-3"]);
    expect(after.refs[1].changes).toEqual([{ itemId: "ac-2", text: "From a full rebuild to incremental." }]);
    expect(after.comments.every((c) => c.status === "processed" && c.processedInVersion === 2)).toBe(true);

    // approve: the run starts in the same chat, with what was agreed
    await refine(["comment", "--id", "4827", "--item", "task-1", "--kind", "note", "--text", "Use the existing staging model."], page, api.run);
    await refine(["approve", "--id", "4827", "--note", "Small commits.", "--json"], page, api.run);
    expect(w.last().story.status).toBe("running");
    expect(api.prompts.map((p) => p.session)).toEqual([WRITER, WRITER]);
    expect(api.prompts[1].text).toContain("Run story 4827 from refinement v2 (3 acceptance criteria)");
    expect(api.prompts[1].text).toContain("instruction on Task 1: note: Use the existing staging model.");
    expect(api.prompts[1].text).toContain("note: Small commits.");
    expect(api.prompts[1].text).toContain("aihub prompt render story-run --id 4827");
    // approved: a new version needs the user to reopen it
    await expect(refine(["write", "--id", "4827", "--file", w.file("v3.json", v2)], w.ctx, api.run)).rejects.toThrow(/approved.*reopen/);
  });

  it("another chat in the same folder gets nothing and cannot write; it takes over only by an explicit attach", async () => {
    const w = world();
    const api = fakeOpencode();
    await withV1(w, api);
    await expect(refine(["write", "--id", "4827", "--file", w.file("x.json", V1)], w.as(OTHER), api.run)).rejects.toThrow(/belongs to another chat.*ses_writer1.*only when the user says so/s);
    await expect(refine(["ask", "--id", "4827"], w.as(OTHER), api.run)).rejects.toThrow(/belongs to another chat/);
    expect(readRefinement(w.ctx.env, 4827)!.currentVersion).toBe(1);
    await refine(["comment", "--id", "4827", "--item", "ac-1", "--text", "Name the table."], w.as(undefined), api.run);
    await refine(["send", "--id", "4827"], w.as(undefined), api.run);
    expect(api.prompts.every((p) => p.session === WRITER)).toBe(true);

    // the user's explicit choice: the other chat gets a handoff and from then on the comments
    await refine(["session", "--id", "4827", "--attach", OTHER, "--json"], w.as(undefined), api.run);
    expect(w.last().story).toMatchObject({ session: { id: OTHER, title: `chat ${OTHER}` } });
    expect(api.prompts[api.prompts.length - 1]).toMatchObject({ session: OTHER });
    expect(api.prompts[api.prompts.length - 1].text).toContain("Take over the refinement of story 4827");
  });

  it("a chat closed as idle: nothing is sent, the comments say not delivered, and the user chooses; after resume the same chat gets them", async () => {
    const w = world();
    const api = fakeOpencode();
    await withV1(w, api);
    const page = w.as(undefined);
    await refine(["comment", "--id", "4827", "--item", "ac-1", "--text", "Name the table."], page, api.run);
    mkdirSync(join(w.ctx.env.AIHUB_CONFIG_HOME!, "sessions"), { recursive: true });
    writeFileSync(closedFile(w.ctx.env), JSON.stringify({ schema: 1, at: "2026-12-02T11:00:00Z", line: "", freedMb: 1, closed: [{ session: WRITER, memMb: 1, idleMinutes: 40, closedAt: "2026-12-02T11:00:00Z", reopen: `opencode --session ${WRITER}` }] }));
    await refine(["send", "--id", "4827", "--json"], page, api.run);
    expect(w.last().delivery).toMatchObject({ delivered: false, reason: "sessionClosed", choices: ["resume", "newChat", "attach"] });
    expect(w.last().delivery!.message).toContain("nothing goes to another chat by itself");
    expect(w.last().comments[0]).toMatchObject({ status: "not_delivered", reason: "the chat is closed" });
    expect(w.last().story.status).toBe("waiting_user");
    expect(api.prompts).toEqual([]);
    await refine(["show", "--id", "4827", "--check-session", "--json"], page, api.run);
    expect((JSON.parse(w.lines[w.lines.length - 1]) as { sessionState: { state: string } }).sessionState.state).toBe("closed");

    w.ctx.now = () => Date.parse("2026-12-02T12:00:00Z");
    await refine(["session", "--id", "4827", "--resume", "--json"], { ...page, now: w.ctx.now }, api.run);
    expect((JSON.parse(w.lines[w.lines.length - 1]) as { open: string }).open).toBe(`opencode --session ${WRITER}`);
    await refine(["send", "--id", "4827", "--json"], { ...page, now: w.ctx.now }, api.run);
    expect(w.last().delivery).toEqual({ delivered: true, session: WRITER });
    expect(w.last().comments[0].status).toBe("sent");
  });

  it("a chat that no longer exists, or opencode that is down: not delivered with the reason; a new chat with a handoff is the user's choice", async () => {
    const w = world();
    const api = fakeOpencode();
    await withV1(w, api);
    const page = w.as(undefined);
    await refine(["comment", "--id", "4827", "--item", "ac-1", "--text", "Name the table."], page, api.run);
    api.stop();
    await refine(["send", "--id", "4827", "--json"], page, api.run);
    expect(w.last().delivery).toMatchObject({ delivered: false, reason: "opencodeUnreachable" });
    api.start();
    api.sessions.delete(WRITER);
    await refine(["approve", "--id", "4827", "--json"], page, api.run);
    expect(w.last().delivery).toMatchObject({ delivered: false, reason: "sessionGone", choices: ["newChat", "attach"] });
    // approved, but the run did not start: it stays ready, and no other chat got anything
    expect(w.last().story.status).toBe("ready");
    expect(api.prompts).toEqual([]);

    await refine(["session", "--id", "4827", "--new-chat", "--folder", w.dir, "--json"], page, api.run);
    expect(w.last().story).toMatchObject({ session: { id: FRESH, folder: w.dir } });
    expect(api.prompts[0]).toMatchObject({ session: FRESH });
    expect(api.prompts[0].text).toContain(`the chat that wrote it, ${WRITER}, is closed or gone`);
    await refine(["approve", "--id", "4827", "--json"], page, api.run);
    expect(w.last().story.status).toBe("running");
    expect(api.prompts[1]).toMatchObject({ session: FRESH });
    expect(api.prompts[1].text).toContain("Run story 4827 from refinement v1 (2 acceptance criteria)");
  });

  it("request from the page: the chosen chat is asked to write v1; take-back and a wrong file say what to do", async () => {
    const w = world(undefined);
    const api = fakeOpencode();
    await refine(["request", "--id", "4827", "--title", "Returns: one status per return", "--state", "Active", "--json"], w.ctx, api.run);
    expect(w.last().delivery).toMatchObject({ delivered: false, reason: "noSession" });
    await refine(["request", "--id", "4827", "--session", WRITER, "--json"], w.ctx, api.run);
    expect(w.last().story).toMatchObject({ status: "waiting_agent", title: "Returns: one status per return", state: "Active", session: { id: WRITER, title: `chat ${WRITER}` } });
    expect(api.prompts[0]).toMatchObject({ session: WRITER });
    expect(api.prompts[0].text.split("\n")[0]).toBe("Refine story 4827: write v1");
    await refine(["take-back", "--id", "4827", "--json"], w.ctx, api.run);
    expect(w.last().story.status).toBe("new");
    await expect(refine(["write", "--id", "4827", "--file", w.file("bad.json", { sections: { criteria: [{ id: "ac-1", text: "a" }, { id: "ac-1", text: "b" }] } })], w.as(WRITER), api.run)).rejects.toThrow(/ac-1 is used twice/);
    await expect(refine(["write", "--id", "4827", "--file", w.file("bad2.json", { sections: { summary: ["x"] } })], w.as(WRITER), api.run)).rejects.toThrow(/at least one acceptance criterion/);
    await expect(refine(["comment", "--id", "4827", "--item", "ac-1", "--text", "x"], w.ctx, api.run)).rejects.toThrow(/no refinement to comment on yet/);
  });

  it("a chat that answers at once: the version it writes while send is still running is kept", async () => {
    const w = world();
    const api = fakeOpencode();
    await withV1(w, api);
    const page = w.as(undefined);
    await refine(["comment", "--id", "4827", "--item", "ac-2", "--text", "Make it incremental."], page, api.run);
    api.hooks.onPrompt = () => {
      const r = readRefinement(w.ctx.env, 4827)!;
      // the chat sees what send wrote first: the comment is sent and the story waits for the agent
      expect(r.status).toBe("waiting_agent");
      addVersion(r, { sections: { ...V1.sections, criteria: [V1.sections.criteria[0], { id: "ac-2", text: "The model is incremental." }] } }, WRITER, NOW + 60_000);
      // the agent named no changes: they are worked out from the ids
      expect(r.versions[1].changes).toEqual([{ itemId: "ac-2", text: "Changed." }]);
      saveRefinement(w.ctx.env, r, NOW + 60_000);
    };
    await refine(["send", "--id", "4827", "--json"], page, api.run);
    expect(w.last().story).toMatchObject({ status: "waiting_user", currentVersion: 2 });
    expect(w.last().comments[0]).toMatchObject({ status: "processed", processedInVersion: 2 });
    expect(readRefinement(w.ctx.env, 4827)!.versions.length).toBe(2);
  });

  it("list: your stories from Azure DevOps with the refinements of this PC; without Azure DevOps the refinements alone, with the reason", async () => {
    const t = setup();
    const api = fakeOpencode();
    t.ctx.env.OPENCODE_SESSION_ID = WRITER;
    await refine(["ask", "--id", "101"], t.ctx, api.run);
    await refine(["write", "--id", "101", "--file", (() => { const f = join(mkdtempSync(join(tmpdir(), "aihub-refine-")), "v1.json"); writeFileSync(f, JSON.stringify(V1)); return f; })()], t.ctx, api.run);
    t.lines.length = 0;
    expect(await main(["refine", "list", "--json"], t.ctx)).toBe(0);
    const got = JSON.parse(t.lines[0]) as { stories: { number: number; status: string; title: string }[]; problem?: string };
    expect(got.problem).toBeUndefined();
    expect(got.stories[0]).toMatchObject({ number: 101, status: "waiting_user", title: "bench-a1b2c3 Export the orders report" });
    expect(got.stories.some((s) => s.status === "new")).toBe(true);

    const off = ctxFor(mkdtempSync(join(tmpdir(), "aihub-refine-")), fakeFetch([]).fn);
    off.ctx.env.AIHUB_CONFIG_HOME = t.ctx.env.AIHUB_CONFIG_HOME;
    expect(await main(["refine", "list", "--json"], off.ctx)).toBe(0);
    const local = JSON.parse(off.lines[0]) as { stories: { number: number }[]; problem?: string };
    expect(local.stories.map((s) => s.number)).toEqual([101]);
    expect(local.problem).toContain("could not be read from Azure DevOps");
  });
});
