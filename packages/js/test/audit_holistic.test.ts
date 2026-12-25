// Fixes from the December 2026 audit (HA-01 to HA-31). Each test names its
// finding id. The Python twin lives in tests/test_audit_holistic.py; both read
// the shared cases in tests/fixtures/audit_holistic_cases.json.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { TextSpool, samePath } from "../src/_files.js";
import { ContactMapper, MappingSchema, format_international, is_number_match, parse } from "../src/index.js";
import { runCli } from "./_mapper_test_helpers.js";

interface SharedCase {
  name: string;
  opts?: Record<string, unknown>;
  plan?: Record<string, unknown>;
  row: Record<string, unknown>;
  call?: Record<string, unknown>;
  normalized: Record<string, unknown>;
  identity_keys: string[];
  log: string[];
}

const cases = JSON.parse(
  readFileSync(new URL("../../../../tests/fixtures/audit_holistic_cases.json", import.meta.url), "utf8"),
) as { headers: Record<string, string>; rows: SharedCase[] };
const posixOnly = { skip: process.platform === "win32" ? "POSIX permissions and signals" : false };

function withDir(run: (dir: string) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "rolodexter-js-holistic-"));
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function write(path: string, text: string | Uint8Array): string {
  writeFileSync(path, text);
  return path;
}

function captureWarnings<T>(run: () => T): { value: T; messages: string[] } {
  const messages: string[] = [];
  const listener = (warning: Error): void => {
    messages.push(warning.message);
  };
  process.on("rolodexterWarning" as "warning", listener);
  try {
    return { value: run(), messages };
  } finally {
    process.off("rolodexterWarning" as "warning", listener);
  }
}

// ── Shared cases: HA-02, 03, 06, 07, 08, 09, 11, 24, 25, 27, 28 ───────

test("headers resolve to the shared verdicts", () => {
  const mapper = new ContactMapper();
  const actual = Object.fromEntries(Object.keys(cases.headers).map((header) => [header, mapper.identify(header).canonical]));
  assert.deepEqual(actual, cases.headers);
});

for (const item of cases.rows) {
  test(`row maps to the shared result: ${item.name}`, () => {
    const { value: result, messages } = captureWarnings(() => {
      const mapper = new ContactMapper(item.opts ?? {});
      if (item.plan) {
        MappingSchema.from_dict(item.plan, mapper);
      }
      return mapper.map_payload(item.row, item.call ?? {});
    });
    assert.deepEqual(result.normalized, item.normalized);
    assert.deepEqual(result.get_identity_keys(), item.identity_keys);
    assert.deepEqual(messages, item.log);
  });
}

// ── Library ───────────────────────────────────────────────────────────

test("an opt-out is never recorded as consent, nor an opt-in as a refusal", () => {
  const mapper = new ContactMapper();
  for (const header of ["Marketing Opt Out", "Email Unsubscribed", "Is Unsubscribed", "Marketing Optout"]) {
    assert.deepEqual(mapper.map_payload({ [header]: "yes" }).normalized, { email_opt_out: true }, header);
  }
  assert.deepEqual(mapper.map_payload({ "Email Opt In": "yes" }).normalized, { subscribed: true });
});

test("HA-02: map_payload leaves the caller's array alone", () => {
  const emails = ["a@example.com"];
  new ContactMapper().map_payload({ Email: emails, "E-mail": "b@example.com" });
  assert.deepEqual(emails, ["a@example.com"]);
});

test("HA-29: numbers without a region compare as in Python", () => {
  const expected: Array<[string, string, number]> = [
    ["+1 202 555 0143", "2025550143", 3],
    ["2025550143", "202-555-0143", 3],
    ["+1 202 555 0143", "555-0143", 2],
    ["+1 202 555 0143", "020 7946 0958", 1],
    ["0044 20 7946 0958", "+44 20 7946 0958", 4],
    ["junk", "2025550143", 0],
  ];
  for (const [a, b, match] of expected) {
    assert.equal(is_number_match(a, b), match, `${a} / ${b}`);
  }
});

test("HA-29: international format keeps the country's own separators", () => {
  const cases: Array<[string, string]> = [
    ["+81312345678", "+81 3-1234-5678"],
    ["+442079460958", "+44 20 7946 0958"],
    ["+12025550143", "+1 202-555-0143"],
    ["+5511961234567", "+55 11 96123-4567"],
  ];
  for (const [raw, formatted] of cases) {
    const phone = parse(raw);
    assert.ok(phone);
    assert.equal(format_international(phone), formatted);
  }
});

test("a date in a phone column is not turned into a phone number", () => {
  const { value } = captureWarnings(() => new ContactMapper().map_payload({ Phone: "15 March 2024" }));
  assert.deepEqual(value.normalized, { phone: "15 March 2024" });
});

test("HA-31: dataframe lists are not shared and warnings are counted", () => {
  class Frame {
    [key: string]: unknown;

    constructor(public columns: string[], public data: Record<string, unknown[]>) {}

    rename(args: { columns: Record<string, string> } | Record<string, string>): Frame {
      const names = ((args as { columns?: Record<string, string> }).columns ?? args) as Record<string, string>;
      return new Frame(
        this.columns.map((column) => names[column] ?? column),
        Object.fromEntries(this.columns.map((column) => [names[column] ?? column, [...(this.data[column] ?? [])]])),
      );
    }

    get(column: string): unknown[] {
      return this.data[column] ?? [];
    }

    set(column: string, values: unknown): void {
      this.data[column] = values as unknown[];
    }
  }
  const frame = new Frame(["Tags", "Email", "Phone"], {
    Tags: ["a, b", "a, b"],
    Email: ["n/a", "none"],
    Phone: ["1", "2"],
  });
  const { value: mapped, messages } = captureWarnings(() => new ContactMapper().map_dataframe(frame) as Frame);
  const tags = mapped.get("tags") as string[][];
  tags[0]?.push("c");
  assert.deepEqual(tags[1], ["a", "b"]);
  assert.equal(messages.length, 2);
  assert.ok(messages.every((line) => line.endsWith("(2 values)")), messages.join("\n"));
});

// ── Command line ──────────────────────────────────────────────────────

test("HA-04: a plan never replaces another file of the run", withDir((dir) => {
  const input = write(join(dir, "in.csv"), "Email\na@example.com\n");
  const out = join(dir, "out.csv");

  const overInput = runCli(["map", input, "-o", out, "--schema-out", input]);
  assert.equal(overInput.status, 1);
  assert.match(overInput.stderr, /schema output must differ from the input path/);
  assert.equal(readFileSync(input, "utf8"), "Email\na@example.com\n");

  const overOutput = runCli(["map", input, "-o", out, "--schema-out", out]);
  assert.equal(overOutput.status, 1);
  assert.match(overOutput.stderr, /schema output must differ from the mapped output path/);
  assert.ok(!existsSync(out));
}));

test("HA-05: map reports uncleaned values and missing languages", withDir((dir) => {
  const input = write(join(dir, "in.csv"), "Email,Phone,Birthday\nnope,020 7946 0958,03/04/2024\nnope,n/a,\n");
  const result = runCli(["map", input, "--languages", "xx"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /warning: 2 phone value\(s\) could not be normalized to E\.164; check --region/);
  assert.match(result.stderr, /warning: 2 email value\(s\) do not look like/);
  assert.match(result.stderr, /warning: 1 date value\(s\) are ambiguous/);
  assert.match(result.stderr, /unsupported language code\(s\) 'xx'/);
}));

test("HA-06: an unknown region is a usage error, a lower-case one works", withDir((dir) => {
  const input = write(join(dir, "in.csv"), "Phone\n020 7946 0958\n");
  const unknown = runCli(["map", input, "--region", "UK"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /argument --region: unknown region 'UK' \(did you mean GB\?\)/);
  assert.deepEqual(JSON.parse(runCli(["map", input, "--region", "gb"]).stdout), [{ phone: "+442079460958" }]);
}));

test("HA-07: a second Address column is not address line 2", withDir((dir) => {
  const input = write(join(dir, "in.csv"), "Address,Address,Email,Email__2,Email\n1 Main St,9 Lake Rd,a@x.co,b@x.co,c@x.co\n");
  assert.deepEqual(JSON.parse(runCli(["map", input]).stdout), [
    { address_line1: ["1 Main St", "9 Lake Rd"], email: ["a@x.co", "b@x.co", "c@x.co"] },
  ]);
}));

test("HA-13: output keeps the permissions of the file it replaces", posixOnly, withDir((dir) => {
  const input = write(join(dir, "in.csv"), "Email\na@x.co\n");
  for (const name of ["kept.csv", "kept.jsonl"]) {
    const kept = write(join(dir, name), "");
    chmodSync(kept, 0o640);
    assert.equal(runCli(["map", input, "-o", kept]).status, 0);
    assert.equal(statSync(kept).mode & 0o777, 0o640);
  }
}));

test("HA-17: the output spool gives back what it was given, from memory and from disk", () => {
  const line = `${JSON.stringify(["é 東京 😀", "x".repeat(1000)])}\n`;
  for (const count of [3, 20_000]) {
    const spool = new TextSpool();
    try {
      for (let i = 0; i < count; i += 1) {
        spool.write(line);
      }
      let lines = 0;
      for (const text of spool.lines()) {
        assert.equal(`${text}\n`, line);
        lines += 1;
      }
      assert.equal(lines, count);
    } finally {
      spool.close();
    }
  }
});

test("HA-17: more than 100,000 rows need no flag, and an explicit cap still holds", withDir((dir) => {
  const input = write(join(dir, "in.csv"), `City\n${"Paris\n".repeat(100_001)}`);
  const out = join(dir, "out.csv");
  const result = runCli(["map", input, "-o", out]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Mapped 100001 row\(s\)/);
  assert.equal(readFileSync(out, "utf8").length, "city\r\n".length + 100_001 * "Paris\r\n".length);

  const capped = runCli(["map", input, "--max-materialized-rows", "5"]);
  assert.equal(capped.status, 1);
  assert.equal(capped.stdout, "");
  assert.match(capped.stderr, /materializing more than 5 row\(s\)/);
}));

test("HA-18: a .tsv output is tab-separated", withDir((dir) => {
  const input = write(join(dir, "in.csv"), "Email,City\na@x.co,\"Paris, TX\"\n");
  const out = join(dir, "out.tsv");
  assert.equal(runCli(["map", input, "-o", out]).status, 0);
  assert.equal(readFileSync(out, "utf8"), "email\tcity\r\na@x.co\tParis, TX\r\n");
}));

test("HA-19: profile counts malformed rows", withDir((dir) => {
  const input = write(join(dir, "in.jsonl"), "{\"Email\":\"a@x.co\"}\nnope\n[1]\n{\"Email\":\"b@x.co\"}\n");
  const result = runCli(["profile", input, "--json"]);
  assert.equal(result.status, 2);
  assert.equal((JSON.parse(result.stdout) as { rows_seen: number }).rows_seen, 2);
  assert.match(result.stderr, /2 malformed row\(s\).*the first is row 2: invalid JSON/);
}));

test("HA-20: an Excel file is named as one", withDir((dir) => {
  const input = write(join(dir, "contacts.csv"), Buffer.from([0x50, 0x4b, 3, 4, 0xff, 0x81, 0, 1, 2]));
  for (const command of ["map", "profile"]) {
    const result = runCli([command, input]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /is an Excel workbook/);
    assert.doesNotMatch(result.stderr, /--encoding/);
  }
}));

test("HA-26: a hard link is the same file", withDir((dir) => {
  const input = write(join(dir, "in.csv"), "Email\n");
  const link = join(dir, "link.csv");
  linkSync(input, link);
  assert.ok(samePath(input, link));
  assert.ok(!samePath(input, write(join(dir, "other.csv"), "Email\n")));
  assert.ok(!samePath(input, join(dir, "missing.csv")));
}));

for (const [signal, code, word] of [["SIGINT", 130, "interrupted"], ["SIGTERM", 143, "terminated"]] as const) {
  for (const format of ["jsonl", "csv"]) {
    test(`HA-30: ${signal} leaves no temp file (${format})`, posixOnly, withDir(async (dir) => {
      const rows = Array.from({ length: 300_000 }, (_, i) => `u${i}@x.co,Name${i} Surname${i}\n`);
      const input = write(join(dir, "in.csv"), `Email,Name\n${rows.join("")}`);
      const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
      const child = spawn(process.execPath, [cli, "map", input, "-o", join(dir, `out.${format}`)], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const ended = new Promise<number | null>((resolve) => child.once("close", (status) => resolve(status)));
      const deadline = Date.now() + 30_000;
      while (!readdirSync(dir).some((name) => name.endsWith(".tmp")) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      child.kill(signal);
      assert.equal(await ended, code, stderr);
      assert.equal(stderr, `error: ${word}\n`);
      assert.deepEqual(readdirSync(dir), ["in.csv"]);
    }));
  }
}

// ── Packaging: HA-15, HA-21 ───────────────────────────────────────────

test("HA-15: the ESM build loads from node -e in any folder", withDir((dir) => {
  const entry = new URL("../src/public.js", import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    ["-e", `import(${JSON.stringify(entry)}).then((m) => process.stdout.write(typeof m.ContactMapper))`],
    { cwd: dir, encoding: "utf8" },
  );
  assert.equal(result.stdout, "function", result.stderr);
}));

test("HA-21: every CommonJS entry point shares one set of classes", withDir((dir) => {
  const bundle = (name: string): string => JSON.stringify(fileURLToPath(new URL(`../cjs/${name}`, import.meta.url)));
  const script = write(join(dir, "main.cjs"), `
    const pkg = require(${bundle("index.cjs")});
    const core = require(${bundle("core.cjs")});
    process.stdout.write(JSON.stringify([
      pkg.ContactMapper === core.ContactMapper,
      pkg.RolodexterError === core.RolodexterError,
    ]));
  `);
  const result = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(result.stdout, "[true,true]", result.stderr);
}));
