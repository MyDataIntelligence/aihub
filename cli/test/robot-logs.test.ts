import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdoClient, parseRemote } from "../src/lib/ado.js";
import { parseOutputXml, parseRobotOutput } from "../src/lib/robotLocal.js";
import { capRobotLog, formatRobotRunLog, keywordList, MAX_FAILURES, MAX_KEYWORDS, robotFileLog, robotRunLog } from "../src/lib/robotLogs.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, type Route } from "./helpers.js";

const remote = parseRemote("https://dev.azure.com/ferron-test/test-project/_git/test-project");
const client = (routes: Route[]) => new AdoClient(remote, async () => "Basic x", fakeFetch(routes).fn);

/** A stored (not compressed) zip with these files, as Azure DevOps hands out an artifact. */
function zipOf(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const cens: Buffer[] = [];
  let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const n = Buffer.from(name);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt32LE(data.length, 18);
    loc.writeUInt32LE(data.length, 22);
    loc.writeUInt16LE(n.length, 26);
    parts.push(loc, n, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(n.length, 28);
    cen.writeUInt32LE(off, 42);
    cens.push(cen, n);
    off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(cens);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}

const OUTPUT = `<robot><suite name="Orders"><test name="Export bevat alleen actieve klanten"><status status="FAIL">Expected 12 but got 14</status></test><test name="Bestandsnaam"><status status="PASS"/></test></suite><statistics><total><stat pass="1" fail="1" skip="0">All Tests</stat></total></statistics></robot>`;

describe("aihub robot logs --run N", () => {
  it("reads the failing tests from the published test results", async () => {
    const r = await robotRunLog(
      client([
        { match: /\/test\/runs\?/, respond: () => ({ body: { value: [{ id: 9, totalTests: 3, passedTests: 2 }] } }) },
        { match: /\/test\/Runs\/9\/results/, respond: () => ({ body: { value: [{ testCaseTitle: "Export bevat alleen actieve klanten", errorMessage: "Expected 12\n but got 14" }] } }) },
      ]),
      374,
    );
    expect(r).toMatchObject({ source: "test results", status: "FAIL", pass: 2, fail: 1, failed: [{ name: "Export bevat alleen actieve klanten", message: "Expected 12 but got 14" }] });
    expect(formatRobotRunLog(r)).toBe("run 374: FAIL, 2 passed, 1 failed (from the published test results)\n  FAIL Export bevat alleen actieve klanten: Expected 12 but got 14");
  });

  it("without test results: the output.xml in an artifact of the run", async () => {
    const r = await robotRunLog(
      client([
        { match: /\/test\/runs\?/, respond: () => ({ body: { value: [] } }) },
        { match: /\/build\/builds\/374\/artifacts/, respond: () => ({ body: { value: [{ name: "drop", resource: { downloadUrl: "https://dev.azure.com/ferron-test/drop.zip" } }, { name: "robot-results", resource: { downloadUrl: "https://dev.azure.com/ferron-test/robot.zip" } }] } }) },
        { match: /robot\.zip/, respond: () => ({ bytes: zipOf({ "robot-results/output.xml": OUTPUT }) }) },
      ]),
      374,
    );
    expect(r).toMatchObject({ source: "output.xml", artifact: "robot-results", status: "FAIL", pass: 1, fail: 1, failed: [{ name: "Export bevat alleen actieve klanten", message: "Expected 12 but got 14" }] });
  });

  it("neither: says so and points at the step log", async () => {
    const r = await robotRunLog(client([{ match: /\/test\/runs\?/, respond: () => ({ body: { value: [] } }) }, { match: /\/artifacts/, respond: () => ({ body: { value: [] } }) }]), 374);
    expect(formatRobotRunLog(r)).toBe("run 374 has no published test results and no output.xml in its artifacts (none); read the step log: aihub pipeline logs --run 374");
  });
});

// ---- the failing keyword of a test, and the keywords of a test -----------------------------------------------------------
// Synthetic output.xml in the two shapes Robot Framework writes. One suite with ONE test that runs 13 scenarios as keywords.

type Shape = { kw: (name: string, args: string[], status: string, inner?: string, type?: string) => string; msg: (level: string, text: string) => string; setup: string };
/** Robot Framework 3 to 6: the arguments first (here inside <arguments>, as 3 wrote them), type="setup", starttime/endtime. */
const OLD: Shape = {
  kw: (name, args, status, inner = "", type = "") =>
    `<kw name="${name}" library="Lib"${type ? ` type="${type}"` : ""}><doc>Synthetic.</doc><arguments>${args.map((a) => `<arg>${a}</arg>`).join("")}</arguments>${inner}<status status="${status}" starttime="20261205 10:00:00.000" endtime="20261205 10:00:01.000"></status></kw>`,
  msg: (level, text) => `<msg timestamp="20261205 10:00:00.500" level="${level}">${text}</msg>`,
  setup: "setup",
};
/** Robot Framework 7: <arg> right under <kw> and AFTER the keywords and messages inside it, type="SETUP", owner, start/elapsed. */
const RF7: Shape = {
  kw: (name, args, status, inner = "", type = "") =>
    `<kw name="${name}" owner="Lib"${type ? ` type="${type}"` : ""}>${inner}${args.map((a) => `<arg>${a}</arg>`).join("")}<doc>Synthetic.</doc><status status="${status}" start="2026-12-05T10:00:00.000000" elapsed="1.000000"/></kw>`,
  msg: (level, text) => `<msg time="2026-12-05T10:00:00.500000" level="${level}">${text}</msg>`,
  setup: "SETUP",
};

const nr = (i: number) => String(i).padStart(2, "0");
const log = (f: Shape, text: string) => f.kw("Log", [text], "PASS", f.msg("INFO", text));
/** One scenario: load a table, then check its row count; a failing one finds 14 rows where 12 were expected. */
const scenario = (f: Shape, arg: string, table: string, fail: boolean) =>
  f.kw(
    "Run Scenario",
    [arg, "env=test"],
    fail ? "FAIL" : "PASS",
    f.kw("Load Table", [table], "PASS", log(f, `Loaded 12 rows into ${table}`)) +
      f.kw("Check Row Count", [table, "12"], fail ? "FAIL" : "PASS", log(f, `Rows in ${table}: ${fail ? 14 : 12}`) + f.kw("Should Be Equal As Integers", [fail ? "14" : "12", "12"], fail ? "FAIL" : "PASS", fail ? f.msg("FAIL", "14 != 12") : "")),
  );
const robotXml = (tests: string, pass: number, fail: number) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<robot generator="Robot (synthetic)" rpa="false"><suite id="s1" name="Integration">${tests}<status status="${fail ? "FAIL" : "PASS"}"/></suite><statistics><total><stat pass="${pass}" fail="${fail}" skip="0">All Tests</stat></total></statistics><errors/></robot>`;
const testXml = (name: string, status: string, body: string, message = "") => `<test id="s1-t1" name="${name}">${body}<status status="${status}">${message}</status></test>`;

/** ONE test, 13 scenarios as its keywords; scenario 7 fails. */
const scenariosAsKeywords = (f: Shape) =>
  robotXml(
    testXml(
      "Integration scenarios",
      "FAIL",
      f.kw("Open Workspace", ["test-project"], "PASS", "", f.setup) +
        Array.from({ length: 13 }, (_, i) => scenario(f, `orders_${nr(i + 1)}`, `lh_orders_${nr(i + 1)}`, i + 1 === 7)).join(""),
      "14 != 12",
    ),
    0,
    1,
  );

/** The same test as a FOR loop over the scenarios (Robot Framework 7); the keyword's argument is the variable, the iteration names the scenario. */
const scenariosInAFor = (failing: number[]) =>
  robotXml(
    testXml(
      "Integration scenarios",
      "FAIL",
      `<for flavor="IN">${Array.from({ length: 13 }, (_, i) => `<iter>${scenario(RF7, "${scenario}", `lh_orders_${nr(i + 1)}`, failing.includes(i + 1))}<var name="\${scenario}">orders_${nr(i + 1)}</var><status status="${failing.includes(i + 1) ? "FAIL" : "PASS"}" start="2026-12-05T10:00:00.000000" elapsed="1.0"/></iter>`).join("")}<var>\${scenario}</var><value>@{SCENARIOS}</value><status status="FAIL" start="2026-12-05T10:00:00.000000" elapsed="13.0"/></for>`,
      failing.length > 1 ? `Several failures occurred:\n\n${failing.map((_, i) => `${i + 1}) 14 != 12`).join("\n\n")}` : "14 != 12",
    ),
    0,
    1,
  );

function fileWith(xml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "aihub-robot-"));
  writeFileSync(join(dir, "output.xml"), xml);
  return join(dir, "output.xml");
}

describe("aihub robot logs: the path to the failing keyword", () => {
  const PATH = ["Run Scenario  orders_07  env=test", "Check Row Count  lh_orders_07  12", "Should Be Equal As Integers  14  12"];
  const BEFORE = ["Rows in lh_orders_06: 12", "Loaded 12 rows into lh_orders_07", "Rows in lh_orders_07: 14"];

  it.each([
    ["<arguments><arg>, type=\"setup\" (Robot Framework 3 to 6)", OLD],
    ["<arg> under <kw> after its body, type=\"SETUP\" (Robot Framework 7)", RF7],
  ])("%s: the chain of failing keywords with their arguments, the FAIL message and the messages before it", (_, shape) => {
    const out = parseRobotOutput(scenariosAsKeywords(shape));
    expect(out).toMatchObject({ status: "FAIL", pass: 0, fail: 1, failed: [{ name: "Integration scenarios", message: "14 != 12" }] });
    expect(out.tests[0].failures).toEqual([{ test: "Integration scenarios", path: PATH, messages: ["14 != 12"], before: BEFORE }]);
    // the setup keyword is told apart from the scenarios, whatever the case of its type
    expect(out.tests[0].steps[0]).toMatchObject({ kind: "setup", text: "[Setup] Open Workspace  test-project", status: "PASS" });
    // the old reader's answer is unchanged
    expect(parseOutputXml(scenariosAsKeywords(shape))).toEqual({ status: "FAIL", pass: 0, fail: 1, skip: 0, failed: [{ name: "Integration scenarios", message: "14 != 12" }] });
  });

  it("--file: a local output.xml, in a few hundred bytes; the message is not repeated when the test line has it", () => {
    const file = fileWith(scenariosAsKeywords(OLD));
    const text = formatRobotRunLog(robotFileLog(file));
    expect(text).toBe(
      [
        `${file}: FAIL, 0 passed, 1 failed`,
        "  FAIL Integration scenarios: 14 != 12",
        `    > ${PATH.join(" > ")}`,
        `      before: ${BEFORE.join(" | ")}`,
      ].join("\n"),
    );
    expect(Buffer.byteLength(text) - Buffer.byteLength(file)).toBeLessThan(400);
    // a folder: the newest output.xml below it
    expect(robotFileLog(dirname(file)).file).toBe(file);
    expect(() => robotFileLog(join(dirname(file), "nothing-here"))).toThrow(/no output\.xml at/);
  });

  it("a FOR over the scenarios: the iteration names the scenario; several failures in one test are numbered, each with its own message", () => {
    const one = parseRobotOutput(scenariosInAFor([7])).tests[0].failures;
    expect(one).toHaveLength(1);
    expect(one[0].path).toEqual(["FOR ${scenario} IN @{SCENARIOS}", "${scenario} = orders_07", "Run Scenario  ${scenario}  env=test", "Check Row Count  lh_orders_07  12", "Should Be Equal As Integers  14  12"]);
    const text = formatRobotRunLog(robotFileLog(fileWith(scenariosInAFor([3, 11]))));
    expect(text).toContain("  FAIL Integration scenarios: Several failures occurred:");
    expect(text).toContain("    1) FOR ${scenario} IN @{SCENARIOS} > ${scenario} = orders_03 > Run Scenario  ${scenario}  env=test > Check Row Count  lh_orders_03  12 > Should Be Equal As Integers  14  12\n       FAIL: 14 != 12\n       before: ");
    expect(text).toContain("    2) FOR ${scenario} IN @{SCENARIOS} > ${scenario} = orders_11 > ");
  });

  it("a retry is one failure with its count; a failure inside a keyword that passed is none; IF and TRY show their branch", () => {
    const retry = RF7.kw("Wait Until Keyword Succeeds", ["3x", "1s", "Table Should Exist", "lh_orders"], "FAIL", [1, 2, 3].map(() => RF7.kw("Table Should Exist", ["lh_orders"], "FAIL", RF7.msg("FAIL", "Table &apos;lh_orders&apos; was not found &lt;yet&gt;"))).join("") + RF7.msg("FAIL", "Keyword 'Table Should Exist' failed after retrying 3 times."));
    const handled = RF7.kw("Run Keyword And Ignore Error", ["Drop Table", "lh_tmp"], "PASS", RF7.kw("Drop Table", ["lh_tmp"], "FAIL", RF7.msg("FAIL", "no such table")));
    const branch = `<if><branch type="IF" condition="\${rows} &gt; 0">${RF7.kw("Fail", ["rows left behind"], "FAIL", RF7.msg("FAIL", "rows left behind"))}<status status="FAIL"/></branch><branch type="ELSE"><status status="NOT RUN"/></branch><status status="FAIL"/></if>`;
    const f = parseRobotOutput(robotXml(testXml("Tables", "FAIL", handled + retry) + testXml("Clean up", "FAIL", branch), 0, 2)).tests.map((t) => t.failures);
    expect(f[0]).toEqual([{ test: "Tables", path: ["Wait Until Keyword Succeeds  3x  1s  Table Should Exist  lh_orders", "Table Should Exist  lh_orders (3x)"], messages: ["Table 'lh_orders' was not found <yet>"], before: [] }]);
    expect(f[1][0].path).toEqual(["IF ${rows} > 0", "Fail  rows left behind"]);
  });

  it("a run with published test results: the failing keyword comes from the output.xml of its artifact", async () => {
    const r = await robotRunLog(
      client([
        { match: /\/test\/runs\?/, respond: () => ({ body: { value: [{ id: 9, totalTests: 1, passedTests: 0 }] } }) },
        { match: /\/test\/Runs\/9\/results/, respond: () => ({ body: { value: [{ testCaseTitle: "Integration scenarios", errorMessage: "14 != 12" }] } }) },
        { match: /\/build\/builds\/374\/artifacts/, respond: () => ({ body: { value: [{ name: "robot-integration", resource: { downloadUrl: "https://dev.azure.com/ferron-test/robot.zip" } }] } }) },
        { match: /robot\.zip/, respond: () => ({ bytes: zipOf({ "robot-integration/report/output.xml": scenariosAsKeywords(RF7) }) }) },
      ]),
      374,
    );
    expect(r).toMatchObject({ source: "test results", artifact: "robot-integration", status: "FAIL", fail: 1, failures: [{ test: "Integration scenarios", path: PATH }] });
    expect(formatRobotRunLog(r).split("\n").slice(0, 3)).toEqual([
      "run 374: FAIL, 0 passed, 1 failed (from the published test results; keywords from output.xml in artifact robot-integration)",
      "  FAIL Integration scenarios: 14 != 12",
      `    > ${PATH.join(" > ")}`,
    ]);
  });

  it("at most 10 failing keywords on the terminal, the rest counted; --out writes them all", async () => {
    const many = robotXml(testXml("Integration scenarios", "FAIL", Array.from({ length: 13 }, (_, i) => scenario(RF7, `orders_${nr(i + 1)}`, `lh_orders_${nr(i + 1)}`, true)).join(""), "Several failures occurred"), 0, 1);
    const file = fileWith(many);
    const all = robotFileLog(file);
    expect(all.failures).toHaveLength(13);
    const shown = capRobotLog(all);
    expect(shown.failures).toHaveLength(MAX_FAILURES);
    expect(shown.moreFailures).toBe(3);
    expect(formatRobotRunLog(shown)).toContain("  ... 3 more failing keyword(s); all of them: add --out <file>");
    const out = join(dirname(file), "all.txt");
    const { ctx, lines } = ctxFor(dirname(file), fakeFetch([]).fn);
    expect(await main(["robot", "logs", "--file", file, "--out", out], ctx)).toBe(0);
    expect(lines.join("\n")).toContain(`whole result: ${out}`);
    expect(readFileSync(out, "utf8")).toContain("    13) Run Scenario  orders_13  env=test > ");
    expect(readFileSync(out, "utf8")).not.toContain("more failing keyword(s)");
  });
});

describe("aihub robot logs --keywords: the keywords of a test with their status, in one call", () => {
  it("one test that runs 13 scenarios as keywords: 12 PASS, 1 FAIL", async () => {
    const file = fileWith(scenariosAsKeywords(OLD));
    const { ctx, lines, errs } = ctxFor(dirname(file), fakeFetch([]).fn);
    expect(await main(["robot", "logs", "--file", file, "--keywords"], ctx)).toBe(0);
    expect(errs).toEqual([]);
    const out = lines.join("\n").split("\n");
    const at = out.indexOf("keywords of Integration scenarios [FAIL]: 14 (13 PASS, 1 FAIL)");
    expect(at).toBe(4); // after the failing test and its failing keyword
    expect(out.slice(at + 1)).toEqual(["  PASS [Setup] Open Workspace  test-project", ...Array.from({ length: 13 }, (_, i) => `  ${i + 1 === 7 ? "FAIL" : "PASS"} Run Scenario  orders_${nr(i + 1)}  env=test`)]);
    // the same as JSON
    lines.length = 0;
    await main(["robot", "logs", "--file", file, "--keywords", "--json"], ctx);
    const j = JSON.parse(lines.join(""));
    expect(j.keywords).toEqual([expect.objectContaining({ test: "Integration scenarios", status: "FAIL", under: [], total: 14, counts: { PASS: 13, FAIL: 1 } })]);
    expect(j.keywords[0].items[7]).toEqual({ status: "FAIL", name: "Run Scenario  orders_07  env=test" });
    expect(j.failures[0].path).toHaveLength(3);
  });

  it("a test whose one keyword or loop runs the rest: the list is what that one runs", () => {
    const k = keywordList(parseRobotOutput(scenariosInAFor([7])).tests[0]);
    expect(k).toMatchObject({ under: ["FOR ${scenario} IN @{SCENARIOS}"], total: 13, counts: { PASS: 12, FAIL: 1 } });
    expect(k.items[6]).toEqual({ status: "FAIL", name: "${scenario} = orders_07" });
    expect(formatRobotRunLog(robotFileLog(fileWith(scenariosInAFor([7])), { keywords: true }))).toContain("keywords of Integration scenarios [FAIL]: 13 (12 PASS, 1 FAIL), under FOR ${scenario} IN @{SCENARIOS}\n  PASS ${scenario} = orders_01\n");
  });

  it("a green run: --keywords reads the output.xml although the test results say PASS; without it nothing is downloaded", async () => {
    const green = robotXml(testXml("Integration scenarios", "PASS", [1, 2].map((i) => scenario(RF7, `orders_${nr(i)}`, `lh_orders_${nr(i)}`, false)).join("")), 1, 0);
    const routes: Route[] = [
      { match: /\/test\/runs\?/, respond: () => ({ body: { value: [{ id: 9, totalTests: 1, passedTests: 1 }] } }) },
      { match: /\/build\/builds\/374\/artifacts/, respond: () => ({ body: { value: [{ name: "robot-integration", resource: { downloadUrl: "https://dev.azure.com/ferron-test/robot.zip" } }] } }) },
      { match: /robot\.zip/, respond: () => ({ bytes: zipOf({ "output.xml": green }) }) },
    ];
    const plain = fakeFetch(routes);
    expect(formatRobotRunLog(await robotRunLog(new AdoClient(remote, async () => "Basic x", plain.fn), 374))).toBe("run 374: PASS, 1 passed, 0 failed (from the published test results)");
    expect(plain.calls.some((c) => /artifacts|robot\.zip/.test(c.url))).toBe(false);
    expect(formatRobotRunLog(await robotRunLog(client(routes), 374, { keywords: true })).split("\n").slice(1)).toEqual(["keywords of Integration scenarios [PASS]: 2 (2 PASS)", "  PASS Run Scenario  orders_01  env=test", "  PASS Run Scenario  orders_02  env=test"]);
  });

  it("more than 60 keyword rows: the first 60 and how many are left", () => {
    const big = robotXml(testXml("Many", "PASS", Array.from({ length: 75 }, (_, i) => log(RF7, `step ${i + 1}`)).join("")), 1, 0);
    const shown = capRobotLog(robotFileLog(fileWith(big), { keywords: true }));
    expect(shown.keywords![0].items).toHaveLength(MAX_KEYWORDS);
    expect(shown.keywords![0]).toMatchObject({ total: 75, more: 15 });
    expect(formatRobotRunLog(shown)).toContain("  ... 15 more keyword(s); all of them: add --out <file>");
  });
});

describe("aihub robot logs: a suite with many tests prints what it printed before", () => {
  it("tests without keywords in the result: the same lines, byte for byte", () => {
    const r = robotFileLog(fileWith(OUTPUT));
    expect(r).toMatchObject({ status: "FAIL", pass: 1, fail: 1, failed: [{ name: "Export bevat alleen actieve klanten", message: "Expected 12 but got 14" }] });
    expect(r.failures).toBeUndefined();
    expect(formatRobotRunLog({ ...r, file: undefined, run: 374, artifact: "robot-results" })).toBe("run 374: FAIL, 1 passed, 1 failed (from output.xml in artifact robot-results)\n  FAIL Export bevat alleen actieve klanten: Expected 12 but got 14");
  });

  it("many tests with keywords: the line of the run and one FAIL line per failing test, in order; each gets its keyword under it", () => {
    const tests = [
      testXml("Load the orders", "PASS", log(RF7, "Loaded 12 rows")),
      testXml("Reconcile the totals", "FAIL", log(RF7, "Total in source: 3") + RF7.kw("Should Be Equal As Integers", ["3", "4"], "FAIL", RF7.msg("FAIL", "totals differ: 3 != 4")), "totals differ: 3 != 4"),
      testXml("File name", "PASS", log(RF7, "orders.csv")),
      testXml("Only active customers", "FAIL", RF7.kw("Row Count Should Be", ["12"], "FAIL", RF7.msg("FAIL", "Expected 12 but got 14")), "Expected 12 but got 14"),
    ].join("");
    const lines = formatRobotRunLog({ ...robotFileLog(fileWith(robotXml(tests, 2, 2))), file: undefined, run: 374, artifact: "robot-results" }).split("\n");
    // what `robot logs` printed before this change, still there and in the same order
    expect(lines.filter((l) => !l.startsWith("    "))).toEqual(["run 374: FAIL, 2 passed, 2 failed (from output.xml in artifact robot-results)", "  FAIL Reconcile the totals: totals differ: 3 != 4", "  FAIL Only active customers: Expected 12 but got 14"]);
    expect(lines.filter((l) => l.startsWith("    "))).toEqual(["    > Should Be Equal As Integers  3  4", "      before: Total in source: 3", "    > Row Count Should Be  12"]);
  });
});
