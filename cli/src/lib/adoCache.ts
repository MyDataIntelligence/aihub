import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./configHome.js";
import { perfRecord, urlForLog } from "./perf.js";
import { isRestWrite } from "./trace.js";

/**
 * A small disk cache for the Azure DevOps reads an agent repeats from one aihub call to the next (`status`, then `pr update`,
 * then `status` again): the pull request and its threads, the work item, the runs, a pipeline definition, the policies, the
 * work item templates, the repository, the project and its teams. Each kind lives a short time:
 *
 * - pull requests, threads, runs: 20 s; work items: 30 s
 * - definitions, policies, templates: 10 min
 * - repositories, projects, teams, the signed-in user: 1 day; iterations: 1 hour
 *
 * Rules:
 * - Only GET answers with status 200 are kept, in `<config home>/ado-cache/`, at most 512 KB each and 200 files (oldest go first).
 * - Every write (POST/PUT/PATCH/DELETE that is not a query) and every git push drops the kinds it can change, so the next read
 *   is fresh. A write aihub does not know drops the whole cache.
 * - An answer kept by this same aihub process is not served back to it: polling commands (`wait`, `pipeline follow`) always see
 *   the live state; the cache only saves the repeat between processes.
 * - A command that writes reads pull requests, work items and runs live (setAdoCacheMode).
 * - `--fresh` (any command) or `AIHUB_ADO_CACHE=0` skips the cache. No credential is kept: the request's Authorization header is
 *   never stored, and an answer that looks like it holds a token or a secret is not stored at all.
 */

interface Kind {
  name: string;
  ttlMs: number;
}

const S = 1000;
const MIN = 60 * S;
const KINDS = {
  pr: { name: "pr", ttlMs: 20 * S },
  runs: { name: "runs", ttlMs: 20 * S },
  workitem: { name: "workitem", ttlMs: 30 * S },
  definition: { name: "definition", ttlMs: 10 * MIN },
  policy: { name: "policy", ttlMs: 10 * MIN },
  template: { name: "template", ttlMs: 10 * MIN },
  iteration: { name: "iteration", ttlMs: 60 * MIN },
  repo: { name: "repo", ttlMs: 24 * 60 * MIN },
} satisfies Record<string, Kind>;

/** Which kinds a write to a kind can change. */
const DROPS: Record<string, string[]> = {
  pr: ["pr", "workitem", "runs"],
  workitem: ["workitem", "pr"],
  runs: ["runs", "pr"],
  definition: ["definition", "runs"],
  policy: ["policy", "pr"],
  template: ["template"],
  iteration: ["iteration"],
  repo: ["repo", "pr"],
};

const MAX_FILES = 200;
const MAX_BODY = 512 * 1024;
const AZURE_HOST = /(^|\.)dev\.azure\.com$|\.visualstudio\.com$/i;
/** A JWT, a basic/bearer credential or a field named like a secret with a value: never written to disk. */
const SECRET = /eyJ[A-Za-z0-9_-]{8,}\.eyJ|\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{16,}|"(password|secret|token|accessToken|privateKey|pat)"\s*:\s*"[^"]{6,}"/i;

/** The kind of an Azure DevOps API path (the part after `_apis/`), or undefined when it is not kept (logs, files, diffs, ...). */
export function kindOfPath(apiPath: string): Kind | undefined {
  const p = apiPath.toLowerCase().replace(/\/+$/, "");
  if (/\/logs(\/|$)|\/items(\/|$)|\/diffs|\/changes|\/artifacts|\/attachments|\/stats\//.test(p)) return undefined;
  if (/(^|\/)pullrequests?(\/|$)|^policy\/evaluations/.test(p)) return KINDS.pr;
  if (/^build\/builds|^pipelines\/\d+\/runs|^test\/runs/.test(p)) return KINDS.runs;
  if (/^wit\/workitems/.test(p)) return KINDS.workitem;
  if (/^build\/definitions|^pipelines\/\d+$|^pipelines$/.test(p)) return KINDS.definition;
  if (/^policy\/configurations/.test(p)) return KINDS.policy;
  if (/^wit\/templates|^wit\/workitemtypes/.test(p)) return KINDS.template;
  if (/^work\/teamsettings\/iterations(\/[^/]+)?$/.test(p)) return KINDS.iteration;
  if (/^git\/repositories(\/[^/]+)?$|^projects(\/[^/]+)?$|^projects\/[^/]+\/teams$|^teams$|^connectiondata$/.test(p)) return KINDS.repo;
  return undefined;
}

/** Host + the path after `_apis/` of an Azure DevOps URL, or undefined for any other address. */
function apiPathOf(url: string): { host: string; apiPath: string } | undefined {
  try {
    const u = new URL(url);
    if (!AZURE_HOST.test(u.hostname)) return undefined;
    const i = u.pathname.indexOf("/_apis/");
    return i < 0 ? undefined : { host: u.hostname.toLowerCase(), apiPath: decodeURIComponent(u.pathname.slice(i + 7)) };
  } catch {
    return undefined;
  }
}

let processId = randomUUID();
/** Answers that change by the minute: a command that writes reads them live, so it never changes an old copy. */
const LIVE = new Set(["pr", "workitem", "runs"]);
export type AdoCacheMode = "all" | "stable" | "off";
let mode: AdoCacheMode = "all";

/**
 * Set per command by the router: `off` for `--fresh`; `stable` for a command that writes (`pr update`, `story update`, ...): it
 * reads the pull request, the work item and the runs live (a read-modify-write on a 20 s old copy could undo someone's edit) and
 * gets only definitions, policies, templates, iterations and repositories from the cache; `all` for a read (`status`, `bar`, ...).
 */
export function setAdoCacheMode(m: AdoCacheMode): void {
  mode = m;
}

/** Tests: act as a new aihub process (answers kept by "the previous one" may be served). */
export function newAdoCacheProcess(): void {
  processId = randomUUID();
}

const dirOf = (env: NodeJS.ProcessEnv) => join(configHome(env), "ado-cache");
const on = (env: NodeJS.ProcessEnv) => mode !== "off" && env.AIHUB_ADO_CACHE !== "0";

interface Entry {
  t: number;
  by: string;
  status: number;
  headers: Record<string, string>;
  body: string;
}

const fileOf = (dir: string, kind: Kind, url: string) => join(dir, `${kind.name}-${createHash("sha256").update(url).digest("hex").slice(0, 24)}.json`);

/** Drops the kept answers of the given kinds (all when none given); never throws. */
export function dropAdoCache(env: NodeJS.ProcessEnv, kinds?: string[]): void {
  const dir = dirOf(env);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (!n.endsWith(".json") && !n.endsWith(".tmp")) continue;
    if (kinds && !kinds.includes(n.split("-")[0])) continue;
    try {
      unlinkSync(join(dir, n));
    } catch {
      /* another process removed it */
    }
  }
}

/** The environment of the cache this process uses (set by cachedFetch); a push in a process without it drops nothing. */
let activeEnv: NodeJS.ProcessEnv | undefined;

/** After a git push: the pull request (its commits, its policies) and the runs it starts change. */
export function dropAdoCacheAfterPush(): void {
  if (activeEnv) dropAdoCache(activeEnv, ["pr", "runs"]);
}

function read(file: string, kind: Kind, now: number): Entry | undefined {
  try {
    const e = JSON.parse(readFileSync(file, "utf8")) as Entry;
    if (e.by === processId || now - e.t > kind.ttlMs || now < e.t) return undefined;
    return e;
  } catch {
    return undefined;
  }
}

function prune(dir: string, now: number): void {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return;
  }
  if (names.length <= MAX_FILES) return;
  const byAge = names
    .map((n) => {
      try {
        return { n, t: statSync(join(dir, n)).mtimeMs };
      } catch {
        return { n, t: 0 };
      }
    })
    .sort((a, b) => a.t - b.t);
  const longest = Math.max(...Object.values(KINDS).map((k) => k.ttlMs));
  for (const [i, f] of byAge.entries()) {
    if (byAge.length - i <= MAX_FILES && now - f.t <= longest) break;
    try {
      unlinkSync(join(dir, f.n));
    } catch {
      /* gone already */
    }
  }
}

function store(env: NodeJS.ProcessEnv, file: string, e: Entry, now: number): void {
  if (e.body.length > MAX_BODY || SECRET.test(e.body)) return;
  try {
    const dir = dirOf(env);
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(e), "utf8");
    renameSync(tmp, file);
    prune(dir, now);
  } catch {
    /* a cache must never fail a command */
  }
}

/** A fetch that serves and keeps the repeated Azure DevOps reads; writes drop what they change. */
export function cachedFetch(base: typeof fetch, env: NodeJS.ProcessEnv, now: () => number = Date.now): typeof fetch {
  activeEnv = env;
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    const method = (init?.method ?? "GET").toUpperCase();
    const at = apiPathOf(url);
    if (!at) return base(input, init);
    if (method !== "GET") {
      const res = await base(input, init);
      if (isRestWrite(method, at.apiPath)) {
        const k = kindOfPath(at.apiPath.replace(/\/(logs|items|attachments)(\/.*)?$/i, ""));
        dropAdoCache(env, k ? DROPS[k.name] : undefined);
      }
      return res;
    }
    const kind = kindOfPath(at.apiPath);
    if (!kind || !on(env)) return base(input, init);
    const file = fileOf(dirOf(env), kind, url);
    const t = now();
    const hit = mode === "stable" && LIVE.has(kind.name) ? undefined : read(file, kind, t);
    if (hit) {
      perfRecord("net.cache", { method, ...urlForLog(url), kind: kind.name, ageMs: t - hit.t });
      return new Response(hit.body, { status: hit.status, headers: hit.headers });
    }
    const res = await base(input, init);
    if (res.status !== 200) return res;
    const ctype = res.headers.get("content-type") ?? "";
    if (!ctype.includes("json")) return res;
    const body = await res.text();
    const headers: Record<string, string> = { "content-type": ctype };
    const cont = res.headers.get("x-ms-continuationtoken");
    if (cont) headers["x-ms-continuationtoken"] = cont;
    store(env, file, { t, by: processId, status: res.status, headers, body }, t);
    return new Response(body, { status: res.status, headers: res.headers });
  }) as typeof fetch;
}
