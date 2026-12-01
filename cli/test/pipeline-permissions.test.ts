import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { branchToken, resourcesInYaml } from "../src/lib/pipelinePermissions.js";
import { ctxFor, fakeFetch, makeRepo, sh, write, type Call, type Route } from "./helpers.js";

const NL = String.fromCharCode(10);
const GIT = "2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87";
const BUILD = "33344d9c-fc72-4d6f-aba5-fa317101a7e9";
const ME = "Microsoft.TeamFoundation.ServiceIdentity;h1:Build:P1";
const GROUP = "Microsoft.TeamFoundation.Identity;S-1-9-group";
const ADMINS = "Microsoft.TeamFoundation.Identity;S-1-9-admins";
const ALEX = "Microsoft.IdentityModel.Claims.ClaimsIdentity;t\\alex@example.test";
const MAIN = `repoV2/P1/R1/refs/heads/${branchToken("main")}`;
const INTEG = `repoV2/P1/R1/refs/heads/${branchToken("integration")}`;

const def = { id: 5, name: "ci", path: "\\", project: { id: "P1", name: "test-project" }, repository: { id: "R1", name: "test-repo", type: "TfsGit", defaultBranch: "refs/heads/main" }, jobAuthorizationScope: "projectCollection", process: { yamlFilename: "azure-pipelines.yml" } };
const finalYaml = [
  "variables:",
  "- group: vg-dev",
  "pool:",
  "  name: pool-dev",
  "stages:",
  "- stage: deploy",
  "  jobs:",
  "  - deployment: d",
  "    environment: dev",
  "    strategy:",
  "      runOnce:",
  "        deploy:",
  "          steps:",
  "          - task: AzureCLI@2",
  "            inputs:",
  "              azureSubscription: sc-dev",
].join(NL);

/** A faked Azure DevOps: the build identity has contribute + create branch on the project, create tag through a group, queue builds on the pipeline. */
function world(aces: Record<string, Record<string, { allow?: number; deny?: number; extendedInfo?: object }>>) {
  const token = (c: Call) => new URL(c.url).searchParams.get("token") ?? "";
  const routes: Route[] = [
    { match: /_apis\/build\/definitions\/5\?/, respond: () => ({ body: def }) },
    { match: /_apis\/build\/builds\/77\?/, respond: () => ({ body: { id: 77, definition: { id: 5 } } }) },
    { match: /_apis\/build\/generalsettings\?/, respond: () => ({ body: { enforceJobAuthScope: true } }) },
    { match: /vssps\.dev\.azure\.com\/ferron-org\/_apis\/identities\?.*searchFilter=General/, respond: (c) => ({ body: { value: /Project Administrators/.test(new URL(c.url).searchParams.get("filterValue") ?? "") ? [{ descriptor: ADMINS, providerDisplayName: "[test-project]\\Project Administrators", isContainer: true, members: [ALEX] }] : [{ descriptor: ME, memberOf: [GROUP] }] } }) },
    { match: /vssps\.dev\.azure\.com\/ferron-org\/_apis\/identities\?descriptors=/, respond: (c) => ({ body: { value: [
      { descriptor: GROUP, providerDisplayName: "[test-project]\\Builders" },
      { descriptor: ALEX, providerDisplayName: "Alex Admin", properties: { Mail: { $value: "alex@example.test" } } },
    ].filter((i) => (new URL(c.url).searchParams.get("descriptors") ?? "").split(",").includes(i.descriptor)) } }) },
    { match: /securityroles\/scopes\/distributedtask\.serviceendpointrole\/roleassignments\/resources\/P1_E1/, respond: () => ({ body: { value: [{ identity: { displayName: "Robin Resource", uniqueName: "robin@example.test" }, role: { name: "Administrator" } }, { identity: { displayName: "Uma User" }, role: { name: "User" } }] } }) },
    { match: /_apis\/git\/repositories\/test-repo\/pullrequests\?/, respond: () => ({ body: { value: [{ pullRequestId: 45 }] } }) },
    { method: "POST", match: /_apis\/pipelines\/5\/runs\?/, respond: () => ({ body: { finalYaml } }) },
    { match: /_apis\/git\/repositories\/test-repo\?/, respond: () => ({ body: { id: "R1", name: "test-repo", defaultBranch: "refs/heads/main", project: { id: "P1" } } }) },
    { match: /_apis\/policy\/configurations\?/, respond: () => ({ body: { value: [
      { isEnabled: true, type: { displayName: "Minimum number of reviewers" }, settings: { scope: [{ repositoryId: "R1", refName: "refs/heads/main", matchKind: "Exact" }] } },
      // what the server also returns for any branch: another branch, another repository, a repository-wide push policy
      { isEnabled: true, type: { displayName: "Build" }, settings: { scope: [{ repositoryId: "R1", refName: "refs/heads/demo", matchKind: "Exact" }] } },
      { isEnabled: true, type: { displayName: "Build" }, settings: { scope: [{ repositoryId: "R9", refName: "refs/heads/integration", matchKind: "Exact" }] } },
      { isEnabled: true, type: { displayName: "File size restriction" }, settings: { scope: [{ repositoryId: "R1" }] } },
    ] } }) },
    { match: /_apis\/accesscontrollists\//, respond: (c) => ({ body: { value: [{ token: token(c), acesDictionary: aces[token(c)] ?? {} }] } }) },
    { match: /pipelines\/environments\?/, respond: () => ({ body: { value: [{ id: 3, name: "dev" }] } }) },
    { match: /distributedtask\/variablegroups\?/, respond: () => ({ body: { value: [{ id: 7, name: "vg-dev" }] } }) },
    { match: /serviceendpoint\/endpoints\?/, respond: () => ({ body: { value: [{ id: "E1", name: "sc-dev" }] } }) },
    { match: /distributedtask\/queues\?/, respond: () => ({ body: { value: [{ id: 9, name: "pool-dev" }] } }) },
    { match: /pipelinePermissions\/environment\/3\?/, respond: () => ({ body: { allPipelines: { authorized: true } } }) },
    { match: /pipelinePermissions\/variablegroup\/7\?/, respond: () => ({ body: { pipelines: [{ id: 5, authorized: true }] } }) },
    { match: /pipelinePermissions\/endpoint\/E1\?/, respond: () => ({ body: { pipelines: [] } }) },
    { match: /pipelinePermissions\/queue\/9\?/, respond: () => ({ body: { pipelines: [{ id: 5, authorized: true }] } }) },
  ];
  return routes;
}

const base = () => ({
  "repoV2/P1": { [ME]: { allow: 4 | 16, extendedInfo: { effectiveAllow: 4 | 16 } }, [GROUP]: { allow: 32 } },
  [INTEG]: { [ME]: { allow: 0, deny: 0, extendedInfo: { inheritedAllow: 4 | 16 | 32, effectiveAllow: 4 | 16 | 32 } } },
  [MAIN]: { [ME]: { allow: 0, deny: 8, extendedInfo: { effectiveAllow: 4 | 16 | 32, effectiveDeny: 8 } } },
  "P1/5": { [ME]: { allow: 128, extendedInfo: { effectiveAllow: 128 | 64 } } },
});

describe("aihub pipeline permissions (read)", () => {
  it("names the build identity and shows Git, Build and resources with state and source", async () => {
    const { dir } = makeRepo();
    const { ctx, lines } = ctxFor(dir, fakeFetch(world(base())).fn);
    expect(await main(["pipeline", "permissions", "--pipeline", "5", "--branch", "integration"], ctx)).toBe(0);
    const out = lines.join(NL);
    expect(out).toContain("runs as: test-project Build Service (ferron-org)");
    expect(out).toContain("the project limits the job authorization scope");
    expect(out).toContain("Git: repository test-repo, branch integration (no branch policies)");
    expect(out).toMatch(/allowed\s+contribute \(push\)\s+explicit allow on all repositories of the project \(inherited\)/);
    expect(out).toMatch(/allowed\s+create tag\s+group \[test-project\]\\Builders allow on all repositories of the project/);
    expect(out).toMatch(/not set\s+force push\s+no allow anywhere/);
    expect(out).toMatch(/allowed\s+queue builds\s+explicit allow here/);
    expect(out).toMatch(/not set\s+stop builds \(cancel a run\)/);
    expect(out).toMatch(/allowed\s+update build information/);
    expect(out).toContain("authorized  environment:dev  (all pipelines)");
    expect(out).toContain("authorized  variablegroup:vg-dev  (this pipeline)");
    expect(out).toContain("NOT authorized  endpoint:sc-dev");
    expect(out).toContain("authorized  queue:pool-dev  (this pipeline)");
  });

  it("accepts a run link, shows the protected default branch, and --json", async () => {
    const { dir } = makeRepo();
    const { ctx, lines } = ctxFor(dir, fakeFetch(world(base())).fn);
    expect(await main(["pipeline", "permissions", "--pipeline", "https://dev.azure.com/ferron-org/test-project/_build/results?buildId=77", "--json"], ctx)).toBe(0);
    const j = JSON.parse(lines.join(""));
    expect(j.pipeline).toEqual({ id: 5, name: "ci", project: "test-project" });
    expect(j.identity.scope).toBe("project");
    expect(j.git[0]).toMatchObject({ repository: "test-repo", branch: "main", protected: true, policies: ["Minimum number of reviewers"] });
    expect(j.git[0].permissions.find((p: any) => p.action === "force-push")).toMatchObject({ state: "denied", source: "explicit deny here" });
  });
});

describe("aihub pipeline permissions set (with the user's go)", () => {
  it("without --yes shows before/after and writes nothing; with --yes writes one ACE and reads it back", async () => {
    const { dir } = makeRepo();
    const aces = base();
    const posts: any[] = [];
    const routes = [
      { method: "POST", match: /_apis\/accesscontrolentries\//, respond: (c: Call) => { posts.push({ url: c.url, body: c.body }); const e = c.body.accessControlEntries[0]; aces[c.body.token] = { [ME]: { allow: e.allow, deny: e.deny, extendedInfo: { effectiveAllow: e.allow | 4 | 16 | 32 } } }; return { body: { value: [] } }; } },
      ...world(aces),
    ];
    const args = ["pipeline", "permissions", "set", "--pipeline", "ci-5", "--scope", "build", "--allow", "stop-builds"];
    const a = ctxFor(dir, fakeFetch(routes).fn);
    // a name: resolved through the definitions list
    routes.push({ match: /_apis\/build\/definitions\?/, respond: () => ({ body: { value: [{ id: 5, name: "ci-5" }] } }) });
    expect(await main(args, a.ctx)).toBe(0);
    expect(a.lines.join(NL)).toContain("before: not set here (effective: denied)");
    expect(a.lines.join(NL)).toContain("after:  explicit allow");
    expect(a.lines.join(NL)).toContain("nothing written");
    expect(a.lines.join(NL)).toContain("aihub pipeline permissions set --pipeline 5 --scope build --allow stop-builds --yes");
    expect(posts).toHaveLength(0);

    const d = ctxFor(dir, fakeFetch(routes).fn);
    expect(await main([...args, "--dry-run"], d.ctx)).toBe(0);
    expect(posts).toHaveLength(0);

    const y = ctxFor(dir, fakeFetch(routes).fn);
    expect(await main([...args, "--yes"], y.ctx)).toBe(0);
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toContain(`accesscontrolentries/${BUILD}`);
    expect(posts[0].body).toEqual({ token: "P1/5", merge: false, accessControlEntries: [{ descriptor: ME, allow: 128 | 512, deny: 0, extendedInfo: {} }] });
    expect(y.lines.join(NL)).toContain("written; read back: explicit allow");
    expect(y.lines.join(NL)).toContain("undo: aihub pipeline permissions set --pipeline 5 --scope build --reset stop-builds --yes");

    // the undo: a reset deletes the bits, it does not post an empty entry
    const deletes: string[] = [];
    routes.unshift({ method: "DELETE", match: /_apis\/permissions\//, respond: (c: Call) => { deletes.push(c.url); aces["P1/5"] = { [ME]: { allow: 128, extendedInfo: { effectiveAllow: 128 } } }; return { body: { value: [] } }; } });
    const u = ctxFor(dir, fakeFetch(routes).fn);
    expect(await main(["pipeline", "permissions", "set", "--pipeline", "5", "--scope", "build", "--reset", "stop-builds", "--yes"], u.ctx)).toBe(0);
    expect(posts).toHaveLength(1);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toContain(`permissions/${BUILD}/512?`);
    expect(new URL(deletes[0]).searchParams.get("token")).toBe("P1/5");
    expect(u.lines.join(NL)).toContain("read back: not set here (effective: denied)");
  });

  it("sets create-tag on one branch, and refuses force push or bypass on a protected branch or a whole repository", async () => {
    const { dir } = makeRepo();
    const aces = base();
    const posts: any[] = [];
    const routes: Route[] = [{ method: "POST", match: /_apis\/accesscontrolentries\//, respond: (c) => (posts.push(c.body), { body: {} }) }, ...world(aces)];
    const ok = ctxFor(dir, fakeFetch(routes).fn);
    expect(await main(["pipeline", "permissions", "set", "--pipeline", "5", "--scope", "git", "--target", "test-repo/integration", "--allow", "force-push", "--yes"], ok.ctx)).toBe(0);
    expect(posts[0]).toMatchObject({ token: INTEG, accessControlEntries: [{ allow: 8, deny: 0 }] });
    expect(posts[0].token.startsWith(`repoV2/P1/R1/refs/heads/`)).toBe(true);
    for (const target of ["test-repo/main", "test-repo"]) {
      for (const act of ["force-push", "bypass-policies"]) {
        const g = ctxFor(dir, fakeFetch(routes).fn);
        expect(await main(["pipeline", "permissions", "set", "--pipeline", "5", "--scope", "git", "--target", target, "--allow", act, "--yes"], g.ctx)).toBe(1);
        expect(g.errs.join(NL)).toMatch(/never allowed/);
      }
    }
    // denying it on the protected branch is fine
    const deny = ctxFor(dir, fakeFetch(routes).fn);
    expect(await main(["pipeline", "permissions", "set", "--pipeline", "5", "--scope", "git", "--target", "test-repo/main", "--deny", "bypass-policies", "--yes"], deny.ctx)).toBe(0);
    expect(posts).toHaveLength(2);
  });

  it("never changes anything in ACC or PRD, even with --allow-env", async () => {
    const { dir } = makeRepo();
    const posts: any[] = [];
    const routes: Route[] = [{ method: "POST", match: /accesscontrolentries|pipelinePermissions/, respond: (c) => (posts.push(c.body), { body: {} }) }, ...world(base())];
    const g = ctxFor(dir, fakeFetch(routes).fn);
    expect(await main(["pipeline", "permissions", "set", "--pipeline", "5", "--scope", "git", "--target", "test-repo/release-prd", "--allow", "create-tag", "--allow-env", "prd", "--yes"], g.ctx)).toBe(1);
    expect(g.errs.join(NL)).toContain("is PRD: aihub never changes permissions in ACC or PRD");
    const r = ctxFor(dir, fakeFetch(routes).fn);
    expect(await main(["pipeline", "permissions", "set", "--pipeline", "5", "--scope", "resource", "--target", "environment:acc", "--allow", "use", "--yes"], r.ctx)).toBe(1);
    expect(posts).toHaveLength(0);
  });

  it("authorizes a resource through the pipeline permissions API and reads it back", async () => {
    const { dir } = makeRepo();
    const patched: any[] = [];
    const routes: Route[] = [{ method: "PATCH", match: /pipelinePermissions\/endpoint\/E1\?/, respond: (c) => (patched.push(c.body), { body: {} }) }, ...world(base())];
    const g = ctxFor(dir, fakeFetch(routes).fn);
    expect(await main(["pipeline", "permissions", "set", "--pipeline", "5", "--scope", "resource", "--target", "endpoint:sc-dev", "--allow", "use", "--yes"], g.ctx)).toBe(0);
    expect(patched).toEqual([{ pipelines: [{ id: 5, authorized: true }] }]);
    expect(g.lines.join(NL)).toContain("before: not authorized");
  });
});

describe("a missing permission: who to ask and a message to copy", () => {
  it("--need: names what is missing where, team.yaml contacts first, then resource and project administrators, and a Dutch message with story and PR", async () => {
    const { dir } = makeRepo();
    sh(dir, ["checkout", "-q", "-b", "feature/4711-tags"]);
    write(dir, ".agents/skills/_shared/references/team.yaml", ["language: nl", "azureDevOps:", "  permissionsContacts:", "    - name: Sam Beheer", "      email: sam@example.test"].join(NL));
    let copied = "";
    const { ctx, lines } = ctxFor(dir, fakeFetch(world(base())).fn);
    (ctx as any).clipboard = (t: string) => ((copied = t), true);
    expect(await main(["pipeline", "permissions", "--pipeline", "5", "--branch", "integration", "--need", "contribute,stop-builds", "--copy"], ctx)).toBe(0);
    const out = lines.join(NL);
    expect(out).toContain("MISSING: stop builds (cancel a run) on pipeline ci");
    expect(out).not.toContain("MISSING: contribute"); // allowed: nothing to ask
    expect(out).toContain("ask: Sam Beheer <sam@example.test> (team.yaml); Alex Admin <alex@example.test> (Project Administrators)");
    expect(out).toContain("Hoi Sam, voor story 4711 (PR !45) heeft de pipeline ci het recht 'builds stoppen (een run annuleren)' nodig op pipeline ci. Kun je dat toekennen aan test-project Build Service (ferron-org)? Waarom: de pipeline annuleert een run die niet meer nodig is. Alvast bedankt.");
    // a resource the YAML uses and that is not authorized: its administrator is asked too
    expect(out).toContain("MISSING: authorization to use it (Pipeline permissions) on endpoint sc-dev");
    expect(out).toContain("Robin Resource <robin@example.test> (administrator of the endpoint)");
    expect(out).not.toContain("Uma User");
    expect(out).toContain("(the message is on the clipboard)");
    expect(copied).toContain("Hoi Sam, voor story 4711 (PR !45)");
  });

  it("a set the account may not do (403): who may, and a message saying so; nothing written, exit 1", async () => {
    const { dir } = makeRepo();
    const routes: Route[] = [{ method: "POST", match: /_apis\/accesscontrolentries\//, respond: () => ({ status: 403, body: { message: "Access Denied: needs the following permission(s) on the resource: Manage permissions" } }) }, ...world(base())];
    const g = ctxFor(dir, fakeFetch(routes).fn);
    expect(await main(["pipeline", "permissions", "set", "--pipeline", "5", "--scope", "build", "--allow", "stop-builds", "--yes"], g.ctx)).toBe(1);
    const out = g.lines.join(NL);
    expect(out).toContain("you may not change this permission yourself");
    expect(out).toContain("ask: Alex Admin <alex@example.test> (Project Administrators)");
    expect(out).toContain("Hi Alex, for ");
    expect(out).toContain("I want to give pipeline ci the permission 'stop builds (cancel a run)' on pipeline ci, but I may not change that myself. Could you grant it to test-project Build Service (ferron-org)?");
    expect(g.errs.join(NL)).toContain("aihub does not send the message");
  });
});

describe("helpers", () => {
  it("encodes branch tokens as UTF-16LE hex per path part", () => {
    expect(branchToken("main")).toBe("6d00610069006e00");
    expect(branchToken("refs/heads/a/b")).toBe("6100/6200");
  });
  it("finds the resources in an expanded YAML and skips runtime expressions", () => {
    const y = { resources: { repositories: [{ repository: "tools", type: "git", name: "test-project/tools" }] }, variables: [{ group: "vg-dev" }, { group: "$(stage)" }], jobs: [{ pool: "pool-dev", steps: [{ task: "x", inputs: { connectedServiceNameARM: "sc-a" } }] }] };
    expect(resourcesInYaml(y)).toEqual([
      { kind: "repository", name: "tools" },
      { kind: "variablegroup", name: "vg-dev" },
      { kind: "queue", name: "pool-dev" },
      { kind: "endpoint", name: "sc-a" },
    ]);
  });
});
