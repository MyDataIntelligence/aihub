import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { AdoClient } from "./ado.js";
import { zipEntries, zipRead } from "./browse/zip.js";
import { AihubError } from "./errors.js";
import { newestOutput, parseRobotOutput, type RobotFailure, type RobotOutput, type RobotStep, type RobotTest } from "./robotLocal.js";

/** A keyword of a test with its status; a loop carries its iterations. */
export interface RobotKeyword {
  status: string;
  name: string;
  items?: RobotKeyword[];
}

/** `--keywords`: the top-level keywords of one test with their status. */
export interface RobotKeywordList {
  test: string;
  status: string;
  /** the single keywords or loops the list sits under (a test with one keyword that runs the rest) */
  under: string[];
  total: number;
  /** how many of them per status: {PASS: 12, FAIL: 1} */
  counts: Record<string, number>;
  items: RobotKeyword[];
  /** keywords left out of `items` */
  more?: number;
}

/** The failing Robot tests of a pipeline run or of a local output.xml, and where that answer came from. */
export interface RobotRunLog {
  /** the pipeline run (`--run`) */
  run?: number;
  /** the output.xml read (`--file`) */
  file?: string;
  /** "test results": the run published them (PublishTestResults); "output.xml": read out of an artifact of the run, or the file */
  source: "test results" | "output.xml" | "none";
  /** the artifact whose output.xml was read (also next to the test results, for the failing keywords) */
  artifact?: string;
  status: "PASS" | "FAIL" | "unknown";
  pass: number;
  fail: number;
  failed: { name: string; message: string }[];
  /** from output.xml: every failing keyword with the path from its test down to it */
  failures?: RobotFailure[];
  /** failing keywords left out of `failures` */
  moreFailures?: number;
  keywords?: RobotKeywordList[];
  /** tests left out of `keywords` */
  moreKeywordTests?: number;
  /** why there is no answer (no test results and no output.xml in the artifacts) */
  note?: string;
}

const MAX_FAILED = 30;
/** Failing keywords shown; the rest is counted (`--out <file>` writes them all). */
export const MAX_FAILURES = 10;
/** Keyword rows shown by `--keywords`, over all tests. */
export const MAX_KEYWORDS = 60;
/** Steps of a failure path shown: the first two and the last three of a longer one. */
const MAX_PATH = 6;
/** An artifact bigger than this is not downloaded to look for output.xml. */
const MAX_ARTIFACT = 100 * 1024 * 1024;

type TestRun = { id: number; name?: string; totalTests?: number; passedTests?: number };
type TestResult = { testCaseTitle?: string; automatedTestName?: string; errorMessage?: string; outcome?: string };
type Artifact = { name: string; resource?: { type?: string; downloadUrl?: string; properties?: { artifactsize?: string } } };

/**
 * The top-level keywords of a test. A level with one keyword or loop says nothing (a wrapper keyword, a FOR over the
 * scenarios): the list is what that one runs, and `under` names it. A loop in the list carries its iterations.
 */
export function keywordList(t: RobotTest): RobotKeywordList {
  const extra = (s: RobotStep) => s.kind === "setup" || s.kind === "teardown";
  let steps = t.steps;
  const under: string[] = [];
  for (;;) {
    const body = steps.filter((s) => !extra(s));
    if (body.length !== 1 || !body[0].steps.length) break;
    under.push(body[0].text);
    steps = steps.flatMap((s) => (s === body[0] ? s.steps : [s]));
  }
  const row = (s: RobotStep): RobotKeyword => ({ status: s.status, name: s.text });
  const items = steps.map((s) => ((s.kind === "for" || s.kind === "while") && s.steps.length ? { ...row(s), items: s.steps.map(row) } : row(s)));
  const counts: Record<string, number> = {};
  const leaves = items.flatMap((i) => i.items ?? [i]);
  for (const l of leaves) counts[l.status] = (counts[l.status] ?? 0) + 1;
  return { test: t.name, status: t.status, under, total: leaves.length, counts, items };
}

/** What output.xml adds to the failing tests: the failing keywords, and with `keywords` the keyword list of every test (failing tests first). */
function detail(out: RobotOutput, o: { keywords?: boolean }): Pick<RobotRunLog, "failures" | "keywords"> {
  const failures = out.tests.flatMap((t) => t.failures);
  const tests = [...out.tests.filter((t) => t.status === "FAIL"), ...out.tests.filter((t) => t.status !== "FAIL")];
  return { ...(failures.length ? { failures } : {}), ...(o.keywords ? { keywords: tests.map(keywordList) } : {}) };
}

/** The output.xml in an artifact of the run (the artifacts that look like Robot results first), and the names of all artifacts. */
async function outputOfRun(c: AdoClient, run: number): Promise<{ found?: { artifact: string; output: RobotOutput }; artifacts: string[] }> {
  const arts = (await c.get<{ value?: Artifact[] }>(`build/builds/${run}/artifacts`)).value ?? [];
  const artifacts = arts.map((a) => a.name);
  // the artifacts that look like Robot results first; a pipeline artifact with a download address only
  const look = arts.filter((a) => a.resource?.downloadUrl && Number(a.resource.properties?.artifactsize ?? 0) <= MAX_ARTIFACT).sort((a, b) => Number(/robot|result|output|report/i.test(b.name)) - Number(/robot|result|output|report/i.test(a.name)));
  for (const a of look) {
    let buf: Buffer;
    try {
      buf = Buffer.from(await c.fetchBytes(a.resource!.downloadUrl!, MAX_ARTIFACT));
    } catch {
      continue;
    }
    let entry;
    try {
      entry = zipEntries(buf).find((e) => /(^|\/)output\.xml$/i.test(e.path));
    } catch {
      continue; // not a zip (a file share artifact)
    }
    if (!entry) continue;
    return { found: { artifact: a.name, output: parseRobotOutput(zipRead(buf, entry).toString("utf8")) }, artifacts };
  }
  return { artifacts };
}

/**
 * `aihub robot logs --run N`: the failing Robot tests of a pipeline run with their messages, without opening log.html. First the
 * published test results; without those, the output.xml in an artifact of the run (Robot pipelines publish their results folder).
 * The test results name a failing test only, so for a red run (and for `keywords`) the output.xml is read as well: it says
 * which keyword failed, under which keywords, and what was logged before it.
 */
export async function robotRunLog(c: AdoClient, run: number, o: { keywords?: boolean } = {}): Promise<RobotRunLog> {
  const runs = (await c.get<{ value?: TestRun[] }>("test/runs", { buildUri: `vstfs:///Build/Build/${run}` }).catch(() => ({ value: [] as TestRun[] }))).value ?? [];
  if (runs.length) {
    const total = runs.reduce((n, r) => n + (r.totalTests ?? 0), 0);
    const pass = runs.reduce((n, r) => n + (r.passedTests ?? 0), 0);
    const failed: RobotRunLog["failed"] = [];
    for (const r of runs) {
      if ((r.totalTests ?? 0) === (r.passedTests ?? 0)) continue;
      const res = (await c.get<{ value?: TestResult[] }>(`test/Runs/${r.id}/results`, { outcomes: "Failed", $top: MAX_FAILED }).catch(() => ({ value: [] as TestResult[] }))).value ?? [];
      for (const x of res) failed.push({ name: x.testCaseTitle ?? x.automatedTestName ?? "test", message: (x.errorMessage ?? "").replace(/\s+/g, " ").trim().slice(0, 300) });
    }
    const base: RobotRunLog = { run, source: "test results", status: total - pass ? "FAIL" : "PASS", pass, fail: total - pass, failed: failed.slice(0, MAX_FAILED) };
    if (!base.fail && !o.keywords) return base;
    const found = (await outputOfRun(c, run).catch(() => undefined))?.found;
    return found ? { ...base, artifact: found.artifact, ...detail(found.output, o) } : base;
  }
  const { found, artifacts } = await outputOfRun(c, run);
  if (found) return { run, source: "output.xml", artifact: found.artifact, status: found.output.status, pass: found.output.pass, fail: found.output.fail, failed: found.output.failed.slice(0, MAX_FAILED), ...detail(found.output, o) };
  return { run, source: "none", status: "unknown", pass: 0, fail: 0, failed: [], note: `run ${run} has no published test results and no output.xml in its artifacts (${artifacts.join(", ") || "none"}); read the step log: aihub pipeline logs --run ${run}` };
}

/** `aihub robot logs --file <output.xml|folder>`: the same answer from a local result (a folder: the newest output.xml below it). */
export function robotFileLog(path: string, o: { keywords?: boolean } = {}): RobotRunLog {
  let file: string | undefined = resolve(path);
  try {
    if (statSync(file).isDirectory()) file = newestOutput(file);
  } catch {
    file = undefined;
  }
  if (!file) throw new AihubError(`no output.xml at ${path}: pass the output.xml of a Robot run, or the folder it is in`);
  const xml = readFileSync(file, "utf8");
  if (!/<robot[\s>]/.test(xml.slice(0, 4000))) return { file, source: "none", status: "unknown", pass: 0, fail: 0, failed: [], note: `${file} holds no Robot results (no <robot> element): pass the output.xml of a Robot run` };
  const out = parseRobotOutput(xml);
  return { file, source: "output.xml", status: out.status, pass: out.pass, fail: out.fail, failed: out.failed.slice(0, MAX_FAILED), ...detail(out, o) };
}

/** What goes to the terminal: at most MAX_FAILURES failing keywords and MAX_KEYWORDS keyword rows, the rest counted. */
export function capRobotLog(r: RobotRunLog): RobotRunLog {
  const out = { ...r };
  if ((r.failures?.length ?? 0) > MAX_FAILURES) {
    out.failures = r.failures!.slice(0, MAX_FAILURES);
    out.moreFailures = r.failures!.length - MAX_FAILURES;
  }
  if (r.keywords) {
    let room = MAX_KEYWORDS;
    out.keywords = [];
    for (const k of r.keywords) {
      if (room <= 0) break;
      const items: RobotKeyword[] = [];
      let rows = 0;
      let shown = 0;
      for (const i of k.items) {
        rows += 1 + (i.items?.length ?? 0);
        if (room <= 0) continue;
        const inner = i.items?.slice(0, room - 1);
        items.push(inner ? { ...i, items: inner } : i);
        shown += 1 + (inner?.length ?? 0);
        room -= 1 + (inner?.length ?? 0);
      }
      out.keywords.push(shown < rows ? { ...k, items, more: rows - shown } : k);
    }
    if (out.keywords.length < r.keywords.length) out.moreKeywordTests = r.keywords.length - out.keywords.length;
  }
  return out;
}

const sameTest = (a: string, b: string) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
const flat = (s: string) => s.replace(/\s+/g, " ").trim();

/** The failing keywords of one test: `> keyword  args > keyword  args`, its FAIL message and the messages before it. */
function failureLines(own: RobotFailure[], testMessage: string): string[] {
  const many = own.length > 1;
  return own.flatMap((f, i) => {
    const lead = many ? `${i + 1}) ` : "> ";
    const pad = " ".repeat(4 + lead.length);
    const path = f.path.length > MAX_PATH ? [...f.path.slice(0, 2), `… ${f.path.length - 5} more …`, ...f.path.slice(-3)] : f.path;
    // one failing keyword whose message is the test's message: said on the line of the test already
    const messages = f.messages.filter((m) => many || !flat(testMessage).includes(m.replace(/…$/, "")));
    return [`    ${lead}${path.join(" > ")}`, ...(messages.length ? [`${pad}FAIL: ${messages.join(" | ")}`] : []), ...(f.before.length ? [`${pad}before: ${f.before.join(" | ")}`] : [])];
  });
}

function keywordLines(k: RobotKeywordList): string[] {
  const counts = Object.entries(k.counts)
    .map(([status, n]) => `${n} ${status}`)
    .join(", ");
  const row = (i: RobotKeyword, pad: string): string[] => [`${pad}${i.status || "?"} ${i.name}`, ...(i.items ?? []).flatMap((x) => row(x, `${pad}  `))];
  return [
    `keywords of ${k.test} [${k.status}]: ${k.total}${counts ? ` (${counts})` : ""}${k.under.length ? `, under ${k.under.join(" > ")}` : ""}`,
    ...k.items.flatMap((i) => row(i, "  ")),
    ...(k.more ? [`  ... ${k.more} more keyword(s); all of them: add --out <file>`] : []),
  ];
}

export function formatRobotRunLog(r: RobotRunLog): string {
  if (r.source === "none") return r.note!;
  const from = r.source === "output.xml" ? `output.xml in artifact ${r.artifact}` : `the published test results${r.artifact ? `; keywords from output.xml in artifact ${r.artifact}` : ""}`;
  const lines = [`${r.file ?? `run ${r.run}`}: ${r.status}, ${r.pass} passed, ${r.fail} failed${r.file ? "" : ` (from ${from})`}`];
  const left = [...(r.failures ?? [])];
  for (const f of r.failed) {
    lines.push(`  FAIL ${f.name}: ${f.message || "(no message)"}`);
    const own = left.filter((x) => sameTest(x.test, f.name));
    for (const x of own) left.splice(left.indexOf(x), 1);
    lines.push(...failureLines(own, f.message));
  }
  // failing keywords of a test the list above does not name (the test results call it something else)
  for (const test of new Set(left.map((x) => x.test))) lines.push(`  FAIL ${test}`, ...failureLines(left.filter((x) => x.test === test), ""));
  if (r.moreFailures) lines.push(`  ... ${r.moreFailures} more failing keyword(s); all of them: add --out <file>`);
  for (const k of r.keywords ?? []) lines.push(...keywordLines(k));
  if (r.moreKeywordTests) lines.push(`... the keywords of ${r.moreKeywordTests} more test(s): add --out <file>`);
  return lines.join("\n");
}
