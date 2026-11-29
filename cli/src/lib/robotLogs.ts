import type { AdoClient } from "./ado.js";
import { zipEntries, zipRead } from "./browse/zip.js";
import { parseOutputXml } from "./robotLocal.js";

/** The failing Robot tests of a pipeline run, and where that answer came from. */
export interface RobotRunLog {
  run: number;
  /** "test results": the run published them (PublishTestResults); "output.xml": read out of an artifact of the run */
  source: "test results" | "output.xml" | "none";
  artifact?: string;
  status: "PASS" | "FAIL" | "unknown";
  pass: number;
  fail: number;
  failed: { name: string; message: string }[];
  /** why there is no answer (no test results and no output.xml in the artifacts) */
  note?: string;
}

const MAX_FAILED = 30;
/** An artifact bigger than this is not downloaded to look for output.xml. */
const MAX_ARTIFACT = 100 * 1024 * 1024;

type TestRun = { id: number; name?: string; totalTests?: number; passedTests?: number };
type TestResult = { testCaseTitle?: string; automatedTestName?: string; errorMessage?: string; outcome?: string };
type Artifact = { name: string; resource?: { type?: string; downloadUrl?: string; properties?: { artifactsize?: string } } };

/**
 * `aihub robot logs --run N`: the failing Robot tests of a pipeline run with their messages, without opening log.html. First the
 * published test results; without those, the output.xml in an artifact of the run (Robot pipelines publish their results folder).
 */
export async function robotRunLog(c: AdoClient, run: number): Promise<RobotRunLog> {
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
    return { run, source: "test results", status: total - pass ? "FAIL" : "PASS", pass, fail: total - pass, failed: failed.slice(0, MAX_FAILED) };
  }
  const arts = (await c.get<{ value?: Artifact[] }>(`build/builds/${run}/artifacts`)).value ?? [];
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
    const r = parseOutputXml(zipRead(buf, entry).toString("utf8"));
    return { run, source: "output.xml", artifact: a.name, status: r.status, pass: r.pass, fail: r.fail, failed: r.failed.slice(0, MAX_FAILED) };
  }
  return { run, source: "none", status: "unknown", pass: 0, fail: 0, failed: [], note: `run ${run} has no published test results and no output.xml in its artifacts (${arts.map((a) => a.name).join(", ") || "none"}); read the step log: aihub pipeline logs --run ${run}` };
}

export function formatRobotRunLog(r: RobotRunLog): string {
  if (r.source === "none") return r.note!;
  const from = r.source === "output.xml" ? `output.xml in artifact ${r.artifact}` : "the published test results";
  return [`run ${r.run}: ${r.status}, ${r.pass} passed, ${r.fail} failed (from ${from})`, ...r.failed.map((f) => `  FAIL ${f.name}: ${f.message || "(no message)"}`)].join("\n");
}
