import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT_DIR = "dist/cjs";
rmSync(OUT_DIR, { recursive: true, force: true });

// One shared bundle holds the package; every `require` entry point is a thin
// file that re-exports its part of it. Separate self-contained bundles gave
// each entry point its own ContactMapper and RolodexterError, so an error
// thrown through one was not an `instanceof` the other's class, and shipped
// the same code four times.
const SHARED_BUNDLE = "rolodexter.cjs";

// generate_language() runs its network work in a helper Node process, which
// imports the module that exports generateLanguageAsync. That module is an
// entry file of its own, and the bundle is told its name (_i18n_generate.ts).
const GENERATOR_BUNDLE = "i18n_generate.cjs";

// The one entry point that is also a command (see runningAsMain, _runtime.ts).
const CLI_ENTRY = "i18n.cjs";

const result = await Bun.build({
  entrypoints: ["scripts/cjs-entry.ts"],
  outdir: OUT_DIR,
  naming: SHARED_BUNDLE,
  format: "cjs",
  target: "node",
  sourcemap: "none",
  define: {
    __ROLODEXTER_CJS_GENERATOR__: JSON.stringify(GENERATOR_BUNDLE),
    __ROLODEXTER_CJS_CLI__: JSON.stringify(CLI_ENTRY),
  },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
// Bun.build (cjs/node) emits `var __filename = "<build-time source path>";`
// which shadows Node's runtime __filename inside the published CJS bundle.
const bundlePath = join(OUT_DIR, SHARED_BUNDLE);
writeFileSync(
  bundlePath,
  readFileSync(bundlePath, "utf8").replace(/^var __filename = ".*";\r?\n/gm, ""),
  "utf8",
);

const entries = [
  ["index", "../src/public.ts", "index.cjs"],
  ["core", "../src/core.ts", "core.cjs"],
  ["i18n", "../src/i18n.ts", CLI_ENTRY],
  ["generator", "../src/_i18n_generate.ts", GENERATOR_BUNDLE],
];

for (const [namespace, source, outName] of entries) {
  // The dead `0 && (...)` line lists the names for Node's CommonJS lexer, so
  // `import { ContactMapper } from "./index.cjs"` keeps working.
  const names = Object.keys(await import(source)).sort();
  writeFileSync(
    join(OUT_DIR, outName),
    [
      ...(outName === CLI_ENTRY ? ["#!/usr/bin/env node"] : []),
      '"use strict";',
      `const { ${namespace} } = require("./${SHARED_BUNDLE}");`,
      `Object.defineProperty(${namespace}, "__esModule", { value: true });`,
      `module.exports = ${namespace};`,
      `0 && (module.exports = { ${names.map((name) => `${name}: null`).join(", ")} });`,
      "",
    ].join("\n"),
    "utf8",
  );
}
