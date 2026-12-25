#!/usr/bin/env bun
/**
 * Bundles the real RoloDexter matcher for the landing-page demo.
 *
 * The page imports the TypeScript package itself (packages/js/src), not a copy of its rules: the
 * alias table, the four strategies and the value normalizers all run in the visitor's tab. Only
 * Node's file access is swapped out, for the two data files inlined below. Nothing is sent anywhere.
 *
 *   cd packages/js && bun install && cd ../.. && bun scripts/build_site_demo.mjs
 *
 * Writes docs/assets/rolodexter-demo.js. Re-run it after changing the matcher or its data files.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const JS = join(ROOT, "packages/js");
const fromPackage = createRequire(join(JS, "package.json"));
const VERSION = JSON.parse(readFileSync(join(JS, "package.json"), "utf8")).version;
// The Python package owns both data files; the npm package copies them at build time.
const data = (name) => JSON.stringify(JSON.stringify(JSON.parse(readFileSync(join(ROOT, "src/rolodexter", name), "utf8"))));

const missing = (names) => names.map((n) => `export const ${n} = () => { throw new Error("not available in the page demo"); };`).join("\n");
const SHIMS = {
  "fs": `
    const files = { "patterns.json": ${data("patterns.json")}, "tables.json": ${data("tables.json")} };
    export const readFileSync = (path) => { const name = String(path).split("/").pop(); if (name in files) return files[name]; throw new Error("ENOENT: " + path); };
    export const existsSync = () => false;
    export const readdirSync = () => [];
    export const realpathSync = (p) => p;
    ${missing(["chmodSync", "closeSync", "mkdirSync", "mkdtempSync", "openSync", "readSync", "renameSync", "rmSync", "statSync", "unlinkSync", "writeFileSync", "writeSync"])}`,
  "url": `export const fileURLToPath = (u) => new URL(u).pathname; export const pathToFileURL = (p) => new URL("file://" + p);`,
  "path": `export const join = (...a) => a.join("/"); export const dirname = (p) => p.slice(0, p.lastIndexOf("/"));
    export const basename = (p) => p.slice(p.lastIndexOf("/") + 1); export const resolve = (...a) => a.join("/");`,
  "os": `export const homedir = () => "/"; export const tmpdir = () => "/";`,
  "crypto": missing(["randomUUID"]),
  "string_decoder": `export class StringDecoder { constructor() { throw new Error("not available in the page demo"); } }`,
  "child_process": missing(["spawnSync"]),
  "module": `import metadata from "libphonenumber-js/metadata.max.json";
    export const createRequire = () => (id) => { if (id === "libphonenumber-js/metadata.max.json") return metadata; throw new Error("not bundled: " + id); };`,
};

const ENTRY = `
import { ContactMapper } from ${JSON.stringify(join(JS, "src/public.ts"))};
globalThis.RoloDexter = { ContactMapper, version: ${JSON.stringify(VERSION)} };
`;

const built = await Bun.build({
  entrypoints: ["site-demo-entry"],
  target: "browser",
  format: "iife",
  minify: true,
  define: {
    "import.meta.url": '"file:///rolodexter/index.js"',
    "process.platform": '"browser"',
    "process.argv": "[]",
    "process.env.ROLODEXTER_CACHE_DIR": '"/none"',
  },
  plugins: [{
    name: "rolodexter-in-a-tab",
    setup(build) {
      build.onResolve({ filter: /^site-demo-entry$/ }, () => ({ path: "entry", namespace: "demo" }));
      build.onLoad({ filter: /.*/, namespace: "demo" }, () => ({ contents: ENTRY, loader: "ts" }));
      build.onResolve({ filter: /^node:/ }, ({ path }) => {
        const name = path.slice(5);
        if (!(name in SHIMS)) throw new Error(`no browser stand-in for ${path}`);
        return { path: name, namespace: "node-shim" };
      });
      build.onLoad({ filter: /.*/, namespace: "node-shim" }, ({ path }) => ({ contents: SHIMS[path], loader: "js" }));
      build.onResolve({ filter: /^libphonenumber-js\/metadata\.max\.json$/ }, ({ path }) => ({ path: fromPackage.resolve(path) }));
    },
  }],
});
if (!built.success) {
  console.error(built.logs.join("\n"));
  process.exit(1);
}
const notice = `/*! RoloDexter ${VERSION} (MIT, LunarWerx), with libphonenumber-js (MIT) and fuzzball (MIT). Built by scripts/build_site_demo.mjs; do not edit. */\n`;
// Bun writes each file's own path on this PC into __filename: the published bundle must not carry it.
const code = notice + (await built.outputs[0].text()).replace(/__filename="[^"]*[\\/]([^"\\/]+)"/g, '__filename="/rolodexter/$1"');
if (/[A-Z]:\\\\/.test(code)) throw new Error("the bundle still names a folder on this PC");
writeFileSync(join(ROOT, "docs/assets/rolodexter-demo.js"), code);
console.log(`site demo: ${Math.round(code.length / 1024)} KB, ${Math.round(Bun.gzipSync(Buffer.from(code)).length / 1024)} KB gzipped`);
