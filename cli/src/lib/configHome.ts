import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The user's own aihub config folder (never inside a work repository). Node only: the VS Code extension bundles this file as it is. */
export const configHome = (env: NodeJS.ProcessEnv): string => env.AIHUB_CONFIG_HOME || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "aihub");

/** `<config home>/settings.json` as an object; {} when it is missing or not plain JSON. */
export function readUserSettings(env: NodeJS.ProcessEnv): Record<string, unknown> {
  try {
    const v = JSON.parse(readFileSync(join(configHome(env), "settings.json"), "utf8").replace(/^﻿/, "")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Sets (or, with undefined, removes) one key in `<config home>/settings.json`; refuses a file with comments rather than lose them. */
export function writeUserSetting(env: NodeJS.ProcessEnv, key: string, value: unknown): void {
  const file = join(configHome(env), "settings.json");
  let text = "";
  try {
    text = readFileSync(file, "utf8").replace(/^﻿/, "");
  } catch {
    /* a new file */
  }
  let o: Record<string, unknown> = {};
  if (text.trim()) {
    try {
      o = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(`${file} has comments or is not plain JSON: set "${key}": ${JSON.stringify(value ?? null)} in it yourself`);
    }
  }
  if (value === undefined) delete o[key];
  else o[key] = value;
  mkdirSync(configHome(env), { recursive: true });
  writeFileSync(file, JSON.stringify(o, null, 2) + "\n", "utf8");
}
