import { pathToFileURL } from "node:url";
import { spawnSync } from "./proc.js";
import { AihubError } from "./errors.js";

/**
 * Calls the opencode 2.0 background service through `opencode api` (it brings its own address and password; aihub never
 * keeps either). Used to answer a question or a permission prompt of a running session from outside the chat (the bar,
 * a colleague's terminal). opencode 1.x has no `api` command: the error says so.
 */

/** JSON that survives cmd.exe and the argv rules of Windows: every character outside a small safe set becomes \uXXXX. */
export function shellSafeJson(value: unknown): string {
  const u = (c: string) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  // every string literal is written again with its unsafe characters (quotes and backslashes too) as \uXXXX
  return JSON.stringify(value).replace(/"(?:[^"\\]|\\.)*"/g, (lit) => `"${(JSON.parse(lit) as string).replace(/[^A-Za-z0-9 .,:_\-/]/g, u)}"`);
}

export type ApiRunner = (args: string[], commandLine: string) => { status: number | null; stdout: string; stderr: string };

/** cmd.exe takes a command line of at most 8191 characters: a longer request is refused before it is cut off there. */
export const WINDOWS_LINE_MAX = 8000;

/** A runner with its own time limit; the answer may be large (a whole conversation is tens of MB). */
export const apiRunner =
  (timeoutMs: number): ApiRunner =>
  (args, line) => {
    if (process.platform === "win32" && line.length > WINDOWS_LINE_MAX) return { status: 1, stdout: "", stderr: `the request is too long for one command line on Windows (${line.length} characters, at most ${WINDOWS_LINE_MAX}): give long text as a file` };
    const o = { encoding: "utf8" as const, timeout: timeoutMs, maxBuffer: 512 * 1024 * 1024 };
    const r = process.platform === "win32" ? spawnSync(line, { ...o, shell: true }) : spawnSync("opencode", args, o);
    return { status: r.status, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
  };

const realRunner = apiRunner(30_000);

/** A flag of `opencode api` itself (`--server <url>`, `--param limit=200`): only characters that are safe on a command line. */
const API_FLAG = /^[A-Za-z0-9_.:/=[\]-]+$/;

/**
 * One request; the parsed JSON answer (undefined for an empty one). `flags` go after the request (`--server <url>` for a chat
 * that runs on another server than the background service, `--param key=value` for a query parameter).
 */
export function opencodeApi(method: "GET" | "POST", path: string, body?: unknown, run: ApiRunner = realRunner, flags: string[] = []): unknown {
  // a list continues with its own cursor (`?cursor=<opaque>`): the only query in the path
  if (!/^\/api\/[A-Za-z0-9_/-]+(\?cursor=[A-Za-z0-9_=-]+)?$/.test(path)) throw new AihubError(`not an opencode api path: ${path}`);
  const bad = flags.find((f) => !API_FLAG.test(f));
  if (bad !== undefined) throw new AihubError(`not a flag for opencode api: ${bad}`);
  const args = ["api", method, path, ...(body === undefined ? [] : ["--data", shellSafeJson(body)]), ...flags];
  // the command line for cmd.exe: the JSON in double quotes, its own quotes escaped for the argv parser
  const line = ["opencode", "api", method, path, ...(body === undefined ? [] : ["--data", `"${shellSafeJson(body).replace(/"/g, '\\"')}"`]), ...flags].join(" ");
  const r = run(args, line);
  if (r.status !== 0) {
    const why = (r.stderr || r.stdout).split("\n").find((l) => l.trim()) ?? "no answer";
    throw new AihubError(/Expected an operation|unknown command|Unrecognized/i.test(why) ? "opencode has no api command here (opencode 2.0 is needed to answer from outside the chat)" : `opencode api ${method} ${path} failed: ${why.trim()}`);
  }
  const text = r.stdout.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new AihubError(`opencode api ${method} ${path} did not answer with JSON`);
  }
}

interface Pending {
  kind: "form" | "permission";
  id: string;
  sessionID: string;
  /** the id of the first field of a form (the answer goes under it) */
  field?: string;
}

const listOf = (v: unknown): Record<string, unknown>[] => {
  const d = (v as { data?: unknown })?.data ?? v;
  if (Array.isArray(d)) return d as Record<string, unknown>[];
  if (d && typeof d === "object") return Object.values(d as Record<string, unknown>).flatMap((x) => (Array.isArray(x) ? (x as Record<string, unknown>[]) : []));
  return [];
};

/**
 * A list of the session's pending forms or permission requests. opencode 2.4 and later have them per session
 * (`/api/session/<id>/form`, `/api/session/<id>/permission`) and no `/api/form/request` any more (404); the 2.0 previews
 * only have the location-wide `/api/form/request` and `/api/permission/request`: asked when the session route is not there.
 */
function pendingList(sessionID: string, kind: "form" | "permission", run?: ApiRunner): Record<string, unknown>[] {
  try {
    return listOf(opencodeApi("GET", `/api/session/${encodeURIComponent(sessionID)}/${kind}`, undefined, run));
  } catch (e) {
    if (!/HTTP 404|Not Found/i.test((e as Error).message)) throw e;
  }
  return listOf(opencodeApi("GET", `/api/${kind}/request`, undefined, run));
}

/** The open form (question) or permission request of a session, newest first; undefined when it has none. */
export function pendingOf(sessionID: string, run?: ApiRunner): Pending | undefined {
  const of = (x: Record<string, unknown>) => String(x.sessionID ?? (x as { session?: string }).session ?? sessionID);
  const forms = pendingList(sessionID, "form", run).filter((f) => of(f) === sessionID);
  if (forms.length) {
    const f = forms[forms.length - 1];
    const fields = (f.fields ?? f.questions ?? (f.schema as { fields?: unknown })?.fields) as { id?: string; key?: string }[] | undefined;
    const first = Array.isArray(fields) && fields.length ? (fields[0].id ?? fields[0].key) : undefined;
    return { kind: "form", id: String(f.id ?? f.formID), sessionID, field: first ?? "q0" };
  }
  const perms = pendingList(sessionID, "permission", run).filter((p) => of(p) === sessionID);
  if (perms.length) {
    const p = perms[perms.length - 1];
    return { kind: "permission", id: String(p.id ?? p.requestID), sessionID };
  }
  return undefined;
}

export interface AnswerResult {
  ok: true;
  kind: "question" | "permission" | "chat";
  sessionID: string;
  answer: string;
}

/**
 * Answers what the session waits for: an open form gets `value` under its first field, a permission request gets once
 * (choice 1) or reject (choice 2), and without either the value goes to the session as a new message.
 */
export function answerSession(sessionID: string, value: string, o: { choice?: number } = {}, run?: ApiRunner): AnswerResult {
  if (!/^ses_[A-Za-z0-9]+$/.test(sessionID)) throw new AihubError(`not an opencode session id: ${sessionID}`);
  const p = pendingOf(sessionID, run);
  const enc = encodeURIComponent;
  if (p?.kind === "form") {
    opencodeApi("POST", `/api/session/${enc(sessionID)}/form/${enc(p.id)}/reply`, { answer: { [p.field ?? "q0"]: value } }, run);
    return { ok: true, kind: "question", sessionID, answer: value };
  }
  if (p?.kind === "permission") {
    const reply = o.choice === 2 || /^(reject|no|nee|deny)$/i.test(value) ? "reject" : "once";
    // opencode 2.4+ reads `decision` (and refuses the request without it), the 2.0 previews read `reply`: both are sent
    opencodeApi("POST", `/api/session/${enc(sessionID)}/permission/${enc(p.id)}/reply`, { decision: reply, reply }, run);
    return { ok: true, kind: "permission", sessionID, answer: reply };
  }
  opencodeApi("POST", `/api/session/${enc(sessionID)}/prompt`, { text: value }, run);
  return { ok: true, kind: "chat", sessionID, answer: value };
}

// ---- a chat of its own (aihub chat): a top-level session on the same service, next to the chat that started it ----

const SESSION_RE = /^ses_[A-Za-z0-9]+$/;

export function checkSessionId(sessionID: string): string {
  if (!SESSION_RE.test(sessionID)) throw new AihubError(`not an opencode session id: ${sessionID}`);
  return sessionID;
}

/** A session as opencode 2.4 answers it (`GET /api/session/<id>`): only what aihub reads. */
export interface SessionInfo {
  id: string;
  title?: string;
  agent?: string;
  /** how the last run ended; absent while it never ran or runs */
  outcome?: string;
  time?: { created?: number; busy?: number; idle?: number };
  location?: { directory?: string };
}

const dataOf = <T>(v: unknown): T => ((v as { data?: T })?.data ?? v) as T;

/** "provider/model#variant" as opencode's model object; undefined without a model (the folder's own default then). */
export function modelOf(text: string | undefined): { providerID: string; id: string; variant?: string } | undefined {
  if (!text?.trim()) return undefined;
  const m = /^([^/\s]+)\/([^#\s]+)(?:#(\S+))?$/.exec(text.trim());
  if (!m) throw new AihubError(`--model ${text}: write it as provider/model (opencode models lists them), e.g. github-copilot/gpt-6-luna`);
  return { providerID: m[1], id: m[2], ...(m[3] ? { variant: m[3] } : {}) };
}

/** A new top-level session in `directory` (never a child: the user sees it in opencode's own session list). */
export function createSession(o: { title: string; directory: string; agent?: string; model?: string; metadata?: Record<string, unknown> }, run?: ApiRunner): SessionInfo {
  const model = modelOf(o.model);
  const made = dataOf<SessionInfo>(opencodeApi("POST", "/api/session", { title: o.title, location: { directory: o.directory }, ...(o.agent ? { agent: o.agent } : {}), ...(model ? { model } : {}), ...(o.metadata ? { metadata: o.metadata } : {}) }, run));
  if (!made?.id) throw new AihubError("opencode made no session (opencode 2.4 or later is needed for a chat of its own)");
  return made;
}

/** A message for a session, with files it must read (absolute paths, sent as file: URLs the service reads itself). It runs at once; a running session takes it in between its steps. */
export function promptSession(sessionID: string, text: string, files: { path: string; name: string }[] = [], run?: ApiRunner): void {
  opencodeApi("POST", `/api/session/${encodeURIComponent(checkSessionId(sessionID))}/prompt`, { text, ...(files.length ? { files: files.map((f) => ({ uri: pathToFileURL(f.path).href, name: f.name })) } : {}) }, run);
}

export const sessionInfo = (sessionID: string, run?: ApiRunner): SessionInfo => dataOf<SessionInfo>(opencodeApi("GET", `/api/session/${encodeURIComponent(checkSessionId(sessionID))}`, undefined, run));

/** Running: it went busy after it last went idle (opencode keeps both times on the session). */
export const isRunning = (s: SessionInfo): boolean => (s.time?.busy ?? 0) > (s.time?.idle ?? 0);

/** What the session said last (the text of its newest answer); undefined when it has not answered yet. */
export function lastAnswer(sessionID: string, run?: ApiRunner): string | undefined {
  const list = listOf(opencodeApi("GET", `/api/session/${encodeURIComponent(checkSessionId(sessionID))}/message`, undefined, run));
  for (const m of list) {
    if (m.type !== "assistant" || !Array.isArray(m.content)) continue;
    const text = (m.content as { type?: string; text?: string }[]).filter((c) => c.type === "text" && c.text?.trim()).map((c) => c.text as string).join("\n").trim();
    if (text) return text;
  }
  return undefined;
}
