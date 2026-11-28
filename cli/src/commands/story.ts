import { num, parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { repoRoot } from "../lib/git.js";
import { findStoryTemplate, storyCreate, storyRefine, storyShow } from "../lib/story.js";
import { clientForDir } from "../lib/repos.js";
import { loadTeam, readUtf8 } from "../lib/team.js";

/** A clone of an Azure DevOps repository here (one git call); otherwise the commands work without one. */
function hasRepo(ctx: Ctx): boolean {
  try {
    clientForDir(ctx, repoRoot(ctx.cwd));
    return true;
  } catch {
    return false;
  }
}

/** Accepts `--id 123` and the positional form `story show 123` used by the skills. */
function idOf(v: { id?: string }, pos: string[]): number {
  const id = num(v.id ?? pos[0], "--id");
  if (!id) throw new AihubError("pass the story id: --id <number>");
  return id;
}

export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  const p = parse(
    rest,
    { id: { type: "string" }, title: { type: "string" }, "body-file": { type: "string" }, parent: { type: "string" }, type: { type: "string" }, json: { type: "boolean" }, "refresh-template": { type: "boolean" }, org: { type: "string" }, project: { type: "string" } },
    true,
  );
  const v = p.values;
  const where = { org: v.org, project: v.project };
  // only Azure DevOps is needed: outside a clone (or with --project) the work item's own project answers, no git
  const noRepo = await import("../lib/storyNoRepo.js");
  const inRepo = !v.project && hasRepo(ctx);
  // the team story template as written in the repo: the headings (and hints) a story body must use
  if (sub === "template" && !inRepo) return void ctx.out(await noRepo.storyTemplateNoRepo(ctx, { ...where, json: v.json }));
  if (sub === "show" && !inRepo) return void ctx.out(await noRepo.storyShowNoRepo(ctx, { ...where, id: idOf(v, p.positionals), json: v.json }));
  if (sub === "refine" && !inRepo) return void ctx.out(await noRepo.storyRefineNoRepo(ctx, { ...where, id: idOf(v, p.positionals), body: v["body-file"] ? readUtf8(v["body-file"]) : undefined, json: v.json }));
  if (sub === "create" && !inRepo) {
    if (!v.title) throw new AihubError("aihub story create needs --title");
    if (!v["body-file"]) throw new AihubError("aihub story create needs --body-file <file.md>");
    return void ctx.out(await noRepo.storyCreateNoRepo(ctx, { ...where, title: v.title, body: readUtf8(v["body-file"]), parent: num(v.parent, "--parent"), type: v.type, json: v.json }));
  }
  if (sub === "template") {
    const root = repoRoot(ctx.cwd);
    let client;
    try {
      client = clientForDir(ctx, root);
    } catch {
      client = undefined; // no Azure DevOps remote: the repository files and the built-in template still answer
    }
    const t = await findStoryTemplate(root, client, loadTeam(root), v["refresh-template"]);
    return void ctx.out(v.json ? JSON.stringify({ template: t.source, kind: t.kind, text: t.text }) : `template: ${t.source}\n\n${t.text.trimEnd()}`);
  }
  if (sub === "show") return void ctx.out(await storyShow(ctx, { id: idOf(v, p.positionals), json: v.json, refreshTemplate: v["refresh-template"] }));
  if (sub === "create") {
    return void ctx.out(await storyCreate(ctx, { title: v.title, bodyFile: v["body-file"], parent: num(v.parent, "--parent"), type: v.type, json: v.json, refreshTemplate: v["refresh-template"] }));
  }
  if (sub === "refine") return void ctx.out(await storyRefine(ctx, { id: idOf(v, p.positionals), bodyFile: v["body-file"], json: v.json, refreshTemplate: v["refresh-template"] }));
  throw new AihubError("usage: aihub story show|create|refine|template [flags]");
}
