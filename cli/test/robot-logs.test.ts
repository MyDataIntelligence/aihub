import { describe, expect, it } from "vitest";
import { AdoClient, parseRemote } from "../src/lib/ado.js";
import { formatRobotRunLog, robotRunLog } from "../src/lib/robotLogs.js";
import { fakeFetch, type Route } from "./helpers.js";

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
