import { createHash } from "node:crypto";
import { resolve } from "node:path";

/** A folder as one key: the same on every spelling of a Windows path (the opencode plugins compute the same key). */
export function folderKey(directory: string): string {
  let d = resolve(directory).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32" || /^[a-z]:\//i.test(d)) d = d.toLowerCase();
  return createHash("sha1").update(d).digest("hex").slice(0, 16);
}
