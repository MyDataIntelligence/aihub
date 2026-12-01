#!/usr/bin/env node
// Entry point. Kept tiny: it switches on Node's compile cache (Node 22.1+; older Node skips it) before the rest of the
// CLI is loaded, so later starts reuse the compiled code. The commands are registered in src/router.ts.
import module from "node:module";

try {
  (module as { enableCompileCache?: () => unknown }).enableCompileCache?.();
} catch {
  /* the cache is only a speed-up */
}
await import("./run.js");
