// Module-relative runtime handles (the ESM url and a CommonJS require).
// Extracted verbatim from index.ts, which re-exports every public name here.

import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// scripts/build-cjs.mjs defines this as the file name of the language CLI, in
// the CommonJS bundles only. It is how this module knows it is inside one:
// `__filename` existing proves nothing, because `node -e` defines a global
// `__filename` of "[eval]", and trusting it made
// `node -e "import('rolodexter')"` look for tables.json in the current folder.
declare const __ROLODEXTER_CJS_CLI__: string | undefined;
const bundleFile = typeof __ROLODEXTER_CJS_CLI__ === "string" ? __filename : undefined;

const moduleUrl = bundleFile !== undefined ? pathToFileURL(bundleFile).href : import.meta.url;
const require = createRequire(moduleUrl);

// True when the calling module's file is the script Node was started with,
// i.e. the package is running as a CLI rather than being imported. Both CLIs
// used to test this inline as `fileURLToPath(import.meta.url) === process.argv[1]`,
// which is right under ESM and fatal under the esbuild CommonJS bundles: there
// `import.meta` is an empty object, so `.url` is undefined and fileURLToPath
// threw ERR_INVALID_ARG_TYPE at require-time. `require("rolodexter/i18n")`
// crashed every real, file-invoked Node process, and only `node -e`, which
// has no argv[1], survived - which is why no test saw it.
//
// The caller passes its own `import.meta.url`: `import.meta` is per module,
// so reading it here would name this file, never the CLI. In the CommonJS
// build the whole package is one shared file, its entry points are thin files
// beside it, and only i18n.cjs is a CLI; there the caller's argument is a
// build-time path and is not consulted.
function runningAsMain(callerModuleUrl: string | undefined): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const modulePath = bundleFile !== undefined && typeof __ROLODEXTER_CJS_CLI__ === "string"
    ? join(dirname(bundleFile), __ROLODEXTER_CJS_CLI__)
    : callerModuleUrl !== undefined ? fileURLToPath(callerModuleUrl) : undefined;
  if (modulePath === undefined) {
    return false;
  }
  // Compare real paths, not the strings (H5). npm, npx and Yarn install a
  // command on macOS and Linux as a symlink (node_modules/.bin/rolodexter ->
  // ../rolodexter/dist/src/cli.js). Node puts the symlink in argv[1] but
  // loads the module from its real path, so a string compare was false and
  // the command exited 0 having done nothing.
  const entryReal = realPath(entry);
  return entryReal !== undefined && entryReal === realPath(modulePath);
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    // argv[1] that names no file (`node -` or a bare `node ./cli` that Node
    // resolved by adding .js) cannot be this module's file.
    return undefined;
  }
}


// File-private in index.ts; exported here only because the split put
// their callers in another module. Not part of the package's public API -
// ./public.ts and ./core.ts still decide that.
export { moduleUrl, require, runningAsMain };
