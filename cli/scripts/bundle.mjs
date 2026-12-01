// Builds dist/ with esbuild: the whole CLI in one file (dist/run.js) behind a tiny entry (dist/cli.js), and the skill linter
// as its own file. A command's code still runs only when that command runs: esbuild keeps every `await import()` of
// src/router.ts as a lazy module inside the bundle (one file to open instead of ~180). Type checking is
// `tsc --noEmit` in `npm run build`; this script only emits. `tedious` stays outside the bundle: only the SQL commands load it.
import { build } from "esbuild";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(cli, "dist");
rmSync(dist, { recursive: true, force: true });
const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  external: ["tedious"],
  logLevel: "warning",
  // bundled CommonJS dependencies (yaml) call require() for Node built-ins
  banner: { js: 'import { createRequire as __aihubRequire } from "node:module"; const require = __aihubRequire(import.meta.url);' },
};
// dist/cli.js only switches on the compile cache and then loads dist/run.js; a cache switched on inside the bundle itself would
// come too late for that bundle.
await build({ entryPoints: [join(cli, "src", "cli.ts")], outfile: join(dist, "cli.js"), platform: "node", format: "esm", target: "node18", logLevel: "warning" });
await build({ ...common, entryPoints: [join(cli, "src", "run.ts")], outfile: join(dist, "run.js") });
await build({ ...common, entryPoints: [join(cli, "src", "tools", "lintSkills.ts")], outfile: join(dist, "tools", "lintSkills.js") });
