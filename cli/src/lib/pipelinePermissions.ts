import { parse as parseYaml } from "yaml";
import { trace } from "./trace.js";
import type { AdoClient } from "./ado.js";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { emit, encode, table, type Flags } from "./devops.js";
import { inferEnv } from "./fabric.js";
import { parseRunRef, runLinkPlace } from "./pipeline.js";
import { resolveDefinition } from "./pipelineAdmin.js";
import { askFor, isNoAdminRight, renderAsks, type Ask, type Need } from "./permissionAsk.js";
import { systemClipboard } from "./standup.js";
import { parseResource, resourceAuthorization, resourceId, setResourceAuthorization, type ResourceKind } from "./pipelineInsight.js";

// What the identity a pipeline runs as may do (Git, Build, resources), and one change with the user's go.
// Security namespaces and bits are fixed by Azure DevOps (see: aihub devops permissions actions --namespace Git|Build).
const GIT_NS = "2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87";
const BUILD_NS = "33344d9c-fc72-4d6f-aba5-fa317101a7e9";

interface Action {
  key: string;
  label: string;
  bits: number;
}
const GIT_ACTIONS: Action[] = [
  { key: "contribute", label: "contribute (push)", bits: 4 },
  { key: "create-branch", label: "create branch", bits: 16 },
  { key: "create-tag", label: "create tag", bits: 32 },
  { key: "force-push", label: "force push", bits: 8 },
  { key: "bypass-policies", label: "bypass policies (push and PR)", bits: 128 | 32768 },
];
const BUILD_ACTIONS: Action[] = [
  { key: "queue-builds", label: "queue builds", bits: 128 },
  { key: "stop-builds", label: "stop builds (cancel a run)", bits: 512 },
  { key: "update-build-info", label: "update build information (tags, properties)", bits: 64 },
];
/** Never allowed to a pipeline on a protected branch (or a whole repository): the branch policies would mean nothing. */
const NEVER_ON_PROTECTED = ["force-push", "bypass-policies"];

interface Def {
  id: number;
  name: string;
  path?: string;
  project?: { id: string; name: string };
  repository?: { id?: string; name?: string; type?: string; defaultBranch?: string };
  jobAuthorizationScope?: string | number;
  process?: { yamlFilename?: string };
}
interface Ace {
  allow?: number;
  deny?: number;
  extendedInfo?: { effectiveAllow?: number; effectiveDeny?: number; inheritedAllow?: number; inheritedDeny?: number };
}
interface Identity {
  descriptor: string;
  providerDisplayName?: string;
  customDisplayName?: string;
  memberOf?: string[];
}
type State = "allowed" | "denied" | "not set";
interface Row {
  action: string;
  label: string;
  state: State;
  source: string;
}
interface Level {
  token: string;
  name: string;
}

// ---- who the pipeline runs as ------------------------------------------------------------------------------------------

async function pipelineOf(c: AdoClient, ref: string): Promise<{ c: AdoClient; def: Def }> {
  let client = c;
  let id = ref;
  if (/buildId=\d+/i.test(ref)) {
    const place = runLinkPlace(ref);
    if (place.project && place.project.toLowerCase() !== c.remote.project.toLowerCase()) client = c.forProject(place.project);
    const b = await client.get<{ definition?: { id: number } }>(`build/builds/${parseRunRef(ref)}`);
    if (!b.definition?.id) throw new AihubError(`run ${parseRunRef(ref)} names no pipeline`);
    id = String(b.definition.id);
  }
  return { c: client, def: await resolveDefinition<Def>(client, id) };
}

async function identityOf(c: AdoClient, def: Def): Promise<{ identity: Identity; name: string; scope: "project" | "collection"; why: string }> {
  const settings = await c.get<{ enforceJobAuthScope?: boolean }>("build/generalsettings").catch(() => ({}) as { enforceJobAuthScope?: boolean });
  const own = def.jobAuthorizationScope === "project" || def.jobAuthorizationScope === 2;
  const scope = settings.enforceJobAuthScope || own ? "project" : "collection";
  const why = settings.enforceJobAuthScope ? "the project limits the job authorization scope to the project" : own ? "the pipeline's job authorization scope is the project" : "the job authorization scope is the whole collection";
  const org = c.remote.org;
  const project = def.project?.name ?? c.remote.project;
  const name = scope === "project" ? `${project} Build Service (${org})` : `Project Collection Build Service (${org})`;
  const r = await identities(c, { searchFilter: "General", filterValue: name, queryMembership: "Direct" });
  const ids = (r.value ?? []).filter((i) => /ServiceIdentity;.*:Build:/.test(i.descriptor));
  // the project build service is named after the project id; the collection one after the collection
  const pick = scope === "project" ? ids.find((i) => def.project?.id && i.descriptor.endsWith(`:Build:${def.project.id}`)) ?? ids[0] : ids[0];
  if (!pick) throw new AihubError(`the build identity '${name}' was not found (the account needs to read identities)`);
  return { identity: pick, name, scope, why };
}

/** Identities live on the organisation of vssps, not under a project. */
const identities = (c: AdoClient, query: Record<string, string>) =>
  c.forService("vssps").request<{ value?: Identity[] }>("GET", "identities", { orgLevel: true, query: { ...query, "api-version": "7.1" } }).then((r) => r.data);

async function groupNames(c: AdoClient, descriptors: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!descriptors.length) return out;
  const r = await identities(c, { descriptors: descriptors.join(",") }).catch(() => ({ value: [] as Identity[] }));
  for (const i of r.value ?? []) out.set(i.descriptor, i.providerDisplayName ?? i.customDisplayName ?? i.descriptor);
  return out;
}

// ---- tokens and ACLs ---------------------------------------------------------------------------------------------------

/** A branch name in a Git security token: every path part as UTF-16LE hex. */
export function branchToken(branch: string): string {
  return branch
    .replace(/^refs\/heads\//, "")
    .split("/")
    .map((part) => Array.from(part).map((ch) => { const n = ch.charCodeAt(0); return ((n & 0xff).toString(16).padStart(2, "0") + (n >> 8).toString(16).padStart(2, "0")); }).join(""))
    .join("/");
}

function gitLevels(projectId: string, repoId: string, branch?: string): Level[] {
  const out: Level[] = [
    { token: "repoV2", name: "all repositories of the organisation" },
    { token: `repoV2/${projectId}`, name: "all repositories of the project" },
    { token: `repoV2/${projectId}/${repoId}`, name: "the repository" },
  ];
  if (!branch) return out;
  const parts = branch.replace(/^refs\/heads\//, "").split("/");
  const hex = branchToken(branch).split("/");
  for (let i = 1; i <= parts.length; i++) out.push({ token: `repoV2/${projectId}/${repoId}/refs/heads/${hex.slice(0, i).join("/")}`, name: i === parts.length ? "the branch" : `branch folder ${parts.slice(0, i).join("/")}` });
  return out;
}

function buildLevels(projectId: string, def: Def): Level[] {
  const folders = String(def.path ?? "\\").split("\\").filter(Boolean);
  const out: Level[] = [{ token: projectId, name: "all pipelines of the project" }];
  for (let i = 1; i <= folders.length; i++) out.push({ token: `${projectId}/${folders.slice(0, i).join("/")}`, name: `folder \\${folders.slice(0, i).join("\\")}` });
  out.push({ token: `${projectId}/${[...folders, String(def.id)].join("/")}`, name: "the pipeline" });
  return out;
}

async function acesOf(c: AdoClient, ns: string, token: string, descriptors: string[]): Promise<Record<string, Ace>> {
  const r = await c.request<{ value?: { acesDictionary?: Record<string, Ace> }[] }>("GET", `accesscontrollists/${ns}`, { orgLevel: true, query: { token, descriptors: descriptors.join(","), includeExtendedInfo: true, "api-version": "7.1" } });
  return r.data.value?.[0]?.acesDictionary ?? {};
}

/** Every level of a token for the identity and its direct groups: the state on the deepest level, and where it comes from. */
async function evaluate(c: AdoClient, ns: string, levels: Level[], id: Identity, groups: Map<string, string>, actions: Action[]): Promise<Row[]> {
  const descriptors = [id.descriptor, ...groups.keys()];
  const per = await Promise.all(levels.map((l) => acesOf(c, ns, l.token, descriptors)));
  const leaf = per[per.length - 1][id.descriptor] ?? {};
  const effAllow = leaf.extendedInfo?.effectiveAllow ?? leaf.allow ?? 0;
  const effDeny = leaf.extendedInfo?.effectiveDeny ?? leaf.deny ?? 0;
  return actions.map((a) => {
    const state: State = effDeny & a.bits ? "denied" : effAllow & a.bits ? "allowed" : "not set";
    let source = "";
    for (let i = levels.length - 1; i >= 0 && !source; i--) {
      const mine = per[i][id.descriptor];
      const at = i === levels.length - 1 ? "here" : `on ${levels[i].name}`;
      if (mine && ((mine.allow ?? 0) & a.bits || (mine.deny ?? 0) & a.bits)) source = `explicit ${(mine.deny ?? 0) & a.bits ? "deny" : "allow"} ${at}${i === levels.length - 1 ? "" : " (inherited)"}`;
      for (const [g, gname] of groups) {
        const ace = per[i][g];
        if (!source && ace && ((ace.allow ?? 0) & a.bits || (ace.deny ?? 0) & a.bits)) source = `group ${gname} ${(ace.deny ?? 0) & a.bits ? "deny" : "allow"} ${at}`;
      }
    }
    if (!source) source = state === "not set" ? "no allow anywhere: effectively denied" : "an indirect group or the organisation default";
    return { action: a.key, label: a.label, state, source };
  });
}

// ---- the resources the pipeline uses ------------------------------------------------------------------------------------

const ENDPOINT_INPUT = /^(azureSubscription|connectedServiceName(ARM)?|azureResourceManagerConnection|serviceConnection|connectedService|kubernetesServiceConnection|dockerRegistryServiceConnection|containerRegistry|externalFeedCredentials)$/i;

/** Environments, variable groups, service connections, agent pools and repositories named in the expanded YAML. */
export function resourcesInYaml(y: unknown): { kind: ResourceKind; name: string }[] {
  const seen = new Map<string, { kind: ResourceKind; name: string }>();
  const add = (kind: ResourceKind, name: unknown) => {
    if (typeof name !== "string" || !name.trim() || name.includes("$(") || name.includes("${{")) return;
    seen.set(`${kind}:${name.toLowerCase()}`, { kind, name: name.trim() });
  };
  const walk = (x: any, key = ""): void => {
    if (Array.isArray(x)) return x.forEach((i) => walk(i, key));
    if (!x || typeof x !== "object") {
      if (ENDPOINT_INPUT.test(key)) for (const n of String(x).split(",")) add("endpoint", n.trim());
      return;
    }
    for (const [k, val] of Object.entries(x)) {
      if (k === "environment") add("environment", typeof val === "string" ? val.split(".")[0] : (val as any)?.name);
      else if (k === "group" && typeof val === "string") add("variablegroup", val);
      else if (k === "pool") add("queue", typeof val === "string" ? val : (val as any)?.name);
      else if (k === "repositories" && Array.isArray(val)) for (const r of val) { if (r?.type === "git" && typeof r.name === "string") add("repository", r.name.split("/").pop()); }
      else if (k === "endpoint" && key === "repositories") add("endpoint", val);
      walk(val, k);
    }
  };
  walk(y);
  return [...seen.values()];
}

async function usedResources(c: AdoClient, def: Def, branch: string | undefined): Promise<{ list: { kind: ResourceKind; name: string }[]; note: string }> {
  if (!def.process?.yamlFilename) return { list: [], note: "classic pipeline: resources are not read; pass --resource kind:name" };
  try {
    const refName = `refs/heads/${(branch ?? String(def.repository?.defaultBranch ?? "main")).replace(/^refs\/heads\//, "")}`;
    const r = await c.request<{ finalYaml?: string }>("POST", `pipelines/${def.id}/runs`, { body: { previewRun: true, resources: { repositories: { self: { refName } } } }, query: { "api-version": "7.1" } });
    if (!r.data.finalYaml) return { list: [], note: trace.dryRun ? "dry-run: the YAML is not expanded" : "the YAML expanded to nothing" };
    return { list: resourcesInYaml(parseYaml(r.data.finalYaml)), note: "" };
  } catch (e) {
    return { list: [], note: `the YAML could not be expanded (${(e as Error).message.split("\n")[0]}); pass --resource kind:name` };
  }
}

// ---- read ---------------------------------------------------------------------------------------------------------------

interface Report {
  pipeline: { id: number; name: string; project: string };
  identity: { name: string; scope: string; why: string; descriptor: string };
  git: { repository: string; branch?: string; protected: boolean; policies: string[]; permissions: Row[] }[];
  build: { permissions: Row[] };
  resources: { kind: string; name: string; authorized: boolean | null; via: string }[];
  notes: string[];
  /** missing permissions: who to ask and a message to copy */
  ask: Ask[];
}

async function policiesOn(c: AdoClient, repoId: string, branch: string): Promise<string[]> {
  const refName = `refs/heads/${branch.replace(/^refs\/heads\//, "")}`;
  const all = await c.list<{ isEnabled?: boolean; type?: { displayName?: string }; settings?: { scope?: { repositoryId?: string | null; refName?: string; matchKind?: string }[] } }>("policy/configurations", { repositoryId: repoId, refName });
  // the server filter also returns policies of other branches and repositories (seen live): match the scope here.
  // A policy without a branch in its scope (file size, path length) limits pushes but does not protect a branch.
  const hits = (s: { repositoryId?: string | null; refName?: string; matchKind?: string }) =>
    (!s.repositoryId || s.repositoryId === repoId) && !!s.refName && (String(s.matchKind).toLowerCase() === "prefix" ? refName.startsWith(s.refName) : s.refName === refName);
  return all.filter((p) => p.isEnabled !== false && (p.settings?.scope ?? []).some(hits)).map((p) => p.type?.displayName ?? "policy");
}

async function repoRef(c: AdoClient, name: string): Promise<{ id: string; name: string; defaultBranch?: string; project?: { id: string; name: string } }> {
  return c.get(`git/repositories/${encode(name)}`);
}

export async function permissionsShow(c0: AdoClient, ctx: Ctx, v: Flags, ref: string, root = ctx.cwd): Promise<void> {
  const { c, def } = await pipelineOf(c0, ref);
  const projectId = def.project?.id ?? "";
  const who = await identityOf(c, def);
  const groups = await groupNames(c, who.identity.memberOf ?? []);
  const branch = typeof v.branch === "string" && v.branch ? v.branch.replace(/^refs\/heads\//, "") : undefined;
  const notes: string[] = [];
  const { list, note } = await usedResources(c, def, branch);
  if (note) notes.push(note);
  for (const extra of typeof v.resource === "string" ? v.resource.split(",").map((s) => s.trim()).filter(Boolean) : []) list.push(parseResource(extra));
  // --need: the permissions the work needs; a missing one gets who to ask and a message
  const needKeys = typeof v.need === "string" ? v.need.split(",").map((s) => s.trim()).filter(Boolean) : [];
  for (const k of needKeys) {
    if (k.includes(":")) list.push(parseResource(k));
    else if (![...GIT_ACTIONS, ...BUILD_ACTIONS].some((a) => a.key === k)) throw new AihubError(`--need takes ${[...GIT_ACTIONS, ...BUILD_ACTIONS].map((a) => a.key).join(", ")} or kind:name (a resource)`);
  }
  // Git: the repository of the pipeline and the Git repositories it checks out
  const repos = [def.repository?.type === "TfsGit" ? def.repository.name : undefined, ...list.filter((r) => r.kind === "repository").map((r) => r.name)].filter((x): x is string => !!x);
  const git: Report["git"] = [];
  for (const name of [...new Set(repos.map((r) => r.toLowerCase()))]) {
    const repo = await repoRef(c, name).catch(() => undefined);
    if (!repo) {
      notes.push(`repository ${name}: not found or not readable`);
      continue;
    }
    const own = repo.name.toLowerCase() === String(def.repository?.name ?? "").toLowerCase();
    const b = own ? branch ?? String(repo.defaultBranch ?? "refs/heads/main").replace(/^refs\/heads\//, "") : String(repo.defaultBranch ?? "refs/heads/main").replace(/^refs\/heads\//, "");
    const policies = await policiesOn(c, repo.id, b).catch(() => [] as string[]);
    const isDefault = `refs/heads/${b}` === repo.defaultBranch;
    git.push({ repository: repo.name, branch: b, protected: policies.length > 0 || isDefault, policies, permissions: await evaluate(c, GIT_NS, gitLevels(repo.project?.id ?? projectId, repo.id, b), who.identity, groups, GIT_ACTIONS) });
  }
  const build = { permissions: await evaluate(c, BUILD_NS, buildLevels(projectId, def), who.identity, groups, BUILD_ACTIONS) };
  const resources: Report["resources"] = [];
  const needs: Need[] = [];
  for (const r of list) {
    try {
      const rid = await resourceId(c, r.kind, r.name);
      const a = await resourceAuthorization(c, r.kind, rid, def.id);
      resources.push({ kind: r.kind, name: r.name, authorized: a.authorized, via: a.via });
      if (!a.authorized && !needs.some((n) => n.place === `${r.kind} ${r.name}`)) needs.push({ action: "use", label: "authorization to use it (Pipeline permissions)", place: `${r.kind} ${r.name}`, resource: { kind: r.kind, rid, projectId } });
    } catch (e) {
      resources.push({ kind: r.kind, name: r.name, authorized: null, via: (e as Error).message.split("\n")[0] });
    }
  }
  for (const k of needKeys) {
    const g = git[0];
    const isGit = GIT_ACTIONS.some((a) => a.key === k);
    const row = isGit ? g?.permissions.find((p) => p.action === k) : build.permissions.find((p) => p.action === k);
    if (row && row.state !== "allowed") needs.push({ action: k, label: row.label, place: isGit ? `repository ${g.repository}, branch ${g.branch}` : `pipeline ${def.name}` });
  }
  const ask = await askFor(c, root, { pipeline: def.name, identity: who.name, needs, why: typeof v.why === "string" ? v.why : undefined });
  const report: Report = { pipeline: { id: def.id, name: def.name, project: def.project?.name ?? c.remote.project }, identity: { name: who.name, scope: who.scope, why: who.why, descriptor: who.identity.descriptor }, git, build, resources, notes, ask };
  emit(ctx, v, report, render(report) + copied(ctx, v, ask));
}

const stateWord = (s: State) => (s === "allowed" ? "allowed" : s === "denied" ? "DENIED" : "not set");

function render(r: Report): string {
  const out = [`pipeline '${r.pipeline.name}' (${r.pipeline.id}) in ${r.pipeline.project} runs as: ${r.identity.name}`, `  why: ${r.identity.why}`];
  const rows = (ps: Row[]) => table(ps.map((p) => [`  ${stateWord(p.state)}`, p.label, p.source]));
  for (const g of r.git) {
    out.push("", `Git: repository ${g.repository}, branch ${g.branch}${g.protected ? ` (protected${g.policies.length ? `: ${g.policies.join(", ")}` : ": the default branch"})` : " (no branch policies)"}`, rows(g.permissions));
  }
  out.push("", "Build: this pipeline", rows(r.build.permissions));
  out.push("", "Resources (may this pipeline use it)");
  if (!r.resources.length) out.push("  none found");
  for (const x of r.resources) out.push(`  ${x.authorized === null ? "unknown" : x.authorized ? "authorized" : "NOT authorized"}  ${x.kind}:${x.name}${x.via ? `  (${x.via})` : ""}`);
  for (const n of r.notes) out.push(`note: ${n}`);
  out.push(...renderAsks(r.ask));
  out.push("", "check what the work needs: --need contribute,stop-builds,environment:dev (a missing one gets who to ask and a message)");
  out.push("change one (after the user's go): aihub pipeline permissions set --pipeline <p> --scope git|build|resource --target <t> --allow|--deny|--reset <action> --dry-run");
  return out.join("\n");
}

/** --copy: the messages to the clipboard (never sent anywhere). */
function copied(ctx: Ctx, v: Flags, ask: Ask[]): string {
  if (!v.copy || !ask.length) return "";
  const copy = (ctx as { clipboard?: (t: string) => boolean }).clipboard ?? systemClipboard;
  return copy(ask.map((a) => a.message).join("\n\n")) ? "\n(the message is on the clipboard)" : "\n(no clipboard tool found; nothing copied)";
}

// ---- set (one permission, with the user's go) ---------------------------------------------------------------------------

function refuseAccPrd(...names: (string | undefined)[]): void {
  for (const n of names) {
    if (!n) continue;
    const env = inferEnv(n);
    if (env !== "dev") throw new AihubError(`'${n}' is ${env.toUpperCase()}: aihub never changes permissions in ACC or PRD; the developer does that`);
  }
}

export async function permissionsSet(c0: AdoClient, ctx: Ctx, v: Flags, ref: string, root = ctx.cwd): Promise<void> {
  const scope = String(v.scope ?? "");
  if (!["git", "build", "resource"].includes(scope)) throw new AihubError("--scope git|build|resource is required");
  const modes = (["allow", "deny", "reset"] as const).filter((m) => typeof v[m] === "string");
  if (modes.length !== 1) throw new AihubError("give one of --allow <action>, --deny <action> or --reset <action>");
  const mode = modes[0];
  const actionKey = String(v[mode]).toLowerCase();
  const { c, def } = await pipelineOf(c0, ref);
  const target = typeof v.target === "string" ? v.target : "";
  refuseAccPrd(def.project?.name ?? c.remote.project, def.name, target);
  const command = `aihub pipeline permissions set --pipeline ${def.id} --scope ${scope}${target ? ` --target ${target}` : ""} --${mode} ${actionKey}`;

  if (scope === "resource") {
    if (!target) throw new AihubError("--target <environment|variablegroup|endpoint|securefile|queue|repository>:<name>");
    const { kind, name } = parseResource(target);
    const rid = await resourceId(c, kind, name);
    const before = await resourceAuthorization(c, kind, rid, def.id);
    const want = mode === "allow";
    const plan = { pipeline: def.name, scope, target, before: before.authorized ? `authorized (${before.via})` : "not authorized", after: want ? "authorized (this pipeline)" : before.via === "all pipelines" ? "authorized (all pipelines; this pipeline's own entry removed)" : "not authorized" };
    const undo = `${command.replace(/--(allow|deny|reset) \S+$/, before.via === "this pipeline" ? "--allow use" : "--deny use")} --yes`;
    const need: Need = { action: "use", label: "authorization to use it (Pipeline permissions)", place: `${kind} ${name}`, resource: { kind, rid, projectId: def.project?.id ?? "" } };
    const ask = (e: unknown) => noRight(c, ctx, v, root, e, { pipeline: def.name, identity: `pipeline ${def.name}`, needs: [need] });
    return apply(ctx, v, plan, command, undo, () => setResourceAuthorization(c, kind, rid, def.id, want).catch(ask), async () => {
      const a = await resourceAuthorization(c, kind, rid, def.id);
      return a.authorized ? `authorized (${a.via})` : "not authorized";
    });
  }

  const actions = scope === "git" ? GIT_ACTIONS : BUILD_ACTIONS;
  const action = actions.find((a) => a.key === actionKey);
  if (!action) throw new AihubError(`--${mode} takes one of: ${actions.map((a) => a.key).join(", ")}`);
  const who = await identityOf(c, def);
  let ns = BUILD_NS;
  let levels = buildLevels(def.project?.id ?? "", def);
  let where = `pipeline ${def.name}`;
  if (scope === "git") {
    ns = GIT_NS;
    const [repoName, ...rest] = (target || String(def.repository?.name ?? "")).split("/");
    const branch = rest.join("/") || undefined;
    refuseAccPrd(repoName, branch);
    const repo = await repoRef(c, repoName);
    if (mode === "allow" && NEVER_ON_PROTECTED.includes(action.key)) {
      if (!branch) throw new AihubError(`${action.label} is never allowed to a pipeline on a whole repository: it would reach the protected branches; name one unprotected branch as --target ${repo.name}/<branch>`);
      const policies = await policiesOn(c, repo.id, branch).catch(() => [] as string[]);
      if (policies.length || `refs/heads/${branch}` === repo.defaultBranch) throw new AihubError(`${action.label} is never allowed on protected branch ${branch} (${policies.length ? policies.join(", ") : "the default branch"}): the branch policies are what keeps it safe; let the pipeline open a pull request instead`);
    }
    levels = gitLevels(repo.project?.id ?? def.project?.id ?? "", repo.id, branch);
    where = `repository ${repo.name}${branch ? `, branch ${branch}` : ""}`;
  }
  const token = levels[levels.length - 1].token;
  const current = (await acesOf(c, ns, token, [who.identity.descriptor]))[who.identity.descriptor] ?? {};
  const allow0 = current.allow ?? 0;
  const deny0 = current.deny ?? 0;
  const allow1 = mode === "allow" ? allow0 | action.bits : allow0 & ~action.bits;
  const deny1 = mode === "deny" ? deny0 | action.bits : deny0 & ~action.bits;
  const describe = (allow: number, deny: number, eff?: number) => (deny & action.bits ? "explicit deny" : allow & action.bits ? "explicit allow" : `not set here (effective: ${eff !== undefined && eff & action.bits ? "allowed" : "denied"})`);
  const plan = { pipeline: def.name, identity: who.name, scope, target: where, action: action.key, before: describe(allow0, deny0, current.extendedInfo?.effectiveAllow), after: describe(allow1, deny1, mode === "reset" ? current.extendedInfo?.inheritedAllow : undefined) };
  const undoMode = deny0 & action.bits ? "deny" : allow0 & action.bits ? "allow" : "reset";
  const undo = `${command.replace(/--(allow|deny|reset) \S+$/, `--${undoMode} ${action.key}`)} --yes`;
  const ask = (e: unknown) => noRight(c, ctx, v, root, e, { pipeline: def.name, identity: who.name, needs: [{ action: action.key, label: action.label, place: where }] });
  return apply(ctx, v, plan, command, undo, async () => {
    // a reset removes the bits (an ACE posted with allow 0 and deny 0 is ignored by the server: seen live)
    if (mode === "reset") await c.request("DELETE", `permissions/${ns}/${action.bits}`, { orgLevel: true, query: { descriptor: who.identity.descriptor, token, "api-version": "7.1" } }).catch(ask);
    else await c.request("POST", `accesscontrolentries/${ns}`, { orgLevel: true, body: { token, merge: false, accessControlEntries: [{ descriptor: who.identity.descriptor, allow: allow1, deny: deny1, extendedInfo: {} }] }, query: { "api-version": "7.1" } }).catch(ask);
  }, async () => {
    const now = (await acesOf(c, ns, token, [who.identity.descriptor]))[who.identity.descriptor] ?? {};
    return describe(now.allow ?? 0, now.deny ?? 0, now.extendedInfo?.effectiveAllow);
  });
}

/** The account may not change the permission itself: who may, and the message to send them; then stop. */
async function noRight(c: AdoClient, ctx: Ctx, v: Flags, root: string, e: unknown, o: { pipeline: string; identity: string; needs: Need[] }): Promise<never> {
  if (!isNoAdminRight(e)) throw e;
  const ask = await askFor(c, root, { ...o, self: true, why: typeof v.why === "string" ? v.why : undefined });
  emit(ctx, v, { written: false, reason: (e as Error).message, ask }, [`you may not change this permission yourself: ${(e as Error).message.split("\n")[0]}`, ...renderAsks(ask)].join("\n") + copied(ctx, v, ask));
  throw new AihubError("nothing written: ask someone above to grant it (aihub does not send the message)");
}

/** Show before/after; write only with --yes (a --dry-run only prints the call); read back after the write. */
async function apply(ctx: Ctx, v: Flags, plan: Record<string, string>, command: string, undo: string, write: () => Promise<void>, readBack: () => Promise<string>): Promise<void> {
  const head = [`${plan.target ? `${plan.scope}: ${plan.target}` : plan.scope}${plan.action ? `, ${plan.action}` : ""}${plan.identity ? ` for ${plan.identity}` : ""}`, `  before: ${plan.before}`, `  after:  ${plan.after}`];
  if (!v.yes && !trace.dryRun) {
    emit(ctx, v, { ...plan, written: false, command: `${command} --yes` }, [...head, "nothing written: this changes a permission; after the user's go run:", `  ${command} --yes`].join("\n"));
    return;
  }
  await write();
  if (trace.dryRun) return emit(ctx, v, { ...plan, written: false, dryRun: true }, [...head, "dry-run: nothing written"].join("\n"));
  // the security cache of Azure DevOps lags a few seconds behind a write (seen live): read again until it shows the change
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let now = await readBack();
  for (let i = 0; i < 8 && now !== plan.after; i++) {
    await sleep(1500);
    now = await readBack();
  }
  const lag = now === plan.after ? "" : " (not yet what was written: Azure DevOps can lag; read again with aihub pipeline permissions)";
  emit(ctx, v, { ...plan, written: true, now, undo }, [...head, `written; read back: ${now}${lag}`, `undo: ${undo}`].join("\n"));
}
