import { normalizeError } from "./errorSignature.js";

/**
 * aihub insights: what the user's own opencode conversations cost and where they went wrong. Everything here is counted
 * by code (no model): a conversation becomes a small digest (kept on this PC), the digests of a period become a report
 * with one proposal per point. The shared copy goes through `scrubber`: names replaced, no links, paths or numbers.
 */

/** Raise it when a digest gets other fields: older cached digests are read again from opencode. */
export const DIGEST_VERSION = 2;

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
  /** how many tools the step ran (left out when none) */
  tools?: number;
  /** the model's own part of `ms`: the step without the time its tools ran (left out when it ran none) */
  modelMs?: number;
}

/** Why an `aihub` call failed, by the class of its error line. */
export type FailCause = "repo" | "usage" | "name" | "stop" | "other";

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
  /** the command line runs `aihub` */
  aihub?: true;
  /** a failed `aihub` call: the class of its error line */
  cause?: FailCause;
  /** the `aihub` command a help text was asked of (`--help`): the agent had to look up an option */
  help?: string;
  /** started: a shell call that began in the background; moved: one that ran in the foreground until it was moved there */
  background?: "started" | "moved";
  /** the command line starts with other work and ends in a waiting command (`aihub pr requeue ...; aihub pipeline follow ...`) */
  thenWaits?: true;
}

/** A background command ended and woke the chat. */
export interface Wake {
  at: number;
  /** the result was a timeout and the chat changed nothing after it */
  empty?: true;
  /** the steps the chat then made (only for an empty one) */
  steps?: number;
}

/** A folder the conversation ran commands in. */
export interface Place {
  dir: string;
  /** when: commands less than an hour apart are one period */
  periods: [number, number][];
  /** the conversation changed something there (a commit, a push, a file) */
  changed?: true;
}

/** A pipeline run the conversation waited on, with the pull request its commands named last. */
export interface Round {
  at: number;
  pr: string;
  run: string;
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
  wakes: Wake[];
  places: Place[];
  rounds: Round[];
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

/** `aihub` as a command of the line (at its start or after `;`, `&&`, `|`, `(`, `=`), not as a word in a text. */
const AIHUB_CALL = /(?:^|[;&|(=\n])\s*aihub(?:\.cmd|\.exe)?(?=\s|$)/i;
const HELP_FLAG = /(?:^|\s)--help(?=\s|$)/;

/** The class of a failed `aihub` call, read from its own error lines (`aihub: ...`, `usage: ...`); the error line when it has none. */
export function failCause(output: string): FailCause {
  const own = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^(aihub: |usage:)/i.test(l))
    .join("\n");
  const text = own || errorLine(output) || "";
  if (/needs a repository|is no repository|not a git repository/i.test(text)) return "repo";
  if (/unknown (?:\w+ )?(?:option|subcommand|command)\b|\busage:/i.test(text)) return "usage";
  if (/\bguidelines?\b|\bhooks?\b|\bnot (?:committed|pushed)\b|\bPR not (?:created|updated)\b/i.test(text)) return "stop";
  if (/\bnot[ _]found\b|did you mean/i.test(text)) return "name";
  return "other";
}

const commandParts = (command: string): string[] =>
  command
    .split(/&&|\|\||[;|\n]/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Tools that only look or ask: a turn with nothing else changed nothing. */
const LOOK_TOOLS = new Set("read grep glob webfetch websearch skill todowrite question".split(" "));
/** Tools that write a file in the folder of the conversation. */
const FILE_TOOLS = new Set("patch edit write".split(" "));
/** A command that changes something: a commit, a push, a file that is written, a run that is started. A status, a log or a wait does not. */
const CHANGING_COMMAND =
  /(?:^|[\s;&|(])(?:git\s+(?:add|am|apply|checkout|cherry-pick|clean|commit|merge|mv|pull|push|rebase|reset|restore|revert|rm|stash|switch|tag)|aihub\s+(?:[a-z][a-z-]*\s+){0,2}(?:commit|push|create|update|fill|complete|abandon|requeue|run|rerun|run-again|retry|cancel|set|add|remove|delete|switch|cleanup|invoke|learn|deploy|comment|reply|approve|resolve)|(?:set|add|clear|remove|new|copy|move|rename)-(?:content|item)|out-file|mkdir|rm|del|cp|mv|touch)(?=\s|$)/i;
const commandChanges = (command: string): boolean => CHANGING_COMMAND.test(command) && !/(?:^|\s)--(?:dry-run|plan)(?=\s|$)/.test(command);

/** The text of a message that wakes the chat because a background command ended, and the words of a result without news. */
const BACKGROUND_RESULT = /<background-result\b/;
const NO_NEWS = /timeout after|timed out after|still waiting|still inProgress/i;

const PR_FLAG = /(?:^|\s)--pr[= ]+["']?(?:[^\s"']*\/pullrequest\/)?(\d+)/g;
const RUN_FLAG = /(?:^|\s)--run[= ]+["']?(?:[^\s"']*[?&]buildId=)?(\d+)/g;

/** Commands in one folder less than this apart are one period of work there (a wait on a pipeline does not end it). */
const PERIOD_GAP_MS = 60 * 60_000;
/** Two conversations in one folder count from this much time together. */
const SAME_FOLDER_MS = 30 * 60_000;
/** The user's home folder: every chat may start there, it is no repository. */
const HOME_FOLDER = /^(?:[a-z]:)?\/(?:users|home)\/[^/]+$/i;

/** Spans in the order of their start, the ones less than `gap` apart joined. */
function joinSpans(spans: [number, number][], gap = 0): [number, number][] {
  const out: [number, number][] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && from - last[1] <= gap) last[1] = Math.max(last[1], to);
    else out.push([from, Math.max(from, to)]);
  }
  return out;
}
const spanMs = (spans: [number, number][]): number => spans.reduce((n, [from, to]) => n + to - from, 0);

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
    wakes: [],
    places: [],
    rounds: [],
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
  // the folder the conversation is in: `info` names the last one, a move names the one before it
  let here = String(messages.find((m) => m.type === "location-switched")?.previous?.location?.directory ?? folder);
  const folders = new Map<string, { dir: string; spans: [number, number][]; changed: boolean }>();
  const inFolder = (where: string, span: [number, number], changed: boolean) => {
    const dir = where.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!dir || HOME_FOLDER.test(dir)) return;
    const f = folders.get(dir.toLowerCase()) ?? { dir, spans: [], changed: false };
    f.spans.push(span);
    if (changed) f.changed = true;
    folders.set(dir.toLowerCase(), f);
  };
  let pr: string | undefined;
  const rounds = new Map<string, Round>();
  let wake: { at: number; timeout: boolean; steps: number; changed: boolean } | undefined;
  const endWake = () => {
    if (wake) d.wakes.push({ at: wake.at, ...(wake.timeout && !wake.changed ? { empty: true as const, steps: wake.steps } : {}) });
    wake = undefined;
  };
  for (const m of messages) {
    const at = Number(m.time?.created ?? 0);
    if (m.type !== "assistant") endWake();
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
      const ran: [number, number][] = [];
      if (wake) wake.steps++;
      for (const p of Array.isArray(m.content) ? m.content : []) {
        if (p?.type === "text" && String(p.text ?? "").trim()) said.push(String(p.text));
        if (p?.type !== "tool") continue;
        const state = p.state ?? {};
        const started = Number(p.time?.ran ?? p.time?.created ?? at);
        const done = Number(p.time?.completed ?? started);
        end = Math.max(end, done);
        ran.push([started, done]);
        const name = String(p.name ?? "tool");
        const output = state.status === "error" ? String(typeof state.error === "string" ? state.error : JSON.stringify(state.error ?? "")) : textOf(state.content);
        const inputText = JSON.stringify(state.input ?? {});
        collectNames(inputText, found);
        collectNames(inputText, found, COMMAND_SCANS);
        collectNames(output.length > 200_000 ? output.slice(0, 200_000) : output, found);
        const call: ToolCall = { at: started, ms: Math.max(0, done - started), kind: "work", label: name, failed: state.status === "error" };
        let changed = !LOOK_TOOLS.has(name);
        if (name === "shell") {
          const typed = String(state.input?.command ?? "");
          const command = oneLine(typed);
          call.label = commandLabel(command);
          call.command = clip(command, 240);
          if (WAIT_LABEL.test(call.label)) call.kind = "wait";
          const exit = state.metadata?.exit ?? EXIT_LINE.exec(output.trim().split(/\r?\n/).pop() ?? "")?.[1];
          if (exit !== undefined && Number(exit) !== 0) call.failed = true;
          if (call.kind !== "wait" && WAIT_LABEL.test(commandLabel(commandParts(command).pop() ?? ""))) call.thenWaits = true;
          if (state.input?.background === true) call.background = "started";
          else if (/Command moved to the background/i.test(output.slice(0, 400))) call.background = "moved";
          if (AIHUB_CALL.test(typed)) {
            call.aihub = true;
            const asked = commandParts(command).find((part) => HELP_FLAG.test(part) && /^aihub\b/.test(commandLabel(part)));
            if (asked) call.help = commandLabel(asked);
            if (call.failed) call.cause = failCause(output);
          }
          changed = commandChanges(command);
          inFolder(String(state.input?.workdir ?? here), [started, done], changed);
          // a pipeline run that is waited on belongs to the pull request the commands named last
          for (const hit of command.matchAll(PR_FLAG)) pr = hit[1];
          if (pr && (call.kind === "wait" || call.thenWaits))
            for (const hit of command.matchAll(RUN_FLAG)) if (!rounds.has(`${pr}:${hit[1]}`)) rounds.set(`${pr}:${hit[1]}`, { at: started, pr, run: hit[1] });
        } else if (name === "question") {
          call.kind = "question";
          const q = state.input?.questions?.[0];
          call.question = clip(oneLine(String(q?.question ?? q?.header ?? "")), 200);
          const firstOption = q?.options?.[0];
          const answer = state.metadata?.answers?.[0]?.[0];
          call.tookFirst = answer !== undefined && answer === (typeof firstOption === "string" ? firstOption : (firstOption?.label ?? firstOption?.value));
        } else if (name === "subagent") {
          call.kind = "subagent";
        } else if (FILE_TOOLS.has(name)) {
          inFolder(here, [started, done], true);
        }
        if (wake && changed) wake.changed = true;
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
        ...(ran.length ? { tools: ran.length, modelMs: Math.max(0, end - at - spanMs(joinSpans(ran))) } : {}),
      });
      lastEnd = Math.max(lastEnd, end);
    } else if (m.type === "compaction") {
      d.compactions.push({ at, auto: m.reason !== "manual" });
      if (Number(m.cost ?? 0) > 0) d.steps.push({ at, ms: 0, cost: Number(m.cost), context: 0, model: m.model?.id ? `${m.model.providerID ?? ""}/${m.model.id}`.replace(/^\//, "") : "" });
    } else if (m.type === "idle") {
      lastEnd = Math.max(lastEnd, at);
    } else if ((m.type === "synthetic" || m.type === "system") && m.metadata?.notice === "restart") {
      restarted = true;
    } else if (m.type === "synthetic" && BACKGROUND_RESULT.test(String(m.text ?? ""))) {
      wake = { at, timeout: m.metadata?.timeout === true || NO_NEWS.test(String(m.text)), steps: 0, changed: false };
    } else if (m.type === "location-switched" && m.location?.directory) {
      here = String(m.location.directory);
    }
  }
  endWake();
  d.names = [...found.values()].slice(0, 400);
  // only a folder with enough time in it can be shared with another conversation for long enough
  d.places = [...folders.values()]
    .map((f) => ({ dir: f.dir, periods: joinSpans(f.spans, PERIOD_GAP_MS), ...(f.changed ? { changed: true as const } : {}) }))
    .filter((p) => spanMs(p.periods) >= SAME_FOLDER_MS)
    .sort((a, b) => spanMs(b.periods) - spanMs(a.periods))
    .slice(0, 8)
    .map((p) => ({ ...p, periods: p.periods.length > 40 ? joinSpans([...p.periods].sort((a, b) => b[1] - b[0] - (a[1] - a[0])).slice(0, 40)) : p.periods }));
  d.rounds = [...rounds.values()].slice(0, 60);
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
  /** bands: what a step took the model (median) per size of the context, for a conversation that went above 200K */
  bigChats: { title: string; context: number; compactions: number; cost: number; bands?: { band: string; steps: number; medianMs: number }[] }[];
  repeated: { text: string; count: number; conversations: number }[];
  corrections: { count: number; examples: string[] };
  statusAsks: number;
  stops: { count: number; examples: { said: string; answer: string }[] };
  questions: { count: number; needless: number; waitedMs: number; examples: { question: string; answer: string }[] };
  errors: { line: string; label: string; count: number; conversations: number; known?: { id: string; cause?: string; fix?: string } }[];
  models: { model: string; cost: number; steps: number }[];
  restarts: { conversations: number; cost: number; steps: number };
  /** the steps that ran tools, how many of them ran exactly one, and what a step took the model itself (median) */
  steps: { withTools: number; single: number; medianMs: number };
  /** the `aihub` calls: how many failed and why, and how often the agent asked for a help text (and of which commands most) */
  aihub: { calls: number; failed: number; causes: { cause: FailCause; count: number }[]; help: number; helpTop: { label: string; count: number }[] };
  /** waiting commands that ran in the foreground for about the time limit of the shell or longer; moved: went on in the background after it */
  blockedWaits: { count: number; ms: number; moved: number; label: string };
  /** the times a background command that ended woke the chat; empty: it had timed out and the chat changed nothing after it */
  wakeups: { count: number; empty: number; steps: number };
  /** two conversations that both changed something in one folder in the same period */
  sameFolder: { a: string; b: string; folder: string; overlapMs: number }[];
  /** the pipeline runs waited on for one pull request (three or more) */
  rounds: { pr: string; runs: number; conversations: number }[];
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
/** A wait in the foreground for this long ran into the time limit of the shell tool (120 s) or past it. */
const BLOCKED_WAIT_MS = 115_000;
/** The sizes of the context a step is counted under; a band counts from this many steps. */
const BANDS: [string, number][] = [
  ["<50K", 50_000],
  ["50-100K", 100_000],
  ["100-200K", 200_000],
  ["200-400K", 400_000],
  [">400K", Infinity],
];
const BAND_MIN_STEPS = 5;

const median = (values: number[]): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};
/** What a step took the model itself: without the time its tools ran. */
const modelMs = (s: Step): number => s.modelMs ?? s.ms;
const overlapMs = (a: [number, number][], b: [number, number][], from: number, to: number): number => {
  let ms = 0;
  for (const [af, at] of a) for (const [bf, bt] of b) ms += Math.max(0, Math.min(at, bt, to) - Math.max(af, bf, from));
  return ms;
};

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
  const stepTimes: number[] = [];
  const causes = new Map<FailCause, number>();
  const helpOf = new Map<string, number>();
  const blockedLabels = new Map<string, number>();
  const byFolder = new Map<string, { id: string; title: string; place: Place }[]>();
  const rounds = new Map<string, { runs: Set<string>; ids: Set<string> }>();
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
    steps: { withTools: 0, single: 0, medianMs: 0 },
    aihub: { calls: 0, failed: 0, causes: [], help: 0, helpTop: [] },
    blockedWaits: { count: 0, ms: 0, moved: 0, label: "" },
    wakeups: { count: 0, empty: 0, steps: 0 },
    sameFolder: [],
    rounds: [],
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
      if (s.tools) {
        r.steps.withTools++;
        if (s.tools === 1) r.steps.single++;
      }
      if (modelMs(s) > 0) stepTimes.push(modelMs(s));
    }
    if (restartCost > 0 || steps.some((s) => s.afterRestart)) {
      r.restarts.conversations++;
      r.restarts.cost += restartCost;
    }
    r.maxContext = Math.max(r.maxContext, context);
    const compactions = d.compactions.filter((c) => inPeriod(c.at));
    for (const c of compactions) day(c.at).compactions++;
    // a step gets slower as the context grows: shown for a conversation that went above 200K, when two sizes can be compared
    const bands = BANDS.map(([band, below], i) => {
      const times = steps.filter((s) => s.context >= (i ? BANDS[i - 1][1] : 0) && s.context < below && modelMs(s) > 0).map(modelMs);
      return { band, steps: times.length, medianMs: median(times) };
    }).filter((b) => b.steps >= BAND_MIN_STEPS);
    if (context >= 150_000) r.bigChats.push({ title: d.title, context, compactions: compactions.length, cost, ...(context >= 200_000 && bands.length >= 2 ? { bands } : {}) });

    for (const w of d.wakes.filter((w) => inPeriod(w.at))) {
      r.wakeups.count++;
      if (w.empty) {
        r.wakeups.empty++;
        r.wakeups.steps += w.steps ?? 0;
      }
    }
    for (const x of d.rounds.filter((x) => inPeriod(x.at))) {
      const waited = rounds.get(x.pr) ?? { runs: new Set<string>(), ids: new Set<string>() };
      waited.runs.add(x.run);
      waited.ids.add(d.id);
      rounds.set(x.pr, waited);
    }
    // a subagent works in the folder of its parent by design
    if (!d.parent)
      for (const place of d.places) {
        const key = place.dir.toLowerCase();
        byFolder.set(key, [...(byFolder.get(key) ?? []), { id: d.id, title: d.title, place }]);
      }

    const sameCommand = new Map<string, { label: string; command: string; count: number; failed: number; ms: number }>();
    for (const t of calls) {
      if (t.aihub) {
        r.aihub.calls++;
        if (t.help) {
          r.aihub.help++;
          helpOf.set(t.help, (helpOf.get(t.help) ?? 0) + 1);
        }
        if (t.failed) {
          r.aihub.failed++;
          causes.set(t.cause ?? "other", (causes.get(t.cause ?? "other") ?? 0) + 1);
        }
      }
      if ((t.kind === "wait" || t.thenWaits) && t.background !== "started" && t.ms >= BLOCKED_WAIT_MS) {
        r.blockedWaits.count++;
        r.blockedWaits.ms += t.ms;
        if (t.background === "moved") r.blockedWaits.moved++;
        blockedLabels.set(t.label, (blockedLabels.get(t.label) ?? 0) + 1);
      }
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
  r.steps.medianMs = median(stepTimes);
  const most = (counts: Map<string, number>) => [...counts.entries()].sort((a, b) => b[1] - a[1]);
  r.aihub.causes = [...causes.entries()].sort((a, b) => b[1] - a[1]).map(([cause, count]) => ({ cause, count }));
  r.aihub.helpTop = most(helpOf)
    .slice(0, 3)
    .map(([label, count]) => ({ label, count }));
  r.blockedWaits.label = most(blockedLabels)[0]?.[0] ?? "";
  // two conversations in one folder: once per pair, with the folder they shared longest
  const pairs = new Map<string, Report["sameFolder"][number]>();
  for (const here of byFolder.values())
    for (let i = 0; i < here.length; i++)
      for (let j = i + 1; j < here.length; j++) {
        const [a, b] = [here[i], here[j]];
        if (!a.place.changed || !b.place.changed) continue;
        const together = overlapMs(a.place.periods, b.place.periods, o.since, o.until);
        const key = [a.id, b.id].sort().join(" ");
        if (together >= SAME_FOLDER_MS && together > (pairs.get(key)?.overlapMs ?? 0)) pairs.set(key, { a: a.title, b: b.title, folder: a.place.dir, overlapMs: together });
      }
  r.sameFolder = [...pairs.values()].sort((a, b) => b.overlapMs - a.overlapMs).slice(0, 3);
  r.rounds = [...rounds.entries()]
    .filter(([, x]) => x.runs.size >= 3)
    .sort((a, b) => b[1].runs.size - a[1].runs.size)
    .slice(0, 3)
    .map(([pr, x]) => ({ pr: `!${pr}`, runs: x.runs.size, conversations: x.ids.size }));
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
  // a conversation is "chat N": the big ones by their place in the list, the others after them
  const chats = new Map<string, string>();
  r.bigChats.forEach((x, i) => {
    if (!chats.has(x.title)) chats.set(x.title, `chat ${i + 1}`);
  });
  let numbered = r.bigChats.length;
  const chat = (title: string) => chats.get(title) ?? chats.set(title, `chat ${++numbered}`).get(title)!;
  return {
    ...r,
    slowTools: [...slow.values()],
    waiting: { ...r.waiting, label: publicLabel(r.waiting.label) },
    repeats: r.repeats.map((x) => ({ ...x, label: publicLabel(x.label), command: publicLabel(x.label) })),
    bigChats: r.bigChats.map((x, i) => ({ ...x, title: `chat ${i + 1}` })),
    aihub: { ...r.aihub, helpTop: r.aihub.helpTop.map((x) => ({ ...x, label: publicLabel(x.label) })) },
    blockedWaits: { ...r.blockedWaits, label: publicLabel(r.blockedWaits.label) },
    sameFolder: r.sameFolder.map((x) => ({ ...x, a: chat(x.a), b: chat(x.b), folder: "" })),
    rounds: r.rounds.map((x, i) => ({ ...x, pr: String(i + 1) })),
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
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** A class of failed `aihub` calls: what the calls did (after "N of the M failed aihub calls") and what helps. */
const CAUSE_TEXT: Record<Exclude<FailCause, "other">, Record<Lang, [what: string, proposal: string]>> = {
  repo: {
    nl: ["draaiden buiten een repository", "begin het gesprek in de repository, of geef de link van de pull request of de run mee (die noemt het project)."],
    en: ["ran outside a repository", "start the chat in the repository, or pass the link of the pull request or the run (it names the project)."],
  },
  usage: {
    nl: ["noemden een onbekende optie of een onbekend subcommando", "de optie ontbreekt in de skilltekst: geef dit rapport door (`aihub insights --share`), dan komt ze erbij."],
    en: ["named an unknown option or subcommand", "the option is missing from the skill text: hand this report over (`aihub insights --share`) so it gets added."],
  },
  name: {
    nl: ["vroegen om een naam die niet gevonden werd", 'laat de agent eerst de namen opvragen, of de naam nemen die de fout voorstelt ("did you mean").'],
    en: ["asked for a name that was not found", 'let the agent list the names first, or take the name the error proposes ("did you mean").'],
  },
  stop: {
    nl: ["werden gestopt door een richtlijn of een hook", "draai `aihub guidelines check` vóór de commit, dan komt de stop vóór de poging en niet erna."],
    en: ["were stopped by a guideline or a hook", "run `aihub guidelines check` before the commit, so the stop comes before the attempt and not after it."],
  },
};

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
  const blocked = r.blockedWaits;
  if (blocked.count >= 3)
    out.time.push({
      weight: blocked.ms / 60_000,
      line: nl
        ? `${blocked.count} wachtcommando's (\`${blocked.label}\`) draaiden op de voorgrond, samen ${dur(blocked.ms)}${blocked.moved ? `; ${blocked.moved} gingen pas op de achtergrond verder toen de tijdslimiet van de shell om was` : ""}.`
        : `${blocked.count} waiting commands (\`${blocked.label}\`) ran in the foreground, ${dur(blocked.ms)} in total${blocked.moved ? `; ${blocked.moved} went on in the background only when the time limit of the shell was up` : ""}.`,
      proposal: nl
        ? "start een wachtcommando meteen op de achtergrond (de achtergrondoptie van de shell-tool); de chat wordt gewekt als het klaar is."
        : "start a wait in the background at once (the background option of the shell tool); the chat is woken when it ends.",
    });
  if (r.wakeups.empty >= 3)
    out.time.push({
      weight: r.wakeups.empty * 2,
      line: nl
        ? `${r.wakeups.empty} van de ${r.wakeups.count} keer dat een achtergrondcommando de chat wekte was er geen nieuws: het wachten was verlopen en de chat veranderde daarna niets (${r.wakeups.steps} beurten).`
        : `${r.wakeups.empty} of the ${r.wakeups.count} times a background command woke the chat there was no news: the wait had timed out and the chat changed nothing after it (${r.wakeups.steps} steps).`,
      proposal: nl
        ? "start één wachtcommando met een limiet die de hele pipeline dekt (`aihub wait --run <id> --max 90m`, op de achtergrond) in plaats van een korte die steeds opnieuw start."
        : "start one wait with a limit that covers the whole pipeline (`aihub wait --run <id> --max 90m`, in the background) instead of a short one that starts again and again.",
    });
  for (const x of r.rounds)
    out.time.push({
      weight: x.runs * 3,
      line: nl
        ? `Pull request ${x.pr}: op ${x.runs} pipeline-runs gewacht${x.conversations > 1 ? ` (in ${x.conversations} gesprekken)` : ""}.`
        : `Pull request ${x.pr}: ${x.runs} pipeline runs waited on${x.conversations > 1 ? ` (in ${x.conversations} conversations)` : ""}.`,
      proposal: nl
        ? "bewijs de oorzaak eerst met de goedkoopste controle (de ene falende test lokaal, of het log van de mislukte stap) vóór de volgende volledige run."
        : "prove the cause with the cheapest check first (the one failing test locally, or the log of the failed step) before the next full run.",
    });
  for (const x of r.sameFolder) {
    const where = x.folder ? ` (${x.folder.split("/").slice(-2).join("/")})` : "";
    out.time.push({
      weight: x.overlapMs / 600_000 + 5,
      line: nl ? `"${x.a}" en "${x.b}" werkten ${dur(x.overlapMs)} tegelijk in dezelfde map${where}.` : `"${x.a}" and "${x.b}" worked in the same folder at the same time for ${dur(x.overlapMs)}${where}.`,
      proposal: nl ? "één chat per branch: draag het werk over aan één van beide (`aihub handoff`) en sluit de andere." : "one chat per branch: hand the work over to one of them (`aihub handoff`) and close the other.",
    });
  }
  if (r.steps.withTools >= 100 && r.steps.single / r.steps.withTools >= 0.6)
    out.time.push({
      // half of the single calls joined with another one saves that many steps of the model
      weight: ((r.steps.single / 2) * r.steps.medianMs) / 60_000,
      line: nl
        ? `${r.steps.single} van de ${r.steps.withTools} beurten met tools deden precies één aanroep (${Math.round((r.steps.single / r.steps.withTools) * 100)}%); een beurt kost het model zelf mediaan ${seconds(r.steps.medianMs)}, de tijd van de tools niet meegeteld.`
        : `${r.steps.single} of the ${r.steps.withTools} steps that ran tools ran exactly one (${Math.round((r.steps.single / r.steps.withTools) * 100)}%); a step takes the model itself a median of ${seconds(r.steps.medianMs)}, the time of its tools not counted.`,
      proposal: nl
        ? "combineer onafhankelijke leesacties in één beurt en gebruik het ene `aihub`-commando dat meerdere dingen doet (`aihub commit` draait al lint, de richtlijnen en de gewijzigde tests)."
        : "combine independent reads in one step and use the one `aihub` command that does several things (`aihub commit` already runs lint, the guidelines and the changed tests).",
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
  for (const c of r.aihub.causes.filter((c) => c.cause !== "other" && c.count >= 3).slice(0, 3)) {
    const [what, proposal] = CAUSE_TEXT[c.cause as Exclude<FailCause, "other">][lang];
    out.errors.push({
      weight: c.count * 2,
      line: nl
        ? `${c.count} van de ${r.aihub.failed} mislukte \`aihub\`-aanroepen (${r.aihub.calls} in totaal) ${what}.`
        : `${c.count} of the ${r.aihub.failed} failed \`aihub\` calls (${r.aihub.calls} in total) ${what}.`,
      proposal,
    });
  }
  if (r.aihub.help >= 10) {
    const top = r.aihub.helpTop.map((x) => `\`${x.label}\` ${x.count}`).join(", ");
    out.errors.push({
      weight: r.aihub.help / 5,
      line: nl
        ? `${r.aihub.help} keer een helptekst van \`aihub\` gevraagd (\`--help\`${top ? `; meest: ${top}` : ""}): de agent moest een optie opzoeken.`
        : `A help text of \`aihub\` was asked for ${r.aihub.help} times (\`--help\`${top ? `; most: ${top}` : ""}): the agent had to look up an option.`,
      proposal: nl
        ? "de opgezochte opties ontbreken in de skilltekst: geef dit rapport door (`aihub insights --share`), dan noemt de skill ze."
        : "the options it looked up are missing from the skill text: hand this report over (`aihub insights --share`) so the skill names them.",
    });
  }

  for (const c of r.bigChats.filter((c) => c.context >= 200_000).slice(0, 3)) {
    const bands = c.bands?.length ? `; ${nl ? "mediane tijd van het model per beurt naar contextgrootte" : "median time of the model per step by context size"}: ${c.bands.map((b) => `${b.band} ${seconds(b.medianMs)}`).join(", ")}` : "";
    out.cost.push({
      weight: c.context / 50_000,
      line: nl
        ? `"${c.title}" groeide tot ${size(c.context)} context${c.compactions ? ` (${c.compactions} keer samengevat)` : " zonder samenvatting"}, ${money(c.cost)}${bands}.`
        : `"${c.title}" grew to ${size(c.context)} of context${c.compactions ? ` (summarised ${c.compactions} times)` : " without a summary"}, ${money(c.cost)}${bands}.`,
      proposal: nl ? "begin eerder een nieuw gesprek (`aihub handoff --new-chat`) en controleer met `aihub doctor` of automatisch samenvatten aan staat." : "start a new chat earlier (`aihub handoff --new-chat`) and check with `aihub doctor` that automatic summarising is on.",
    });
  }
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
