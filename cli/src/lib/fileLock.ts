import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { AihubError } from "./errors.js";

/**
 * One writer at a time for a small file, across processes (the CLI of every subagent, the bar, the opencode plugin): a lock
 * file created exclusively (`wx`) next to it, holding the pid and the time. The lock lives only for one read-change-write
 * (milliseconds). A lock whose process is gone, or that is older than LOCK_STALE_MS (a writer that hung or a pid that was
 * reused), is taken over: renamed away first, so two writers that both see it stale never both take it. Re-entrant within
 * this process. The opencode plugin (plugins/opencode2/aihub-run-state.js) keeps the same lock with the same file name.
 */

export const LOCK_STALE_MS = 10_000;
const WAIT_MS = 5_000;
const held = new Set<string>();

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** True when the process is still there (a process we may not signal is there too). */
export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The lock of a writer that cannot finish any more: its process is gone, or it is older than LOCK_STALE_MS. */
function staleContent(lock: string, now: number): string | undefined {
  let text: string;
  let age: number;
  try {
    text = readFileSync(lock, "utf8");
    age = now - statSync(lock).mtimeMs;
  } catch {
    return undefined;
  }
  const [pid, at] = text.trim().split(/\s+/).map(Number);
  const old = age > LOCK_STALE_MS || (Number.isFinite(at) && now - at > LOCK_STALE_MS);
  // a lock still being written (empty for a moment) is not stale unless it is old
  if (!text.trim()) return old ? text : undefined;
  return old || !alive(pid) ? text : undefined;
}

/** Takes a stale lock away; when it turned out to be a fresh lock of another writer, it is put back. */
function breakStale(lock: string, seen: string): void {
  const aside = `${lock}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.stale`;
  try {
    renameSync(lock, aside);
  } catch {
    return; // another writer took it away first
  }
  try {
    if (readFileSync(aside, "utf8") !== seen) {
      try {
        linkSync(aside, lock); // fails when a newer lock is there already
      } catch {
        /* a newer writer holds it now */
      }
    }
  } finally {
    rmSync(aside, { force: true });
  }
}

/**
 * Puts a written temp file in place. On Windows a rename onto a file that another process is reading at that moment (the
 * bar, another agent's `jobs list`, the antivirus) fails with EPERM, EACCES or EBUSY for a moment: try again for up to a
 * second instead of failing the command. The temp file never stays behind.
 */
export function renameInPlace(tmp: string, file: string): void {
  const deadline = Date.now() + 1_000;
  for (;;) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code === "EPERM" || code === "EACCES" || code === "EBUSY") && Date.now() < deadline) {
        sleep(3 + Math.floor(Math.random() * 10));
        continue;
      }
      rmSync(tmp, { force: true });
      throw e;
    }
  }
}

/** Runs `fn` while holding `lock` (a path); `what` names the file in the message when another writer keeps it too long. */
export function withFileLock<T>(lock: string, what: string, fn: () => T): T {
  const k = resolve(lock).toLowerCase();
  if (held.has(k)) return fn();
  mkdirSync(dirname(lock), { recursive: true });
  const mine = `${process.pid} ${Date.now()} ${Math.random().toString(36).slice(2, 10)}`;
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lock, "wx");
      try {
        writeSync(fd, mine);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // Windows: a lock file that is being removed answers EPERM for a moment; that is busy, like EEXIST
      if (code === "EPERM" || code === "EACCES") {
        if (Date.now() > deadline) throw e;
        sleep(2);
        continue;
      }
      if (code !== "EEXIST") throw e;
      const seen = staleContent(lock, Date.now());
      if (seen !== undefined) {
        breakStale(lock, seen);
        continue;
      }
      if (Date.now() > deadline) {
        const pid = (() => {
          try {
            return readFileSync(lock, "utf8").split(/\s+/)[0];
          } catch {
            return "?";
          }
        })();
        throw new AihubError(`${what} is being written by another process (pid ${pid}) for more than ${WAIT_MS / 1000} s; nothing was changed, run the same command again in a moment`);
      }
      sleep(5 + Math.floor(Math.random() * 15));
    }
  }
  held.add(k);
  try {
    return fn();
  } finally {
    held.delete(k);
    // only our own lock is removed: a writer that took it over as stale keeps its own
    try {
      if (readFileSync(lock, "utf8") === mine) rmSync(lock, { force: true });
    } catch {
      /* gone already */
    }
  }
}
