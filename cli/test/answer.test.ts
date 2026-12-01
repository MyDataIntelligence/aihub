import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { answerValue, questionOf } from "../src/commands/jobs.js";
import { addJob, readJob, setState, type Board } from "../src/lib/jobs.js";
import { answerSession, opencodeApi, shellSafeJson, type ApiRunner } from "../src/lib/opencodeApi.js";
import { progress } from "../src/lib/e2e/run.js";
import { ctxFor, fakeFetch } from "./helpers.js";

const NOW = Date.parse("2026-11-29T10:00:00Z");
const BIG = { cores: 8, freeBytes: 16 * 1024 ** 3 };

/** A fake `opencode api`: answers per "METHOD path" and records every call with its body. */
function fakeApi(routes: Record<string, unknown>) {
  const calls: { method: string; path: string; body?: unknown; line: string }[] = [];
  const run: ApiRunner = (args, line) => {
    const [, method, path, , data] = args;
    const body = data ? JSON.parse(data) : undefined;
    calls.push({ method, path, body, line });
    const hit = routes[`${method} ${path}`];
    // a route this opencode does not have: `opencode api` fails with the HTTP status
    if (hit === undefined && method === "GET") return { status: 1, stdout: "", stderr: "HTTP 404 Not Found" };
    return { status: 0, stdout: hit === undefined ? "" : JSON.stringify(hit), stderr: "" };
  };
  return { run, calls };
}

describe("answering a waiting session from outside the chat", () => {
  it("JSON for the command line has no character cmd.exe or the argv rules could change", () => {
    const s = shellSafeJson({ answer: { q0: 'Ja & "nee" | 100% <ok> !' } });
    expect(s).not.toMatch(/[&|%<>!^]/);
    expect(JSON.parse(s)).toEqual({ answer: { q0: 'Ja & "nee" | 100% <ok> !' } });
  });

  it("opencode 2.4: the session's own form and permission routes (no /api/form/request any more); the permission reply carries decision (live 2.4.2)", () => {
    const form = fakeApi({ "GET /api/session/ses_abc/form": { data: [{ id: "frm_24", sessionID: "ses_abc", title: "Questions", fields: [{ key: "q0", type: "string", options: [{ value: "rood", label: "rood" }] }] }] } });
    expect(answerSession("ses_abc", "rood", { choice: 1 }, form.run)).toEqual({ ok: true, kind: "question", sessionID: "ses_abc", answer: "rood" });
    expect(form.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/session/ses_abc/form", "POST /api/session/ses_abc/form/frm_24/reply"]);
    expect(form.calls.at(-1)!.body).toEqual({ answer: { q0: "rood" } });
    const perm = fakeApi({ "GET /api/session/ses_abc/form": { data: [] }, "GET /api/session/ses_abc/permission": { data: [{ id: "per_24", sessionID: "ses_abc" }] } });
    expect(answerSession("ses_abc", "", { choice: 1 }, perm.run).answer).toBe("once");
    expect(perm.calls.at(-1)).toMatchObject({ path: "/api/session/ses_abc/permission/per_24/reply", body: { decision: "once", reply: "once" } });
  });

  it("an open form gets the answer under its first field; the Windows command line quotes the JSON (2.0 preview: /api/form/request)", () => {
    const api = fakeApi({ "GET /api/form/request": { data: [{ id: "frm_1", sessionID: "ses_abc", fields: [{ id: "q0" }] }] } });
    expect(answerSession("ses_abc", "test-project eerst", {}, api.run)).toEqual({ ok: true, kind: "question", sessionID: "ses_abc", answer: "test-project eerst" });
    const reply = api.calls.at(-1)!;
    expect(reply).toMatchObject({ method: "POST", path: "/api/session/ses_abc/form/frm_1/reply", body: { answer: { q0: "test-project eerst" } } });
    expect(reply.line).toMatch(/^opencode api POST \/api\/session\/ses_abc\/form\/frm_1\/reply --data "\{\\"answer\\":/);
  });

  it("a permission request gets once (choice 1) or reject (choice 2); without either the text becomes a message", () => {
    const perm = fakeApi({ "GET /api/form/request": { data: [] }, "GET /api/permission/request": { data: [{ id: "per_9", sessionID: "ses_abc" }] } });
    expect(answerSession("ses_abc", "reject", { choice: 2 }, perm.run).answer).toBe("reject");
    expect(perm.calls.at(-1)).toMatchObject({ path: "/api/session/ses_abc/permission/per_9/reply", body: { decision: "reject", reply: "reject" } });
    const none = fakeApi({ "GET /api/form/request": { data: [] }, "GET /api/permission/request": { data: [] } });
    expect(answerSession("ses_abc", "ga door met test-consumer", {}, none.run).kind).toBe("chat");
    expect(none.calls.at(-1)).toMatchObject({ path: "/api/session/ses_abc/prompt", body: { text: "ga door met test-consumer" } });
  });

  it("refuses what is not a session id or an api path, and says when opencode has no api command (1.x)", () => {
    expect(() => answerSession("ses_abc; rm -rf", "x", {}, fakeApi({}).run)).toThrow(/not an opencode session id/);
    expect(() => opencodeApi("GET", "/api/x & calc", undefined, fakeApi({}).run)).toThrow(/not an opencode api path/);
    const old: ApiRunner = () => ({ status: 1, stdout: "", stderr: "Error: unknown command 'api'" });
    expect(() => opencodeApi("GET", "/api/form/request", undefined, old)).toThrow(/opencode 2\.0 is needed/);
  });

  it("choice n follows the order of the question's choices; a permission without choices: 1 once, 2 reject; text from a file", () => {
    const q = questionOf("Welke repo eerst?", "test-project|test-consumer", undefined)!;
    expect(q).toEqual({ text: "Welke repo eerst?", kind: "question", choices: [{ label: "test-project" }, { label: "test-consumer" }] });
    expect(answerValue(q, "2", undefined)).toEqual({ value: "test-consumer", choice: 2 });
    expect(() => answerValue(q, "3", undefined)).toThrow(/has 2 choices/);
    expect(answerValue({ text: "Toestaan?", kind: "permission" }, "2", undefined)).toEqual({ value: "reject", choice: 2 });
    const f = join(mkdtempSync(join(tmpdir(), "aihub-answer-")), "a.txt");
    writeFileSync(f, "﻿doe test-project eerst\n", "utf8");
    expect(answerValue(q, undefined, f)).toEqual({ value: "doe test-project eerst" });
    expect(() => answerValue(q, "1", f)).toThrow(/--choice <n> or --text-file/);
  });
});

describe("the question on the board and in the run state", () => {
  it("a waiting job keeps its question; once it runs again the question is gone", () => {
    const b: Board = { dir: mkdtempSync(join(tmpdir(), "aihub-jobs-q-")), label: "t" };
    addJob(b, { task: "test-project: orders" }, NOW, BIG);
    setState(b, "T1", "waiting", { question: { text: "Welke prijs?", kind: "question", choices: [{ label: "netto" }, { label: "bruto" }] }, session: "ses_1" }, NOW, BIG);
    expect(readJob(b, "T1")).toMatchObject({ state: "waiting", session: "ses_1", question: { text: "Welke prijs?" } });
    setState(b, "T1", "running", { last: "answered: netto" }, NOW + 1, BIG);
    expect(readJob(b, "T1")!.question).toBeUndefined();
  });

  it("story progress --waiting input --question --session: the run state has both; the run goes on: the question is gone, the session stays", () => {
    const { ctx } = ctxFor(mkdtempSync(join(tmpdir(), "aihub-run-q-")), fakeFetch([]).fn);
    const r = progress(ctx, { id: 42, waiting: "input", question: { text: "Eerst testen?", kind: "question", choices: [{ label: "ja" }, { label: "nee" }] }, session: "ses_main" });
    expect(r).toMatchObject({ waiting: true, waitingFor: "input", session: "ses_main", question: { text: "Eerst testen?" } });
    const after = progress(ctx, { id: 42, resume: true });
    expect(after.question).toBeUndefined();
    expect(after.session).toBe("ses_main");
  });
});
