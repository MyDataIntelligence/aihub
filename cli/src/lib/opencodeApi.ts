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

const realRunner: ApiRunner = (args, line) => {
  const r =
    process.platform === "win32"
      ? spawnSync(line, { shell: true, encoding: "utf8", timeout: 30_000 })
      : spawnSync("opencode", args, { encoding: "utf8", timeout: 30_000 });
  return { status: r.status, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
};

/** One request; the parsed JSON answer (undefined for an empty one). */
export function opencodeApi(method: "GET" | "POST", path: string, body?: unknown, run: ApiRunner = realRunner): unknown {
  if (!/^\/api\/[A-Za-z0-9_/-]+$/.test(path)) throw new AihubError(`not an opencode api path: ${path}`);
  const args = ["api", method, path, ...(body === undefined ? [] : ["--data", shellSafeJson(body)])];
  // the command line for cmd.exe: the JSON in double quotes, its own quotes escaped for the argv parser
  const line = ["opencode", "api", method, path, ...(body === undefined ? [] : ["--data", `"${shellSafeJson(body).replace(/"/g, '\\"')}"`])].join(" ");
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
