import { num, parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { ERROR_SOURCES, allRows, errorsDir, forget, learn, readSummary, searchRows, type ErrorRow, type ErrorSource } from "../lib/workErrors.js";

export const ERRORS_USAGE = `aihub errors list [--source pipeline|fabric-job|notebook|robot|pytest|dbt|test] [--status new|draft|approved|team] [--top N] [--json]   (the errors of your work this PC saw, most seen first; never errors of aihub)
aihub errors search "<error text or words>" [--json]
aihub errors show <id> [--json]
aihub errors learn [<id>] --cause "<why, one line>" --fix "<what to do, 1-3 lines>" [--when "<when it happens>"] [--title T] [--area A] [--link <story|PR|commit>]... [--error "<error line>" --source S]   (a draft on this PC; without an id: the error logged last)
aihub errors approve <id>... [--team-repo <project>/<repo>] [--json]   (only when the user says so: one pull request to the team repository with the item, its index and the FAQ)
aihub errors publish --wiki ["/Page"] [--wiki-project P] [--wiki-name W] [--team-repo <project>/<repo>] [--json]   (only on request: the team repository's FAQ onto an EXISTING wiki page)
aihub errors sync [--team-repo <project>/<repo>]   (fetch the team's approved errors to this PC)
aihub errors forget <id>   (remove one error from this PC's log)`;

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

function rowLine(r: ErrorRow): string {
  const known = r.cause ? ` | ${clip(oneLine(r.cause), 70)}` : "";
  return `${r.id}  ${String(r.count).padStart(3)}x  ${r.last.slice(0, 10)}  ${r.status.padEnd(8)} ${r.source.padEnd(10)} ${clip(r.title || r.message, 90)}${known}`;
}

function showRow(r: ErrorRow): string {
  return [
    `${r.id} (${r.source}, ${r.status}): ${r.title || clip(r.message, 100)}`,
    `error: ${r.message}`,
    `seen: ${r.count}x, first ${r.first.slice(0, 10)}, last ${r.last.slice(0, 10)}${r.repo ? `, last in ${r.repo}${r.branch ? ` on ${r.branch}` : ""}` : ""}`,
    ...(r.when ? [`when: ${r.when}`] : []),
    r.cause ? `cause: ${r.cause}` : 'cause: not written down yet (aihub errors learn ' + r.id + ' --cause "..." --fix "...")',
    ...(r.fix ? [`fix: ${r.fix}`] : []),
    ...(r.links?.length ? [`links: ${r.links.join(", ")}`] : []),
    ...(r.pr ? [`proposed to the team: ${r.pr}`] : []),
    ...(r.status === "draft" ? [`a draft on this PC; to the team only when the user says so: aihub errors approve ${r.id}`] : []),
  ].join("\n");
}

/** aihub errors: the log and knowledge base of work errors (pipelines, Fabric jobs and notebooks, tests). */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  const p = parse(
    rest,
    {
      source: { type: "string" },
      status: { type: "string" },
      top: { type: "string" },
      json: { type: "boolean" },
      cause: { type: "string" },
      fix: { type: "string" },
      when: { type: "string" },
      title: { type: "string" },
      area: { type: "string" },
      link: { type: "string", multiple: true },
      error: { type: "string" },
      "team-repo": { type: "string" },
      wiki: { type: "boolean" },
      "wiki-project": { type: "string" },
      "wiki-name": { type: "string" },
    },
    true,
  );
  const v = p.values;
  const pos = p.positionals;
  const source = v.source as ErrorSource | undefined;
  if (source && !ERROR_SOURCES.includes(source)) throw new AihubError(`--source is one of ${ERROR_SOURCES.join(", ")}`);
  const now = (ctx.now ?? Date.now)();

  if (sub === "list" || sub === "search") {
    if (sub === "search" && !pos.length) throw new AihubError('aihub errors search needs the error text or words: aihub errors search "<text>"');
    let rows = allRows(ctx.env);
    if (sub === "search") rows = searchRows(rows, pos.join(" "));
    if (source) rows = rows.filter((r) => r.source === source);
    if (v.status) rows = rows.filter((r) => r.status === v.status);
    const total = rows.length;
    rows = rows.slice(0, num(v.top, "--top") ?? 20);
    if (v.json) return void ctx.out(JSON.stringify({ total, errors: rows, ...(sub === "list" ? { summarisedMonths: Object.keys(readSummary(ctx.env)).length } : {}) }));
    if (!rows.length) return void ctx.out(sub === "search" ? "no logged error matches" : `no work errors logged on this PC yet (${errorsDir(ctx.env)})`);
    ctx.out(`${total} error(s)${total > rows.length ? `, the ${rows.length} most seen` : ""}: id, count, last seen, status, source, error | cause`);
    for (const r of rows) ctx.out(rowLine(r));
    return;
  }
  if (sub === "show") {
    if (!pos[0]) throw new AihubError("aihub errors show needs an id (aihub errors list shows them)");
    const r = allRows(ctx.env).find((x) => x.id === pos[0]) ?? allRows(ctx.env).find((x) => x.id.startsWith(pos[0]));
    if (!r) throw new AihubError(`no logged error with id '${pos[0]}' (aihub errors list shows them)`);
    return void ctx.out(v.json ? JSON.stringify(r) : showRow(r));
  }
  if (sub === "learn") {
    if (!v.cause?.trim() || !v.fix?.trim()) throw new AihubError('aihub errors learn needs --cause "<why it failed, one line>" and --fix "<what to do, 1-3 lines>"');
    if (v.fix.trim().split("\n").length > 3) throw new AihubError("--fix is 1 to 3 lines: say what to do, not the whole story (the story or pull request goes in --link)");
    let e;
    try {
      e = learn(ctx.env, { id: pos[0], error: v.error, source, cause: v.cause, fix: v.fix, when: v.when, title: v.title, area: v.area, links: v.link }, now);
    } catch (err) {
      throw err instanceof AihubError ? err : new AihubError((err as Error).message);
    }
    if (v.json) return void ctx.out(JSON.stringify(e));
    ctx.out(`written down for error ${e.id} (a draft on this PC): ${clip(e.message, 100)}`);
    ctx.out(`the next time it comes by, its cause and fix are shown. To the team only when the user says so: aihub errors approve ${e.id}`);
    return;
  }
  if (sub === "forget") {
    if (!pos[0]) throw new AihubError("aihub errors forget needs an id");
    return void ctx.out(forget(ctx.env, pos[0]) ? `error ${pos[0]} removed from this PC's log` : `no logged error with id '${pos[0]}'`);
  }
  if (sub === "approve") {
    const r = await (await import("../lib/workErrorsTeam.js")).approveErrors(ctx, pos, { teamRepo: v["team-repo"] });
    if (v.json) return void ctx.out(JSON.stringify(r));
    if (r.status === "unchanged") return void ctx.out(`already in the team repository (${r.repo}) with this text; nothing to propose`);
    ctx.out(`proposed to ${r.repo}: ${r.pr?.webUrl ?? `branch ${r.branch}`}`);
    for (const i of r.items) ctx.out(`  ${i.file}: ${clip(i.title, 80)}`);
    ctx.out(`also in the pull request: the index of the area and ${r.faq}. Nothing is shared until it is merged.`);
    return;
  }
  if (sub === "publish") {
    if (!v.wiki) throw new AihubError('aihub errors publish needs --wiki ["/Page"]: the FAQ goes onto that existing wiki page');
    const r = await (await import("../lib/workErrorsTeam.js")).publishFaq(ctx, { page: pos[0], wikiProject: v["wiki-project"], wikiName: v["wiki-name"], teamRepo: v["team-repo"] });
    return void ctx.out(v.json ? JSON.stringify(r) : `FAQ published (${r.entries} known error(s)) on ${r.page} of wiki ${r.wiki}: ${r.webUrl}`);
  }
  if (sub === "sync") {
    const r = await (await import("../lib/workErrorsTeam.js")).syncTeam(ctx, { teamRepo: v["team-repo"] });
    return void ctx.out(v.json ? JSON.stringify(r) : `${r.entries} approved error(s) of the team (${r.from}) are on this PC now`);
  }
  throw new AihubError(`usage:\n${ERRORS_USAGE}`);
}
