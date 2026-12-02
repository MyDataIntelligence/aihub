// aihub (opencode 2.0): closes the chats on screen that did nothing for a while. Every open chat is its own terminal program of
// about 190 MB next to the background service; the conversation itself lives in the service and stays in the session list.
// This plugin only decides WHEN to look; `aihub chats close-idle --auto` does the looking and the closing (which chats work,
// wait for an answer, have open to-do points; the handoff before a chat closes; the line for the bar).
// - No repeating timer: one one-off timeout for the moment the chat that was quiet longest passes the idle time. It exists only
//   while there is a chat that did something since the last look (or a folder a chat was opened in); otherwise nothing runs.
// - Never a process per tick: when the timeout fires and a chat is ripe, aihub is started once (one process chain); those
//   chats are not looked at again until something happens in them.
// - The setting: closeIdleChatsAfterMinutes in <config home>/settings.json (default 30, 0 = never), read at most once a minute.
// opencode 2.0 runs one background server for all folders, so the folders' plugins share one watcher (globalThis).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./aihub-session-size.js";

export const DEFAULT_IDLE_MINUTES = 30;
/** The look comes this long after the idle time passed, so the chat's own end of turn is surely written. */
export const SLACK_MS = 60_000;
const SETTING_FRESH_MS = 60_000;

/** After how many idle minutes a chat is closed (0 = never). */
export function idleMinutes(env = process.env) {
  try {
    const v = JSON.parse(readFileSync(join(configHome(env), "settings.json"), "utf8").replace(/^﻿/, "")).closeIdleChatsAfterMinutes;
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : DEFAULT_IDLE_MINUTES;
  } catch {
    return DEFAULT_IDLE_MINUTES;
  }
}

/** What counts as something happening in a chat (its turn starts or ends, a question is asked or answered, it is made). */
const ACTIVITY = new Set([
  "session.created",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "form.created",
  "form.replied",
  "form.cancelled",
  "question.asked",
  "question.replied",
  "question.rejected",
  "permission.asked",
  "permission.replied",
]);

/**
 * The watcher: `seen(key)` notes that something happened in a chat (or that a folder was opened); `later(fn, ms)` is a one-off
 * timeout that returns its cancel; `start()` runs `aihub chats close-idle --auto` once.
 */
export function watcher({ minutes = () => idleMinutes(), now = () => Date.now(), later, start }) {
  const last = new Map(); // chat (or folder) -> when something last happened there; gone once it was looked at
  let timer;
  let setting;
  const idleMs = () => {
    if (!setting || now() - setting.readAt > SETTING_FRESH_MS) setting = { value: minutes(), readAt: now() };
    return setting.value * 60_000;
  };
  const arm = () => {
    const ms = idleMs();
    if (!ms || !last.size) {
      if (timer) timer.cancel();
      timer = undefined;
      return;
    }
    const due = Math.min(...last.values()) + ms + SLACK_MS;
    if (timer && timer.at <= due) return; // it fires first and arms again
    if (timer) timer.cancel();
    timer = { at: due, cancel: later(fire, Math.max(0, due - now())) };
  };
  const fire = () => {
    timer = undefined;
    const ms = idleMs();
    if (!ms) return;
    const t = now();
    let ripe = 0;
    for (const [key, at] of [...last]) {
      if (t - at < ms) continue;
      last.delete(key); // looked at once; it comes back when something happens in it
      ripe++;
    }
    if (ripe) start();
    arm();
  };
  return {
    seen: (key, at = now()) => {
      last.set(key, at);
      arm();
    },
    onEvent: (event) => {
      const data = (event && event.data) || {};
      const id = data.sessionID || (data.form && data.form.sessionID);
      if (id && ACTIVITY.has(event.type)) {
        last.set(id, now());
        arm();
      }
    },
    /** for tests: what is waited for */
    get pending() {
      return last.size;
    },
    get armed() {
      return !!timer;
    },
  };
}

/** One `aihub chats close-idle --auto`, detached and without a window; a missing aihub is not an error here. */
function startAihub() {
  try {
    const child = spawn("aihub", ["chats", "close-idle", "--auto"], { shell: process.platform === "win32", detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // closing idle chats is a convenience
  }
}

const later = (fn, ms) => {
  const t = setTimeout(fn, ms);
  if (t && typeof t.unref === "function") t.unref(); // it does not keep the server alive
  return () => clearTimeout(t);
};

export default {
  id: "aihub-idle-chats",
  setup: async (ctx) => {
    const directory = ctx && ctx.location && ctx.location.directory;
    if (!directory) return;
    // one watcher for all folders of this server
    const w = (globalThis.__aihubIdleChats = globalThis.__aihubIdleChats || watcher({ later, start: startAihub }));
    w.seen(`folder:${directory}`); // a chat was opened here: it may never say anything
    const events = ctx.event.subscribe();
    void (async () => {
      try {
        for await (const event of events) w.onEvent(event);
      } catch {
        // the event stream ended (the server stops): nothing to clean up
      }
    })();
  },
};
