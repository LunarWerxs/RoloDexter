import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

rmSync("dist/cjs", { recursive: true, force: true });

// generate_language() runs its network work in a helper Node process, which
// imports the module that exports generateLanguageAsync. Each bundle below is
// one file with an empty import.meta, so that module is built as a bundle of
// its own and every bundle is told its file name (see _i18n_generate.ts).
const GENERATOR_BUNDLE = "i18n_generate.cjs";

const targets = [
  ["src/public.ts", "index.cjs"],
  ["src/core.ts", "core.cjs"],
  ["src/i18n.ts", "i18n.cjs"],
  ["src/_i18n_generate.ts", GENERATOR_BUNDLE],
];

for (const [entry, outName] of targets) {
  const result = await Bun.build({
    entrypoints: [entry],
    outdir: "dist/cjs",
    naming: outName,
    format: "cjs",
    target: "node",
    sourcemap: "none",
    define: {
      __ROLODEXTER_CJS_GENERATOR__: JSON.stringify(GENERATOR_BUNDLE),
    },
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  // Bun.build (cjs/node) emits `var __filename = "<build-time source path>";`
  // which shadows Node's runtime __filename inside the published CJS bundle.
  const outPath = join("dist/cjs", outName);
  const code = readFileSync(outPath, "utf8").replace(/^var __filename = ".*";\r?\n/gm, "");
  writeFileSync(outPath, code, "utf8");
}
