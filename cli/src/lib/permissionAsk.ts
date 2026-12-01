import type { AdoClient } from "./ado.js";
import { currentBranch } from "./git.js";
import { storyPatternOf } from "./repoSet.js";
import { storyIdFromBranch } from "./storyWorktrees.js";
import { loadTeam, type TeamConfig } from "./team.js";
import type { ResourceKind } from "./pipelineInsight.js";

// A missing permission: what is missing where, who can give it (team.yaml first, then who Azure DevOps names), and a
// message in the team's language that the user copies. aihub never sends it.

export interface Need {
  action: string;
  /** what is missing, e.g. "contribute (push)" */
  label: string;
  /** where, e.g. "repository r, branch b" */
  place: string;
  resource?: { kind: ResourceKind; rid: string; projectId: string };
}
export interface Contact {
  name: string;
  email?: string;
  source: string;
}
export interface Ask {
  missing: string;
  place: string;
  contacts: Contact[];
  message: string;
}

const NL: Record<string, string> = {
  contribute: "bijdragen (pushen)",
  "create-branch": "branch aanmaken",
  "create-tag": "tag aanmaken",
  "force-push": "force push",
  "bypass-policies": "policies omzeilen",
  "queue-builds": "builds starten",
  "stop-builds": "builds stoppen (een run annuleren)",
  "update-build-info": "buildinformatie bijwerken (tags, eigenschappen)",
  use: "toestemming om het te gebruiken (Pipeline permissions)",
};
const WHY: Record<string, [string, string]> = {
  contribute: ["the pipeline pushes its result to {place}", "de pipeline pusht zijn resultaat naar {place}"],
  "create-branch": ["the pipeline creates a branch", "de pipeline maakt een branch aan"],
  "create-tag": ["the pipeline tags the version it built", "de pipeline zet een tag op de versie die hij bouwde"],
  "queue-builds": ["the pipeline starts the next run", "de pipeline start de volgende run"],
  "stop-builds": ["the pipeline cancels a run that is no longer needed", "de pipeline annuleert een run die niet meer nodig is"],
  "update-build-info": ["the pipeline sets build tags on its run", "de pipeline zet build-tags op zijn run"],
  use: ["the pipeline uses it during the run and stops with 'not authorized' without it", "de pipeline gebruikt het tijdens de run en stopt zonder met 'not authorized'"],
};

/** Role scopes of pipeline resources (Security of a resource in the portal); the Administrator role grants pipeline permissions. */
const ROLE_SCOPE: Partial<Record<ResourceKind, (projectId: string, rid: string) => [string, string]>> = {
  environment: (p, r) => ["distributedtask.environmentreferencerole", `${p}_${r}`],
  endpoint: (p, r) => ["distributedtask.serviceendpointrole", `${p}_${r}`],
  variablegroup: (p, r) => ["distributedtask.variablegroup", `${p}$${r}`],
  securefile: (p, r) => ["distributedtask.securefile", `${p}$${r}`],
  queue: (p, r) => ["distributedtask.agentqueuerole", `${p}_${r}`],
};

interface Identity {
  descriptor: string;
  providerDisplayName?: string;
  customDisplayName?: string;
  isContainer?: boolean;
  members?: string[];
  properties?: Record<string, { $value?: string }>;
}

const ids = (c: AdoClient, query: Record<string, string>) =>
  c.forService("vssps").request<{ value?: Identity[] }>("GET", "identities", { orgLevel: true, query: { ...query, "api-version": "7.1" } }).then((r) => r.data.value ?? []);

const isGroup = (i: Identity) => i.isContainer === true || /^\[[^\]]+\]\\/.test(i.providerDisplayName ?? "");
const contactOf = (i: Identity, source: string): Contact => {
  const email = i.properties?.Mail?.$value || (/@/.test(i.properties?.Account?.$value ?? "") ? i.properties?.Account?.$value : undefined);
  return { name: i.customDisplayName || i.providerDisplayName || i.descriptor, ...(email && !isGroup(i) ? { email } : {}), source };
};

/** The direct members of a group by its name ("[project]\Project Administrators"); nested groups are listed by name. */
async function groupMembers(c: AdoClient, group: string): Promise<Contact[]> {
  const g = (await ids(c, { searchFilter: "General", filterValue: group, queryMembership: "Direct" })).find((i) => (i.providerDisplayName ?? "").toLowerCase() === group.toLowerCase());
  if (!g?.members?.length) return [];
  const short = group.replace(/^\[[^\]]+\]\\/, "");
  return (await ids(c, { descriptors: g.members.slice(0, 20).join(",") })).map((i) => contactOf(i, short));
}

async function resourceAdmins(c: AdoClient, r: NonNullable<Need["resource"]>): Promise<Contact[]> {
  const scope = ROLE_SCOPE[r.kind]?.(r.projectId, r.rid);
  if (!scope) return [];
  const res = await c.request<{ value?: { identity?: { displayName?: string; uniqueName?: string }; role?: { name?: string } }[] }>("GET", `securityroles/scopes/${scope[0]}/roleassignments/resources/${encodeURIComponent(scope[1])}`, { orgLevel: true, query: { "api-version": "7.1-preview.1" } });
  return (res.data.value ?? [])
    .filter((a) => a.role?.name === "Administrator" && a.identity?.displayName)
    .map((a) => ({ name: a.identity!.displayName!, ...(a.identity?.uniqueName && /@/.test(a.identity.uniqueName) ? { email: a.identity.uniqueName } : {}), source: `administrator of the ${r.kind}` }));
}

/** team.yaml `azureDevOps.permissionsContacts`: the people the team asks first. */
function teamContacts(team: TeamConfig | undefined): Contact[] {
  const list = ((team as { azureDevOps?: { permissionsContacts?: { name?: string; email?: string }[] } } | undefined)?.azureDevOps?.permissionsContacts ?? []);
  return list.filter((x) => x?.name || x?.email).map((x) => ({ name: String(x.name ?? x.email), ...(x.email ? { email: String(x.email) } : {}), source: "team.yaml" }));
}

function teamOf(root: string): TeamConfig | undefined {
  try {
    return loadTeam(root);
  } catch {
    return undefined;
  }
}

/** "story 123 (PR !45)", "PR !45", "branch x", or nothing: what the user works on, from the branch of this folder. */
async function workOf(c: AdoClient, root: string, team: TeamConfig | undefined): Promise<{ story?: number; pr?: number; branch?: string }> {
  let branch: string | undefined;
  try {
    branch = currentBranch(root);
  } catch {
    return {};
  }
  if (!branch || branch === "HEAD") return {};
  const story = storyIdFromBranch(branch, team ? storyPatternOf(team) : undefined);
  let pr: number | undefined;
  if (c.remote.repo) {
    const r = await c.get<{ value?: { pullRequestId: number }[] }>(`${c.repoPath()}/pullrequests`, { "searchCriteria.sourceRefName": `refs/heads/${branch}`, "searchCriteria.status": "active", $top: 1 }).catch(() => ({ value: [] }));
    pr = r.value?.[0]?.pullRequestId;
  }
  return { story, pr, branch };
}

export interface AskInput {
  pipeline: string;
  identity: string;
  needs: Need[];
  /** the user tried to set it and may not: the message says so */
  self?: boolean;
  why?: string;
}

export async function askFor(c: AdoClient, root: string, o: AskInput): Promise<Ask[]> {
  if (!o.needs.length) return [];
  const team = teamOf(root);
  const nl = /^nl/i.test(String(team?.language ?? ""));
  const work = await workOf(c, root, team);
  const workText = nl
    ? work.story ? `story ${work.story}${work.pr ? ` (PR !${work.pr})` : ""}` : work.pr ? `PR !${work.pr}` : work.branch ? `branch ${work.branch}` : "mijn wijziging"
    : work.story ? `story ${work.story}${work.pr ? ` (PR !${work.pr})` : ""}` : work.pr ? `PR !${work.pr}` : work.branch ? `branch ${work.branch}` : "my change";
  const admins = await groupMembers(c, `[${c.remote.project}]\\Project Administrators`).catch(() => [] as Contact[]);
  const out: Ask[] = [];
  for (const n of o.needs) {
    const fromResource = n.resource ? await resourceAdmins(c, n.resource).catch(() => [] as Contact[]) : [];
    const seen = new Set<string>();
    const contacts = [...teamContacts(team), ...fromResource, ...admins].filter((x) => {
      const k = (x.email ?? x.name).toLowerCase();
      return seen.has(k) ? false : (seen.add(k), true);
    }).slice(0, 5);
    const first = contacts.find((x) => x.email)?.name ?? contacts[0]?.name;
    const hi = first ? first.split(" ")[0].replace(/^\[[^\]]+\]\\/, "") : nl ? "beheerder" : "there";
    const label = nl ? NL[n.action] ?? n.label : n.label;
    const why = (o.why ?? (WHY[n.action]?.[nl ? 1 : 0] ?? (nl ? "de pipeline heeft het nodig voor deze wijziging" : "the pipeline needs it for this change"))).replace("{place}", n.place).replace(/\.$/, "");
    const message = nl
      ? o.self
        ? `Hoi ${hi}, voor ${workText} wil ik de pipeline ${o.pipeline} het recht '${label}' geven op ${n.place}, maar ik heb daar zelf geen beheerrechten voor. Kun je het toekennen aan ${o.identity}? Waarom: ${why}. Alvast bedankt.`
        : `Hoi ${hi}, voor ${workText} heeft de pipeline ${o.pipeline} het recht '${label}' nodig op ${n.place}. Kun je dat toekennen aan ${o.identity}? Waarom: ${why}. Alvast bedankt.`
      : o.self
        ? `Hi ${hi}, for ${workText} I want to give pipeline ${o.pipeline} the permission '${label}' on ${n.place}, but I may not change that myself. Could you grant it to ${o.identity}? Why: ${why}. Thanks in advance.`
        : `Hi ${hi}, for ${workText} pipeline ${o.pipeline} needs the permission '${label}' on ${n.place}. Could you grant it to ${o.identity}? Why: ${why}. Thanks in advance.`;
    out.push({ missing: n.label, place: n.place, contacts, message });
  }
  return out;
}

export function renderAsks(asks: Ask[]): string[] {
  const out: string[] = [];
  for (const a of asks) {
    out.push("", `MISSING: ${a.missing} on ${a.place}`);
    out.push(`  ask: ${a.contacts.length ? a.contacts.map((x) => `${x.name}${x.email ? ` <${x.email}>` : ""} (${x.source})`).join("; ") : "nobody found who may grant it; ask your Azure DevOps administrator"}`);
    out.push("  message to copy (aihub never sends it):", `    ${a.message}`);
  }
  return out;
}

/** A write the account itself may not do (403 / Access Denied), not a sign-in problem. */
export const isNoAdminRight = (e: unknown): boolean => /\(403\)|access denied|needs the following permission|not have permission/i.test((e as Error)?.message ?? "");
