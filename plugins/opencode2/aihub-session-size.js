// aihub (opencode 2.0): how big the conversation of this folder is, so aihub can say at a natural point (after a commit, a PR,
// a finished task) "this chat is big, a new chat saves costs, paste this there". opencode itself reports it in its events:
// - session.step.ended: the tokens of one model call; input + cache read + cache write is what the context holds now;
// - session.usage.updated: the cost of the session so far (the provider's price; 0 on a subscription), and of its subagents;
// - session.compaction.ended: the conversation was summarised.
// One small JSON file per folder in the user's aihub config folder (<config home>/sessions/<key>.json, never in a work folder,
// so no editor sees a change): written when a turn ends, after a compaction, when the context passed another 10K tokens within
// a turn, and when another top-level session of this folder starts. Subagent
// sessions (with a parent) are not counted. No process is started, no network is used, nothing else is read or written.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** The folder as one key: the same on every spelling of a Windows path (the CLI computes the same key). */
export function folderKey(directory) {
  let d = resolve(String(directory)).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32" || /^[a-z]:\//i.test(d)) d = d.toLowerCase();
  return createHash("sha1").update(d).digest("hex").slice(0, 16);
}

/** The aihub config folder, as the CLI finds it (AIHUB_CONFIG_HOME, else XDG_CONFIG_HOME/aihub, else ~/.config/aihub). */
export const configHome = (env = process.env) => env.AIHUB_CONFIG_HOME || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "aihub");

export const sizeFile = (directory, env = process.env) => join(configHome(env), "sessions", `${folderKey(directory)}.json`);

/** Within a turn the size is written again each time the context passes another multiple of this many tokens. */
export const STEP_WRITE = 10_000;

const same = (a, b) => typeof a === "string" && typeof b === "string" && a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function read(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return undefined;
  }
}

function write(file, size) {
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(size) + "\n", "utf8");
    renameSync(tmp, file);
  } catch {
    // a size that cannot be written only means no suggestion; it never breaks the chat
  }
}

/**
 * The size tracker of one folder: `onEvent` takes opencode 2.0's events; `state.current` is the top-level session that ran last.
 * `env` and `now` are injectable for tests.
 */
export function tracker(directory, env = process.env, now = () => Date.now()) {
  const file = sizeFile(directory, env);
  const ours = new Set(); // sessions of this folder
  const children = new Set(); // subagent sessions: their context is not counted, their cost is
  const childCost = new Map();
  const ourChildren = new Set();
  const state = { current: undefined };
  const fresh = (sessionID) => {
    const old = read(file);
    // after a restart of the server the same session goes on with what was counted
    if (old && old.sessionID === sessionID) return { ...old };
    return { schema: 1, directory: resolve(String(directory)), sessionID, contextTokens: 0, costUsd: 0, compactions: 0, turns: 0, updatedAt: "" };
  };
  const save = () => {
    state.current.updatedAt = new Date(now()).toISOString();
    write(file, state.current);
  };
  const onEvent = (event) => {
    const type = event && event.type;
    const data = (event && event.data) || {};
    const id = data.sessionID;
    if (!id) return;
    // a subagent session, wherever its event says it runs: never counted
    if (type === "session.created" && data.parentID) {
      children.add(id);
      // a subagent of this folder's chat (or of one of its subagents)
      if (ours.has(data.parentID) || ourChildren.has(data.parentID)) ourChildren.add(id);
    }
    if (children.has(id)) {
      // a subagent's cost counts with its chat (its context does not: it has its own)
      if (type === "session.usage.updated" && ourChildren.has(id) && num(data.cost) > 0 && state.current) {
        childCost.set(id, num(data.cost));
        state.current.subagentCostUsd = [...childCost.values()].reduce((x, y) => x + y, 0);
      }
      return;
    }
    const where = event.location && event.location.directory;
    if (where !== undefined) {
      if (!same(where, directory)) return;
      ours.add(id);
    } else if (!ours.has(id)) return;
    if (type === "session.execution.started") {
      if (!state.current || state.current.sessionID !== id) {
        state.current = fresh(id);
        childCost.clear();
        save(); // a new chat starts at zero, before its first aihub call reads the size
      }
      return;
    }
    if (!state.current || state.current.sessionID !== id) state.current = fresh(id);
    const s = state.current;
    if (type === "session.step.ended" && data.tokens) {
      const t = data.tokens;
      const context = num(t.input) + num(t.cache && t.cache.read) + num(t.cache && t.cache.write);
      if (context > 0) s.contextTokens = context;
      // a long turn (a goal run is one turn of many steps): also written when the context grew by another 10K tokens
      if (Math.floor(s.contextTokens / STEP_WRITE) !== Math.floor(num(s.written) / STEP_WRITE)) {
        s.written = s.contextTokens;
        save();
      }
    } else if (type === "session.usage.updated") {
      if (num(data.cost) > 0) s.costUsd = num(data.cost);
    } else if (type === "session.compaction.ended") {
      s.compactions = num(s.compactions) + 1;
      save();
    } else if (type === "session.execution.succeeded") {
      s.turns = num(s.turns) + 1;
      save();
    }
  };
  return { onEvent, state, file };
}

export default {
  id: "aihub-session-size",
  setup: async (ctx) => {
    const directory = ctx && ctx.location && ctx.location.directory;
    if (!directory) return;
    const t = tracker(directory);
    const events = ctx.event.subscribe();
    void (async () => {
      try {
        for await (const event of events) t.onEvent(event);
      } catch {
        // the event stream ended (the server stops): nothing to clean up
      }
    })();
  },
};
