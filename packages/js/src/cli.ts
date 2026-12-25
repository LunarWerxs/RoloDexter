#!/usr/bin/env node
import { once } from "node:events";
import { closeSync, createWriteStream, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import type { WriteStream } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { inspect } from "node:util";

import { stringify as stringifyCsv } from "csv-stringify/sync";

import {
  CliHelpError,
  CliUsageError,
  cliText,
  installBrokenPipeHandler,
  logStderr,
  logStdout,
  nonNegativeInt as sharedNonNegativeInt,
  optionToken as sharedOptionToken,
  parseCliFloat,
  rejectExplicitFlagValue as sharedRejectExplicitFlagValue,
  takeResolvedValue as sharedTakeResolvedValue,
  writeStdout,
} from "./_cli.js";
import { TextSpool, discardTemp, removeOpenTemps, replaceWithTemp, samePath, tempPathFor } from "./_files.js";
import { normalizeLanguageCode } from "./_i18n_cache.js";
import { warningCategory } from "./_models.js";
import { regionProblem } from "./_phone.js";
import { pyRepr, pythonTypeName, setOwnProperty } from "./_pycompat.js";
import { runningAsMain } from "./_runtime.js";
import {
  CanonicalField,
  ContactMapper,
  MappingResult,
  MappingSchema,
  RolodexterError,
  __version__,
} from "./index.js";

const DEFAULT_MAX_JSON_INPUT_BYTES = 50 * 1024 * 1024;
// Matches below this are reported for review. Exact (1.0) and normalized
// (0.95) matches are header-derived and reliable; fuzzy (0.85/0.70) and
// value-shape heuristics (0.60) are guesses worth a human glance.
const REVIEW_CONFIDENCE = 0.95;
const MAX_SUMMARY_COLUMNS = 20;
// Exit code when rows failed but the run was allowed to continue. Distinct
// from 1 (the run itself failed) so a caller can tell "nothing was produced"
// from "output written, but some rows did not make it".
const EXIT_PARTIAL = 2;
// Signals that stop a run -> its exit code (128 + the signal number, as shells
// report it) and the word for it.
const STOP_SIGNALS = [
  ["SIGINT", 130, "interrupted"],
  ["SIGTERM", 143, "terminated"],
  ...(process.platform === "win32" ? [["SIGBREAK", 143, "terminated"] as const] : []), // Ctrl+Break
] as const;
// Mapping is synchronous; a signal is only seen between turns of the event loop.
const ROWS_PER_TURN = 256;
// Accepted --encoding names (case-insensitive) -> the name used in messages.
// UTF-8 always tolerates a leading byte-order mark, as Excel writes one.
const ENCODING_NAMES: ReadonlyMap<string, InputEncoding> = new Map<string, InputEncoding>([
  ["utf-8", "utf-8"],
  ["utf-8-sig", "utf-8"],
  ["utf-16", "utf-16"],
  ["latin-1", "latin-1"],
  ["iso-8859-1", "latin-1"],
  ["cp1252", "cp1252"],
  ["windows-1252", "cp1252"],
]);
const DEFAULT_ENCODING: InputEncoding = "utf-8";
// The delimiter is sniffed from the header line inside this many characters.
const SNIFF_CHARS = 65_536;
const SNIFF_DELIMITERS = [",", ";", "\t", "|"];
// Leading characters a spreadsheet may run as a formula (--csv-safe).
const CSV_FORMULA_PREFIXES = ["=", "+", "-", "@", "\t", "\r"];
const READ_CHUNK_BYTES = 65_536;
// CSV rows handed to csv-stringify, and pieces of text to the output, at a time.
const CSV_ROWS_PER_WRITE = 500;
// First bytes of files that are often passed by mistake: .xlsx (a zip archive)
// and the older .xls. Neither is text, whatever the file is called.
const SPREADSHEET_SIGNATURES = [
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
];
// Value-level warnings, counted over the whole run: category -> message.
const VALUE_WARNINGS = [
  ["phone_normalization", "phone value(s) could not be normalized to E.164; check --region"],
  ["email_validation", "email value(s) do not look like an email address"],
  ["date_ambiguous", "date value(s) are ambiguous (day/month order unknown) and were left as they are"],
  ["embedded_phone_limit", "time(s) an embedded phone limit was reached, so some numbers in free text were not extracted"],
] as const;
// Bytes cp1252 leaves undefined; Python's cp1252 codec rejects them.
const CP1252_UNDEFINED = new Set([0x81, 0x8d, 0x8f, 0x90, 0x9d]);

installBrokenPipeHandler();

type Format = "auto" | "csv" | "json" | "jsonl";
type OnError = "fail" | "skip" | "quarantine";
type InputEncoding = "utf-8" | "utf-16" | "latin-1" | "cp1252";

/** What the CSV reader had to discard, reported in the stderr summary. */
interface ReadStats {
  extraCells: number;
  extraCellRows: number;
}

interface TextInputOptions {
  encoding: InputEncoding;
  delimiter?: string;
  readStats?: ReadStats;
}

interface InputRow {
  kind: "row";
  rowNumber: number;
  data: Record<string, unknown>;
}

interface RowFailure {
  kind: "failure";
  rowNumber: number;
  error: string;
  raw: unknown;
}

interface MapArgs {
  input: string;
  output?: string;
  format: Format;
  inFormat: Format;
  region?: string;
  languages?: string;
  strict: boolean;
  minConfidence: number;
  normalize: boolean;
  embeddedPhones: boolean;
  onError: OnError;
  quarantineOutput?: string;
  maxMaterializedRows: number | null;
  maxJsonInputBytes: number | null;
  keepUnmapped: boolean;
  dedupe: boolean;
  override?: string[];
  schemaOut?: string;
  schemaIn?: string;
  duplicatesOutput?: string;
  encoding: InputEncoding;
  delimiter?: string;
  csvSafe: boolean;
}

interface ExplainArgs {
  header: string;
  value?: string;
  region: string;
  languages?: string;
  override?: string[];
}

interface ProfileArgs {
  input: string;
  inFormat: Format;
  region: string;
  languages?: string;
  override?: string[];
  maxRows: number;
  minConfidence: number;
  embeddedPhones: boolean;
  noNormalize: boolean;
  json: boolean;
  maxJsonInputBytes: number | null;
  encoding: InputEncoding;
  delimiter?: string;
}

function usage(): string {
  return [
    "usage: rolodexter [-h] [--version] {map,explain,profile,fields} ...",
    "",
    "Map messy contact data to a clean canonical schema.",
    "",
    "positional arguments:",
    "  {map,explain,profile,fields}",
    "    map                 Map a CSV/JSON/JSONL file to canonical fields",
    "    explain             Show how a single header resolves",
    "    profile             Report how well a file maps, without writing any",
    "                        output",
    "    fields              List all canonical fields",
    "",
    "options:",
    "  -h, --help            show this help message and exit",
    "  --version             show program's version number and exit",
  ].join("\n");
}

function rootUsageLine(): string {
  return "usage: rolodexter [-h] [--version] {map,explain,profile,fields} ...";
}

function mapUsage(): string {
  return [
    mapUsageLine(),
    "",
    "positional arguments:",
    "  input                 Input file (.csv, .json, or .jsonl)",
    "",
    "options:",
    "  -h, --help            show this help message and exit",
  "  -o, --output OUTPUT   Output file (default: stdout); a .tsv file is written",
    "                        tab-separated",
  "  --format {auto,csv,json,jsonl}",
    "                        Output format (default: infer from -o extension, else",
    "                        json)",
  "  --in-format {auto,csv,json,jsonl}",
    "                        Input format (default: infer from the input file",
    "                        extension)",
    "  --region REGION       Default phone region (ISO-3166 alpha-2)",
    "  --languages LANGUAGES",
    "                        Comma-separated i18n language codes (cached)",
    "  --strict              Fail on any mapping warning",
    "  --min-confidence MIN_CONFIDENCE",
    "                        Drop matches below this confidence (0.0-1.0)",
    "  --no-normalize        Skip value normalization",
    "  --embedded-phones     Also extract phone numbers embedded in free-text",
    "                        values",
  "  --on-error {fail,skip,quarantine}",
    "                        How to handle row-level failures such as malformed",
    "                        JSONL rows or strict normalization errors (default:",
    "                        fail)",
  "  --quarantine-output QUARANTINE_OUTPUT",
    "                        JSONL file for failed raw rows when --on-error",
    "                        quarantine is used (default: <output-or-",
    "                        input>.quarantine.jsonl)",
  "  --max-materialized-rows MAX_MATERIALIZED_ROWS",
    "                        Stop with an error when JSON/CSV output would hold",
    "                        more rows than this; 0 means no limit (default: 0)",
  "  --max-json-input-bytes MAX_JSON_INPUT_BYTES",
    "                        Maximum bytes to read with non-streaming JSON input;",
    "                        use 0 to disable (default: 52428800)",
    "  --keep-unmapped       Carry columns that could not be mapped through to the",
    "                        output under their original header (default: drop",
    "                        them)",
    "  --dedupe              Drop later rows that share an identity key (email,",
    "                        phone or source id) with an earlier row",
    "  --override HEADER=FIELD",
    "                        Force a column to a canonical field, e.g. --override",
    "                        MMERGE3=full_address (repeatable)",
    "  --schema-out PATH     Write the resolved header plan to a JSON file for",
    "                        reuse",
    "  --schema-in PATH      Replay a plan saved by --schema-out so columns route",
    "                        identically to that run",
    "  --duplicates-output PATH",
    "                        JSONL file for the rows --dedupe drops (created on the",
    "                        first duplicate)",
    ...textInputHelp(),
    "  --csv-safe            Prefix CSV output cells that start with =, +, -, @,",
    "                        tab or CR with a single quote so spreadsheets do not",
    "                        run them as formulas",
  ].join("\n");
}

function textInputHelp(): string[] {
  return [
    "  --encoding ENCODING   Input text encoding: utf-8 (default; a byte-order mark",
    "                        is skipped), utf-8-sig, utf-16, latin-1, iso-8859-1,",
    "                        cp1252 or windows-1252",
    "  --delimiter DELIMITER",
    "                        CSV input delimiter: one character, or 'tab' (default:",
    "                        tab for .tsv, else detected from the header line)",
  ];
}

function mapUsageLine(): string {
  return [
    "usage: rolodexter map [-h] [-o OUTPUT] [--format {auto,csv,json,jsonl}]",
    "                      [--in-format {auto,csv,json,jsonl}] [--region REGION]",
    "                      [--languages LANGUAGES] [--strict]",
    "                      [--min-confidence MIN_CONFIDENCE] [--no-normalize]",
    "                      [--embedded-phones] [--on-error {fail,skip,quarantine}]",
    "                      [--quarantine-output QUARANTINE_OUTPUT]",
    "                      [--max-materialized-rows MAX_MATERIALIZED_ROWS]",
    "                      [--max-json-input-bytes MAX_JSON_INPUT_BYTES]",
    "                      [--keep-unmapped] [--dedupe] [--override HEADER=FIELD]",
    "                      [--schema-out PATH] [--schema-in PATH]",
    "                      [--duplicates-output PATH] [--encoding ENCODING]",
    "                      [--delimiter DELIMITER] [--csv-safe]",
    "                      input",
  ].join("\n");
}

function explainUsage(): string {
  return [
    explainUsageLine(),
    "",
    "positional arguments:",
    "  header                The column header to resolve",
    "",
    "options:",
    "  -h, --help            show this help message and exit",
    "  --value VALUE         An example cell value (enables shape heuristics)",
    "  --region REGION       Default phone region",
    "  --languages LANGUAGES",
    "                        Comma-separated i18n language codes (cached)",
    "  --override HEADER=FIELD",
    "                        Force a column to a canonical field (repeatable)",
  ].join("\n");
}

function explainUsageLine(): string {
  return [
    "usage: rolodexter explain [-h] [--value VALUE] [--region REGION]",
    "                          [--languages LANGUAGES] [--override HEADER=FIELD]",
    "                          header",
  ].join("\n");
}

function profileUsage(): string {
  return [
    profileUsageLine(),
    "",
    "positional arguments:",
    "  input                 Input file (.csv, .json, or .jsonl)",
    "",
    "options:",
    "  -h, --help            show this help message and exit",
    "  --in-format {auto,csv,json,jsonl}",
    "                        Input format (default: infer from the input file",
    "                        extension)",
    "  --region REGION       Default phone region (ISO-3166 alpha-2)",
    "  --languages LANGUAGES",
    "                        Comma-separated i18n language codes (cached)",
    "  --override HEADER=FIELD",
    "                        Force a column to a canonical field (repeatable)",
    "  --max-rows MAX_ROWS   Profile at most this many rows; 0 means all (default:",
    "                        0)",
    "  --min-confidence MIN_CONFIDENCE",
    "                        Treat matches below this confidence as unmapped",
    "                        (0.0-1.0)",
    "  --embedded-phones     Also count phone numbers embedded in free-text values",
    "  --no-normalize        Skip value normalization: much faster on a large",
    "                        export, but drops the phone/email/date warning counts",
    "  --json                Emit the profile as JSON",
    "  --max-json-input-bytes MAX_JSON_INPUT_BYTES",
    "                        Maximum bytes to read with non-streaming JSON input; 0",
    "                        disables",
    ...textInputHelp(),
  ].join("\n");
}

function profileUsageLine(): string {
  return [
    "usage: rolodexter profile [-h] [--in-format {auto,csv,json,jsonl}]",
    "                          [--region REGION] [--languages LANGUAGES]",
    "                          [--override HEADER=FIELD] [--max-rows MAX_ROWS]",
    "                          [--min-confidence MIN_CONFIDENCE]",
    "                          [--embedded-phones] [--no-normalize] [--json]",
    "                          [--max-json-input-bytes MAX_JSON_INPUT_BYTES]",
    "                          [--encoding ENCODING] [--delimiter DELIMITER]",
    "                          input",
  ].join("\n");
}

function fieldsUsage(): string {
  return [
    "usage: rolodexter fields [-h]",
    "",
    "options:",
    "  -h, --help  show this help message and exit",
  ].join("\n");
}

function usageError(usageText: string, prog: string, message: string): CliUsageError {
  return new CliUsageError(`${usageText}\n${prog}: error: ${message}`);
}

function parseLanguages(raw: string | undefined): string[] | undefined {
  if (!raw) {
    return undefined;
  }
  const languages = raw.split(",").map((item) => item.trim()).filter(Boolean);
  return languages.length > 0 ? languages : undefined;
}

function detectFormat(path: string | undefined, explicit: Format): Exclude<Format, "auto"> {
  if (explicit !== "auto") {
    return explicit;
  }
  const low = (path ?? "").toLowerCase();
  if (low.endsWith(".jsonl") || low.endsWith(".ndjson")) {
    return "jsonl";
  }
  if (low.endsWith(".json")) {
    return "json";
  }
  return "csv";
}

function optionalLimit(value: number): number | null {
  return value === 0 ? null : value;
}

function asNonNegativeInt(raw: string, option: string, usageText: string, prog: string): number {
  return sharedNonNegativeInt(raw, option, (message) => usageError(usageText, prog, message));
}

function asFloat(raw: string, option: string, usageText: string, prog: string): number {
  return parseCliFloat(raw, option, "float", (message) => usageError(usageText, prog, message));
}

function resolvedHelpOption(arg: string, usageText: string, prog: string): boolean {
  if (arg === "-h") {
    return true;
  }
  if (!arg.startsWith("--") || arg === "--") {
    return false;
  }
  const equalsAt = arg.indexOf("=");
  const raw = equalsAt === -1 ? arg : arg.slice(0, equalsAt);
  if (!"--help".startsWith(raw) || raw === "--") {
    return false;
  }
  if (equalsAt !== -1) {
    throw usageError(usageText, prog, `argument --help: ignored explicit argument ${pyRepr(arg.slice(equalsAt + 1))}`);
  }
  return true;
}

function resolvedVersionOption(arg: string, usageText: string, prog: string): boolean {
  if (!arg.startsWith("--") || arg === "--") {
    return false;
  }
  const equalsAt = arg.indexOf("=");
  const raw = equalsAt === -1 ? arg : arg.slice(0, equalsAt);
  if (!"--version".startsWith(raw) || raw === "--") {
    return false;
  }
  if (equalsAt !== -1) {
    throw usageError(usageText, prog, `argument --version: ignored explicit argument ${pyRepr(arg.slice(equalsAt + 1))}`);
  }
  return true;
}

function parseOverrides(raw: string[] | undefined): Record<string, string> | undefined {
  if (!raw || raw.length === 0) {
    return undefined;
  }
  const overrides: Record<string, string> = {};
  const valid = new Set(Object.values(CanonicalField).map((field) => field.value));
  for (const entry of raw) {
    const equalsAt = entry.indexOf("=");
    const hasSeparator = equalsAt !== -1;
    const header = (hasSeparator ? entry.slice(0, equalsAt) : entry).trim();
    const canonical = (hasSeparator ? entry.slice(equalsAt + 1) : "").trim();
    if (!hasSeparator || !header || !canonical) {
      throw new Error(`--override expects HEADER=canonical_field, got ${pyRepr(entry)}`);
    }
    if (!valid.has(canonical)) {
      throw new Error(`--override ${pyRepr(entry)}: ${pyRepr(canonical)} is not a canonical field (run 'rolodexter fields' to list them)`);
    }
    setOwnProperty(overrides, header, canonical);
  }
  return overrides;
}

interface BuildMapperArgs {
  region?: string;
  languages?: string;
  normalize?: boolean;
  strict?: boolean;
  minConfidence?: number;
  override?: string[];
}

function buildMapper(args: BuildMapperArgs): ContactMapper {
  const languages = parseLanguages(args.languages);
  const mapper = new ContactMapper({
    default_region: args.region ?? "US",
    languages,
    normalize: args.normalize ?? true,
    strict: args.strict ?? false,
    confidence_threshold: args.minConfidence ?? 0,
    overrides: parseOverrides(args.override),
  });
  reportLanguages(mapper, languages);
  return mapper;
}

/**
 * Say which requested languages are not in effect. The library emits this as a
 * process event, but a command-line user has no listener, and the only other
 * sign is that localized headers go unmatched.
 */
function reportLanguages(mapper: ContactMapper, languages: string[] | undefined): void {
  const loaded = new Set(mapper.registry.loaded_languages);
  const missing = new Set<string>();
  const unknown = new Set<string>();
  for (const raw of languages ?? []) {
    const code = normalizeLanguageCode(raw);
    if (code === undefined) {
      unknown.add(raw);
    } else if (!loaded.has(code)) {
      missing.add(code);
    }
  }
  if (missing.size > 0) {
    logStderr(
      `warning: no generated aliases for language(s) ${[...missing].join(", ")}, so headers in them are not recognized; generate them once with: rolodexter-i18n --languages ${[...missing].join(",")}`,
    );
  }
  if (unknown.size > 0) {
    logStderr(
      `warning: unsupported language code(s) ${[...unknown].map(pyRepr).join(", ")} ignored; 'rolodexter-i18n --list' shows the supported ones`,
    );
  }
}

function rejectExplicitFlagValue(option: string, value: string | undefined, usageText: string, prog: string): void {
  sharedRejectExplicitFlagValue(option, value, (message) => usageError(usageText, prog, message));
}

function fileNotFoundMessage(path: string): string {
  if (process.platform === "win32") {
    return `[WinError 2] The system cannot find the file specified: ${pyRepr(path)}`;
  }
  return `[Errno 2] No such file or directory: ${pyRepr(path)}`;
}

function optionToken(
  arg: string,
  known: string[],
  usageText: string,
  prog: string,
): { option: string; value?: string } | undefined {
  return sharedOptionToken(
    arg,
    known,
    (message) => usageError(usageText, prog, message),
    (fullArg, raw) => (
      (prog === "rolodexter map" || prog === "rolodexter explain") && raw.startsWith("--")
        ? usageError(rootUsageLine(), "rolodexter", `unrecognized arguments: ${fullArg}`)
        : usageError(usageText, prog, `unrecognized arguments: ${fullArg}`)
    ),
  );
}

function takeResolvedValue(argv: string[], index: number, option: string, value: string | undefined, usageText: string, prog: string): [string, number] {
  return sharedTakeResolvedValue(argv, index, option, value, (message) => usageError(usageText, prog, message));
}

function validateFormat(value: string, option: string, usageText: string, prog: string): Format {
  if (["auto", "csv", "json", "jsonl"].includes(value)) {
    return value as Format;
  }
  throw usageError(usageText, prog, `argument ${option}: invalid choice: ${pyRepr(value)} (choose from auto, csv, json, jsonl)`);
}

function validateOnError(value: string): OnError {
  if (["fail", "skip", "quarantine"].includes(value)) {
    return value as OnError;
  }
  throw usageError(mapUsageLine(), "rolodexter map", `argument --on-error: invalid choice: ${pyRepr(value)} (choose from fail, skip, quarantine)`);
}

/** --region: a known country code, in any case, or empty for none. */
function validateRegion(raw: string, usageText: string, prog: string): string {
  const problem = regionProblem(raw);
  if (problem !== undefined) {
    throw usageError(usageText, prog, `argument --region: ${problem}`);
  }
  return raw.toUpperCase();
}

/** --encoding: one of ENCODING_NAMES, case-insensitive (argparse type error text). */
function validateEncoding(raw: string, usageText: string, prog: string): InputEncoding {
  const name = ENCODING_NAMES.get(raw.toLowerCase());
  if (name === undefined) {
    throw usageError(usageText, prog, `argument --encoding: unsupported encoding ${pyRepr(raw)} (choose from ${[...ENCODING_NAMES.keys()].join(", ")})`);
  }
  return name;
}

/** --delimiter: one character, or the word 'tab'. */
function validateDelimiter(raw: string, usageText: string, prog: string): string {
  if (raw.toLowerCase() === "tab") {
    return "\t";
  }
  // Python counts code points; a lone astral character is one character there.
  if ([...raw].length !== 1 || "\"\r\n".includes(raw)) {
    throw usageError(usageText, prog, `argument --delimiter: expected one character or 'tab', got ${pyRepr(raw)}`);
  }
  return raw;
}

/** Handle one `rolodexter map` CLI token, mutating `args`/`positional`/`unknownShortOptions` in place. Returns the loop index to resume from. */
function applyMapOption(
  argv: string[],
  i: number,
  arg: string,
  knownOptions: string[],
  args: MapArgs,
  positional: string[],
  unknownShortOptions: string[],
): number {
  const resolved = optionToken(arg, knownOptions, mapUsageLine(), "rolodexter map");
  const option = resolved?.option ?? arg;
  const inlineValue = resolved?.value;
  if (arg === "-o" || option === "--output") {
    const [value, next] = arg === "-o"
      ? takeResolvedValue(argv, i, "-o", undefined, mapUsageLine(), "rolodexter map")
      : takeResolvedValue(argv, i, "--output", inlineValue, mapUsageLine(), "rolodexter map");
    args.output = value;
    return next;
  } else if (arg.startsWith("-o") && arg.length > 2 && !arg.startsWith("--")) {
    args.output = arg.slice(2);
  } else if (option === "--format") {
    const [value, next] = takeResolvedValue(argv, i, "--format", inlineValue, mapUsageLine(), "rolodexter map");
    args.format = validateFormat(value, "--format", mapUsageLine(), "rolodexter map");
    return next;
  } else if (option === "--in-format") {
    const [value, next] = takeResolvedValue(argv, i, "--in-format", inlineValue, mapUsageLine(), "rolodexter map");
    args.inFormat = validateFormat(value, "--in-format", mapUsageLine(), "rolodexter map");
    return next;
  } else if (option === "--region") {
    const [value, next] = takeResolvedValue(argv, i, "--region", inlineValue, mapUsageLine(), "rolodexter map");
    args.region = validateRegion(value, mapUsageLine(), "rolodexter map");
    return next;
  } else if (option === "--languages") {
    const [value, next] = takeResolvedValue(argv, i, "--languages", inlineValue, mapUsageLine(), "rolodexter map");
    args.languages = value;
    return next;
  } else if (option === "--strict") {
    rejectExplicitFlagValue("--strict", inlineValue, mapUsageLine(), "rolodexter map");
    args.strict = true;
  } else if (option === "--min-confidence") {
    const [value, next] = takeResolvedValue(argv, i, "--min-confidence", inlineValue, mapUsageLine(), "rolodexter map");
    args.minConfidence = asFloat(value, "--min-confidence", mapUsageLine(), "rolodexter map");
    return next;
  } else if (option === "--no-normalize") {
    rejectExplicitFlagValue("--no-normalize", inlineValue, mapUsageLine(), "rolodexter map");
    args.normalize = false;
  } else if (option === "--embedded-phones") {
    rejectExplicitFlagValue("--embedded-phones", inlineValue, mapUsageLine(), "rolodexter map");
    args.embeddedPhones = true;
  } else {
    return applyMapOptionTail(argv, i, arg, option, inlineValue, args, positional, unknownShortOptions);
  }
  return i;
}

/** The remainder of `applyMapOption`'s option table, split out so neither half carries the whole
 * option count in its own complexity score. Takes `option`/`inlineValue` already resolved by the
 * caller so `optionToken` runs exactly once per argument, same as before the split. */
function applyMapOptionTail(
  argv: string[],
  i: number,
  arg: string,
  option: string,
  inlineValue: string | undefined,
  args: MapArgs,
  positional: string[],
  unknownShortOptions: string[],
): number {
  if (option === "--on-error") {
    const [value, next] = takeResolvedValue(argv, i, "--on-error", inlineValue, mapUsageLine(), "rolodexter map");
    args.onError = validateOnError(value);
    return next;
  } else if (option === "--quarantine-output") {
    const [value, next] = takeResolvedValue(argv, i, "--quarantine-output", inlineValue, mapUsageLine(), "rolodexter map");
    args.quarantineOutput = value;
    return next;
  } else if (option === "--max-materialized-rows") {
    const [value, next] = takeResolvedValue(argv, i, "--max-materialized-rows", inlineValue, mapUsageLine(), "rolodexter map");
    args.maxMaterializedRows = optionalLimit(asNonNegativeInt(value, "--max-materialized-rows", mapUsageLine(), "rolodexter map"));
    return next;
  } else if (option === "--max-json-input-bytes") {
    const [value, next] = takeResolvedValue(argv, i, "--max-json-input-bytes", inlineValue, mapUsageLine(), "rolodexter map");
    args.maxJsonInputBytes = optionalLimit(asNonNegativeInt(value, "--max-json-input-bytes", mapUsageLine(), "rolodexter map"));
    return next;
  } else if (option === "--keep-unmapped") {
    rejectExplicitFlagValue("--keep-unmapped", inlineValue, mapUsageLine(), "rolodexter map");
    args.keepUnmapped = true;
  } else if (option === "--dedupe") {
    rejectExplicitFlagValue("--dedupe", inlineValue, mapUsageLine(), "rolodexter map");
    args.dedupe = true;
  } else if (option === "--override") {
    const [value, next] = takeResolvedValue(argv, i, "--override", inlineValue, mapUsageLine(), "rolodexter map");
    (args.override ??= []).push(value);
    return next;
  } else if (option === "--schema-out") {
    const [value, next] = takeResolvedValue(argv, i, "--schema-out", inlineValue, mapUsageLine(), "rolodexter map");
    args.schemaOut = value;
    return next;
  } else if (option === "--schema-in") {
    const [value, next] = takeResolvedValue(argv, i, "--schema-in", inlineValue, mapUsageLine(), "rolodexter map");
    args.schemaIn = value;
    return next;
  } else if (option === "--duplicates-output") {
    const [value, next] = takeResolvedValue(argv, i, "--duplicates-output", inlineValue, mapUsageLine(), "rolodexter map");
    args.duplicatesOutput = value;
    return next;
  } else if (option === "--encoding") {
    const [value, next] = takeResolvedValue(argv, i, "--encoding", inlineValue, mapUsageLine(), "rolodexter map");
    args.encoding = validateEncoding(value, mapUsageLine(), "rolodexter map");
    return next;
  } else if (option === "--delimiter") {
    const [value, next] = takeResolvedValue(argv, i, "--delimiter", inlineValue, mapUsageLine(), "rolodexter map");
    args.delimiter = validateDelimiter(value, mapUsageLine(), "rolodexter map");
    return next;
  } else if (option === "--csv-safe") {
    rejectExplicitFlagValue("--csv-safe", inlineValue, mapUsageLine(), "rolodexter map");
    args.csvSafe = true;
  } else if (option === "--help" || arg === "-h") {
    rejectExplicitFlagValue("--help", inlineValue, mapUsageLine(), "rolodexter map");
    throw new CliHelpError(mapUsage());
  } else if (arg.startsWith("-")) {
    if (/^-[^-]/.test(arg) && positional.length === 0) {
      unknownShortOptions.push(arg);
      return i;
    }
    throw usageError(mapUsageLine(), "rolodexter map", `unrecognized arguments: ${arg}`);
  } else {
    positional.push(arg);
  }
  return i;
}

function parseMapArgs(argv: string[]): MapArgs {
  const positional: string[] = [];
  const unknownShortOptions: string[] = [];
  const knownOptions = [
    "--output",
    "--format",
    "--in-format",
    "--region",
    "--languages",
    "--strict",
    "--min-confidence",
    "--no-normalize",
    "--embedded-phones",
    "--on-error",
    "--quarantine-output",
    "--max-materialized-rows",
    "--max-json-input-bytes",
    "--keep-unmapped",
    "--dedupe",
    "--override",
    "--schema-out",
    "--schema-in",
    "--duplicates-output",
    "--encoding",
    "--delimiter",
    "--csv-safe",
    "--help",
  ];
  const args: MapArgs = {
    input: "",
    format: "auto",
    inFormat: "auto",
    strict: false,
    minConfidence: 0,
    normalize: true,
    embeddedPhones: false,
    onError: "fail",
    maxMaterializedRows: null,
    maxJsonInputBytes: DEFAULT_MAX_JSON_INPUT_BYTES,
    keepUnmapped: false,
    dedupe: false,
    encoding: DEFAULT_ENCODING,
    csvSafe: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    i = applyMapOption(argv, i, arg, knownOptions, args, positional, unknownShortOptions);
  }

  if (positional.length === 0) {
    throw usageError(mapUsageLine(), "rolodexter map", "the following arguments are required: input");
  }
  if (unknownShortOptions.length > 0) {
    throw usageError(rootUsageLine(), "rolodexter", `unrecognized arguments: ${unknownShortOptions.join(" ")}`);
  }
  if (positional.length > 1) {
    throw usageError(mapUsageLine(), "rolodexter map", `unrecognized arguments: ${positional.slice(1).join(" ")}`);
  }
  if (args.quarantineOutput && args.onError !== "quarantine") {
    throw new Error("--quarantine-output requires --on-error quarantine");
  }
  if (args.duplicatesOutput && !args.dedupe) {
    throw new Error("--duplicates-output requires --dedupe");
  }
  if (!Number.isFinite(args.minConfidence) || args.minConfidence < 0 || args.minConfidence > 1) {
    throw new Error("confidence_threshold must be between 0.0 and 1.0");
  }
  args.input = positional[0] ?? "";
  if (args.output === "") {
    args.output = undefined;
  }
  if (args.quarantineOutput === "") {
    args.quarantineOutput = undefined;
  }
  if (args.duplicatesOutput === "") {
    args.duplicatesOutput = undefined;
  }
  return args;
}

function parseExplainArgs(argv: string[]): ExplainArgs {
  const positional: string[] = [];
  const unknownShortOptions: string[] = [];
  const knownOptions = ["--value", "--region", "--languages", "--override", "--help"];
  const args: ExplainArgs = { header: "", region: "US" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const resolved = optionToken(arg, knownOptions, explainUsageLine(), "rolodexter explain");
    const option = resolved?.option ?? arg;
    const inlineValue = resolved?.value;
    if (option === "--value") {
      const [value, next] = takeResolvedValue(argv, i, "--value", inlineValue, explainUsageLine(), "rolodexter explain");
      args.value = value;
      i = next;
    } else if (option === "--region") {
      const [value, next] = takeResolvedValue(argv, i, "--region", inlineValue, explainUsageLine(), "rolodexter explain");
      args.region = validateRegion(value, explainUsageLine(), "rolodexter explain");
      i = next;
    } else if (option === "--languages") {
      const [value, next] = takeResolvedValue(argv, i, "--languages", inlineValue, explainUsageLine(), "rolodexter explain");
      args.languages = value;
      i = next;
    } else if (option === "--override") {
      const [value, next] = takeResolvedValue(argv, i, "--override", inlineValue, explainUsageLine(), "rolodexter explain");
      (args.override ??= []).push(value);
      i = next;
    } else if (option === "--help" || arg === "-h") {
      rejectExplicitFlagValue("--help", inlineValue, explainUsageLine(), "rolodexter explain");
      throw new CliHelpError(explainUsage());
    } else if (arg.startsWith("-")) {
      if (/^-[^-]/.test(arg) && positional.length === 0) {
        unknownShortOptions.push(arg);
        continue;
      }
      throw usageError(explainUsageLine(), "rolodexter explain", `unrecognized arguments: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length === 0) {
    throw usageError(explainUsageLine(), "rolodexter explain", "the following arguments are required: header");
  }
  if (unknownShortOptions.length > 0) {
    throw usageError(rootUsageLine(), "rolodexter", `unrecognized arguments: ${unknownShortOptions.join(" ")}`);
  }
  if (positional.length > 1) {
    throw usageError(explainUsageLine(), "rolodexter explain", `unrecognized arguments: ${positional.slice(1).join(" ")}`);
  }
  args.header = positional[0] ?? "";
  return args;
}

/** Handle one `rolodexter profile` CLI token, mutating `args`/`positional`/`unknownShortOptions` in place. Returns the loop index to resume from. */
function applyProfileOption(
  argv: string[],
  i: number,
  arg: string,
  knownOptions: string[],
  args: ProfileArgs,
  positional: string[],
  unknownShortOptions: string[],
): number {
  const resolved = optionToken(arg, knownOptions, profileUsageLine(), "rolodexter profile");
  const option = resolved?.option ?? arg;
  const inlineValue = resolved?.value;
  if (option === "--in-format") {
    const [value, next] = takeResolvedValue(argv, i, "--in-format", inlineValue, profileUsageLine(), "rolodexter profile");
    args.inFormat = validateFormat(value, "--in-format", profileUsageLine(), "rolodexter profile");
    return next;
  } else if (option === "--region") {
    const [value, next] = takeResolvedValue(argv, i, "--region", inlineValue, profileUsageLine(), "rolodexter profile");
    args.region = validateRegion(value, profileUsageLine(), "rolodexter profile");
    return next;
  } else if (option === "--languages") {
    const [value, next] = takeResolvedValue(argv, i, "--languages", inlineValue, profileUsageLine(), "rolodexter profile");
    args.languages = value;
    return next;
  } else if (option === "--override") {
    const [value, next] = takeResolvedValue(argv, i, "--override", inlineValue, profileUsageLine(), "rolodexter profile");
    (args.override ??= []).push(value);
    return next;
  } else if (option === "--max-rows") {
    const [value, next] = takeResolvedValue(argv, i, "--max-rows", inlineValue, profileUsageLine(), "rolodexter profile");
    args.maxRows = asNonNegativeInt(value, "--max-rows", profileUsageLine(), "rolodexter profile");
    return next;
  } else if (option === "--min-confidence") {
    const [value, next] = takeResolvedValue(argv, i, "--min-confidence", inlineValue, profileUsageLine(), "rolodexter profile");
    args.minConfidence = asFloat(value, "--min-confidence", profileUsageLine(), "rolodexter profile");
    return next;
  } else if (option === "--embedded-phones") {
    rejectExplicitFlagValue("--embedded-phones", inlineValue, profileUsageLine(), "rolodexter profile");
    args.embeddedPhones = true;
  } else if (option === "--no-normalize") {
    rejectExplicitFlagValue("--no-normalize", inlineValue, profileUsageLine(), "rolodexter profile");
    args.noNormalize = true;
  } else if (option === "--json") {
    rejectExplicitFlagValue("--json", inlineValue, profileUsageLine(), "rolodexter profile");
    args.json = true;
  } else if (option === "--max-json-input-bytes") {
    const [value, next] = takeResolvedValue(argv, i, "--max-json-input-bytes", inlineValue, profileUsageLine(), "rolodexter profile");
    args.maxJsonInputBytes = optionalLimit(asNonNegativeInt(value, "--max-json-input-bytes", profileUsageLine(), "rolodexter profile"));
    return next;
  } else if (option === "--encoding") {
    const [value, next] = takeResolvedValue(argv, i, "--encoding", inlineValue, profileUsageLine(), "rolodexter profile");
    args.encoding = validateEncoding(value, profileUsageLine(), "rolodexter profile");
    return next;
  } else if (option === "--delimiter") {
    const [value, next] = takeResolvedValue(argv, i, "--delimiter", inlineValue, profileUsageLine(), "rolodexter profile");
    args.delimiter = validateDelimiter(value, profileUsageLine(), "rolodexter profile");
    return next;
  } else if (option === "--help" || arg === "-h") {
    rejectExplicitFlagValue("--help", inlineValue, profileUsageLine(), "rolodexter profile");
    throw new CliHelpError(profileUsage());
  } else if (arg.startsWith("-")) {
    if (/^-[^-]/.test(arg) && positional.length === 0) {
      unknownShortOptions.push(arg);
      return i;
    }
    throw usageError(profileUsageLine(), "rolodexter profile", `unrecognized arguments: ${arg}`);
  } else {
    positional.push(arg);
  }
  return i;
}

function parseProfileArgs(argv: string[]): ProfileArgs {
  const positional: string[] = [];
  const unknownShortOptions: string[] = [];
  const knownOptions = [
    "--in-format",
    "--region",
    "--languages",
    "--override",
    "--max-rows",
    "--min-confidence",
    "--embedded-phones",
    "--no-normalize",
    "--json",
    "--max-json-input-bytes",
    "--encoding",
    "--delimiter",
    "--help",
  ];
  const args: ProfileArgs = {
    input: "",
    inFormat: "auto",
    region: "US",
    maxRows: 0,
    minConfidence: 0,
    embeddedPhones: false,
    noNormalize: false,
    json: false,
    maxJsonInputBytes: DEFAULT_MAX_JSON_INPUT_BYTES,
    encoding: DEFAULT_ENCODING,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    i = applyProfileOption(argv, i, arg, knownOptions, args, positional, unknownShortOptions);
  }
  if (positional.length === 0) {
    throw usageError(profileUsageLine(), "rolodexter profile", "the following arguments are required: input");
  }
  if (unknownShortOptions.length > 0) {
    throw usageError(rootUsageLine(), "rolodexter", `unrecognized arguments: ${unknownShortOptions.join(" ")}`);
  }
  if (positional.length > 1) {
    throw usageError(profileUsageLine(), "rolodexter profile", `unrecognized arguments: ${positional.slice(1).join(" ")}`);
  }
  args.input = positional[0] ?? "";
  return args;
}

/**
 * Incremental CSV parser with Python csv.reader's default-dialect rules.
 *
 * Text arrives in chunks and each call returns the records completed so far,
 * so a large export is parsed in constant memory instead of being read into
 * one string and split into a whole-file array first. The two one-character
 * lookaheads (a doubled quote inside a quoted field, and CRLF) are carried
 * across chunk boundaries as pending state.
 */
class PythonCsvParser {
  private record: string[] = [];
  private field = "";
  private inQuotes = false;
  private atFieldStart = true;
  private recordStarted = false;
  /** A `"` closed or escaped a quoted field; the next character decides which. */
  private quotePending = false;
  /** A `\r` ended a record; a `\n` right after it belongs to the same line break. */
  private skipLineFeed = false;

  constructor(private readonly delimiter = ",") {}

  push(text: string): string[][] {
    const records: string[][] = [];
    let { record, field, inQuotes, atFieldStart, recordStarted, quotePending, skipLineFeed } = this;

    for (let i = 0; i < text.length; i += 1) {
      const char = text[i] ?? "";
      if (skipLineFeed) {
        skipLineFeed = false;
        if (char === "\n") {
          continue;
        }
      }
      if (quotePending) {
        quotePending = false;
        if (char === "\"") {
          field += "\"";
          continue;
        }
        inQuotes = false;
      }
      if (inQuotes) {
        if (char === "\"") {
          quotePending = true;
        } else {
          field += char;
        }
        recordStarted = true;
        continue;
      }

      if (char === "\"" && atFieldStart) {
        inQuotes = true;
        atFieldStart = false;
        recordStarted = true;
      } else if (char === this.delimiter) {
        record.push(field);
        field = "";
        atFieldStart = true;
        recordStarted = true;
      } else if (char === "\r" || char === "\n") {
        skipLineFeed = char === "\r";
        // A line with no characters at all is an empty record, as csv.reader
        // yields [] for it; a line holding only "" is one empty cell.
        if (recordStarted || record.length > 0 || field) {
          record.push(field);
        }
        records.push(record);
        record = [];
        field = "";
        atFieldStart = true;
        recordStarted = false;
      } else {
        field += char;
        atFieldStart = false;
        recordStarted = true;
      }
    }

    this.record = record;
    this.field = field;
    this.inQuotes = inQuotes;
    this.atFieldStart = atFieldStart;
    this.recordStarted = recordStarted;
    this.quotePending = quotePending;
    this.skipLineFeed = skipLineFeed;
    return records;
  }

  /** Flush the final record when the text did not end with a line break. */
  end(): string[][] {
    if (this.quotePending) {
      this.quotePending = false;
      this.inQuotes = false;
    }
    if (this.recordStarted || this.field || this.record.length > 0 || this.inQuotes) {
      const record = [...this.record, this.field];
      this.record = [];
      this.field = "";
      this.recordStarted = false;
      this.inQuotes = false;
      return [record];
    }
    return [];
  }
}

function decodeErrorMessage(path: string, encoding: InputEncoding): string {
  return `cannot decode ${path} as ${encoding} text; pass --encoding with the file's real encoding (e.g. --encoding cp1252)`;
}

/**
 * Incremental strict decoder for the --encoding names. Undecodable bytes
 * throw (the caller turns that into one message naming --encoding) instead
 * of becoming replacement characters. A UTF-8 byte-order mark is dropped;
 * UTF-16 follows its byte-order mark, little-endian without one, like
 * Python's utf-16 codec.
 */
class InputDecoder {
  #decoder: TextDecoder | undefined;
  #started = false;

  constructor(private readonly encoding: InputEncoding) {}

  decode(bytes: Uint8Array, final: boolean): string {
    if (this.encoding === "latin-1") {
      return Buffer.from(bytes).toString("latin1");
    }
    if (this.encoding === "cp1252" && bytes.some((byte) => CP1252_UNDEFINED.has(byte))) {
      throw new TypeError("undefined cp1252 byte");
    }
    if (!this.#started) {
      this.#started = true;
      const label = this.encoding === "utf-16"
        ? (bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-16le")
        : this.encoding === "cp1252" ? "windows-1252" : "utf-8";
      this.#decoder = new TextDecoder(label, { fatal: true });
    }
    return this.#decoder?.decode(bytes, { stream: !final }) ?? "";
  }
}

/** Yield the decoded text of *path* chunk by chunk, read synchronously. */
function* readTextChunks(path: string, encoding: InputEncoding): Generator<string> {
  const decoder = new InputDecoder(encoding);
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(READ_CHUNK_BYTES);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      let text: string;
      try {
        text = decoder.decode(buffer.subarray(0, read), read === 0);
      } catch {
        throw new Error(decodeErrorMessage(path, encoding));
      }
      if (text) {
        yield text;
      }
      if (read === 0) {
        return;
      }
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Pick the delimiter of a CSV header line: count `,`, `;`, tab and `|`
 * outside double quotes up to the first line break; the most frequent wins.
 * None found, or a tie, means comma. The Python CLI runs the identical
 * algorithm.
 */
function sniffDelimiter(text: string): string {
  const counts = new Map<string, number>(SNIFF_DELIMITERS.map((delim): [string, number] => [delim, 0]));
  let inQuotes = false;
  for (const char of text) {
    if (char === "\"") {
      inQuotes = !inQuotes;
    } else if (inQuotes) {
      continue;
    } else if (char === "\r" || char === "\n") {
      break;
    } else if (counts.has(char)) {
      counts.set(char, (counts.get(char) ?? 0) + 1);
    }
  }
  const best = Math.max(...counts.values());
  const winners = [...counts.entries()].filter(([, count]) => count === best);
  return best === 0 || winners.length > 1 ? "," : (winners[0]?.[0] ?? ",");
}

/** Yield CSV records one at a time while the file is read. */
function* readCsvRecords(path: string, options: TextInputOptions): Generator<string[]> {
  const chunks = readTextChunks(path, options.encoding);
  let delimiter = options.delimiter ?? (path.toLowerCase().endsWith(".tsv") ? "\t" : undefined);
  let pending = "";
  if (delimiter === undefined) {
    // Buffer just enough text to sniff the header line, as Python reads it.
    // (Manual next(): a for-of `break` would close the generator and file.)
    while (pending.length < SNIFF_CHARS) {
      const next = chunks.next();
      if (next.done) {
        break;
      }
      pending += next.value;
    }
    delimiter = sniffDelimiter(pending.slice(0, SNIFF_CHARS));
  }
  const parser = new PythonCsvParser(delimiter);
  if (pending) {
    yield* parser.push(pending);
  }
  for (const chunk of chunks) {
    yield* parser.push(chunk);
  }
  yield* parser.end();
}

function csvRecordLineSpan(record: string[]): number {
  return 1 + record.reduce((total, field) => total + (field.match(/\r\n|\r|\n/g)?.length ?? 0), 0);
}

/**
 * Return unique header names, suffixing repeats, plus how many were renamed.
 *
 * A CSV reader that keeps only the last value for a repeated column name
 * silently loses the first one before the mapper ever sees it. Renaming the
 * repeats to `Email__2` keeps both values and lets the mapper's own
 * collision handling merge them into a list, which is the documented
 * behavior for two headers that mean the same field. A suffix that would
 * repeat another column's own name is skipped.
 *
 * The third item maps each renamed key back to its column name: "Address__2"
 * is only the row's key for a second "Address" column, and read as a header it
 * would mean address line 2.
 */
function dedupeHeaders(rawHeaders: string[]): [string[], number, Map<string, string>] {
  const names = rawHeaders.map((header, index) => (header ?? "").trim() || `column_${index + 1}`);
  const taken = new Set(names);
  const seen = new Map<string, number>();
  const aliases = new Map<string, string>();
  const out = names.map((original) => {
    let name = original;
    let count = (seen.get(original) ?? 0) + 1;
    if (count > 1) {
      while (taken.has(`${original}__${count}`)) {
        count += 1;
      }
      name = `${original}__${count}`;
      taken.add(name);
      aliases.set(name, original);
    }
    seen.set(original, count);
    return name;
  });
  return [out, aliases.size, aliases];
}

/**
 * True if the first CSV row looks like a contact rather than column names.
 *
 * Row 1 is treated as data when at least one cell parses as an email, a
 * phone number or a URL - things that are values, never column names.
 */
function looksLikeDataNotHeaders(headers: string[], mapper: ContactMapper, defaultRegion?: string): boolean {
  if (headers.length === 0) {
    return false;
  }
  for (const header of headers) {
    const cell = (header ?? "").trim();
    if (!cell) {
      continue;
    }
    const match = mapper.identify("__header_probe__", { value: cell, default_region: defaultRegion });
    if (match.strategy === "heuristic" && ["email", "phone", "website"].includes(match.canonical)) {
      return true;
    }
  }
  return false;
}

const JSON_NAN_SENTINEL = "\u0000rolodexter.nan\u0000";
const JSON_INF_SENTINEL = "\u0000rolodexter.inf\u0000";
const JSON_NEG_INF_SENTINEL = "\u0000rolodexter.neg_inf\u0000";

function isJsonConstantBoundary(char: string | undefined): boolean {
  return char === undefined || !/[A-Za-z0-9_$]/.test(char);
}

/** The bare constant token starting at `raw[i]`, or undefined when none does. */
function matchJsonConstant(raw: string, i: number): { sentinel: string; length: number } | undefined {
  const char = raw[i];
  if (char !== "-" && char !== "I" && char !== "N") {
    return undefined;
  }
  if (!isJsonConstantBoundary(i > 0 ? raw[i - 1] : undefined)) {
    return undefined;
  }
  const candidates: Array<[string, string]> = [
    ["-Infinity", JSON_NEG_INF_SENTINEL],
    ["Infinity", JSON_INF_SENTINEL],
    ["NaN", JSON_NAN_SENTINEL],
  ];
  for (const [token, sentinel] of candidates) {
    if (raw.startsWith(token, i) && isJsonConstantBoundary(raw[i + token.length])) {
      return { sentinel, length: token.length };
    }
  }
  return undefined;
}

/** Index just past the string literal whose opening quote is at `raw[start]`. */
function skipJsonString(raw: string, start: number): number {
  let i = start + 1;
  while (i < raw.length && raw[i] !== "\"") {
    i += raw[i] === "\\" ? 2 : 1;
  }
  return i + 1;
}

/**
 * Swap bare NaN / Infinity / -Infinity tokens (outside strings) for sentinel
 * strings JSON.parse accepts. Returns `raw` itself when nothing was swapped.
 *
 * The output is assembled from slices between matches: appending one
 * character at a time built a rope node per input character, which on a
 * 24 MB file cost over a second and hundreds of MB before JSON.parse ran.
 */
function replacePythonJsonConstants(raw: string): string {
  const parts: string[] = [];
  let copiedTo = 0;
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "\"") {
      i = skipJsonString(raw, i);
      continue;
    }
    const match = matchJsonConstant(raw, i);
    if (match === undefined) {
      i += 1;
      continue;
    }
    parts.push(raw.slice(copiedTo, i), JSON.stringify(match.sentinel));
    i += match.length;
    copiedTo = i;
  }
  if (parts.length === 0) {
    return raw;
  }
  parts.push(raw.slice(copiedTo));
  return parts.join("");
}

function revivePythonJsonConstants(value: unknown): unknown {
  if (value === JSON_NAN_SENTINEL) {
    return Number.NaN;
  }
  if (value === JSON_INF_SENTINEL) {
    return Number.POSITIVE_INFINITY;
  }
  if (value === JSON_NEG_INF_SENTINEL) {
    return Number.NEGATIVE_INFINITY;
  }
  if (Array.isArray(value)) {
    return value.map(revivePythonJsonConstants);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, revivePythonJsonConstants(item)]),
    );
  }
  return value;
}

function parsePythonJson(raw: string): unknown {
  // Text with no NaN/Infinity token is plain JSON: skip the rewrite scan and
  // the revive walk, which rebuilds every object and array in the document.
  if (!raw.includes("NaN") && !raw.includes("Infinity")) {
    return JSON.parse(raw) as unknown;
  }
  const rewritten = replacePythonJsonConstants(raw);
  if (rewritten === raw) {
    return JSON.parse(raw) as unknown;
  }
  return revivePythonJsonConstants(JSON.parse(rewritten) as unknown);
}

function* readCsvRows(path: string, options: TextInputOptions, mapper?: ContactMapper, defaultRegion?: string): Generator<InputRow | RowFailure> {
  let headers: string[] | undefined;
  let lineNumber = 0;
  for (const record of readCsvRecords(path, options)) {
    lineNumber += csvRecordLineSpan(record);
    if (headers === undefined) {
      const rawHeaders = record.map(String);
      const [deduped, renamed, aliases] = dedupeHeaders(rawHeaders);
      headers = deduped;
      if (renamed > 0) {
        logStderr(`warning: ${renamed} duplicate column name(s) in ${path} were renamed with a __N suffix so no column is lost`);
        mapper?.aliasHeaders(aliases);
      }
      if (mapper && looksLikeDataNotHeaders(rawHeaders, mapper, defaultRegion)) {
        logStderr(
          `warning: the first row of ${path} looks like DATA, not column names - it has been consumed as the header row and that record will not appear in the output. Add a header row, or re-export with one.`,
        );
      }
      continue;
    }
    if (record.length === 0) {
      // A blank line is not an empty contact; the Python CLI skips it too.
      continue;
    }
    if (record.length > headers.length && options.readStats) {
      // Surplus cells have no header to map: dropped, but counted.
      options.readStats.extraCells += record.length - headers.length;
      options.readStats.extraCellRows += 1;
    }
    const data: Record<string, unknown> = {};
    for (const [index, header] of headers.entries()) {
      setOwnProperty(data, header, index < record.length ? record[index] : "");
    }
    yield { kind: "row", rowNumber: lineNumber, data };
  }
}

/** Split decoded text into lines on \r\n, \r or \n, as Python's text mode does. */
function* readTextLines(path: string, encoding: InputEncoding): Generator<string> {
  let pending = "";
  for (const chunk of readTextChunks(path, encoding)) {
    pending += chunk;
    // Hold back a trailing \r: it may be the first half of a \r\n that the
    // next chunk completes.
    const cut = pending.endsWith("\r") ? pending.length - 1 : pending.length;
    const parts = pending.slice(0, cut).split(/\r\n|\r|\n/);
    pending = (parts.pop() ?? "") + pending.slice(cut);
    yield* parts;
  }
  if (pending) {
    const parts = pending.split(/\r\n|\r|\n/);
    if (parts[parts.length - 1] === "") {
      parts.pop();
    }
    yield* parts;
  }
}

function* readJsonlRows(path: string, encoding: InputEncoding): Generator<InputRow | RowFailure> {
  let lineNumber = 0;
  for (const line of readTextLines(path, encoding)) {
    lineNumber += 1;
    const raw = line.trim();
    if (!raw) {
      continue;
    }
    try {
      const parsed = parsePythonJson(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        yield { kind: "row", rowNumber: lineNumber, data: parsed as Record<string, unknown> };
      } else {
        yield { kind: "failure", rowNumber: lineNumber, error: `expected JSON object, got ${pythonTypeName(parsed)}`, raw: parsed };
      }
    } catch (error) {
      yield { kind: "failure", rowNumber: lineNumber, error: `invalid JSON: ${pythonJsonDecodeShortMessage(raw, error as Error)}`, raw };
    }
  }
}

function* readJsonRows(path: string, maxJsonBytes: number | null, encoding: InputEncoding): Generator<InputRow | RowFailure> {
  if (maxJsonBytes !== null) {
    const bytes = statSync(path).size;
    if (bytes > maxJsonBytes) {
      throw new Error(
        `JSON input is ${bytes} bytes, above the ${maxJsonBytes} byte materialization limit; use JSONL for streaming input or raise --max-json-input-bytes`,
      );
    }
  }
  const jsonBytes = readFileSync(path);
  let jsonText: string;
  try {
    jsonText = new InputDecoder(encoding).decode(jsonBytes, true);
  } catch {
    throw new Error(decodeErrorMessage(path, encoding));
  }
  let parsed: unknown;
  try {
    parsed = parsePythonJson(jsonText);
  } catch (error) {
    throw new Error(pythonJsonDecodeMessage(jsonText, error as Error));
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    yield { kind: "row", rowNumber: 1, data: parsed as Record<string, unknown> };
    return;
  }
  if (Array.isArray(parsed)) {
    for (const [index, item] of parsed.entries()) {
      yield item && typeof item === "object" && !Array.isArray(item)
        ? { kind: "row", rowNumber: index + 1, data: item as Record<string, unknown> }
        : { kind: "failure", rowNumber: index + 1, error: `expected JSON object, got ${pythonTypeName(item)}`, raw: item };
    }
  }
}

/**
 * Stop on an Excel file, which no --encoding can turn into text.
 *
 * Goes by the first bytes, not the name: a .xlsx renamed to .csv fails the same
 * way, and a text file called .xls maps fine. Device paths such as /dev/stdin
 * are left alone, since reading them here would consume the input.
 */
function rejectSpreadsheet(path: string): void {
  if (/^\/(?:dev|proc)\//.test(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
    return;
  }
  const start = Buffer.alloc(8);
  const fd = openSync(path, "r");
  try {
    readSync(fd, start, 0, start.length, 0);
  } finally {
    closeSync(fd);
  }
  if (SPREADSHEET_SIGNATURES.some((signature) => start.subarray(0, signature.length).equals(signature))) {
    throw new Error(
      `${path} is an Excel workbook or another binary file, not text; open it in your spreadsheet app, save it as CSV, and use that file`,
    );
  }
}

/**
 * Yield rows or row-level failures from *path*. Synchronous, so `profile`
 * can feed it straight into `ContactMapper.profile` and stream.
 */
function* readRows(
  path: string,
  format: Exclude<Format, "auto">,
  maxJsonBytes: number | null,
  options: TextInputOptions,
  mapper?: ContactMapper,
  defaultRegion?: string,
): Generator<InputRow | RowFailure> {
  rejectSpreadsheet(path);
  if (format === "csv") {
    yield* readCsvRows(path, options, mapper, defaultRegion);
    return;
  }
  if (format === "jsonl") {
    yield* readJsonlRows(path, options.encoding);
    return;
  }
  yield* readJsonRows(path, maxJsonBytes, options.encoding);
}

function reportExtraCells(path: string, readStats: ReadStats): void {
  if (readStats.extraCells) {
    logStderr(`warning: ${readStats.extraCells} extra cell(s) in ${readStats.extraCellRows} row(s) of ${path} had no header column and were dropped`);
  }
}

/** Python's str() for the scalar values a mapped list can hold. */
function pythonStr(value: unknown): string {
  if (value === true) {
    return "True";
  }
  if (value === false) {
    return "False";
  }
  if (value === null || value === undefined) {
    return "None";
  }
  return String(value);
}

function scalarize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(pythonStr).join("; ");
  }
  if (value && typeof value === "object") {
    return pythonCompactJson(value);
  }
  return value;
}

function pythonCompactJson(value: unknown): string {
  return pythonJson(value);
}

function pythonPrettyJson(value: unknown): string {
  return pythonJson(value, 2);
}

// Model fields Python declares as float, so json.dumps writes 1.0 where a JS
// number prints 1. Applied only to model dicts (a saved plan, a profile), never
// to contact data, whose numbers keep the spelling their source gave them.
const MODEL_FLOAT_FIELDS = new Set(["confidence", "match_rate"]);

class PythonFloat {
  constructor(readonly value: number) {}
}

function markModelFloats(value: unknown, key?: string): unknown {
  if (typeof value === "number" && key !== undefined && MODEL_FLOAT_FIELDS.has(key)) {
    return new PythonFloat(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => markModelFloats(item));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([itemKey, item]) => [itemKey, markModelFloats(item, itemKey)]),
    );
  }
  return value;
}

function pythonModelJson(value: unknown): string {
  return pythonPrettyJson(markModelFloats(value));
}

function pythonJson(value: unknown, indent?: number, level = 0): string {
  if (value instanceof PythonFloat) {
    return Number.isInteger(value.value) ? `${value.value}.0` : pythonJson(value.value);
  }
  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      return "NaN";
    }
    if (value === Number.POSITIVE_INFINITY) {
      return "Infinity";
    }
    if (value === Number.NEGATIVE_INFINITY) {
      return "-Infinity";
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (indent === undefined) {
      return `[${value.map((item) => pythonJson(item)).join(", ")}]`;
    }
    if (value.length === 0) {
      return "[]";
    }
    const pad = " ".repeat(indent * level);
    const childPad = " ".repeat(indent * (level + 1));
    return `[\n${value.map((item) => `${childPad}${pythonJson(item, indent, level + 1)}`).join(",\n")}\n${pad}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (indent === undefined) {
      return `{${entries.map(([key, item]) => `${JSON.stringify(key)}: ${pythonJson(item)}`).join(", ")}}`;
    }
    if (entries.length === 0) {
      return "{}";
    }
    const pad = " ".repeat(indent * level);
    const childPad = " ".repeat(indent * (level + 1));
    return `{\n${entries.map(([key, item]) => `${childPad}${JSON.stringify(key)}: ${pythonJson(item, indent, level + 1)}`).join(",\n")}\n${pad}}`;
  }
  return JSON.stringify(value);
}

function pythonJsonDecodeMessage(raw: string, error: Error): string {
  const trimmed = raw.trimStart();
  if (!trimmed || !/^[{["\-0-9tfn]/.test(trimmed)) {
    const offset = trimmed ? raw.length - trimmed.length : 0;
    return `Expecting value${jsonLocation(raw, offset)}`;
  }
  if (/^[A-Za-z]/.test(trimmed) && !/^(?:true|false|null)\b/.test(trimmed)) {
    return `Expecting value${jsonLocation(raw, raw.length - trimmed.length)}`;
  }
  if (trimmed.startsWith("{") && !/^\{\s*(?:}|")/.test(trimmed)) {
    const base = raw.length - trimmed.length;
    const afterBrace = trimmed.slice(1);
    const gap = afterBrace.search(/\S/);
    const offset = base + 1 + (gap === -1 ? 0 : gap);
    return `Expecting property name enclosed in double quotes${jsonLocation(raw, offset)}`;
  }
  const missingValueAfterColon = /:\s*(?=[}\]])/.exec(raw);
  if (missingValueAfterColon?.index !== undefined) {
    const offset = missingValueAfterColon.index + missingValueAfterColon[0].length;
    return `Expecting value${jsonLocation(raw, offset)}`;
  }
  if (error.message === "Unexpected end of JSON input") {
    return `Expecting value${jsonLocation(raw, raw.length)}`;
  }
  return error.message;
}

function pythonJsonDecodeShortMessage(raw: string, error: Error): string {
  return pythonJsonDecodeMessage(raw, error).replace(/: line \d+ column \d+ \(char \d+\)$/, "");
}

function jsonLocation(raw: string, offset: number): string {
  const bounded = Math.max(0, Math.min(offset, raw.length));
  const before = raw.slice(0, bounded);
  const line = before.split("\n").length;
  const lineStart = before.lastIndexOf("\n") + 1;
  const column = bounded - lineStart + 1;
  return `: line ${line} column ${column} (char ${bounded})`;
}

/**
 * Return the dict written for one mapped row.
 *
 * `MappingResult.unmapped` holds every column the mapper could not place.
 * `--keep-unmapped` passes those columns through untouched under their
 * original header. A canonical field always wins its own name; an unmapped
 * column that happens to collide keeps its data under a suffixed key.
 */
function rowPayload(result: MappingResult, keepUnmapped: boolean): Record<string, unknown> {
  if (!keepUnmapped || Object.keys(result.unmapped).length === 0) {
    return result.normalized;
  }
  const merged: Record<string, unknown> = { ...result.normalized };
  for (const [key, value] of Object.entries(result.unmapped)) {
    let target = Object.prototype.hasOwnProperty.call(merged, key) ? `${key}__unmapped` : key;
    while (Object.prototype.hasOwnProperty.call(merged, target)) {
      target += "_";
    }
    // setOwnProperty: a column literally named __proto__ must survive.
    setOwnProperty(merged, target, value);
  }
  return merged;
}

/** Prefix text a spreadsheet would run as a formula with a single quote. */
function csvSafeCell(value: unknown): unknown {
  if (typeof value === "string" && CSV_FORMULA_PREFIXES.some((prefix) => value.startsWith(prefix))) {
    return `'${value}`;
  }
  return value;
}

/** Where the mapped rows go. `add` takes one row; nothing is final until `finish`. */
interface RowSink {
  add(row: Record<string, unknown>): Promise<void>;
  finish(): Promise<void>;
  abort(): Promise<void>;
}

/** One JSON object per line, written as the rows come. */
class JsonlSink implements RowSink {
  constructor(private readonly writer: TextWriter) {}

  add(row: Record<string, unknown>): Promise<void> {
    return this.writer.write(`${pythonCompactJson(row)}\n`);
  }

  finish(): Promise<void> {
    return this.writer.close();
  }

  abort(): Promise<void> {
    return this.writer.abort();
  }
}

/**
 * One indented JSON array, holding only one row at a time. The text goes
 * through a spool so that a run that fails half-way prints nothing, rather than
 * an unfinished array.
 */
class JsonSink implements RowSink {
  readonly #spool = new TextSpool();
  #count = 0;

  constructor(private readonly writer: TextWriter) {}

  async add(row: Record<string, unknown>): Promise<void> {
    this.#spool.write(`${this.#count ? "," : "["}\n  ${pythonJson(row, 2, 1)}`);
    this.#count += 1;
  }

  async finish(): Promise<void> {
    this.#spool.write(this.#count ? "\n]\n" : "[]\n");
    for (const chunk of this.#spool.chunks()) {
      await this.writer.write(chunk);
    }
    this.#spool.close();
    await this.writer.close();
  }

  async abort(): Promise<void> {
    this.#spool.close();
    await this.writer.abort();
  }
}

/** The text of one CSV cell; Python's csv module writes True and False. */
function cellText(value: unknown): string {
  if (typeof value === "boolean") {
    return value ? "True" : "False";
  }
  return value === null || value === undefined ? "" : String(value);
}

/**
 * CSV whose columns are every field any row has, in first-seen order. The
 * header line comes first but is known only after the last row, so the cells of
 * each row wait in a spool rather than every row staying in memory.
 */
class CsvSink implements RowSink {
  readonly #spool = new TextSpool();
  // A Map, not an object: a column called __proto__ keeps its place.
  readonly #columns = new Map<string, number>();
  readonly #cell: (value: unknown) => unknown;

  constructor(
    private readonly writer: TextWriter,
    csvSafe: boolean,
    private readonly delimiter: string,
  ) {
    this.#cell = csvSafe ? csvSafeCell : (value) => value;
  }

  async add(row: Record<string, unknown>): Promise<void> {
    const entries = Object.entries(row);
    for (const [key] of entries) {
      if (!this.#columns.has(key)) {
        this.#columns.set(key, this.#columns.size);
      }
    }
    const cells = new Array<string>(this.#columns.size).fill("");
    for (const [key, value] of entries) {
      cells[this.#columns.get(key) ?? 0] = cellText(this.#cell(scalarize(value)));
    }
    // JSON escapes every line break, so one row is one line.
    this.#spool.write(`${JSON.stringify(cells)}\n`);
  }

  /** Python's csv module ends every record with \r\n; csv-stringify's default is \n. */
  #format(records: string[][]): string {
    if (this.#columns.size === 0) {
      return "\r\n".repeat(records.length);
    }
    const options = { record_delimiter: "\r\n", delimiter: this.delimiter };
    if (this.#columns.size === 1) {
      // csv.writer quotes a record whose only cell is empty, so it does not
      // read back as a blank line.
      return records.map((record) => (record[0] === "" ? "\"\"\r\n" : stringifyCsv([record], options))).join("");
    }
    return stringifyCsv(records, options);
  }

  async finish(): Promise<void> {
    const width = this.#columns.size;
    let batch = [[...this.#columns.keys()].map((name) => cellText(this.#cell(name)))];
    for (const line of this.#spool.lines()) {
      const cells = JSON.parse(line) as string[];
      while (cells.length < width) {
        cells.push("");
      }
      batch.push(cells);
      if (batch.length >= CSV_ROWS_PER_WRITE) {
        await this.writer.write(this.#format(batch));
        batch = [];
      }
    }
    if (batch.length > 0) {
      await this.writer.write(this.#format(batch));
    }
    this.#spool.close();
    await this.writer.close();
  }

  async abort(): Promise<void> {
    this.#spool.close();
    await this.writer.abort();
  }
}

function createRowSink(args: MapArgs, format: Format): RowSink {
  // CSV already carries its own \r\n: no console newline translation.
  const writer = createTextWriter(args.output, format === "csv");
  if (format === "jsonl") {
    return new JsonlSink(writer);
  }
  if (format === "json") {
    return new JsonSink(writer);
  }
  // The reader takes a .tsv file as tab-separated, so write it so.
  return new CsvSink(writer, args.csvSafe, args.output?.toLowerCase().endsWith(".tsv") ? "\t" : ",");
}

/** Write a whole file, replacing it only once it is complete. */
function writeAtomic(path: string, text: string): void {
  const temp = tempPathFor(path);
  try {
    writeFileSync(temp, text, { encoding: "utf8", flag: "wx" });
    replaceWithTemp(temp, path);
  } catch (error) {
    discardTemp(temp);
    throw error;
  }
}

interface TextWriter {
  write(text: string): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

function waitForDrain(stream: WriteStream, getError: () => Error | undefined): Promise<void> {
  const existingError = getError();
  if (existingError) {
    return Promise.reject(existingError);
  }
  if (stream.destroyed) {
    return Promise.reject(new Error("write stream destroyed before drain"));
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off("drain", onDrain);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    const onDrain = () => {
      cleanup();
      const error = getError();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(getError() ?? new Error("write stream closed before drain"));
    };
    stream.once("drain", onDrain);
    stream.once("error", onError);
    stream.once("close", onClose);
  });
}

/** A writer to `path`, or to stdout; `raw` skips stdout's newline translation. */
function createTextWriter(path: string | undefined, raw = false): TextWriter {
  if (!path) {
    return {
      async write(text: string): Promise<void> {
        if (!process.stdout.write(raw ? text : cliText(text))) {
          await once(process.stdout, "drain");
        }
      },
      async close(): Promise<void> {
        // stdout is process-owned.
      },
      async abort(): Promise<void> {
        // stdout is process-owned.
      },
    };
  }

  const temp = tempPathFor(path);
  const stream = createWriteStream(temp, { encoding: "utf8", flags: "wx" });
  let streamError: Error | undefined;
  stream.on("error", (error: Error) => {
    // Capture async open/write failures and avoid unhandled 'error' events.
    streamError ??= error;
  });
  let finished = false;
  return {
    async write(text: string): Promise<void> {
      if (streamError) {
        throw streamError;
      }
      if (stream.destroyed) {
        throw new Error("write after stream destroyed");
      }
      if (!stream.write(text)) {
        await waitForDrain(stream, () => streamError);
      }
      if (streamError) {
        throw streamError;
      }
    },
    async close(): Promise<void> {
      if (finished) {
        return;
      }
      if (streamError) {
        throw streamError;
      }
      if (stream.destroyed) {
        throw new Error("write stream destroyed before close");
      }
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          stream.off("error", onError);
          stream.off("close", onClose);
          stream.off("finish", onFinish);
        };
        const onFinish = () => {
          cleanup();
          if (streamError) {
            reject(streamError);
          } else {
            resolve();
          }
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const onClose = () => {
          cleanup();
          reject(streamError ?? new Error("write stream closed before finish"));
        };
        stream.once("error", onError);
        stream.once("close", onClose);
        stream.once("finish", onFinish);
        stream.end();
      });
      if (streamError) {
        throw streamError;
      }
      replaceWithTemp(temp, path);
      finished = true;
    },
    async abort(): Promise<void> {
      if (finished) {
        return;
      }
      finished = true;
      // Wait for the file to close: Windows cannot delete an open one, and an
      // open still in flight would create it after the delete.
      if (!stream.closed) {
        stream.destroy();
        await once(stream, "close").catch(() => undefined);
      }
      discardTemp(temp);
    },
  };
}

function defaultQuarantinePath(args: MapArgs): string {
  return args.quarantineOutput || `${args.output || args.input}.quarantine.jsonl`;
}

/**
 * Opens the quarantine file on the FIRST failure, not before.
 *
 * A stream opened up front would still create - and, via the atomic
 * rename, truncate - whatever was at that path even on a run with zero
 * failures. Since the default path is derived from the input or output
 * name, a clean re-run would silently destroy the previous run's rejects.
 */
class LazyJsonlWriter {
  readonly #path: string;
  #writer: TextWriter | undefined;

  constructor(path: string) {
    this.#path = path;
  }

  async write(record: Record<string, unknown>): Promise<void> {
    if (!this.#writer) {
      this.#writer = createTextWriter(this.#path);
    }
    await this.#writer.write(`${pythonCompactJson(record)}\n`);
  }

  async close(): Promise<void> {
    await this.#writer?.close();
  }

  async abort(): Promise<void> {
    await this.#writer?.abort();
  }
}

async function handleFailure(
  failure: RowFailure,
  args: MapArgs,
  quarantineWriter: LazyJsonlWriter | undefined,
): Promise<number> {
  if (args.onError === "fail") {
    throw new Error(`row ${failure.rowNumber}: ${failure.error}`);
  }
  if (args.onError === "skip") {
    logStderr(`warning: skipped row ${failure.rowNumber}: ${failure.error}`);
    return 1;
  }
  if (!quarantineWriter) {
    throw new Error("--on-error quarantine requires a quarantine output");
  }
  await quarantineWriter.write({ row: failure.rowNumber, error: failure.error, raw: failure.raw });
  logStderr(`warning: quarantined row ${failure.rowNumber}: ${failure.error}`);
  return 1;
}

interface MapStats {
  failed: number;
  duplicates: number;
  droppedHeaders: Map<string, number>;
  lowConfidence: Map<string, number>;
  // Every header seen, in first-seen order, so --schema-out does not have
  // to re-read the input file (which would re-emit its warnings).
  headersSeen: Set<string>;
  // Warning category -> how many values raised it.
  valueWarnings: Map<string, number>;
}

/** Record what was dropped, matched only weakly or left uncleaned. */
function noteResult(stats: MapStats, result: MappingResult): void {
  for (const warning of result.warnings) {
    const category = warningCategory(warning);
    stats.valueWarnings.set(category, (stats.valueWarnings.get(category) ?? 0) + 1);
  }
  for (const match of result.field_matches) {
    stats.headersSeen.add(match.original);
    if (!match.is_matched) {
      stats.droppedHeaders.set(match.original, (stats.droppedHeaders.get(match.original) ?? 0) + 1);
    } else if (match.confidence < REVIEW_CONFIDENCE) {
      const key = `${match.original} -> ${match.canonical}`;
      stats.lowConfidence.set(key, (stats.lowConfidence.get(key) ?? 0) + 1);
    }
  }
}

/** Print a one-line-per-column stderr summary, capped so it stays readable. */
function summarizeColumns(label: string, counts: Map<string, number>, hint: string): void {
  if (counts.size === 0) {
    return;
  }
  const ordered = [...counts.entries()].sort((left, right) => (right[1] - left[1]) || left[0].localeCompare(right[0]));
  const shown = ordered.slice(0, MAX_SUMMARY_COLUMNS);
  logStderr(`warning: ${label} (${ordered.length} column(s)); ${hint}`);
  for (const [name, count] of shown) {
    logStderr(`  ${name}  [${count} row(s)]`);
  }
  if (ordered.length > shown.length) {
    logStderr(`  ... and ${ordered.length - shown.length} more`);
  }
}

/** Say how many values are in the output but were not cleaned. */
function reportValueWarnings(counts: ReadonlyMap<string, number>): void {
  for (const [category, message] of VALUE_WARNINGS) {
    const count = counts.get(category);
    if (count) {
      logStderr(`warning: ${count} ${message}`);
    }
  }
}

/** The side files a map run may write; each opens on its first record. */
interface SideWriters {
  quarantine: LazyJsonlWriter | undefined;
  duplicates: LazyJsonlWriter | undefined;
}

/** Map one input row/failure into `sink`, mutating `stats`/`seenKeys` in place. Returns the row count after it. */
async function processMapRow(
  item: InputRow | RowFailure,
  args: MapArgs,
  mapper: ContactMapper,
  effectiveRegion: string,
  stats: MapStats,
  seenKeys: Map<string, number>,
  sideWriters: SideWriters,
  sink: RowSink,
  outputFormat: Format,
  count: number,
): Promise<number> {
  const quarantineWriter = sideWriters.quarantine;
  if (item.kind === "failure") {
    stats.failed += await handleFailure(item, args, quarantineWriter);
    return count;
  }
  let result: MappingResult;
  try {
    result = mapper.map_payload(item.data, {
      extract_embedded_phones: args.embeddedPhones,
      default_region: effectiveRegion,
    });
  } catch (error) {
    // Only the mapping errors --on-error is for; anything else is a bug and
    // must stop the run, not skip every row.
    if (!(error instanceof RolodexterError)) {
      throw error;
    }
    stats.failed += await handleFailure({
      kind: "failure",
      rowNumber: item.rowNumber,
      error: (error as Error).message,
      raw: item.data,
    }, args, quarantineWriter);
    return count;
  }

  noteResult(stats, result);
  if (args.dedupe) {
    const keys = result.get_identity_keys();
    const key = keys.find((candidate) => seenKeys.has(candidate));
    if (key !== undefined) {
      stats.duplicates += 1;
      const firstRow = seenKeys.get(key);
      await sideWriters.duplicates?.write({
        row: item.rowNumber,
        error: `duplicate of row ${firstRow}`,
        raw: item.data,
        key,
        first_row: firstRow,
      });
      return count;
    }
    for (const identity of keys) {
      if (!seenKeys.has(identity)) {
        seenKeys.set(identity, item.rowNumber);
      }
    }
  }

  if (outputFormat !== "jsonl" && args.maxMaterializedRows !== null && count >= args.maxMaterializedRows) {
    throw new Error(`${outputFormat.toUpperCase()} output requires materializing more than ${args.maxMaterializedRows} row(s); use --format jsonl for streaming output or raise --max-materialized-rows`);
  }
  await sink.add(rowPayload(result, args.keepUnmapped));
  return count + 1;
}

/**
 * Resolve the quarantine path and refuse any side file that would overwrite
 * another file of the same run. Checked before any row is read: the plan is
 * written last, so a clash used to replace a finished output, or the original
 * export, with the plan.
 */
function checkSidePaths(args: MapArgs): string | undefined {
  const quarantinePath = args.onError === "quarantine" ? defaultQuarantinePath(args) : undefined;
  const taken: Array<[string, string]> = [["input", args.input]];
  if (args.output) {
    taken.push(["mapped output", args.output]);
  }
  const sideFiles: Array<[string, string | undefined]> = [
    ["quarantine", quarantinePath],
    ["duplicates", args.duplicatesOutput],
    ["schema", args.schemaOut],
  ];
  for (const [label, path] of sideFiles) {
    if (!path) {
      continue;
    }
    for (const [name, other] of taken) {
      if (samePath(path, other)) {
        throw new Error(`${label} output must differ from the ${name} path`);
      }
    }
    taken.push([`${label} output`, path]);
  }
  return quarantinePath;
}

/**
 * Run `work`, and on Ctrl-C, Ctrl-Break or SIGTERM remove its temp files, which hold contact
 * data, before exiting. Node ends on a signal without unwinding.
 */
async function stoppingCleanly<T>(work: () => Promise<T>): Promise<T> {
  const handlers = STOP_SIGNALS.map(([signal, code, word]) => {
    const stop = (): void => {
      removeOpenTemps();
      logStderr(`error: ${word}`);
      process.exit(code);
    };
    process.once(signal, stop);
    return [signal, stop] as const;
  });
  try {
    return await work();
  } finally {
    for (const [signal, stop] of handlers) {
      process.off(signal, stop);
    }
  }
}

/** Builds the final "Mapped N row(s) -> ..." status line, split out of `commandMap` so its own
 * small decision tree doesn't compound with the ingestion/write pipeline above it. */
function buildMapSummaryMessage(
  count: number,
  args: MapArgs,
  stats: MapStats,
  outputFormat: Format,
  quarantinePath: string | undefined,
): string {
  let message = `Mapped ${count} row(s) -> ${args.output || "stdout"} (${outputFormat})`;
  if (stats.duplicates) {
    message += `; dropped ${stats.duplicates} duplicate row(s)`;
    if (args.duplicatesOutput) {
      message += ` -> ${args.duplicatesOutput}`;
    }
  }
  if (stats.failed) {
    if (args.onError === "quarantine") {
      message += `; quarantined ${stats.failed} row(s) -> ${quarantinePath}`;
    } else {
      message += `; skipped ${stats.failed} row(s)`;
    }
  }
  return message;
}

async function commandMap(argv: string[]): Promise<number> {
  let args: MapArgs;
  try {
    args = parseMapArgs(argv);
  } catch (error) {
    if (error instanceof CliHelpError) {
      logStdout(error.text);
      return 0;
    }
    throw error;
  }

  if (args.output && samePath(args.output, args.input)) {
    // The transform is lossy in both directions: original formatting is
    // rewritten, and any column the mapper cannot place is dropped unless
    // --keep-unmapped is set. Overwriting the source export in place would
    // destroy the only copy, with no undo.
    throw new Error(
      "output must differ from the input path; mapping a file onto itself would destroy the original export",
    );
  }

  const mapper = buildMapper({
    region: args.region,
    languages: args.languages,
    normalize: args.normalize,
    strict: args.strict,
    minConfidence: args.minConfidence,
    override: args.override,
  });
  const inputFormat = detectFormat(args.input, args.inFormat);
  const outputFormat = args.output ? detectFormat(args.output, args.format) : args.format === "auto" ? "json" : args.format;
  if (!existsSync(args.input)) {
    throw new Error(fileNotFoundMessage(args.input));
  }

  let schema: MappingSchema | undefined;
  if (args.schemaIn) {
    if (!existsSync(args.schemaIn)) {
      throw new Error(fileNotFoundMessage(args.schemaIn));
    }
    const schemaText = readFileSync(args.schemaIn, "utf8");
    let data: unknown;
    try {
      data = parsePythonJson(schemaText);
    } catch (error) {
      throw new Error(pythonJsonDecodeMessage(schemaText, error as Error));
    }
    schema = MappingSchema.from_dict(data as Record<string, unknown>, mapper);
  }
  const effectiveRegion = args.region !== undefined
    ? args.region
    : (schema?.default_region !== undefined && schema.default_region !== null ? schema.default_region : "US");

  const planProblem = args.region === undefined ? regionProblem(effectiveRegion) : undefined;
  if (planProblem !== undefined) {
    logStderr(`warning: ${planProblem} in ${args.schemaIn}; phone numbers written without a country code will not be normalized`);
  }

  const quarantinePath = checkSidePaths(args);
  return stoppingCleanly(() => runMap(args, mapper, inputFormat, outputFormat, effectiveRegion, quarantinePath));
}

async function runMap(
  args: MapArgs,
  mapper: ContactMapper,
  inputFormat: Exclude<Format, "auto">,
  outputFormat: Exclude<Format, "auto">,
  effectiveRegion: string,
  quarantinePath: string | undefined,
): Promise<number> {
  const stats: MapStats = { failed: 0, duplicates: 0, droppedHeaders: new Map(), lowConfidence: new Map(), headersSeen: new Set(), valueWarnings: new Map() };
  const seenKeys = new Map<string, number>();
  const readStats: ReadStats = { extraCells: 0, extraCellRows: 0 };
  const items = readRows(args.input, inputFormat, args.maxJsonInputBytes, { encoding: args.encoding, delimiter: args.delimiter, readStats }, mapper, effectiveRegion);
  let count = 0;
  let itemsRead = 0;
  const sink = createRowSink(args, outputFormat);
  const sideWriters: SideWriters = {
    quarantine: quarantinePath ? new LazyJsonlWriter(quarantinePath) : undefined,
    duplicates: args.duplicatesOutput ? new LazyJsonlWriter(args.duplicatesOutput) : undefined,
  };

  try {
    for (const item of items) {
      count = await processMapRow(item, args, mapper, effectiveRegion, stats, seenKeys, sideWriters, sink, outputFormat, count);
      itemsRead += 1;
      if (itemsRead % ROWS_PER_TURN === 0) {
        await nextTurn();
      }
    }

    await sideWriters.duplicates?.close();
    await sideWriters.quarantine?.close();
    await sink.finish();
  } catch (error) {
    await sink.abort();
    await sideWriters.quarantine?.abort();
    await sideWriters.duplicates?.abort();
    throw error;
  }

  if (args.schemaOut) {
    const outSchema = mapper.compile_schema([...stats.headersSeen], { default_region: effectiveRegion });
    writeAtomic(args.schemaOut, `${pythonModelJson(outSchema.to_dict())}\n`);
  }

  if (!args.keepUnmapped) {
    summarizeColumns(
      "dropped unmapped column(s) from the output",
      stats.droppedHeaders,
      "pass --keep-unmapped to carry them through",
    );
  }
  summarizeColumns(
    "low-confidence column mapping(s)",
    stats.lowConfidence,
    "review these, then pin them with --override HEADER=field or raise --min-confidence",
  );
  reportValueWarnings(stats.valueWarnings);
  reportExtraCells(args.input, readStats);

  logStderr(buildMapSummaryMessage(count, args, stats, outputFormat, quarantinePath));
  return stats.failed ? EXIT_PARTIAL : 0;
}

function commandExplain(argv: string[]): number {
  let args: ExplainArgs;
  try {
    args = parseExplainArgs(argv);
  } catch (error) {
    if (error instanceof CliHelpError) {
      logStdout(error.text);
      return 0;
    }
    throw error;
  }
  const mapper = buildMapper({ region: args.region, languages: args.languages, override: args.override });
  const match = mapper.identify(args.header, { value: args.value });
  logStdout(`${inspect(args.header)} -> ${match.canonical} [${match.strategy}, conf=${match.confidence.toFixed(2)}]`);
  if (args.value !== undefined) {
    logStdout();
    logStdout(mapper.map_payload({ [args.header]: args.value }).explain());
  }
  return 0;
}

async function commandProfile(argv: string[]): Promise<number> {
  let args: ProfileArgs;
  try {
    args = parseProfileArgs(argv);
  } catch (error) {
    if (error instanceof CliHelpError) {
      logStdout(error.text);
      return 0;
    }
    throw error;
  }
  const mapper = buildMapper({
    region: args.region,
    languages: args.languages,
    normalize: !args.noNormalize,
    minConfidence: args.minConfidence,
    override: args.override,
  });
  const inputFormat = detectFormat(args.input, args.inFormat);
  if (!existsSync(args.input)) {
    throw new Error(fileNotFoundMessage(args.input));
  }

  const maxRows = optionalLimit(args.maxRows);
  const readStats: ReadStats = { extraCells: 0, extraCellRows: 0 };
  const items = readRows(args.input, inputFormat, args.maxJsonInputBytes, { encoding: args.encoding, delimiter: args.delimiter, readStats }, mapper);
  // Streamed: the profile pulls one row at a time, as the Python CLI does.
  let failures = 0;
  let firstFailure: RowFailure | undefined;
  function* rows(): Generator<Record<string, unknown>> {
    for (const item of items) {
      if (item.kind === "failure") {
        failures += 1;
        firstFailure ??= item;
      } else {
        yield item.data;
      }
    }
  }

  let profile: ReturnType<ContactMapper["profile"]>;
  try {
    profile = mapper.profile(rows(), {
      max_rows: maxRows,
      extract_embedded_phones: args.embeddedPhones,
      normalize: !args.noNormalize,
    });
  } finally {
    // --max-rows stops early: close the file the reader still holds open.
    items.return(undefined);
  }
  if (args.json) {
    writeStdout(`${pythonModelJson(profile.to_dict())}\n`);
  } else {
    logStdout(profile.explain());
  }
  reportExtraCells(args.input, readStats);
  if (firstFailure !== undefined) {
    logStderr(
      `warning: ${failures} malformed row(s) were left out of this profile; the first is row ${firstFailure.rowNumber}: ${firstFailure.error}`,
    );
    return EXIT_PARTIAL;
  }
  return 0;
}

function commandFields(argv: string[] = []): number {
  for (const arg of argv) {
    if (resolvedHelpOption(arg, fieldsUsage(), "rolodexter fields")) {
      logStdout(fieldsUsage());
      return 0;
    }
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    logStdout(fieldsUsage());
    return 0;
  }
  if (argv.length > 0) {
    throw usageError(rootUsageLine(), "rolodexter", `unrecognized arguments: ${argv.join(" ")}`);
  }
  for (const field of Object.values(CanonicalField)) {
    logStdout(field.value);
  }
  return 0;
}

// Built-in error types that only a bug raises; the CLI's own messages and
// file-system errors are plain `Error`s.
const INTERNAL_ERROR_TYPES = [TypeError, ReferenceError, RangeError, SyntaxError, EvalError, URIError];

/** The one stderr line for a failed run; a bug says so instead of passing as bad input. */
function cliErrorLine(error: unknown): string {
  if (error instanceof RolodexterError) {
    return `error: ${error.message}`;
  }
  if (error instanceof Error && !INTERNAL_ERROR_TYPES.some((type) => error instanceof type)) {
    return `error: ${error.message}`;
  }
  const name = error instanceof Error ? error.constructor.name : typeof error;
  const message = error instanceof Error ? error.message : String(error);
  return `error: internal error: ${name}: ${message}`;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;
  if (command && resolvedHelpOption(command, rootUsageLine(), "rolodexter")) {
    logStdout(usage());
    return 0;
  }
  if (command && resolvedVersionOption(command, rootUsageLine(), "rolodexter")) {
    logStdout(`rolodexter ${__version__}`);
    return 0;
  }
  if (!command) {
    throw usageError(rootUsageLine(), "rolodexter", "the following arguments are required: command");
  }
  if (command === "map") {
    return commandMap(rest);
  }
  if (command === "explain") {
    return commandExplain(rest);
  }
  if (command === "profile") {
    return commandProfile(rest);
  }
  if (command === "fields") {
    return commandFields(rest);
  }
  throw usageError(rootUsageLine(), "rolodexter", `argument command: invalid choice: ${inspect(command)} (choose from map, explain, profile, fields)`);
}

if (runningAsMain(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      if (error instanceof CliUsageError) {
        logStderr(error.message);
        process.exitCode = error.exitCode;
      } else {
        logStderr(cliErrorLine(error));
        process.exitCode = 1;
      }
    });
}
