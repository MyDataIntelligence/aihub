import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { yoloConfig } from "../src/lib/e2e/run.js";
import { withRealPath } from "../src/lib/opencodePermission.js";
import { tmp } from "./helpers.js";

describe("allow rules name the given folder and its real path (opencode compares the real path)", () => {
  it("a folder reached through a junction gets both; a plain folder one", () => {
    const base = tmp("aihub-real-");
    const real = join(base, "real", "stories");
    mkdirSync(real, { recursive: true });
    const link = join(base, "link");
    symlinkSync(join(base, "real"), link, "junction");
    const via = join(link, "stories");
    expect(withRealPath(real)).toEqual([real]);
    const both = withRealPath(via);
    expect(both).toHaveLength(2);
    expect(both[0]).toBe(via);
    expect(both[1].toLowerCase()).toBe(real.toLowerCase());
    const ext = (yoloConfig(via).permission as { external_directory: Record<string, string> }).external_directory;
    expect(Object.keys(ext)).toHaveLength(2);
    expect(Object.values(ext)).toEqual(["allow", "allow"]);
  });
});
