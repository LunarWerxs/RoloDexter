// Shared internal CLI helpers for rolodexter and rolodexter-i18n.
// Not part of the package's public API.
import { writeSync } from "node:fs";

import { pyRepr } from "./_pycompat.js";

const CLI_EOL = process.platform === "win32" ? "\r\n" : "\n";

let brokenPipeExiting = false;
let brokenPipeHandlerInstalled = false;

function brokenPipeText(): string {
  if (process.platform === "win32") {
    return "error: [Errno 22] Invalid argument\nException ignored while flushing sys.stdout:\nOSError: [Errno 22] Invalid argument\n";
  }
  return "error: [Errno 32] Broken pipe\nException ignored while flushing sys.stdout:\nBrokenPipeError: [Errno 32] Broken pipe\n";
}

function exitBrokenPipe(): never {
  if (!brokenPipeExiting) {
    brokenPipeExiting = true;
    try {
      writeSync(2, cliText(brokenPipeText()));
    } catch {
      // Match Python's best-effort broken-pipe reporting without masking exit.
    }
  }
  process.exit(120);
}

export function installBrokenPipeHandler(): void {
  if (brokenPipeHandlerInstalled) {
    return;
  }
  brokenPipeHandlerInstalled = true;
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE" || error.code === "EINVAL") {
      exitBrokenPipe();
    }
    throw error;
  });
}

export function cliText(text: string): string {
  return text.replace(/(?<!\r)\n/g, CLI_EOL);
}

export function writeStdout(text: string): void {
  process.stdout.write(cliText(text));
}

export function writeStderr(text: string): void {
  process.stderr.write(cliText(text));
}

export function logStdout(text = ""): void {
  writeStdout(`${text}\n`);
}

export function logStderr(text = ""): void {
  writeStderr(`${text}\n`);
}

export class CliUsageError extends Error {
  readonly exitCode = 2;
}

export class CliHelpError extends Error {
  constructor(readonly text: string) {
    super(text);
  }
}

export function rejectExplicitFlagValue(
  option: string,
  value: string | undefined,
  onError: (message: string) => Error,
): void {
  if (value !== undefined) {
    throw onError(`argument ${option}: ignored explicit argument ${pyRepr(value)}`);
  }
}

export function optionToken(
  arg: string,
  known: string[],
  onError: (message: string) => Error,
  onUnrecognized?: (arg: string, raw: string) => Error,
): { option: string; value?: string } | undefined {
  if (!arg.startsWith("--") || arg === "--") {
    return undefined;
  }
  const equalsAt = arg.indexOf("=");
  const raw = equalsAt === -1 ? arg : arg.slice(0, equalsAt);
  const matches = known.filter((option) => option.startsWith(raw));
  if (matches.length === 1) {
    return { option: matches[0] ?? raw, value: equalsAt === -1 ? undefined : arg.slice(equalsAt + 1) };
  }
  if (matches.length > 1) {
    throw onError(`ambiguous option: ${raw} could match ${matches.join(", ")}`);
  }
  if (onUnrecognized) {
    throw onUnrecognized(arg, raw);
  }
  throw onError(`unrecognized arguments: ${arg}`);
}

export function takeResolvedValue(
  argv: string[],
  index: number,
  option: string,
  value: string | undefined,
  onError: (message: string) => Error,
): [string, number] {
  if (value !== undefined) {
    return [value, index];
  }
  const next = argv[index + 1];
  if (next === undefined || (next.startsWith("-") && !/^-?(?:\d|\.\d)/.test(next))) {
    throw onError(`argument ${option}: expected one argument`);
  }
  return [next, index + 1];
}

export function nonNegativeInt(
  raw: string,
  option: string,
  onError: (message: string) => Error,
): number {
  if (!/^[+-]?\d+$/.test(raw)) {
    throw onError(`argument ${option}: invalid _non_negative_int value: ${pyRepr(raw)}`);
  }
  const value = Number(raw);
  if (value < 0) {
    throw onError(`argument ${option}: must be non-negative`);
  }
  return value;
}

export function parseCliFloat(
  raw: string,
  option: string,
  invalidLabel: string,
  onError: (message: string) => Error,
): number {
  if (/^[+-]?(?:nan|inf(?:inity)?)$/i.test(raw)) {
    return raw.startsWith("-") ? Number.NEGATIVE_INFINITY : raw.toLowerCase().includes("nan") ? Number.NaN : Number.POSITIVE_INFINITY;
  }
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) {
    throw onError(`argument ${option}: invalid ${invalidLabel} value: ${pyRepr(raw)}`);
  }
  return Number(raw);
}

export function nonNegativeFloat(
  raw: string,
  option: string,
  onError: (message: string) => Error,
): number {
  const value = parseCliFloat(raw, option, "_non_negative_float", onError);
  if (value < 0) {
    throw onError(`argument ${option}: must be non-negative`);
  }
  return value;
}
