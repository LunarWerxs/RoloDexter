#!/usr/bin/env node
import {
  CliHelpError,
  CliUsageError,
  installBrokenPipeHandler,
  logStderr,
  logStdout,
  nonNegativeFloat,
  nonNegativeInt,
  optionToken,
  rejectExplicitFlagValue,
  takeResolvedValue,
} from "./_cli.js";
import { ensureTranslatorAvailable, generateLanguageAsync as internalGenerateLanguageAsync, translatableFields } from "./_i18n_generate.js";
import { assertPythonOptionsKeys, isPlainObject, pyRepr, pythonMissingRequiredArg, pythonPositionalTypeError } from "./_pycompat.js";
import { runningAsMain } from "./_runtime.js";
import {
  SUPPORTED_LANGUAGES,
  discover_cached,
  generate_language as generateLanguageSync,
  get_all_cache_dirs,
  get_cache_dir,
  get_writable_cache_dir,
  load_cached,
  normalizeLanguageCode,
} from "./index.js";
import type { GenerateLanguageOptions, LanguageData } from "./index.js";

export {
  SUPPORTED_LANGUAGES,
  discover_cached,
  get_all_cache_dirs,
  get_cache_dir,
  get_writable_cache_dir,
  load_cached,
};
export type { GenerateLanguageOptions };

export const __all__ = [
  "DEFAULT_TRANSLATE_RETRIES",
  "DEFAULT_TRANSLATE_RETRY_BACKOFF",
  "DEFAULT_TRANSLATE_TIMEOUT",
  "MAX_I18N_WORKERS",
  "SUPPORTED_LANGUAGES",
  "discover_cached",
  "generate_language",
  "get_all_cache_dirs",
  "get_cache_dir",
  "get_writable_cache_dir",
  "load_cached",
  "main",
] as const;

export function generate_language(langCode: string, options: GenerateLanguageOptions = {}): LanguageData {
  if (arguments.length < 1) {
    throw pythonMissingRequiredArg("generate_language", "lang_code");
  }
  if (arguments.length > 2) {
    throw pythonPositionalTypeError("generate_language", 1, arguments.length);
  }
  return generateLanguageSync(langCode, options);
}

/**
 * Generate (or return the cached) language pack for `langCode` without
 * blocking the process: the asynchronous form of generate_language(). The
 * same options, and the same cache. A pack that lists `failed_fields` is not
 * complete and is generated again, retrying only those fields.
 */
export function generateLanguageAsync(langCode: string, options: GenerateLanguageOptions = {}): Promise<LanguageData> {
  if (arguments.length < 1) {
    throw pythonMissingRequiredArg("generateLanguageAsync", "lang_code");
  }
  if (arguments.length > 2 || (arguments.length === 2 && !isPlainObject(options))) {
    throw pythonPositionalTypeError("generateLanguageAsync", 1, arguments.length);
  }
  assertPythonOptionsKeys("generateLanguageAsync", options as Record<string, unknown>, GENERATE_LANGUAGE_OPTION_KEYS);
  return internalGenerateLanguageAsync(langCode, options);
}

const GENERATE_LANGUAGE_OPTION_KEYS = new Set(["force", "force_fields", "timeout", "retries", "retry_backoff"]);

export const DEFAULT_TRANSLATE_TIMEOUT = 10;
export const DEFAULT_TRANSLATE_RETRIES = 1;
export const DEFAULT_TRANSLATE_RETRY_BACKOFF = 0.5;
export const MAX_I18N_WORKERS = 8;

const I18N_PROG = process.platform === "win32" ? "python.exe -m rolodexter.i18n" : "python -m rolodexter.i18n";

interface I18nArgs {
  languages?: string;
  list: boolean;
  retranslateFields?: string;
  force: boolean;
  dryRun: boolean;
  workers: number;
  timeout: number;
  retries: number;
  retry_backoff: number;
}

function usage(): string {
  return [
    `usage: ${I18N_PROG} [-h] [--languages LANGUAGES] [--list]`,
    "                                     [--retranslate-fields RETRANSLATE_FIELDS]",
    "                                     [--force] [--dry-run] [--workers WORKERS]",
    "                                     [--timeout TIMEOUT] [--retries RETRIES]",
    "                                     [--retry-backoff RETRY_BACKOFF]",
    "                                     [--verbose]",
    "",
    "Generate i18n language files for rolodexter (on-demand, cached).",
    "",
    "options:",
  "  -h, --help            show this help message and exit",
  "  --languages LANGUAGES",
    "                        Comma-separated language codes (default: all",
    "                        supported)",
    "  --list                List supported languages and exit",
    "  --retranslate-fields RETRANSLATE_FIELDS",
    "                        Comma-separated canonical fields to force re-translate",
    "  --force               Re-translate ALL fields, ignoring cache",
    "  --dry-run             Preview without writing files",
    "  --workers WORKERS     Parallel workers, clamped to 8 max (default: 6)",
  "  --timeout TIMEOUT     Translation request timeout in seconds, when supported",
    "                        by the translator (default: 10)",
  "  --retries RETRIES     Retries after a failed translation attempt (default:",
    "                        1)",
  "  --retry-backoff RETRY_BACKOFF",
    "                        Base seconds between retries, multiplied by attempt",
    "                        number (default: 0.5)",
  "  --verbose, -v",
  ].join("\n");
}

function usageLine(): string {
  return [
    `usage: ${I18N_PROG} [-h] [--languages LANGUAGES] [--list]`,
    "                                     [--retranslate-fields RETRANSLATE_FIELDS]",
    "                                     [--force] [--dry-run] [--workers WORKERS]",
    "                                     [--timeout TIMEOUT] [--retries RETRIES]",
    "                                     [--retry-backoff RETRY_BACKOFF]",
    "                                     [--verbose]",
  ].join("\n");
}

const makeI18nUsageError = (message: string): CliUsageError => new CliUsageError(message);

function boundedWorkers(requested: number, targetCount: number): number {
  if (targetCount <= 0) {
    return 1;
  }
  return Math.min(Math.max(1, requested), targetCount, MAX_I18N_WORKERS);
}

/** Handle one `i18n` CLI option token, mutating `args` in place. Returns the loop index to resume
 * from. Pulled out of `parseArgs` so the option table's branch count isn't compounded with the
 * loop and the `--`/`--help` handling that wraps it. */
function applyI18nOption(
  argv: string[],
  i: number,
  arg: string,
  option: string,
  inlineValue: string | undefined,
  args: I18nArgs,
): number {
  if (option === "--languages") {
    const [value, next] = takeResolvedValue(argv, i, "--languages", inlineValue, makeI18nUsageError);
    args.languages = value;
    return next;
  } else if (option === "--list") {
    rejectExplicitFlagValue("--list", inlineValue, makeI18nUsageError);
    args.list = true;
  } else if (option === "--retranslate-fields") {
    const [value, next] = takeResolvedValue(argv, i, "--retranslate-fields", inlineValue, makeI18nUsageError);
    args.retranslateFields = value;
    return next;
  } else if (option === "--force") {
    rejectExplicitFlagValue("--force", inlineValue, makeI18nUsageError);
    args.force = true;
  } else if (option === "--dry-run") {
    rejectExplicitFlagValue("--dry-run", inlineValue, makeI18nUsageError);
    args.dryRun = true;
  } else if (option === "--workers") {
    const [value, next] = takeResolvedValue(argv, i, "--workers", inlineValue, makeI18nUsageError);
    args.workers = nonNegativeInt(value, "--workers", makeI18nUsageError);
    return next;
  } else if (option === "--timeout") {
    const [value, next] = takeResolvedValue(argv, i, "--timeout", inlineValue, makeI18nUsageError);
    args.timeout = nonNegativeFloat(value, "--timeout", makeI18nUsageError);
    return next;
  } else if (option === "--retries") {
    const [value, next] = takeResolvedValue(argv, i, "--retries", inlineValue, makeI18nUsageError);
    args.retries = nonNegativeInt(value, "--retries", makeI18nUsageError);
    return next;
  } else if (option === "--retry-backoff") {
    const [value, next] = takeResolvedValue(argv, i, "--retry-backoff", inlineValue, makeI18nUsageError);
    args.retry_backoff = nonNegativeFloat(value, "--retry-backoff", makeI18nUsageError);
    return next;
  } else if (option === "--verbose" || arg === "-v") {
    rejectExplicitFlagValue(option === "--verbose" ? "--verbose" : "-v", inlineValue, makeI18nUsageError);
    // Kept for Python CLI argument parity.
  } else {
    throw makeI18nUsageError(`unrecognized arguments: ${arg}`);
  }
  return i;
}

function parseArgs(argv: string[]): I18nArgs {
  const knownOptions = [
    "--languages",
    "--list",
    "--retranslate-fields",
    "--force",
    "--dry-run",
    "--workers",
    "--timeout",
    "--retries",
    "--retry-backoff",
    "--verbose",
    "--help",
  ];
  const args: I18nArgs = {
    list: false,
    force: false,
    dryRun: false,
    workers: 6,
    timeout: 10,
    retries: 1,
    retry_backoff: 0.5,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      const rest = argv.slice(i + 1);
      if (rest.length > 0) {
        throw makeI18nUsageError(`unrecognized arguments: -- ${rest.join(" ")}`);
      }
      break;
    }
    const resolved = optionToken(arg, knownOptions, makeI18nUsageError);
    const option = resolved?.option ?? arg;
    const inlineValue = resolved?.value;
    if (option === "--help" || arg === "-h") {
      rejectExplicitFlagValue("--help", inlineValue, makeI18nUsageError);
      throw new CliHelpError(usage());
    }
    i = applyI18nOption(argv, i, arg, option, inlineValue, args);
  }
  return args;
}

function targetLanguages(raw: string | undefined): string[] {
  if (!raw) {
    return Object.keys(SUPPORTED_LANGUAGES).sort();
  }
  // Drop empty entries so a trailing comma ("es,") is not reported as an
  // unknown language, and case-fold so "ES" works. Mirrors i18n.py.
  const requested = raw.split(",").map((code) => code.trim()).filter(Boolean);
  const unknown = requested.filter((code) => normalizeLanguageCode(code) === undefined);
  if (unknown.length > 0) {
    throw new Error(`Unknown language code(s): [${unknown.map(pyRepr).join(", ")}]\nRun with --list to see supported languages.`);
  }
  return requested.map((code) => normalizeLanguageCode(code) as string);
}

function retranslateFields(raw: string | undefined): Set<string> | undefined {
  if (!raw) {
    return undefined;
  }
  const requested = raw.split(",").map((field) => field.trim()).filter(Boolean);
  const known = translatableFields();
  const unknown = requested.filter((field) => !known.has(field));
  if (unknown.length > 0) {
    throw makeI18nUsageError(
      `argument --retranslate-fields: unknown or untranslated field(s): ${unknown.map(pyRepr).join(", ")}`,
    );
  }
  return requested.length > 0 ? new Set(requested) : undefined;
}

type GeneratedLanguageData = LanguageData & { failed_fields?: string[] };

/** One result line; "N of M fields" and the failed names when some failed (M12). */
function languageResultLine(code: string, data: GeneratedLanguageData): string {
  const fieldCount = Object.keys(data.fields ?? {}).length;
  const aliasCount = Object.values(data.fields ?? {}).reduce((total, aliases) => total + aliases.length, 0);
  const failed = data.failed_fields ?? [];
  if (failed.length === 0) {
    return `  [${code}] ${data.language_name}: ${fieldCount} fields, ${aliasCount} aliases`;
  }
  return `  [${code}] ${data.language_name}: ${fieldCount} of ${translatableFields().size} fields, `
    + `${aliasCount} aliases; ${failed.length} failed (${failed.join(", ")})`;
}

async function mainWithArgs(argv = process.argv.slice(2)): Promise<number> {
  let args: I18nArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof CliHelpError) {
      logStdout(error.text);
      return 0;
    }
    throw error;
  }

  if (args.list) {
    logStdout(`Supported languages (${Object.keys(SUPPORTED_LANGUAGES).length}):\n`);
    for (const [code, [, name]] of Object.entries(SUPPORTED_LANGUAGES).sort()) {
      const status = load_cached(code) ? "cached" : "not generated";
      logStdout(`  ${code.padEnd(5)}  ${name.padEnd(25)}  [${status}]`);
    }
    return 0;
  }

  const languages = targetLanguages(args.languages);
  const force_fields = retranslateFields(args.retranslateFields);

  if (!args.dryRun) {
    try {
      await ensureTranslatorAvailable();
    } catch (error) {
      logStdout(`ERROR: ${(error as Error).message}`);
      return 1;
    }
  }

  logStdout(`\nGenerating ${languages.length} language(s)...`);
  if (args.dryRun) {
    const cacheDirs = get_all_cache_dirs();
    logStdout(`  Existing cache dirs: ${cacheDirs.length ? cacheDirs.join(", ") : "none"}\n`);
    for (const code of languages) {
      const [, name] = SUPPORTED_LANGUAGES[code] ?? [code, code];
      const cached = load_cached(code);
      const status = cached ? "cached" : "would generate";
      const fieldCount = Object.keys(cached?.fields ?? {}).length;
      logStdout(`  [${code}] ${name}: ${status} (${fieldCount} fields)`);
    }
    logStdout("\nDone.");
    return 0;
  }

  logStdout(`  Cache dir: ${get_cache_dir()}\n`);
  const failures: Array<[string, string]> = [];
  const incomplete: string[] = [];
  let nextLanguage = 0;
  const workerCount = boundedWorkers(args.workers, languages.length);
  async function runWorker(): Promise<void> {
    while (nextLanguage < languages.length) {
      const code = languages[nextLanguage] as string;
      nextLanguage += 1;
    try {
      const data: GeneratedLanguageData = await internalGenerateLanguageAsync(code, {
        force: args.force,
        force_fields,
        timeout: args.timeout,
        retries: args.retries,
        retry_backoff: args.retry_backoff,
      });
      if (data.failed_fields?.length) {
        incomplete.push(code);
      }
      logStdout(languageResultLine(code, data));
    } catch (error) {
      failures.push([code, (error as Error).message]);
      logStdout(`  [${code}] FAILED: ${(error as Error).message}`);
    }
  }
  }
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (incomplete.length > 0) {
    logStdout(`\nIncomplete ${incomplete.length} language(s): ${incomplete.sort().join(", ")}; run again to retry the failed fields.`);
  }
  if (failures.length > 0) {
    logStdout(`\nFailed ${failures.length} language(s):`);
    for (const [code, error] of failures) {
      logStdout(`  [${code}] ${error}`);
    }
    return 1;
  }
  if (incomplete.length > 0) {
    return 2;
  }
  logStdout("\nDone.");
  return 0;
}

export function main(): Promise<number> {
  if (arguments.length > 0) {
    throw new TypeError(`main() takes 0 positional arguments but ${arguments.length} ${arguments.length === 1 ? "was" : "were"} given`);
  }
  installBrokenPipeHandler();
  return mainWithArgs();
}

if (runningAsMain(import.meta.url)) {
  installBrokenPipeHandler();
  mainWithArgs()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = (error as Error).message;
      if (message.startsWith("usage:")) {
        logStdout(message);
        process.exitCode = 0;
      } else if (error instanceof CliUsageError) {
        logStderr(`${usageLine()}\n${I18N_PROG}: error: ${message}`);
        process.exitCode = error.exitCode;
      } else {
        logStdout(`ERROR: ${message}`);
        process.exitCode = 1;
      }
    });
}
