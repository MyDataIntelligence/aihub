import { normalizeError } from "./errorSignature.js";

/**
 * aihub insights: what the user's own opencode conversations cost and where they went wrong. Everything here is counted
 * by code (no model): a conversation becomes a small digest (kept on this PC), the digests of a period become a report
 * with one proposal per point. The shared copy goes through `scrubber`: names replaced, no links, paths or numbers.
 */

/** Raise it when a digest gets other fields: older cached digests are read again from opencode. */
export const DIGEST_VERSION = 1;

/** A conversation as opencode 2.4 exports it (`GET /api/session/<id>/export`). */
export interface RawSession {
  info: Record<string, any>;
  messages: Record<string, any>[];
}

export type NameKind = "org" | "project" | "repo" | "workspace" | "person" | "folder" | "branch";
export type Name = [NameKind, string];

/** One answer of the model (it may run tools): when, how long, what it cost and how big the context was. */
export interface Step {
  at: number;
  ms: number;
  cost: number;
  context: number;
  model: string;
  /** opencode restarted and this conversation went on by itself, before the user said anything */
  afterRestart?: boolean;
}

export interface ToolCall {
  at: number;
  ms: number;
  /** wait: a command that only waits (a pipeline, a sleep); question: the time the chat stood still on a question */
  kind: "work" | "wait" | "question" | "subagent";
  /** the program and its subcommand, never an argument: `aihub test changed`, `git push`, `read` */
  label: string;
  /** the whole command line of a shell call (only for "the same command again") */
  command?: string;
  failed: boolean;
  error?: string;
  question?: string;
  /** the user took the first option of the question */
  tookFirst?: boolean;
}

export interface UserMessage {
  at: number;
  text: string;
  /** what the agent said last before this message */
  before: string;
  waitedMs: number;
}

export interface Digest {
  v: number;
  id: string;
  parent?: string;
  title: string;
  folder: string;
  created: number;
  updated: number;
  steps: Step[];
  tools: ToolCall[];
  users: UserMessage[];
  compactions: { at: number; auto: boolean }[];
  names: Name[];
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3).trimEnd()}...` : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

// ---- from a conversation to its digest ----

const WAIT_LABEL = /^(aihub (wait|watch|pipeline follow|chat wait|jobs wait|robot follow)|sleep|start-sleep|timeout)\b/;
/** Programs whose name says nothing about the user's work; any other program is "other program" in the shared copy. */
const KNOWN_PROGRAMS = new Set(
  "aihub git gh az npm npx node python python3 py pytest pip uv ruff pre-commit robot dbt docker pwsh powershell cmd bash sh sleep timeout cat ls dir rg grep findstr echo curl code opencode dotnet sqlcmd terraform make tsc vitest cargo go java mvn gradle type where which mkdir rm cp mv touch head tail sed awk jq tar unzip".split(" "),
);

/** A label without the name of a program of the user's own (a script, an internal tool): for the shared copy. */
export const publicLabel = (label: string): string => (KNOWN_PROGRAMS.has(label.split(" ")[0]) || BUILT_IN_TOOLS.has(label) || CMDLET.test(label) ? label : "other program");

const BUILT_IN_TOOLS = new Set("read grep glob patch edit write skill execute webfetch websearch shell subagent question todowrite task".split(" "));
/** A PowerShell cmdlet (Get-Content): its verb is a standard one, so the name is not the user's own. */
const CMDLET = /^(get|set|new|remove|start|stop|test|invoke|select|where|foreach|out|write|read|copy|move|add|import|export|convertto|convertfrom|measure|sort|join|split|resolve|wait|compare|expand|rename|clear)-[a-z]+$/;

/** `cd x && aihub test changed --run tests/a.py` -> "aihub test changed": the program and its subcommands, never an argument. */
export function commandLabel(command: string): string {
  const parts = command
    .split(/&&|\|\||[;|\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const first = parts.find((s) => !/^(cd|set-location|pushd|export|set|\$env:\S+|[A-Z_][A-Z0-9_]*=\S*$)\b/i.test(s)) ?? parts[0] ?? "";
  const words = first.replace(/^([A-Z_][A-Z0-9_]*=\S*\s+)+/, "").split(/\s+/);
  const program = (words[0] ?? "")
    .replace(/^["'&.\s]+|["']+$/g, "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.(exe|cmd|bat|ps1|sh)$/i, "")
    .toLowerCase();
  if (!program) return "shell";
  if (!KNOWN_PROGRAMS.has(program)) return program;
  const subs: string[] = [];
  const max = program === "aihub" ? 2 : 1;
  for (const w of words.slice(1)) {
    if (subs.length >= max || !/^[a-z][a-z-]*$/.test(w)) break;
    subs.push(w);
  }
  return [program, ...subs].join(" ");
}

const ERROR_LINE = /^(aihub: |fatal: |error\b|E {3}|\S*(Error|Exception): )|\b(failed|not found|denied|refused|cannot|can't|unable to|no such file|is not recognized)\b/i;
const EXIT_LINE = /^(?:Command exited with code|Exit code:?) (\d+)\.?$/i;

/** The line of an output that names what went wrong; the last line when none does. */
export function errorLine(text: string): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 6 && !EXIT_LINE.test(l));
  const hit = lines.find((l) => ERROR_LINE.test(l)) ?? lines[lines.length - 1];
  // a long path says where, not what: only its last part stays
  return hit ? clip(oneLine(hit.replace(/(?:[A-Za-z]:)?(?:[\\/]{1,2}[\w.@~-]+){3,}/g, (path) => `...${path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")))}`)), 220) : undefined;
}

const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content
        .filter((c) => c && typeof c === "object" && (c as { type?: string }).type === "text")
        .map((c) => String((c as { text?: string }).text ?? ""))
        .join("\n")
    : "";

const GENERIC_FOLDERS = new Set(
  "users user home appdata local roaming temp tmp source sources repos repo repositories documents documenten onedrive desktop projects project src git worktrees worktree wt work dev code data var opt mnt build c d e".split(" "),
);

/** Names in any text (links, JSON answers). */
const NAME_SCANS: [NameKind, RegExp][] = [
  ["org", /dev\.azure\.com\/([A-Za-z0-9._-]+)/g],
  ["org", /\b([A-Za-z0-9-]+)\.visualstudio\.com/g],
  ["project", /dev\.azure\.com\/[A-Za-z0-9._-]+\/([A-Za-z0-9._%-]+)/g],
  ["repo", /\/_git\/([A-Za-z0-9._%-]+)/g],
  ["org", /github\.com[/:]([A-Za-z0-9._-]+)\/[A-Za-z0-9._-]+/g],
  ["repo", /github\.com[/:][A-Za-z0-9._-]+\/([A-Za-z0-9._-]+)/g],
  ["workspace", /"workspace(?:Name)?"\s*:\s*"([^"]{3,80})"/g],
  ["person", /"(?:displayName|uniqueName|createdBy|assignedTo|author|authorName|requestedFor)"\s*:\s*"([^"]{3,60})"/g],
  ["person", /\b([A-Za-z0-9._%+-]{3,}@)[A-Za-z0-9.-]+\.[a-z]{2,}\b/g],
  ["branch", /\b((?:feature|hotfix|release|bugfix)\/[A-Za-z0-9._/-]+)/g],
];
/** Names in a command the agent ran (a help text also says `--project <name>`, so answers are not scanned for these). */
const COMMAND_SCANS: [NameKind, RegExp][] = [
  ["workspace", /--workspace[= ]+["']?([^\s"'<>]+)/g],
  ["project", /--(?:project|wiki-project)[= ]+["']?([^\s"'<>]+)/g],
  ["repo", /--(?:repos?|team-repo)[= ]+["']?([^\s"'<>]+)/g],
];
/** "Jan de Vries": two to five words, the first and the last with a capital. A pipeline or team also has a displayName. */
const PERSON = /^\p{Lu}[\p{L}'-]+(?: [\p{L}'-]+){0,3} \p{Lu}[\p{L}'-]+$/u;
const NOT_A_NAME = /^(van|der|den|ter|the|and|com|org|net|test|team|info|admin|noreply|support|user|mail|example|build|service)$/i;

function collectNames(text: string, into: Map<string, Name>, scans = NAME_SCANS): void {
  if (into.size > 400) return;
  for (const [kind, re] of scans) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      let value = m[1];
      try {
        value = decodeURIComponent(value);
      } catch {
        /* not an encoded name */
      }
      const mail = kind === "person" && value.endsWith("@");
      if (mail) value = value.slice(0, -1);
      if (kind === "person" && !mail && !PERSON.test(value)) continue;
      const pieces = kind === "repo" || kind === "project" ? value.split(/[,/]/) : kind === "person" ? [value, ...value.split(/[\s._]+/).filter((w) => w.length >= 4)] : [value];
      for (const p of pieces) {
        const v = p.trim().replace(/\.git$/i, "");
        if (v.length >= 3 && !GENERIC_FOLDERS.has(v.toLowerCase()) && !NOT_A_NAME.test(v)) into.set(`${kind}:${v.toLowerCase()}`, [kind, v]);
      }
    }
  }
}

/** The small extract of one conversation that the report is counted from. */
export function digestSession(raw: RawSession): Digest {
  const info = raw.info ?? {};
  const folder = String(info.location?.directory ?? "");
  const d: Digest = {
    v: DIGEST_VERSION,
    id: String(info.id ?? ""),
    ...(info.parentID ? { parent: String(info.parentID) } : {}),
    title: String(info.title ?? ""),
    folder,
    created: Number(info.time?.created ?? 0),
    updated: Number(info.time?.updated ?? info.time?.created ?? 0),
    steps: [],
    tools: [],
    users: [],
    compactions: [],
    names: [],
  };
  const found = new Map<string, Name>();
  const segments = folder.split(/[\\/]+/).filter(Boolean);
  segments.forEach((seg, i) => {
    if (/^[A-Za-z]:$/.test(seg) || seg.length < 3 || GENERIC_FOLDERS.has(seg.toLowerCase())) return;
    const kind: NameKind = /^users$/i.test(segments[i - 1] ?? "") || /^home$/i.test(segments[i - 1] ?? "") ? "person" : i === segments.length - 1 ? "repo" : "folder";
    found.set(`${kind}:${seg.toLowerCase()}`, [kind, seg]);
  });

  const messages = [...(raw.messages ?? [])].sort((a, b) => Number(a.time?.created ?? 0) - Number(b.time?.created ?? 0));
  let lastText = "";
  let lastEnd = 0;
  let restarted = false;
  for (const m of messages) {
    const at = Number(m.time?.created ?? 0);
    if (m.type === "user") {
      const text = String(m.text ?? "");
      collectNames(text, found);
      d.users.push({ at, text: clip(text.trim(), 800), before: lastText, waitedMs: lastEnd ? Math.max(0, at - lastEnd) : 0 });
      lastText = "";
      restarted = false;
    } else if (m.type === "assistant") {
      let end = Number(m.time?.completed ?? at);
      let stoodStill = 0; // on a question to the user, or on a subagent whose own time is counted in its own conversation
      const said: string[] = [];
      for (const p of Array.isArray(m.content) ? m.content : []) {
        if (p?.type === "text" && String(p.text ?? "").trim()) said.push(String(p.text));
        if (p?.type !== "tool") continue;
        const state = p.state ?? {};
        const started = Number(p.time?.ran ?? p.time?.created ?? at);
        const done = Number(p.time?.completed ?? started);
        end = Math.max(end, done);
        const name = String(p.name ?? "tool");
        const output = state.status === "error" ? String(typeof state.error === "string" ? state.error : JSON.stringify(state.error ?? "")) : textOf(state.content);
        const inputText = JSON.stringify(state.input ?? {});
        collectNames(inputText, found);
        collectNames(inputText, found, COMMAND_SCANS);
        collectNames(output.length > 200_000 ? output.slice(0, 200_000) : output, found);
        const call: ToolCall = { at: started, ms: Math.max(0, done - started), kind: "work", label: name, failed: state.status === "error" };
        if (name === "shell") {
          const command = oneLine(String(state.input?.command ?? ""));
          call.label = commandLabel(command);
          call.command = clip(command, 240);
          if (WAIT_LABEL.test(call.label)) call.kind = "wait";
          const exit = state.metadata?.exit ?? EXIT_LINE.exec(output.trim().split(/\r?\n/).pop() ?? "")?.[1];
          if (exit !== undefined && Number(exit) !== 0) call.failed = true;
        } else if (name === "question") {
          call.kind = "question";
          const q = state.input?.questions?.[0];
          call.question = clip(oneLine(String(q?.question ?? q?.header ?? "")), 200);
          const firstOption = q?.options?.[0];
          const answer = state.metadata?.answers?.[0]?.[0];
          call.tookFirst = answer !== undefined && answer === (typeof firstOption === "string" ? firstOption : (firstOption?.label ?? firstOption?.value));
        } else if (name === "subagent") {
          call.kind = "subagent";
        }
        if (call.kind === "question" || call.kind === "subagent") stoodStill += call.ms;
        if (call.failed && call.kind !== "question") call.error = errorLine(output);
        d.tools.push(call);
      }
      if (said.length) lastText = clip(said.join("\n").trim(), 500);
      const t = m.tokens ?? {};
      d.steps.push({
        at,
        ms: Math.max(0, end - at - stoodStill),
        cost: Number(m.cost ?? 0),
        context: Number(t.input ?? 0) + Number(t.cache?.read ?? 0) + Number(t.cache?.write ?? 0),
        model: m.model?.id ? `${m.model.providerID ?? ""}/${m.model.id}`.replace(/^\//, "") : "",
        ...(restarted ? { afterRestart: true } : {}),
      });
      lastEnd = Math.max(lastEnd, end);
    } else if (m.type === "compaction") {
      d.compactions.push({ at, auto: m.reason !== "manual" });
      if (Number(m.cost ?? 0) > 0) d.steps.push({ at, ms: 0, cost: Number(m.cost), context: 0, model: m.model?.id ? `${m.model.providerID ?? ""}/${m.model.id}`.replace(/^\//, "") : "" });
    } else if (m.type === "idle") {
      lastEnd = Math.max(lastEnd, at);
    } else if ((m.type === "synthetic" || m.type === "system") && m.metadata?.notice === "restart") {
      restarted = true;
    }
  }
  d.names = [...found.values()].slice(0, 400);
  return d;
}

// ---- what a user message is ----

const CONFIRM = /^["'\s]*(ja|j|yes|y|ok|oke|oké|okay|prima|goed|doe maar|is goed|akkoord|go|ga door|ga verder|ga maar door|continue|go on|go ahead|proceed|sure|do it|yep|1)["'\s.!]*$/i;
const OVERRIDE = /\b(ga door|ga verder|doe (het |dit |dat )?(toch|maar|gewoon)|doe jij maar|override|gewoon doen|just do it|go on|go ahead|do it anyway|proceed anyway)\b/i;
const STATUS = /^["'\s]*(status|klaar|hoe ver|hoe staat het|ben je (al )?klaar|al klaar|bijna klaar|gelukt|lukt het|any update|are you done|how far|progress)\b/i;
const CORRECTION =
  /(^["'\s]*nee\b|\bniet goed\b|\bklopt niet\b|\bverkeerd|\bik zei\b|\bzei ik\b|\bzoals ik (al )?zei\b|\bik vroeg\b|\bdat vroeg ik niet\b|\bniet wat ik\b|\bnogmaals\b|\bal gezegd\b|\bweer niet\b|\bwaarom (doe|heb|vraag|ga) je\b|\bletterlijk\b|^["'\s]*no\b|\bthat is wrong\b|\bthat's wrong\b|\bi said\b|\bas i said\b|\bi asked\b|\bnot what i\b|\bi told you\b|\bwhy (did|are|do) you\b|\bonce again\b)/i;
const STOPPED =
  /\b(kan (ik |dit |dat |het )?niet|mag (ik |dit |dat |het )?niet|niet toegestaan|verboden|geblokkeerd|ik stop\b|moet je zelf|zelf (doen|uitvoeren|openen|draaien)|heb geen toegang|cannot|can't|not allowed|forbidden|blocked|i'm unable|i am unable|need to do (this|that|it) yourself|aihub-stop)\b/i;

const DUTCH = /\b(de|het|een|niet|je|ik|en|van|dat|maar|ook|nog|naar|voor|doe|kun|graag)\b/gi;
const ENGLISH = /\b(the|a|not|you|and|of|that|but|also|for|please|can|with|this)\b/gi;

/** The language the user writes in: Dutch when Dutch words win, English otherwise. */
export function userLanguage(digests: Digest[]): "nl" | "en" {
  let nl = 0;
  let en = 0;
  for (const d of digests)
    for (const u of d.users) {
      const t = u.text.slice(0, 400);
      nl += (t.match(DUTCH) ?? []).length;
      en += (t.match(ENGLISH) ?? []).length;
    }
  return nl > en ? "nl" : "en";
}

// ---- the report ----

export interface DayRow {
  day: string;
  conversations: number;
  agentMs: number;
  cost: number;
  maxContext: number;
  compactions: number;
}

export interface Report {
  from: number;
  to: number;
  conversations: number;
  subagents: number;
  agentMs: number;
  cost: number;
  maxContext: number;
  days: DayRow[];
  slowTools: { label: string; ms: number; count: number; maxMs: number; failed: number }[];
  waiting: { ms: number; count: number; label: string };
  subagentMs: number;
  /** the same command line at least three times in one conversation: tried again after a failure, or polled */
  repeats: { label: string; command: string; count: number; failed: number; ms: number }[];
  bigChats: { title: string; context: number; compactions: number; cost: number }[];
  repeated: { text: string; count: number; conversations: number }[];
  corrections: { count: number; examples: string[] };
  statusAsks: number;
  stops: { count: number; examples: { said: string; answer: string }[] };
  questions: { count: number; needless: number; waitedMs: number; examples: { question: string; answer: string }[] };
  errors: { line: string; label: string; count: number; conversations: number; known?: { id: string; cause?: string; fix?: string } }[];
  models: { model: string; cost: number; steps: number }[];
  restarts: { conversations: number; cost: number; steps: number };
}

export interface AnalyseOptions {
  since: number;
  until: number;
  /** the known cause and fix of an error line, from the work error log */
  known?: (line: string) => { id: string; cause?: string; fix?: string } | undefined;
}

const dayOf = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** A question the chat stood still on counts at most this long: longer and the user was away. */
const WAIT_CAP_MS = 30 * 60_000;

const sentenceWords = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N} ]+/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2),
  );

export function analyse(digests: Digest[], o: AnalyseOptions): Report {
  const inPeriod = (at: number) => at >= o.since && at <= o.until;
  const days = new Map<string, DayRow & { ids: Set<string> }>();
  const day = (at: number) => {
    const k = dayOf(at);
    let row = days.get(k);
    if (!row) days.set(k, (row = { day: k, conversations: 0, agentMs: 0, cost: 0, maxContext: 0, compactions: 0, ids: new Set() }));
    return row;
  };
  const tools = new Map<string, { label: string; ms: number; count: number; maxMs: number; failed: number }>();
  const waits = new Map<string, number>();
  const waiting = { ms: 0, count: 0, label: "" };
  const repeats: Report["repeats"] = [];
  const errors = new Map<string, { line: string; label: string; count: number; ids: Set<string> }>();
  const models = new Map<string, { model: string; cost: number; steps: number }>();
  const sentences: { words: Set<string>; text: string; message: string; id: string }[] = [];
  const r: Report = {
    from: o.since,
    to: o.until,
    conversations: 0,
    subagents: 0,
    agentMs: 0,
    cost: 0,
    maxContext: 0,
    days: [],
    slowTools: [],
    waiting,
    subagentMs: 0,
    repeats,
    bigChats: [],
    repeated: [],
    corrections: { count: 0, examples: [] },
    statusAsks: 0,
    stops: { count: 0, examples: [] },
    questions: { count: 0, needless: 0, waitedMs: 0, examples: [] },
    errors: [],
    models: [],
    restarts: { conversations: 0, cost: 0, steps: 0 },
  };

  for (const d of digests) {
    const steps = d.steps.filter((s) => inPeriod(s.at));
    const users = d.users.filter((u) => inPeriod(u.at));
    const calls = d.tools.filter((t) => inPeriod(t.at));
    if (!steps.length && !users.length) continue;
    if (d.parent) r.subagents++;
    else r.conversations++;
    let context = 0;
    let cost = 0;
    let restartCost = 0;
    for (const s of steps) {
      const row = day(s.at);
      if (!d.parent) row.ids.add(d.id);
      row.agentMs += s.ms;
      row.cost += s.cost;
      row.maxContext = Math.max(row.maxContext, s.context);
      r.agentMs += s.ms;
      r.cost += s.cost;
      cost += s.cost;
      context = Math.max(context, s.context);
      if (s.model) {
        const m = models.get(s.model) ?? { model: s.model, cost: 0, steps: 0 };
        m.cost += s.cost;
        m.steps++;
        models.set(s.model, m);
      }
      if (s.afterRestart) {
        restartCost += s.cost;
        r.restarts.steps++;
      }
    }
    if (restartCost > 0 || steps.some((s) => s.afterRestart)) {
      r.restarts.conversations++;
      r.restarts.cost += restartCost;
    }
    r.maxContext = Math.max(r.maxContext, context);
    const compactions = d.compactions.filter((c) => inPeriod(c.at));
    for (const c of compactions) day(c.at).compactions++;
    if (context >= 150_000) r.bigChats.push({ title: d.title, context, compactions: compactions.length, cost });

    const sameCommand = new Map<string, { label: string; command: string; count: number; failed: number; ms: number }>();
    for (const t of calls) {
      if (t.kind === "question") {
        r.questions.count++;
        r.questions.waitedMs += Math.min(t.ms, WAIT_CAP_MS);
        if (t.tookFirst) {
          r.questions.needless++;
          if (t.question) r.questions.examples.push({ question: t.question, answer: "1" });
        }
        continue;
      }
      if (t.kind === "subagent") {
        r.subagentMs += t.ms;
        continue;
      }
      if (t.kind === "wait") {
        waiting.ms += t.ms;
        waiting.count++;
        waits.set(t.label, (waits.get(t.label) ?? 0) + t.ms);
      } else {
        const a = tools.get(t.label) ?? { label: t.label, ms: 0, count: 0, maxMs: 0, failed: 0 };
        a.ms += t.ms;
        a.count++;
        a.maxMs = Math.max(a.maxMs, t.ms);
        if (t.failed) a.failed++;
        tools.set(t.label, a);
      }
      if (t.command) {
        const s = sameCommand.get(t.command) ?? { label: t.label, command: t.command, count: 0, failed: 0, ms: 0 };
        s.count++;
        s.ms += t.ms;
        if (t.failed) s.failed++;
        sameCommand.set(t.command, s);
      }
      if (t.failed && t.error && t.kind === "work") {
        const sig = normalizeError(t.error);
        if (sig.length >= 8) {
          const e = errors.get(sig) ?? { line: t.error, label: t.label, count: 0, ids: new Set<string>() };
          e.count++;
          e.ids.add(d.id);
          errors.set(sig, e);
        }
      }
    }
    for (const s of sameCommand.values()) if (s.count >= 3 && (s.failed >= 2 || s.count >= 5) && !WAIT_LABEL.test(s.label)) repeats.push(s);

    (d.parent ? [] : users).forEach((u, i) => {
      const text = oneLine(u.text).replace(/^"(.*)"$/, "$1");
      const asked = /\?/.test(u.before.slice(-260));
      const confirm = CONFIRM.test(text);
      const override = OVERRIDE.test(text) && text.length < 200;
      if (u.before && STOPPED.test(u.before) && override) {
        r.stops.count++;
        r.stops.examples.push({ said: clip(oneLine(u.before.split(/(?<=[.!?])\s+/).find((s) => STOPPED.test(s)) ?? u.before), 180), answer: clip(text, 80) });
      } else if (asked) {
        r.questions.count++;
        r.questions.waitedMs += Math.min(u.waitedMs, WAIT_CAP_MS);
        if (confirm || (override && text.length < 40)) {
          r.questions.needless++;
          const q = u.before.split(/(?<=[.!?])\s+/).filter((s) => s.includes("?")).pop() ?? u.before;
          r.questions.examples.push({ question: clip(oneLine(q), 180), answer: clip(text, 60) });
        }
      }
      if (confirm) return;
      if (STATUS.test(text) && text.length < 40 && (text.includes("?") || text.split(" ").length <= 2)) return void r.statusAsks++;
      if (CORRECTION.test(text) && i > 0) {
        r.corrections.count++;
        r.corrections.examples.push(clip(text, 180));
      }
      if (text.length > 600) return; // a long message is pasted material, not an instruction said again
      for (const s of u.text.split(/(?<=[.!?])\s+|\n+/)) {
        const words = sentenceWords(s);
        if (words.size >= 3 && words.size <= 24) sentences.push({ words, text: oneLine(s).replace(/^["']+|["']+$/g, ""), message: `${d.id}:${u.at}`, id: d.id });
      }
    });
  }

  // the same instruction in more than one message: a candidate for a fixed rule
  const clusters: { first: Set<string>; texts: string[]; messages: Set<string>; ids: Set<string> }[] = [];
  for (const s of sentences.slice(0, 3000)) {
    const hit = clusters.find((c) => {
      let same = 0;
      for (const w of s.words) if (c.first.has(w)) same++;
      return same / (s.words.size + c.first.size - same) >= 0.7;
    });
    if (hit) hit.texts.push(s.text), hit.messages.add(s.message), hit.ids.add(s.id);
    else clusters.push({ first: s.words, texts: [s.text], messages: new Set([s.message]), ids: new Set([s.id]) });
  }
  r.repeated = clusters
    .filter((c) => c.messages.size >= 2)
    .sort((a, b) => b.messages.size - a.messages.size || b.ids.size - a.ids.size)
    .slice(0, 6)
    .map((c) => ({ text: clip([...c.texts].sort((a, b) => a.length - b.length)[0], 180), count: c.messages.size, conversations: c.ids.size }));

  r.days = [...days.values()].sort((a, b) => a.day.localeCompare(b.day)).map(({ ids, ...row }) => ({ ...row, conversations: ids.size }));
  r.slowTools = [...tools.values()]
    .filter((t) => t.ms >= 10_000)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 5);
  waiting.label = [...waits.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  r.repeats = repeats.sort((a, b) => b.count - a.count).slice(0, 5);
  r.bigChats = r.bigChats.sort((a, b) => b.context - a.context).slice(0, 5);
  r.corrections.examples = r.corrections.examples.slice(-5);
  r.stops.examples = r.stops.examples.slice(-4);
  r.questions.examples = r.questions.examples.slice(-4);
  r.errors = [...errors.values()]
    .filter((e) => e.count >= 2)
    .sort((a, b) => b.count - a.count)
    .slice(0, 6)
    .map((e) => {
      const known = o.known?.(e.line);
      return { line: e.line, label: e.label, count: e.count, conversations: e.ids.size, ...(known ? { known } : {}) };
    });
  r.models = [...models.values()].sort((a, b) => b.cost - a.cost || b.steps - a.steps).slice(0, 4);
  return r;
}

// ---- the shared copy: no names, links, paths or numbers ----

/** Words that are products and terms, not names: they stay in the shared copy. */
const TERMS = new Set(
  "nederlands engels dutch english azure devops fabric robot luna terra astra sol pr prs acc prd e2e ci cd sql yaml json api cli url id ok ddl scd ui vs code git github copilot python dbt windows powershell opencode aihub lakehouse notebook spark wiki pytest ruff docker linux readme agents head pat todo raw sap http https html css csv xml markdown node npm typescript javascript vscode pycharm jetbrains microsoft onedrive teams excel power bi kql delta parquet main staging master i".split(
    " ",
  ),
);

/**
 * The function that makes a text safe to hand over. `vocabulary` holds the words the user also writes in lower case: a
 * capitalised word that is not among them (and is no known term) is taken for a name.
 */
export function scrubber(digests: Digest[], extraPersons: string[] = []): (text: string) => string {
  const byKind = new Map<NameKind, string[]>();
  const placeholder = new Map<string, string>();
  const add = (kind: NameKind, value: string) => {
    const key = value.toLowerCase();
    if (value.length < 3 || TERMS.has(key) || placeholder.has(key)) return;
    const list = byKind.get(kind) ?? [];
    list.push(value);
    byKind.set(kind, list);
    placeholder.set(key, `${kind}-${list.length}`);
  };
  for (const p of extraPersons) add("person", p);
  const vocabulary = new Set<string>();
  for (const d of digests) {
    for (const [kind, value] of d.names) {
      add(kind, value);
      // the user also says half a name ("central" for the repository "team-central")
      if (kind !== "person" && kind !== "branch") for (const part of value.split(/[-_.\s]+/)) if (part.length >= 5 && !/^(feature|branch|story|hotfix|release|bugfix|worktree|tests|shared|local|staging|develop|development|master)$/i.test(part)) add(kind, part);
    }
    for (const u of d.users) for (const w of `${u.text} ${u.before}`.match(/(?<![\p{L}\p{N}_])\p{Ll}{2,}(?![\p{L}\p{N}_])/gu) ?? []) vocabulary.add(w);
  }
  const known = [...placeholder.keys()].sort((a, b) => b.length - a.length);
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const nameRe = known.length ? new RegExp(`(?<![\\p{L}\\p{N}])(${known.map(escape).join("|")})(?![\\p{L}\\p{N}])`, "giu") : undefined;
  return (text: string) => {
    let s = text
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<link>")
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}\b/g, "<e-mail>")
      .replace(/(?:[A-Za-z]:)?(?:[\\/]+[\w.@~-]+){2,}[\\/]?/g, "<path>");
    if (nameRe) s = s.replace(nameRe, (m) => placeholder.get(m.toLowerCase()) ?? "<name>");
    s = s
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
      .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/gi, "<id>")
      // a word with a capital, an underscore or a digit inside that the user never writes as a plain word: a name
      .replace(/[\p{L}_][\p{L}\p{N}_]*/gu, (w) => {
        if (!/[\p{Lu}_\d]/u.test(w)) return w;
        if (/(Error|Exception|Warning)$/.test(w)) return w; // the class of an error, not a name
        const low = w.toLowerCase();
        return TERMS.has(low) || (vocabulary.has(low) && !w.includes("_")) ? w : "<name>";
      })
      .replace(/(?<!\b(?:org|project|repo|workspace|person|folder|branch)-)\d+/g, "#");
    return s;
  };
}

/** The report with every free text made safe and no titles. */
export function anonymise(r: Report, scrub: (text: string) => string): Report {
  const slow = new Map<string, Report["slowTools"][number]>();
  for (const t of r.slowTools) {
    const label = publicLabel(t.label);
    const a = slow.get(label);
    slow.set(label, a ? { label, ms: a.ms + t.ms, count: a.count + t.count, maxMs: Math.max(a.maxMs, t.maxMs), failed: a.failed + t.failed } : { ...t, label });
  }
  return {
    ...r,
    slowTools: [...slow.values()],
    waiting: { ...r.waiting, label: publicLabel(r.waiting.label) },
    repeats: r.repeats.map((x) => ({ ...x, label: publicLabel(x.label), command: publicLabel(x.label) })),
    bigChats: r.bigChats.map((x, i) => ({ ...x, title: `chat ${i + 1}` })),
    repeated: r.repeated.map((x) => ({ ...x, text: scrub(x.text) })),
    corrections: { ...r.corrections, examples: r.corrections.examples.map(scrub) },
    stops: { ...r.stops, examples: r.stops.examples.map((e) => ({ said: scrub(e.said), answer: scrub(e.answer) })) },
    questions: { ...r.questions, examples: r.questions.examples.map((e) => ({ question: scrub(e.question), answer: scrub(e.answer) })) },
    errors: r.errors.map((e) => ({ ...e, label: publicLabel(e.label), line: scrub(e.line), ...(e.known ? { known: { id: e.known.id, ...(e.known.cause ? { cause: scrub(e.known.cause) } : {}), ...(e.known.fix ? { fix: scrub(e.known.fix) } : {}) } } : {}) })),
  };
}

// ---- the text ----

type Lang = "nl" | "en";

const money = (n: number) => `$${n >= 100 ? n.toFixed(0) : n.toFixed(2)}`;
const size = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

export function duration(ms: number, lang: Lang): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} ${lang === "nl" ? "u" : "h"} ${String(m % 60).padStart(2, "0")} min`;
}

const shortDay = (day: string) => `${Number(day.slice(8, 10))}-${Number(day.slice(5, 7))}`;

interface Point {
  /** how much it matters: the summary shows the heaviest points */
  weight: number;
  line: string;
  proposal: string;
}

/** Every finding as one line and one proposal, in the order of its section. */
function points(r: Report, lang: Lang): Record<"time" | "repeat" | "stops" | "errors" | "cost", Point[]> {
  const nl = lang === "nl";
  const dur = (ms: number) => duration(ms, lang);
  const out = { time: [] as Point[], repeat: [] as Point[], stops: [] as Point[], errors: [] as Point[], cost: [] as Point[] };
  const quote = (s: string) => `"${s}"`;

  for (const t of r.slowTools.slice(0, 3))
    out.time.push({
      weight: t.ms / 60_000,
      line: nl ? `\`${t.label}\`: samen ${dur(t.ms)} (${t.count} keer, langste ${dur(t.maxMs)}${t.failed ? `, ${t.failed} mislukt` : ""}).` : `\`${t.label}\`: ${dur(t.ms)} in total (${t.count} times, longest ${dur(t.maxMs)}${t.failed ? `, ${t.failed} failed` : ""}).`,
      proposal:
        t.maxMs >= 120_000
          ? nl
            ? "laat lange runs op de achtergrond lopen en draai alleen wat de wijziging raakt."
            : "run long jobs in the background and only what the change touches."
          : nl
            ? "minder vaak draaien: één keer aan het eind in plaats van na elke kleine stap."
            : "run it less often: once at the end instead of after every small step.",
    });
  if (r.waiting.ms >= 60_000)
    out.time.push({
      weight: r.waiting.ms / 60_000,
      line: nl ? `Wachten (${r.waiting.label || "sleep"}): ${dur(r.waiting.ms)} in ${r.waiting.count} keer; de chat deed in die tijd niets anders.` : `Waiting (${r.waiting.label || "sleep"}): ${dur(r.waiting.ms)} in ${r.waiting.count} calls; the chat did nothing else meanwhile.`,
      proposal: nl ? "laat het wachten op de achtergrond doen (`aihub watch --notify`) en werk intussen door." : "wait in the background (`aihub watch --notify`) and go on with other work.",
    });
  if (r.subagentMs >= 10 * 60_000)
    out.time.push({
      weight: r.subagentMs / 120_000,
      line: nl ? `Subagents: samen ${dur(r.subagentMs)} (${r.subagents} stuks).` : `Subagents: ${dur(r.subagentMs)} in total (${r.subagents}).`,
      proposal: nl ? "alleen een subagent voor lange wachttaken of een grote story; kleine taken doet de chat zelf sneller." : "a subagent only for long waits or a big story; the chat does small tasks faster itself.",
    });
  for (const x of r.repeats.slice(0, 3))
    out.time.push({
      weight: x.count + x.failed * 2,
      line: nl ? `Zelfde commando ${x.count} keer in één gesprek (\`${x.command}\`), ${x.failed} keer mislukt, samen ${dur(x.ms)}.` : `The same command ${x.count} times in one conversation (\`${x.command}\`), ${x.failed} failed, ${dur(x.ms)} in total.`,
      proposal:
        x.failed >= 2
          ? nl
            ? "na twee keer dezelfde fout niet opnieuw proberen maar de oorzaak zoeken; leg de oplossing vast met `aihub errors learn`."
            : "after the same failure twice, look for the cause instead of trying again; write the fix down with `aihub errors learn`."
          : nl
            ? "dit is steeds opnieuw kijken of iets klaar is: één `aihub wait` of `aihub watch --notify` doet dat zonder beurten te kosten."
            : "this is looking again and again whether something is done: one `aihub wait` or `aihub watch --notify` does that without spending steps.",
    });
  if (r.questions.waitedMs >= 5 * 60_000 && !r.questions.needless)
    out.time.push({
      weight: r.questions.waitedMs / 60_000,
      line: nl ? `De chat stond ${dur(r.questions.waitedMs)} stil op ${r.questions.count} vragen aan jou.` : `The chat stood still for ${dur(r.questions.waitedMs)} on ${r.questions.count} questions to you.`,
      proposal: nl ? "zet een melding aan (`aihub watch --mine --notify`) zodat je een open vraag meteen ziet." : "turn on a notification (`aihub watch --mine --notify`) so you see an open question at once.",
    });

  for (const x of r.repeated)
    out.repeat.push({
      weight: x.count * 3,
      line: nl ? `${x.count} keer gezegd${x.conversations > 1 ? ` (in ${x.conversations} gesprekken)` : ""}: ${quote(x.text)}` : `Said ${x.count} times${x.conversations > 1 ? ` (in ${x.conversations} conversations)` : ""}: ${quote(x.text)}`,
      proposal: nl ? "maak er een vaste regel van (AGENTS.md of `aihub team set`), dan hoef je het niet meer te zeggen." : "make it a fixed rule (AGENTS.md or `aihub team set`), so you need not say it again.",
    });
  if (r.corrections.count)
    out.repeat.push({
      weight: r.corrections.count * 2,
      line: nl ? `${r.corrections.count} keer bijgestuurd, bijvoorbeeld: ${r.corrections.examples.slice(-3).map(quote).join("; ")}` : `Corrected ${r.corrections.count} times, for example: ${r.corrections.examples.slice(-3).map(quote).join("; ")}`,
      proposal: nl ? "komt dezelfde bijsturing vaker voor, zet haar dan als regel in AGENTS.md; geef dit rapport door als het aan aihub ligt (`aihub insights --share`)." : "when the same correction comes back, put it in AGENTS.md as a rule; hand this report over when aihub is the cause (`aihub insights --share`).",
    });
  if (r.statusAsks >= 2)
    out.repeat.push({
      weight: r.statusAsks,
      line: nl ? `${r.statusAsks} keer zelf om de status gevraagd.` : `Asked for the status ${r.statusAsks} times yourself.`,
      proposal: nl ? "laat de agent bij lange taken uit zichzelf een tussenstand melden (regel in AGENTS.md)." : "let the agent report progress by itself during long tasks (a rule in AGENTS.md).",
    });

  if (r.stops.count)
    out.stops.push({
      weight: r.stops.count * 4,
      line: nl
        ? `${r.stops.count} keer stopte de agent waar jij daarna "ga door" zei, bijvoorbeeld: ${r.stops.examples.slice(-2).map((e) => quote(e.said)).join("; ")}`
        : `${r.stops.count} times the agent stopped where you then said "go on", for example: ${r.stops.examples.slice(-2).map((e) => quote(e.said)).join("; ")}`,
      proposal: nl ? "dit is een verzonnen stop: zet in AGENTS.md wat wel mag, en geef het door (`aihub insights --share`)." : "this is an invented stop: put in AGENTS.md what is allowed, and hand it over (`aihub insights --share`).",
    });
  if (r.questions.needless)
    out.stops.push({
      weight: r.questions.needless * 3,
      line: nl
        ? `${r.questions.needless} van de ${r.questions.count} vragen beantwoordde je alleen met "ja" of "ga door" (de chat stond er ${dur(r.questions.waitedMs)} op stil), bijvoorbeeld: ${r.questions.examples.slice(-2).map((e) => quote(e.question)).join("; ")}`
        : `${r.questions.needless} of the ${r.questions.count} questions you answered with only "yes" or "go on" (the chat stood still for ${dur(r.questions.waitedMs)}), for example: ${r.questions.examples.slice(-2).map((e) => quote(e.question)).join("; ")}`,
      proposal: nl ? "deze vragen waren niet nodig: zet het antwoord als standaard in AGENTS.md (\"vraag dit niet, doe het\")." : 'these questions were not needed: put the answer in AGENTS.md as the default ("do not ask this, do it").',
    });

  for (const e of r.errors)
    out.errors.push({
      weight: e.count * 2,
      line: nl ? `${e.count} keer${e.conversations > 1 ? ` (in ${e.conversations} gesprekken)` : ""} bij \`${e.label}\`: ${e.line}` : `${e.count} times${e.conversations > 1 ? ` (in ${e.conversations} conversations)` : ""} at \`${e.label}\`: ${e.line}`,
      proposal: e.known?.fix
        ? nl
          ? `bekende fout ${e.known.id}${e.known.cause ? `: ${e.known.cause}` : ""} Oplossing: ${e.known.fix}`
          : `known error ${e.known.id}${e.known.cause ? `: ${e.known.cause}` : ""} Fix: ${e.known.fix}`
        : nl
          ? `nog geen oorzaak vastgelegd: \`aihub errors learn ${e.known?.id ?? '--error "<foutregel>"'} --cause "..." --fix "..."\`, dan staat de oplossing er de volgende keer bij.`
          : `no cause written down yet: \`aihub errors learn ${e.known?.id ?? '--error "<error line>"'} --cause "..." --fix "..."\`, and the fix is shown next time.`,
    });

  for (const c of r.bigChats.filter((c) => c.context >= 200_000).slice(0, 3))
    out.cost.push({
      weight: c.context / 50_000,
      line: nl
        ? `"${c.title}" groeide tot ${size(c.context)} context${c.compactions ? ` (${c.compactions} keer samengevat)` : " zonder samenvatting"}, ${money(c.cost)}.`
        : `"${c.title}" grew to ${size(c.context)} of context${c.compactions ? ` (summarised ${c.compactions} times)` : " without a summary"}, ${money(c.cost)}.`,
      proposal: nl ? "begin eerder een nieuw gesprek (`aihub handoff --new-chat`) en controleer met `aihub doctor` of automatisch samenvatten aan staat." : "start a new chat earlier (`aihub handoff --new-chat`) and check with `aihub doctor` that automatic summarising is on.",
    });
  const top = r.models[0];
  if (top && r.cost >= 1 && r.models.length > 1 && top.cost / r.cost >= 0.5)
    out.cost.push({
      weight: top.cost,
      line: nl ? `${Math.round((top.cost / r.cost) * 100)}% van de kosten (${money(top.cost)}) kwam van ${top.model} in ${top.steps} beurten.` : `${Math.round((top.cost / r.cost) * 100)}% of the cost (${money(top.cost)}) came from ${top.model} in ${top.steps} steps.`,
      proposal: nl ? "gebruik het dure model alleen voor de moeilijke stap en schakel daarna terug." : "use the expensive model only for the hard step and switch back afterwards.",
    });
  if (r.restarts.steps)
    out.cost.push({
      weight: r.restarts.cost * 2 + r.restarts.conversations,
      line: nl
        ? `${r.restarts.conversations} gesprek(ken) gingen na een herstart van opencode vanzelf verder zonder dat jij iets zei: ${r.restarts.steps} beurten, ${money(r.restarts.cost)}.`
        : `${r.restarts.conversations} conversation(s) went on by themselves after opencode restarted, before you said anything: ${r.restarts.steps} steps, ${money(r.restarts.cost)}.`,
      proposal: nl ? "sluit gesprekken die klaar zijn of op een vraag wachten af, zodat ze niet opnieuw starten." : "close conversations that are done or wait on a question, so they do not start again.",
    });
  return out;
}

export interface Rendered {
  markdown: string;
  /** the few lines for the chat */
  summary: string[];
}

export function render(r: Report, lang: Lang, o: { shared?: boolean; modelSummary?: string } = {}): Rendered {
  const nl = lang === "nl";
  const dur = (ms: number) => duration(ms, lang);
  const p = points(r, lang);
  const period = `${shortDay(dayOf(r.from))} ${nl ? "t/m" : "to"} ${shortDay(dayOf(r.to))}`;
  const head = nl
    ? `${r.conversations} gesprekken${r.subagents ? ` en ${r.subagents} subagents` : ""}: de agent was ${dur(r.agentMs)} bezig, kosten ${money(r.cost)}, hoogste context ${size(r.maxContext)}.`
    : `${r.conversations} conversations${r.subagents ? ` and ${r.subagents} subagents` : ""}: the agent worked ${dur(r.agentMs)}, cost ${money(r.cost)}, highest context ${size(r.maxContext)}.`;
  const none = nl ? "Niets gevonden." : "Nothing found.";
  const section = (title: string, list: Point[]) => [`## ${title}`, "", ...(list.length ? list.flatMap((x) => [`- ${x.line}`, `  ${nl ? "Voorstel" : "Proposal"}: ${x.proposal}`]) : [none]), ""];
  const lines = [
    `# ${nl ? "Inzicht in je gesprekken" : "Insight into your conversations"}, ${period}${o.shared ? (nl ? " (geanonimiseerd)" : " (anonymised)") : ""}`,
    "",
    head,
    ...(o.shared ? ["", nl ? "Namen van repo's, projecten, workspaces en personen zijn vervangen; links, paden en nummers zijn weggehaald. Lees het na voordat je het deelt." : "Names of repositories, projects, workspaces and people are replaced; links, paths and numbers are removed. Read it before you share it."] : []),
    ...(o.modelSummary ? ["", `## ${nl ? "Samenvatting" : "Summary"}`, "", o.modelSummary.trim()] : []),
    "",
    `## ${nl ? "Per dag" : "Per day"}`,
    "",
    nl ? "| Dag | Gesprekken | Agent bezig | Kosten | Hoogste context | Samengevat |" : "| Day | Conversations | Agent busy | Cost | Highest context | Summarised |",
    "|---|---|---|---|---|---|",
    ...r.days.map((d) => `| ${shortDay(d.day)} | ${d.conversations} | ${dur(d.agentMs)} | ${money(d.cost)} | ${size(d.maxContext)} | ${d.compactions} |`),
    "",
    ...section(nl ? "Waar ging de tijd heen" : "Where the time went", p.time),
    ...section(nl ? "Wat je moest herhalen of corrigeren" : "What you had to repeat or correct", p.repeat),
    ...section(nl ? "Stops en vragen die niet nodig waren" : "Stops and questions that were not needed", p.stops),
    ...section(nl ? "Terugkerende fouten" : "Recurring errors", p.errors),
    ...section(nl ? "Kosten en context" : "Cost and context", p.cost),
  ];
  const top = Object.values(p)
    .flat()
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 5);
  const summary = [`${nl ? "Gesprekken" : "Conversations"} ${period}: ${head}`, ...top.map((x) => `- ${x.line} ${nl ? "Voorstel" : "Proposal"}: ${x.proposal}`), ...(top.length ? [] : [nl ? "Geen opvallende punten in deze periode." : "Nothing stands out in this period."])];
  return { markdown: lines.join("\n").replace(/\n{3,}/g, "\n\n"), summary };
}
