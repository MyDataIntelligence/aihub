import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diffSize, diffSizeLine } from "../src/lib/diffSize.js";
import { sh, tmp } from "./helpers.js";

describe("the size of a PR's diff", () => {
  it("counts the changed lines and, per file, the lines that only change whitespace or blank lines", () => {
    const dir = tmp("aihub-diffsize-");
    sh(dir, ["init", "-q", "-b", "main"]);
    for (const [k, v] of [["user.name", "Test"], ["user.email", "test@example.invalid"], ["core.autocrlf", "false"]]) sh(dir, ["config", k, v]);
    writeFileSync(join(dir, "load.py"), "def load(path):\n    return open(path).read()\n\n\ndef keep():\n    return 1\n");
    writeFileSync(join(dir, "other.py"), "x = 1\ny = 2\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-qm", "base"]);
    const base = sh(dir, ["rev-parse", "HEAD"]);
    // one real change; in other.py only indentation, trailing spaces and a blank line
    writeFileSync(join(dir, "load.py"), "def load(path):\n    return open(path, encoding=\"utf-8\").read()\n\n\ndef keep():\n    return 1\n");
    writeFileSync(join(dir, "other.py"), "x = 1   \n\ny = 2\n");
    sh(dir, ["commit", "-qam", "change"]);
    const s = diffSize(dir, base);
    expect(s).toMatchObject({ files: 2, added: 3, deleted: 2 });
    expect(s.noise).toEqual([{ file: "other.py", lines: 3 }]);
    expect(diffSizeLine(s)).toBe("diff: +3/-2 in 2 file(s); 3 line(s) only whitespace or blank lines (other.py 3): put them back as they were, the PR gets smaller");
    expect(diffSizeLine({ files: 1, added: 1, deleted: 1, noise: [] })).toBe("diff: +1/-1 in 1 file(s)");
  });
});
