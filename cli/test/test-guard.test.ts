import { describe, expect, it } from "vitest";
import { switchedOff, switchedOffIn, switchedOffNote } from "../src/lib/testGuard.js";
import { makeRepo, sh, write } from "./helpers.js";

const diff = (file: string, lines: string[]) => [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -1,3 +1,3 @@", ...lines].join("\n");

describe("a failing test is fixed in the code, never switched off: the change names it", () => {
  it("skip and xfail markers, a deselect in pytest.ini, a removed test and removed asserts", () => {
    const d = [
      diff("tests/test_orders.py", ["+@pytest.mark.skip(reason='flaky')", "-def test_total_is_rounded():", "-    assert total(1.005) == 1.01", "-    assert total(0) == 0"]),
      diff("pytest.ini", ["+addopts = --deselect tests/test_orders.py::test_total"]),
      diff("src/app.spec.ts", ["+it.skip('renders', () => {"]),
      diff("src/orders.py", ["-    assert x  # not a test file", "+@pytest.mark.skip"]),
    ].join("\n");
    const found = switchedOff(d).map((x) => `${x.file}: ${x.what.split(":")[0]}`);
    expect(found).toEqual([
      "tests/test_orders.py: skip marker",
      "tests/test_orders.py: test removed",
      "tests/test_orders.py: 2 assert(s) removed",
      "pytest.ini: left out of the run",
      "src/app.spec.ts: .skip test",
    ]);
    expect(switchedOffNote(switchedOff(d))).toMatch(/^note: 5 test change\(s\) that switch tests off: .* never skipped, deselected, removed or weakened to get green; behaviour that changes on purpose \(or the user asks\) is an updated test, said in the PR; a test that must go entirely: ask the user\.$/);
    expect(switchedOffNote([])).toBeUndefined();
  });

  it("from a real repository: the staged change and the working tree against a base", () => {
    const { dir } = makeRepo();
    write(dir, "tests/test_a.py", "def test_one():\n    assert 1 == 1\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "tests"]);
    const base = sh(dir, ["rev-parse", "HEAD"]).trim();
    write(dir, "tests/test_a.py", "import pytest\n\n@pytest.mark.skip\ndef test_one():\n    pass\n");
    expect(switchedOffIn(dir, { base }).map((x) => x.what.split(":")[0])).toEqual(["skip marker", "1 assert(s) removed"]);
    sh(dir, ["add", "."]);
    expect(switchedOffIn(dir, { staged: true })).toHaveLength(2);
  });
});
