// The one CommonJS bundle behind every `require` entry point. Each entry file
// (dist/cjs/index.cjs, core.cjs, i18n.cjs) re-exports its namespace from here,
// so a class is the same class whichever entry point it came from. `generator`
// is not public: it is what the translation helper process loads.
export * as index from "../src/public.js";
export * as core from "../src/core.js";
export * as i18n from "../src/i18n.js";
export * as generator from "../src/_i18n_generate.js";
