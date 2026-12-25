# Changelog

All notable changes to **rolodexter** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.1.0] - 2026-12-25

**TL;DR**

- **An opt-out is no longer saved as consent.** A "yes" under `Marketing Opt
  Out` or `Email Unsubscribed` came out as `subscribed`.
- **`--dedupe` stops merging people who share a placeholder** or a manager's
  email.
- **`map` tells you what it could not clean**, and refuses a region that does
  not exist (`UK` instead of `GB`).
- **No more 100,000-row limit** on JSON and CSV output, and `map` in Python is
  about 3.5 times faster.
- **A stopped run leaves no temporary file of contact data behind.**

**Upgrading from 3.0.x**

- Some headers now map to a different field, or to nothing where they used to
  be guessed. Run `rolodexter profile` on a usual file to see what moved.
- `map` with an unknown `--region` now stops with exit code 2.
- npm: `format_international` prints some countries' numbers with different
  separators, the ones Python prints.

Everything below is in both packages unless a line says otherwise.

### Fixed

Matching

- **An opt-out is no longer recorded as consent.** `Marketing Opt Out`,
  `Email Unsubscribed` and `Is Unsubscribed` landed in `subscribed`, so a "yes"
  meant the opposite; they are `email_opt_out` now. `Email Opt In` had the
  reverse problem and is `subscribed`. `Unverified` and `Unconfirmed` no longer
  count as `verified`, and consent to another channel (`SMS Subscribed`) is no
  longer read as consent to email.
- **`--dedupe` and `get_identity_keys()` no longer merge different people** who
  share a placeholder id (`N/A`, `unknown`), a placeholder phone number, or a
  column the matcher only guessed was theirs, such as a manager's email.
- **A full stop in a header no longer hides the words before it.** `Asst. Phone`
  and `Emerg. Phone` are not the contact's own phone, and neither is a nested
  `manager.email`.
- **Headers whose words rule a guess out map to nothing**: `Created By` was
  `created_at`, `Company Phone` was `company`, `Mac Address` was `email`.
- `map_payload` no longer appends to a list that belongs to the caller.

Values

- **A mistyped region is reported.** `UK` (for `GB`) left every local phone
  number uncleaned without a word. The CLI refuses it with `unknown region 'UK'
  (did you mean GB?)`, and the library warns. Lower-case codes work everywhere.
- **`* myContacts ::: Friends`**, how Google Contacts writes several labels in
  one cell, becomes a list. Dotted initials are capitalized: `J.R.R. Tolkien`,
  not `J.r.r. Tolkien`.
- **npm: phone numbers read and print as in Python.** `format_international`
  keeps each country's own separators (`+81 3-1234-5678`), `is_number_match`
  compares numbers given without a region, and a date in a phone column
  (`15 March 2024`) is no longer turned into a number.
- `is_number_match` understands a leading `00` or `011`, as `parse` does.
- `map_dataframe` gives each row its own list, and reports a repeated warning
  once with a count.

Command line

- **`map` says what it could not clean.** It now ends with a count of phone
  numbers, emails and dates it left as they were, and names any `--languages`
  code that has no generated pack or does not exist.
- **Repeated column names keep their meaning.** A second `Address` column was
  filed as address line 2, and a column could be lost when the file already had
  an `Email__2`.
- **`--schema-out` cannot overwrite** the input, the output, the quarantine file
  or the duplicates file. Two spellings of one file count as the same file.
- **`-o out.tsv` writes tabs**, as `.tsv` input is read.
- **`profile` counts malformed rows** and exits 2, instead of leaving them out.
- **An Excel workbook is named as one**, rather than blamed on `--encoding`.
- **A run that is stopped leaves no temporary file behind**, and exits 130
  (Ctrl+C) or 143 (terminated, or Ctrl+Break on Windows).
- Python: a cell longer than 131,072 characters no longer stops the run; output
  files get normal permissions instead of owner-only, and a replaced file keeps
  its own; a translation request that hangs no longer keeps
  `rolodexter-i18n` from exiting.
- Python: without the `fuzzy` extra, `map` says that misspelled headers were not
  matched.

Packages

- **npm: `require("rolodexter")` and `require("rolodexter/core")` share one set
  of classes**, so `instanceof` works across them.
- **npm: `import("rolodexter")` works from `node -e`** and other code that has
  no file of its own.
- The release workflow installs Bun before it publishes to npm, and PyPI waits
  for npm, so a failed npm publish cannot leave the two on different versions.

### Changed

- **`--dedupe` still reads a `Customer ID` column as a person's own id**, now
  documented and tested, with the option that leaves it out.
- **JSON and CSV output no longer stop at 100,000 rows.** Large output goes
  through a temporary file instead of memory. `--max-materialized-rows` still
  sets a limit when you pass one.
- **Python: `map` is about 3.5 times faster** on a 120,000-row CSV (19.9 s to
  5.4 s). A plain one-word name skips the name parser; results do not change.
- **JS: unrecognised headers resolve about 27 times faster** (4.2 ms to 0.15 ms each in a benchmark on Node 24). The fuzzy layer now skips aliases that share too few characters with the header to reach the match threshold, so verdicts do not change.

## [3.0.1] - 2026-12-16

**TL;DR**

- **JS CLI file output no longer drops errors silently.** `createTextWriter` propagates `WriteStream` errors and avoids hanging `waitForDrain` on destroyed secondary streams.
- **`--schema-in` keeps `default_region` in both Python and JS.** Saved schema files no longer lose their region setting on replay.
- **Faster `NameNormalizer` and missing-i18n handling.** Precompiled whitespace `RegExp`, dataframe column memoization, per-call `normalize` support in JS `ContactMapper`, and zero retry stall when `rolodexter-i18n` is absent.
- **Windows pytest compatibility.** Long 50k-char test IDs no longer fail `pytest` on Windows.

## [3.0.0] - 2026-11-11

**TL;DR**

- **Consent columns no longer turn into opt-outs.** A "yes" under `Email
  Consent` or `GDPR Consent` used to come out as "opted out"; consent now maps
  to `subscribed`, or to nothing.
- **Google and Outlook "Type" and "Label" columns stay out of your data.**
  `E-mail 1 - Type` (Home, Work) no longer lands in `email`.
- **`--dedupe` stops merging different people.** A shared office line, a
  company fax or `N/A` in the email column no longer makes two people one.
- **Correct text stays correct.** `IL`, `NSW` and `Apt 4B` keep their
  capitals, `Machado` stays `Machado`, a 7-digit local number is no longer
  turned into a fake international one, and phone extensions are kept.
- **The npm commands work on macOS and Linux**, and npm `generate_language()`
  generates language packs again.
- **New CLI options:** `--encoding` and `--delimiter` (semicolon exports from
  European spreadsheets map without a flag), `--csv-safe`, and
  `--duplicates-output` to review every row `--dedupe` dropped.
- **Releases publish only after the tests pass,** to PyPI and npm together,
  and neither registry's publish step holds a stored token.

**Upgrading from 2.x**

- **npm:** `schema.matches` is now a map. Use `schema.matches.get(header)` and
  `[...schema.matches.keys()]` where you used `schema.matches[header]` and
  `Object.keys(schema.matches)`. This is why the version is 3.0.0.
- `MappingSchema.from_dict` and `--schema-in` refuse a plan that names a field
  that does not exist, instead of creating it.
- Matching is stricter. Headers fuzzy matching used to guess at, such as
  `phone_type` and `email_type`, now map to nothing, and consent headers move
  off `email_opt_out`. Run `rolodexter profile` on a usual file to see what
  moved.
- The `service` argument, ignored since 2.0, now warns and will be removed.

**Everything in 3.0.0**

### Added

- **`--duplicates-output PATH`** on `map`, in both CLIs. With `--dedupe`,
  every row it drops is written to PATH as one JSON line,
  `{"row", "error": "duplicate of row N", "raw", "key", "first_row"}`, so each
  merge can be checked. The file is created only when the first duplicate
  turns up, and the summary line names it.
- **`--encoding` and `--delimiter`** on `map` and `profile`, in both CLIs.
  Encodings: `utf-8` (the default), `utf-8-sig`, `utf-16`, `latin-1` /
  `iso-8859-1`, `cp1252` / `windows-1252`. Without `--delimiter`, a `.tsv` file
  is read as tab-separated and any other file's header line is sniffed for
  `,` `;` tab or `|` outside quotes (a tie means comma), so semicolon exports
  from European spreadsheets map without a flag. A file that does not decode
  stops with `error: cannot decode PATH as ENC text; pass --encoding with the
  file's real encoding (e.g. --encoding cp1252)` and exit 1; the npm CLI used to
  put replacement characters where the accented letters were, without a word.
  A byte-order mark is accepted in CSV, JSON and JSONL input.
- **`--csv-safe`** on `map`: a header or text cell that starts with `=`, `+`,
  `-`, `@`, a tab or a carriage return gets a leading `'`, so a spreadsheet
  shows contact data rather than running it as a formula. Off by default.
- **`ROLODEXTER_CACHE_DIR`.** When it is set, both packages read and write
  generated language packs in that folder instead of the per-user cache
  folder. The npm package no longer looks for packs through `PYTHONPATH`.
- **npm: `generateLanguageAsync(lang, options)`** on `rolodexter/i18n`, the
  promise form of `generate_language`.
- **`MappingProfile.embedded_phone_count`** (also in `to_dict()`): phones found
  inside free-text columns, counted apart from the columns. See Changed.
- **Language packs record the fields that failed.** When some fields fail to
  translate, `generate_language` still writes the pack but lists them under
  `failed_fields`, and the next call translates only those again instead of
  serving the incomplete pack from cache. Both CLIs then print
  `[es] Spanish: N of M fields, A aliases; K failed (...)` and exit 2.

### Changed

- **One data file for the tables both packages keep.** The confidence
  values, field groups, header prefixes and hints, social URL patterns,
  country and state tables, casing word lists, the Mac/Mc exceptions and the
  40-language table now live in `tables.json`, beside `patterns.json`. Both
  packages read it (the wheel ships it; the npm build copies it into `dist`),
  so the two can no longer drift. The exported constant names are unchanged,
  and no verdict, cleaned value or warning changes. In the npm type
  declarations the seven confidence constants are typed `number` (they were
  their literal values, such as `1`). A test fails if the npm package's
  name-particle list names a particle nameparser does not know; it found
  `bon` and `heer`, which nameparser 2.8 dropped, so Python now adds them back
  itself and keeps them lowercase inside a name on every nameparser version,
  as npm does.
- **A header that starts with "Your" resolves without the fuzzy layer.**
  Form exports title a column with the question the person answered ("Your
  company name", "Your work email", "Your billing city"). The normalized
  layer now also tries the header without its leading `your_`, then the
  vendor and address prefixes after it, so these resolve at 0.95 through
  the alias table, in both packages. Before, the expansion rules covered
  `your_` plus a few dozen common fields and everything else went to fuzzy
  at 0.70 or 0.85, below a strict `confidence_threshold`. Over every alias
  in the table with "Your " in front (2,360 headers): 1,982 keep their field
  at higher confidence, 70 that matched nothing now match, and 298 change
  field, each to the one the alias table names for the rest of the header
  (fuzzy had filed "Your Apt" as `last_name`, "Your Bio" as `birthday` and
  "Your County" as `country`). The reference-header guard from 2.11.0 still
  holds: "Your primary phone ID" maps to nothing.
- **The npm CLI streams CSV input.** `rolodexter map` and `profile` on a
  `.csv` file now read it in chunks and hand each row on as soon as it is
  parsed, instead of reading the whole file and parsing every record first,
  so memory stays flat on large exports as it already did for JSONL. The
  parse rules are unchanged.
- **The npm CLI parses plain JSON and JSONL input much faster.** Input that
  holds no bare `NaN` or `Infinity` goes straight to `JSON.parse`; before,
  every file was first copied one character at a time and then rebuilt,
  which on a 24 MB file took over a second and hundreds of MB of memory.
- **Fuzzy matching is stricter: `FUZZY_LENGTH_RATIO` is 0.75 (was 0.5)** in
  both packages, and the npm package's containment score now applies the same
  length rule. A short alias inside a longer header no longer scores 0.85:
  `phone_type`, `email_type`, `phone_ext`, `field_1`, `Phoneish` and `Emailish`
  now map to nothing, and some typos (`moblie`, `replyt`, `tel_nationa`) map at
  0.70 instead of 0.85. The npm package's table of hand-written answers for
  misspelled headers is shorter: two special cases are gone because both
  packages now agree without them.
- **A `Contact` prefix is read like `Billing`.** `Contact Province`,
  `Contact Employer` and `contact_comments` map to `state`, `company` and
  `notes` at 0.95. They reached those fields only through the fuzzy
  containment score that the 0.75 ratio removed, and without this
  `Contact Province` was guessed as `phone`. `contact_email_id` still maps to
  nothing: it names the contact's email record, not an address.
- **`profile` counts embedded phones apart.** With `extract_embedded_phones`
  on, phones found inside free text no longer add to `fields_seen`,
  `matched_count` or `canonical_counts`; they are counted in
  `embedded_phone_count`. `strategy_counts["embedded_phone"]` is unchanged.
- **npm: `MappingSchema.matches` is a `MappingMatches` map**, not a plain
  object: `get(header)` (null when missing), `has`, `keys`, `values`,
  `entries`, `items`, `size` and iteration. Its JSON form is unchanged. A
  header named `get`, `set`, `entries` or `items` used to be overwritten by
  the plan object's own method and vanish from a saved plan. Code that read
  `schema.matches[header]` or `Object.keys(schema.matches)` should use
  `schema.matches.get(header)` and `[...schema.matches.keys()]`.
- **`MappingSchema.from_dict` refuses an unknown field name**, with
  `column 'E' names 'emial', which is not a canonical field`, instead of
  creating a new output field from the typo. Fields from the mapper's alias
  table and `overrides` targets are accepted.
- **Flattening warns when two payload keys flatten to one name**
  (`{"a.b": 1, "a": {"b": 2}}`): `'a.b': two payload keys flatten to this
  name; the later value replaced the earlier one`. In strict mode this raises,
  as every warning does.
- **npm CLI:** `profile` streams rows instead of loading the whole file first,
  the JSON size limit is checked from the file's size on disk, and
  `--schema-out` collects headers during the main pass instead of reading the
  input again.
- **Faster in both packages:** `map_dataframe` cleans each distinct cell value
  once per call, Python caches name parsing, npm fuzzy matching keeps one
  length-sorted alias list per registry instead of copying and scanning every
  alias on each unmatched header, and npm warning events no longer capture a
  stack trace.
- **One release workflow, gated on tests.** `publish.yml` runs a `verify` job
  (ruff, mypy, pytest, the npm type check and tests, the parity probes and the
  parity sweep) and publishes to PyPI and npm only after it passes. Before,
  PyPI uploaded with no tests and the two registries could split on a failed
  npm check. A manual run is allowed only from a tag. `npm-publish.yml` is
  gone.
- **CI tests what users install.** New legs: `pip install .` with no extras
  plus a smoke run of the `rolodexter` command; macOS for Python 3.12 and
  Node 24; Windows for Node 24; the built wheel installed into a fresh venv;
  the packed npm tarball installed into an empty folder with
  `npx rolodexter fields` run by name. The parity sweep runs in CI
  (`npm run check:sweep`, with its 40-language section left out by the new
  `--no-languages` flag, since that section translates over the network
  wherever the packs are not cached), the release scripts in `scripts/` are linted and
  type-checked, and a frozen Bun install checks that `bun.lock` matches
  `package.json`. The JS suite runs once per job instead of up to three times,
  and `prepack` only builds.
- **The version check covers every version site:** `package-lock.json`, the
  `version` field of both `patterns.json` copies, the site page and the
  pricing page, and it runs on Python 3.10.
- **npm: the Google Translate client is an optional peer dependency** instead
  of an optional dependency that installed by default. Install
  `@vitalets/google-translate-api` and `unidecode` yourself to generate
  language packs; mapping and cached packs need neither.
- **npm: the tarball ships `dist/src` and `dist/cjs` by directory** with test
  files left out, instead of a hand-kept list of every built file.
- **npm build:** `sync-patterns.mjs` finds the repo root without a `.git`
  folder, and the copy-budget check fails when its page is missing instead of
  passing.
- **npm publishes through trusted publishing, as PyPI does.** The release
  job exchanges GitHub's identity token for a short-lived npm credential, so
  neither registry's publish step holds a stored token, and `SECURITY.md` says
  so.
- Python `ContactMapper` drops a `__slots__` declaration that had no effect
  (the base class has none, so instances always had a `__dict__`).

### Deprecated

- **`service` and `default_service`**, ignored since 2.0, now warn:
  `the 'service' argument is ignored since rolodexter 2.0 and will be removed
  in a future release` (`DeprecationWarning` in Python, a `DeprecationWarning`
  process warning in npm, once per `map_batch` / `map_stream` call rather than
  per row).

### Fixed

- **Consent columns kept their meaning.** Ten consent headers (`Email
  Consent`, `Marketing Consent`, `GDPR Consent`, ...) were aliases of
  `email_opt_out`, so a "yes, I consent" cell came out as "opted out = true".
  `email_consent`, `marketing_consent` and `communication_consent` now map to
  `subscribed`; the other seven map to nothing. The yes/no cleaner now reads
  values by field: `email_opt_out` reads `unsubscribed` and `opted_out` as
  true, and `verified` keeps status words as text.
- **"Type", "Label", "Kind", "Display Name" and "Ext" columns of Google and
  Outlook exports are no longer filed as the value itself.** `E-mail 1 - Type`
  (`Home`, `Work`) used to land on `email` beside `E-mail 1 - Value`, and
  `E-mail 1 - Label` on `tags`. A "Group N - Property" header now falls back to
  the bare group only for `Value`, `Address`, `Number`, `URL` and `Formatted`,
  and a header that ends in a qualifier gets no rewritten, fuzzy or heuristic
  match. An alias that names the qualifier still matches (`Business Type` ->
  `industry`, `Inquiry Type` -> `subject`), and `Address 1 - PO Box` /
  `Address 1 - Extended Address` map to `address_line1` / `address_line2`.
- **`--dedupe` and `get_identity_keys()` no longer merge different people.**
  An `email:` key needs an email-shaped value, and a `phone:` key needs a full
  E.164 number (extension dropped) from `phone`, `home_phone` or `whatsapp`.
  `work_phone` and `fax` no longer make keys, so colleagues sharing an office
  line or a company fax stay separate rows, and a filler value such as `N/A`
  in the email column no longer makes every such row a duplicate.
- **Address and state cleaning keeps correct text.** `IL`, `NW`, `PO`, `USA`,
  `4B`, `NSW`, `QLD` and `D.C.` stay as written in mixed-case addresses, and in
  all-caps text compass points, unit numbers and US/Canadian region codes after
  a comma stay upper while the rest is title-cased (`1 OAK CT` -> `1 Oak Ct`,
  `LA JOLLA, CA 92037` -> `La Jolla, CA 92037`). A 2-3 letter all-caps state
  is left as written.
- **npm: `npx rolodexter` and `rolodexter-i18n` run on macOS and Linux.** npm
  installs them as symlinks, and the entry check compared the link's path with
  the module's real path, so the commands exited without doing anything. Both
  paths are now resolved first.
- **npm: `generate_language()` generates again**, under ESM and from
  `require()`. Its helper process imported a module that did not export the
  generator (broken in 2.12.0 and 2.13.0).
- **Name cleaning leaves ordinary names alone.** `Machado`, `Macias` and
  `Mackenzie` are no longer re-cased to `MacHado` and so on: the Mac/Mc rule
  applies only to a name that arrived all upper or all lower and is not on a
  34-name list kept the same in both packages. npm: `Jennifer Le` keeps `Le`,
  and `CPA`, `M.D.` and `Ph.D.` are cased as written. Python gives the same on
  nameparser 1.x (what pip installs on Python 3.10), which wrote
  `Jennifer le` and `Cpa`.
- **Phone numbers that start with `011` or `00` are read in the given region
  first.** With a region set, both packages parse the number in that region
  before treating a leading `011` / `00` as a dial-out prefix, so Johannesburg
  `011 234 5678` (ZA) becomes `+27112345678`, Delhi `011 2345 6789` (IN)
  `+911123456789`, and Australia's own dial-out `0011 61 2 9999 0000` (AU)
  `+61299990000`. Before, all three were left unnormalized. Without a region
  the dial-out rewrite is unchanged (`011 44 20 7946 0958` ->
  `+442079460958`).
- **A 7-digit local number is no longer turned into a fake E.164 number.**
  `555-1234` with region US used to become `+15551234`, which is not dialable,
  raised no warning and gave two people in different area codes one identity
  key. Only numbers possible as a full national number are formatted now; a
  local-only number is kept as written and gets the usual phone warning.
- **Phone extensions are kept.** `+1 415 555 0100 x123` becomes
  `+14155550100;ext=123` (RFC 3966 style) instead of silently dropping `123`,
  in mapped values and in phones found inside free text.
- **Phones and postcodes that arrive as numbers are cleaned as digits.**
  `4155550100` (a JSON or spreadsheet number) with region US becomes
  `+14155550100`, and a numeric postcode `94107` becomes `"94107"`, in both
  packages. Other non-text phone values (a float with a fraction, a yes/no, a
  dict) get the phone warning; empty cells (None, NaN, pandas NA) do not.
- **npm CLI: CSV output writes `True` / `False`** for yes/no fields, as Python
  does, instead of `1` and an empty cell.
- **npm CLI: a saved plan (`--schema-out`) and `profile --json` write
  `confidence` and `match_rate` as `1.0` / `0.0`**, as Python does, instead of
  `1` / `0`.
- **CSV written to a redirected stdout on Windows has `\r\n` line ends**, not
  `\r\r\n`, in both CLIs, and a newline inside a cell is no longer rewritten.
- **A `None` or other non-text payload key no longer crashes `map_payload`.**
  `csv.DictReader` puts the extra cells of an over-long row under `None`; that
  value now goes to `unmapped[None]`, and any other non-text key is matched on
  its text.
- **A saved mapping plan survives the header cache.** Verdicts loaded with
  `from_dict` / `--schema-in` used to live in the LRU cache, so
  `header_cache_max_size=0`, `clear_cache()` or eviction silently dropped them
  and the mapper guessed again. They now have their own store.
- **Very long headers no longer stall matching.** A header over 200
  characters skips the rewrite and fuzzy layers (the exact lookup still runs);
  a 50,000-character key resolves at once.
- **npm: non-ASCII headers are read as Python reads them.** Letters and
  digits of any script are kept when a header is normalized, so `Teléfono
  Móvil` and `Straße` match the same aliases in both packages.
- **Language pack generation:** Python's translation timeout is now enforced
  (each call runs with a deadline instead of passing `timeout=` to a client
  that ignored it), and npm's synchronous generation has an overall time
  limit. `--retranslate-fields` rejects unknown field names with a usage
  error, and Python's `--dry-run` works without `deep-translator`. The npm
  package now warns about a missing, unknown or corrupt language pack, with
  Python's wording.
- **CLI:** `profile --max-json-input-bytes` is applied (both CLIs ignored it);
  a blank CSV line is skipped in both CLIs (Python counted it as an empty
  contact); extra cells in an over-long CSV row are counted in a warning;
  `--keep-unmapped` keeps a column named `__proto__` in npm; an unexpected
  error prints one `error: internal error: <Type>: <message>` line and exits 1,
  and npm with `--on-error skip` no longer skips every row on an internal bug.
- **Countries:** `U.K.` gives `GB`, as `UK` does, and a two-letter value is
  taken as a country code only if it is one of the 249 ISO 3166-1 codes
  (`ZZ` stays `ZZ`).
- **Timestamps keep their time.** `created_at`, `updated_at` and
  `last_contacted` keep time and zone (`2024-3-5 9:30+0530` ->
  `2024-03-05T09:30+05:30`), and a day the month does not have (`2024-02-31`)
  is left unchanged instead of accepted.
- **`map_dataframe` reports every value warning**, ambiguous dates included,
  not only phone and email warnings.
- `patterns.json` says version `2.13.0` (it said `2.10.0`), and the version
  check now covers it.
- **A name value is never emptied.** On nameparser 2.x, Python turned a name
  cell holding no name (a lone `\`, a quote, a zero-width space, a byte-order
  mark) into `""`; it now keeps the value as written, as nameparser 1.x and
  the npm package do.
- **npm:** a warning that quotes an infinite or NaN number writes `inf`,
  `-inf` or `nan`, as Python's `repr()` does (it wrote `Infinity`).

### Security

- **Log lines, warning events and `NormalizationError` messages no longer
  contain contact values.** They name the header and the warning's category
  (`'Mobile': invalid_phone`); the full text stays in `result.warnings`, which
  the caller owns.

## [2.13.0] - 2026-09-27

### Added

- **Golden public-API snapshots with a breaking-change verdict.**
  `scripts/api_snapshot.py` renders the public surface of `rolodexter`,
  `rolodexter.core` and `rolodexter.i18n`, and of the npm package's three
  entry points (read from `packages/js/src` with the TypeScript checker, no
  build needed), into one golden file per export under `scripts/api_golden/`.
  Each export and member also gets an 8-character hash over its own
  declaration and every local type it reaches, so a change deep in a shared
  type shows up on each export that uses it. A missing name is reported as
  `BREAKING`, a changed hash as `POTENTIALLY_BREAKING` and a new name as
  `POTENTIALLY_NON_BREAKING`, with a suggested semver bump; renaming a
  `CanonicalField` member reads as `BREAKING` in both languages at once.
  `npm run check:parity` runs it, so CI and `npm pack` fail on an unreviewed
  API change; `--update-goldens` accepts a deliberate one by writing,
  rewriting or deleting exactly the affected files. The approach follows
  TensorFlow's API compatibility test and React Native's per-export API
  hashes; the code is new.
- **`ContactMapper.trace_header(header, *, value, default_region)`**, in both
  packages: every pipeline layer's verdict on one header (exact, normalized,
  fuzzy, heuristic), in order, with `selected` on the layer `map_payload`
  would take. Unlike `identify()` it runs every layer, so a later layer's
  opinion is visible too, and it neither reads nor writes the header cache.
- **`scripts/parity_sweep.py` names the first stage that diverges.** Each
  diverging case is traced through both packages and charged to the earliest
  stage whose log differs (a header layer, the value normalizer, or result
  assembly), so the report says which layer of the port is wrong rather than
  only how many cases differ. `--show` and the NEW list carry the stage, and
  `--json` prints the per-stage summary, with the earliest diverging stage,
  for tooling. Idea from the React Compiler's Rust-port harness.

## [2.12.0] - 2026-09-02

### Changed

- **Python: a name that arrives with a deliberate inner capital keeps it.**
  `NameNormalizer.normalize("DeAngelo")` returns `"DeAngelo"`, where every
  earlier release returned `"Deangelo"`; likewise `LaToya`, `DiCaprio`,
  `JoAnne`, `Smith-DeAngelo` and `DeÁngelo`. All-lower and all-upper input is
  still re-cased from rules, so `deangelo` and `DEANGELO` both normalize to
  `Deangelo`, and nameparser's particle, Mc/Mac, title and suffix handling is
  unchanged. This was the last open behavioral disagreement with the
  JavaScript package, which had preserved these capitals since its first
  release, and it is the rule `AddressNormalizer` already applied to
  `iPhone Way`. The trade-off is that `DeAngelo` and `deangelo` no longer
  normalize to one string; compare names case-insensitively, as the identity
  keys already compare emails. This is a behavior change for a common field
  and is versioned as a minor release. The rule holds through an apostrophe
  (`O'DeAngelo`), a Mc/Mac prefix (`McDeAngelo`, `MacARTHUR`) and a token
  with no first letter to raise (`0x1F`); only a particle nameparser
  lowercases on purpose inside a name (`Jane vander Berg`) and a suffix it
  expands (`PhD` to `Ph.D.`) are left as nameparser made them, which is what
  the JavaScript package does too.
- **JS: the inner-capital test is Unicode-aware.** `smartTitleCase` looked
  for an ASCII `[A-Z]` after the first letter, so `DeÁngelo` flattened to
  `Deángelo` while `DeAngelo` was kept. It uses `\p{Lu}` now, matching
  Python's `str.isupper()`. The same test now guards the Mac rule, so
  `MacARTHUR` is kept as written rather than re-cased to `MacArthur`.
- **Module layout.** `src/rolodexter/core.py` (3,454 lines) is split into
  `_geo`, `_models`, `_normalizers`, `_patterns`, `_strategies`, `_mapper` and
  `_text`; `rolodexter.core` re-exports the whole surface, so every existing
  `from rolodexter.core import ...` keeps working, and each re-exported class
  and function still reports `rolodexter.core` as its `__module__`, so
  tracebacks, reprs and pickles read exactly as they did in 2.11.1 (a
  `MappingResult` pickled by 2.12.0 loads on a 2.11.1 rollback).
  `packages/js/src/index.ts` (4,855 lines) is split the same way into `_*.ts`
  modules; the package entry points (`rolodexter`, `rolodexter/core`,
  `rolodexter/i18n`) and their exports are unchanged. Every statement moved
  verbatim; the parity probes and the 37,705-case sweep report no behavior
  change from the move. One thing does change: a `unittest.mock.patch`
  target on `rolodexter.core.<name>` no longer reaches the code that runs,
  because the code now looks its collaborators up in the owning module. Patch
  that module instead: `rolodexter._mapper.normalize_value`,
  `rolodexter._mapper.PatternRegistry`, `rolodexter._mapper.FuzzyMatchStrategy`
  (and the other strategies), `rolodexter._normalizers.<Normalizer>`.
- **Python: nameparser's particle set is a private `Constants`, not the
  shared singleton.** `NameNormalizer` used to add its extra particles to
  `nameparser.config.CONSTANTS` on first use. nameparser 2.2 deprecates
  mutating the singleton for removal in 3.0, so every first `map_payload`
  raised `DeprecationWarning` under `-W error` (or `filterwarnings = error`
  in a pytest config), and the particles leaked into every other `HumanName`
  in the process. A private `Constants` instance is built once and passed to
  each `HumanName`; output is unchanged. The dependency is pinned
  `nameparser>=1.1,<3` so the untested major cannot arrive through a fresh
  install, the same way `phonenumbers<10` already is.

### Fixed

- **JS: the shipped type declarations did not type-check.** After the
  `index.ts` split, `index.d.ts` re-exported names that `stripInternal` had
  just removed from the modules that own them (the camelCase i18n helpers and
  the translator function types), and two emitted interfaces named the
  stripped types. Any TypeScript consumer with `skipLibCheck` at its default
  of `false` got eleven errors inside `node_modules` on
  `import { ContactMapper } from "rolodexter"`; 2.11.1 type-checked clean.
  Found by the pre-release review, not by CI, because `tsc` checks the
  sources and this package's own tsconfig skips lib checks. A test now runs
  `tsc` over the emitted entry-point declarations with `skipLibCheck: false`,
  and `index.ts` re-exports only what survives stripping.
- **JS: `require("rolodexter/i18n")` crashed at load time.** Both CLIs
  guarded their "am I the entrypoint?" check with
  `fileURLToPath(import.meta.url) === process.argv[1]`, which is right under
  ESM and fatal in the esbuild CommonJS bundles, where `import.meta` is an
  empty object: `fileURLToPath(undefined)` threw `ERR_INVALID_ARG_TYPE` at
  require-time in every file-invoked Node process. Only `node -e`, which has
  no `argv[1]`, short-circuited before the throw, and `node -e` was how the
  existing test exercised the bundles. Present since the CJS bundles first
  shipped. The guard lives in one helper now (`__filename` under CommonJS, the
  caller's `import.meta.url` under ESM), and a test requires every bundle
  from a real script.
- **JS: a hyphenated Mac surname lost the casing of its second half.** The
  Mac rule ran before the hyphen split and lowercased everything after
  `Mac`, hyphen included: `MacIntyre-Smith` came back `MacIntyre-smith` where
  Python kept `Smith`. The split runs first now. Pre-existing.
- **JS: a column literally named `__proto__` is kept.** In JavaScript
  `obj[key] = value` treats that key as the prototype setter, so the value is
  discarded and the object's prototype replaced. `map_payload` was hardened
  against this in 2.11.0; everything built from `compile_schema` was not, and
  a differential run over every public entry point found eight sites that
  lost the column: `MappingSchema.matches`, `column_map()`,
  `unmatched_headers()` (which reported `[]` against Python's
  `["__proto__"]`), `to_dict()` (the mapping lockfile, so a saved plan
  silently omitted the column it exists to pin), `from_dict()`, a canonical
  field named `__proto__` via `overrides`, a nested `__proto__` key under
  depth-flattening, and the CLI's `--override HEADER=field` map and its CSV
  header row. Python's `dict` has no such key and kept the column throughout.
  Pinned by tests in both languages and five cases in the CI probe.
- **JS: strip, split and collapse on Python's whitespace set.** Python's
  `str.strip()` and JavaScript's `trim()` disagree in both directions:
  `trim()` strips U+FEFF and Python does not; Python strips U+001C-001F and
  U+0085 and `trim()` does not. A UTF-8 CSV puts a byte-order mark on its
  first field, so this reached ordinary data: the same column normalized to
  `""` in one package and kept its mark in the other, and a BOM-prefixed
  header (what Excel writes) resolved at 1.0/`exact` in JavaScript against
  0.95/`normalized` in Python, so a confidence threshold above 0.95 kept the
  column in one package and dropped it in the other. The JavaScript package
  now uses Python's 29-code-point whitespace set, derived from CPython rather
  than typed by hand, in every value and header path; a BOM-prefixed header
  therefore resolves at 0.95/`normalized` in both. Two things fell out of the
  same work: `repr` output in warnings escapes non-printable characters the
  way Python's `repr()` does, so a warning quoting a value that holds a
  control character reads the same in both packages; and the phone-value
  warning in `map_payload` and `map_dataframe` no longer treats a value that
  is only a byte-order mark as blank.

- **JS: a country or state value that names an `Object.prototype` member
  returned an object or a function instead of a string.** The geo lookup tables
  were plain objects, which inherit `Object.prototype`, so
  `normalize_value("country", "constructor")` returned the `Object` *function*
  and `"__proto__"` returned `Object.prototype`, from an API typed to return a
  string. `JSON.stringify` encodes a function as nothing, so the field vanished
  from `to_dict()` output rather than failing loudly. Python `dict` lookups
  have no inherited members and were never affected. The three tables are now
  built with `Object.create(null)`, so reads are safe by construction rather
  than by the accident that only lowercase member names could collide. This is
  the read-side counterpart of the 2.11.0 `__proto__`-as-a-column fix.
- **JS: `generate_language()` accepted any `Object.prototype` member name as a
  supported language code.** The gate used `in`, which walks the prototype
  chain, so `generate_language("constructor")` passed validation and then threw
  `TypeError: function is not iterable` while destructuring `Object` as a
  `[code, name]` pair. Python raised a clean `ValueError` naming the unsupported
  language. Both gates and `normalizeLanguageCode()` now use `Object.hasOwn`,
  so the two packages report the same error for the same input.
- **`scripts/parity_sweep.py --show` crashed with `UnicodeEncodeError` on a
  Windows console.** It printed diverging values unescaped, so the tool for
  inspecting a divergence died on exactly the non-English cases it exists to
  explain. It escapes to ASCII now, which also makes invisible characters
  visible rather than rendering two different ones identically. The sweep's
  subprocess encoding is pinned to UTF-8 for the same reason the probes' is.

## [2.11.1] - 2026-08-09

### Fixed

- **`rolodexter --version` in the NPM package reported the wrong number.**
  `packages/js/src/index.ts` hardcoded the version it exports as `version` /
  `__version__` and prints from the CLI, and nothing compared that literal to
  `package.json`, so 2.11.0 shipped to NPM announcing itself as 2.10.0. The
  library itself was unaffected. `scripts/check_release_versions.py` now checks
  the literal too, and the JS test reads the expected value from `package.json`
  instead of pinning it, so an assertion can no longer agree with a stale
  source. The Python package reads its version from `importlib.metadata` and was
  never affected.

## [2.11.0] - 2026-08-09

Minor release: a pre-flight `profile` command, reproducible-import tooling
(schema lockfiles, per-column overrides, dedupe), new date/country/state
normalizers, and a batch of correctness and safety fixes across the CLI, core
library, and JS package.

### Added

- **`rolodexter profile INPUT`.** Reports match rate, which canonical fields
  were populated, which headers went unmapped, and warning counts, without
  writing any mapped output. This is the "what will I lose?" pre-flight step
  the CLI previously had no answer for. Supports `--json`, `--max-rows`,
  `--no-normalize` (faster; drops value-level warning counts), and the usual
  `--region` / `--languages` / `--min-confidence` / `--override` flags.
- **`rolodexter --version`.**
- **Reproducible imports: `map --schema-out` / `--schema-in`.** Saves the
  resolved header plan to a JSON file and replays it on a later run, so an
  import routes columns identically across runs and across a `patterns.json`
  update. Call it a mapping lockfile. At the library level,
  `MappingSchema.to_dict()` / `MappingSchema.from_dict(data, mapper)` do the
  serialization, and the new `ContactMapper.seed_header_cache(matches)` is
  what makes a replayed plan win over live resolution.
- **`map --override HEADER=FIELD`** (repeatable; also available on `explain`
  and `profile`). Forces a column to a canonical field regardless of what the
  alias table would otherwise resolve, e.g. `--override MMERGE3=full_address`.
- **`map --keep-unmapped`.** Previously the CLI silently dropped every column
  it could not map. It now warns on stderr listing the dropped columns, and
  this flag carries them through to the output instead.
- **`map --dedupe`.** Drops later rows that share an identity key (email,
  phone, or source id) with an earlier row.
- **New value normalizers.** Dates now normalize to ISO-8601 (`birthday`,
  `created_at`, `updated_at`, `last_contacted`); countries to ISO 3166-1
  alpha-2; US states and Canadian provinces to their 2-letter code. The date
  normalizer refuses to guess: it only reorders a value when the order is
  unambiguous, and reports an ambiguous value (`03/04/2024`, a two-digit year)
  as a warning rather than silently picking a day/month order.
- **`MappingWarning`.** `MappingResult.warnings` entries are now a `str`
  subclass carrying `.category` (a `WarningCategory` value); fully backward
  compatible, since they still compare, format, and JSON-serialize as plain
  strings. `profile()` now groups warnings by that category instead of
  matching substrings of the message text.
- **Per-call `normalize=` override.** `map_payload`, `map_batch`,
  `map_stream`, and `profile` all accept a per-call `normalize=` argument.

### Fixed

- **`map` exits 2 (not 0) when rows were skipped or quarantined,** so a
  pipeline can gate on it instead of reporting success on a run that silently
  dropped rows.
- **Duplicate CSV column names are no longer lost.** A CSV with two columns
  sharing a name used to have the first silently discarded by
  `csv.DictReader`; both are now kept (the repeat is renamed with a `__N`
  suffix) and merged by the mapper's normal collision handling.
- **A headerless CSV now warns loudly** instead of silently treating row 1 as
  the schema and losing that record.
- **`map input.csv -o input.csv` is refused** instead of destroying the
  source file. Mapping is lossy in both directions (formatting is rewritten,
  and any unmapped column is dropped unless `--keep-unmapped` is set), so
  overwriting the source in place had no undo.
- **`--on-error quarantine` no longer creates or truncates the quarantine
  file on a run with zero failures,** so a clean re-run no longer destroys
  the previous run's rejects.
- **A bare five-digit value is no longer guessed as a postal code without a
  corroborating header,** so an order total or an account balance is no
  longer filed as someone's address.
- **A header naming a foreign key** (`primary_phone_id`, `contact_email_id`,
  `email_ref`) **is no longer routed to the field that holds the value
  itself.**
- **`get_identity_keys()` no longer pairs `source_id` with `source_service`
  by list position,** which fabricated a vendor attribution when a payload
  had several of each.
- **`import rolodexter` no longer eagerly loads libphonenumber metadata.**
  Startup dropped from about 210 ms to about 80 ms, and `rolodexter fields`
  from about 850 ms to about 220 ms end to end.
- **A malformed i18n cache file with a non-string alias is now skipped as
  corrupt** instead of raising an uncaught `AttributeError` out of
  `ContactMapper()`.
- **An unsupported or wrong-case i18n language code is now reported** instead
  of silently ignored.
- **Email values that are not shaped like an email now produce a warning,**
  matching what the phone field already did.
- **`profile()` gained a `normalize=False` fast path** for a quicker preview
  on a large export (drops value-level warning counts).
- **JS: a column literally named `__proto__` is now preserved as data**
  instead of being dropped and replacing the returned object's prototype,
  matching Python.
- **JS: the name-particle set was missing entries,** so some names
  capitalized differently than they did in Python; the sets now match.

### Security

- **i18n language-code path traversal.** An unvalidated language code could
  traverse out of the i18n cache directory and have an arbitrary JSON file
  merged into the alias routing table that decides where every column of a
  contact export is routed. Language codes are now validated against the
  supported set and case-folded, so `"ES"` resolves the same as `"es"`.

## [2.10.0] - 2026-07-23

Minor release: streaming import diagnostics and cross-import identity helpers,
plus correctness and safety hardening for pattern registries, DataFrames, and
CLI output.

### Added

- **Streaming import profiler.** `ContactMapper.profile()` now provides
  constant-memory, batch-level readiness diagnostics in Python and JavaScript:
  aggregate match rate, canonical and unmapped counts, strategy usage, and
  categorized warnings. Optional `max_rows` previews do not consume the next
  iterator item.
- **Deduplication identity helpers.** `MappingResult.get_all_emails()` flattens
  email collisions, while `get_identity_keys()` emits normalized, prefixed
  email, phone, and service-scoped source identifiers for matching contacts
  across imports.

### Fixed

- **Collision-safe DataFrame output.** Python and JavaScript DataFrame adapters
  now reserve unmatched source labels when assigning canonical `__N` suffixes,
  preventing duplicate output columns from hiding contact data. Duplicate input
  labels are rejected with an actionable error because they cannot be renamed
  unambiguously.
- **Safe quarantine destinations.** Both CLIs reject quarantine paths that
  resolve to the input or mapped output path, preventing accidental overwrite
  and eliminating a dual-writer collision in streaming JavaScript output.
- **Validated custom pattern registries.** Malformed field, expansion, and
  override data now raises `PatternLoadError` at construction rather than
  leaking low-level exceptions or silently treating a string as individual
  aliases.
- **Unique JavaScript atomic temp files.** CLI writes now use exclusive,
  randomized temporary names so concurrent processes cannot share a temp file.

### Testing

- CI now enforces dependency hygiene, high-confidence dead-code detection, and
  pylint error checks in addition to Ruff, mypy, tests, parity probes, and
  package checks.

## [2.9.1] - 2026-07-09

Patch release: internal hardening with no public API changes.

### Changed

- **Shared header normalizer.** The exact, normalized, and fuzzy match
  strategies now route header normalization through one shared helper instead
  of three separate implementations.
- **Single-source address alias list.** The address-prefix alias list is now
  derived from `patterns.json` instead of being maintained separately.
- **i18n cache validation.** Per-user i18n cache JSON is validated on load;
  invalid caches now warn and regenerate instead of failing silently.
- **Fuzzy-match index precompute.** The fuzzy alias index is now built once
  and reused instead of being rescanned per header.
- **Py/JS conformance fixtures.** `tests/fixtures/conformance_cases.json` adds
  a shared corpus exercised by both `pytest` and the JS test runner.

## [2.9.0] - 2026-07-08

Minor release: new public features and API additions (first-class
TypeScript/NPM package, expanded CLI, batch/stream/schema/DataFrame helpers)
alongside correctness fixes, safer CLI/i18n behavior, and CI compatibility with
current dependency/tooling resolutions.

### Added

- **TypeScript/NPM package candidate.** `packages/js` now builds a typed
  `rolodexter@2.9.0` package with exact, normalized, fuzzy, and heuristic
  matching; public normalizers, phone helpers, match strategies, Python-shaped
  aliases, cached i18n loading/generation helpers,
  batch/stream/schema/DataFrame-style helpers, ESM and CommonJS exports,
  `rolodexter` and `rolodexter-i18n` CLIs, and tests. It syncs the Python
  `patterns.json` table before build to avoid alias drift.
- **Shared Python/TypeScript golden corpora.** CRM/export header fixtures now
  live in `tests/fixtures/golden_corpora.json` and are exercised by both
  Python and TypeScript tests.
- **Manual NPM publish workflow.** `.github/workflows/npm-publish.yml` runs the
  JS package checks and dry-run pack by default, with opt-in publishing once NPM
  credentials or trusted publishing are configured.

### Fixed

- **List-valued fields now normalize consistently.** Python list values for
  `tags` now route through `ListNormalizer`, trimming and filtering empty
  entries instead of bypassing field-specific normalization.
- **TypeScript parity gaps tightened.** The JS package now supports
  Python-style normalizer instance calls, DataFrame-like adapters, i18n cache
  helper exports, missing-cache warnings, streaming JSONL/CSV CLI paths, and
  additional `nameparser` title/comma-name cases.
- **NPM package exports now mirror Python entry points.** The package root,
  `rolodexter/core`, and `rolodexter/i18n` expose Python-shaped names.
- **Phone and CLI edge-case parity tightened.** JS now matches Python for
  7-digit US local phone normalization, cross-country number-match behavior,
  7-digit US local national formatting, reply-to/owner fuzzy edge cases,
  leading-plus numeric CLI arguments, JSONL quarantine diagnostics, and strict
  numeric CLI argument parsing.
- **Duplicate list-valued aliases now merge flat and dedupe.** Multiple `tags`
  aliases no longer produce nested lists on collision.
- **`map_batch()` now supports embedded-phone extraction parity.** The
  `extract_embedded_phones` option is accepted and forwarded to `map_stream()`.
- **`compile_schema()` and `map_dataframe()` now honor confidence thresholds
  and strict mode.** Low-confidence schema/DataFrame matches are dropped the
  same way `map_payload()` drops them, and strict mode raises on warnings.
- **Confidence thresholds are validated.** Constructor and per-call thresholds
  now reject values outside `0.0` to `1.0`.
- **CLI file output is atomic.** `rolodexter map -o OUT` writes to a
  same-directory temp file and replaces the target only after a successful map,
  avoiding partial or truncated outputs on strict/fault failures.
- **CLI row failures are isolatable.** `rolodexter map --on-error` now supports
  `fail` (default), `skip`, and `quarantine`, including row-numbered warnings
  for malformed JSONL rows and strict normalization failures.
- **CLI materialization is bounded.** JSON input file reads and JSON/CSV output
  collection now have explicit caps (`--max-json-input-bytes`,
  `--max-materialized-rows`) while JSONL output remains streaming.
- **i18n cache reads are read-only.** Cache discovery and loading no longer
  create package/user cache directories or `.probe` files; generated cache
  writes now go to the platform user cache and use temp-file replacement.
- **i18n generation is bounded and fault-isolated.** Translation calls now use
  configurable timeout/retry/backoff options, worker counts are clamped, and one
  failed language no longer prevents other worker results from being reported.
- **i18n generation dependencies are split from runtime cache loading.** The
  lightweight `i18n` extra is dependency-free, while `i18n-generate` installs
  `deep-translator` and `unidecode` for cache generation.
- **`PatternRegistry.all_aliases` no longer exposes mutable internals.** It
  keeps returning a `list[str]` for compatibility, but now returns a copy.
- **Embedded phone extraction is bounded.** Opt-in free-text scanning now caps
  scanned text length plus matches per field and payload, and records warnings
  when those limits stop the scan.
- **Header-resolution caching is bounded.** `ContactMapper` now uses an LRU
  header cache with `header_cache_max_size=4096` by default, plus
  `clear_cache()` and `cache_info()` for long-lived mapper instances.
- **Value-shape heuristics are less eager.** Generic date-shaped values no
  longer map to `birthday` without a birth/DOB header hint, and digit-only
  phone-shaped values require a phone/tel/mobile-style header hint. Formatted
  and E.164 phone values still match by shape.
- **Removed stale prototype documentation.** The old tracked `rolodexter.md`
  prototype dump was deleted because it was not referenced by package metadata,
  docs, or tests.
- **CI type checking no longer depends on line-level ignores for `nameparser`.**
  The untyped dependency is handled through mypy configuration so newer mypy
  releases do not fail on unused ignore comments.
- **NPM package publish metadata is clean.** The JS package now uses an
  npm-normalized CLI `bin` path and includes `LICENSE` in the packed tarball,
  so `npm publish --dry-run` accepts the package without auto-correcting the
  CLI entry.
- **NPM parity gaps from audit were closed.** TypeScript now matches audited
  Python behavior for fuzzy confidence bands, quoted/parenthesized nickname
  parsing, short local phone-number comparisons, and
  `MappingSchema.default_region`.

### Changed

- README i18n wording now reflects the current cache-only runtime behavior:
  language aliases must be generated ahead of mapper construction.

### Testing

- Added focused regressions for list normalization, schema/DataFrame threshold
  handling, atomic CLI output, CLI row fault isolation, read-only i18n cache
  discovery, i18n generation resilience, and alias-list immutability. Added CLI
  materialization-limit tests, long-notes and match-limit coverage for embedded
  phone extraction, i18n user-cache/dependency-split tests, ambiguity guards for
  date/phone value-shape heuristics, plus LRU cache-control coverage.

## [2.8.0] - 2026-05-28

Forward-looking feature release: observability, a CLI, DataFrame + streaming
APIs, an accuracy benchmark, and supply-chain hardening.

### Added

- **`rolodexter` command-line interface** (`rolodexter <cmd>` or
  `python -m rolodexter`):
  - `map IN [-o OUT]` maps a CSV/JSON/JSONL export to the canonical schema
    (formats inferred from extensions; `--region`, `--languages`, `--strict`,
    `--min-confidence`, `--no-normalize`, `--embedded-phones`).
  - `explain HEADER [--value V]` shows how a header resolves and why.
  - `fields` lists every canonical field.
- **`ContactMapper.map_dataframe(df)`** (pandas, via the `pandas` extra).
  Returns a copy with columns renamed to canonical fields and values
  normalized; unmatched columns are preserved, collisions get a `__N` suffix.
- **`ContactMapper.map_stream(iterable)`.** Lazily yields one `MappingResult`
  per row, keeping memory constant for million-row CSV/JSONL streams.
  `map_batch` now delegates to it.
- **`ContactMapper.compile_schema(headers)`** → **`MappingSchema`.** Resolves
  a fixed header set once into a reusable plan with `column_map()` (header →
  canonical, ideal for DataFrame/SQL renames), `unmatched_headers()`, and
  `apply(row)`.
- **`MappingResult.warnings`.** Non-fatal issues (a phone that didn't reach
  E.164, or a match dropped by the confidence threshold), also surfaced in
  `to_dict()`.
- **`MappingResult.explain()`.** A human-readable, ASCII summary of the
  mapping (used by `rolodexter explain`).
- **`strict` and `confidence_threshold`** on `ContactMapper()` /
  `map_payload()` / `map_batch()` / `map_stream()`. `strict` raises
  `NormalizationError` on any warning; `confidence_threshold` drops
  below-threshold matches to `unmapped`.
- **`NormalizationError`** exception and a configured library logger
  (`logging.getLogger("rolodexter")`, silent by default via `NullHandler`).
- **`pandas` optional extra** (`pip install rolodexter[pandas]`).

### Changed

- **`__version__` is now read from package metadata** (`importlib.metadata`)
  instead of a hand-maintained literal, removing a source of version drift.
- **`MappingResult.get_match` is O(1)** via a lazily-built header index, and
  `to_dict()` computes its counts in a single pass.

### Security

- **Heuristic data-shape matching now skips values longer than 512 chars.**
  Cell values are caller-controlled, and nothing longer is a phone/email/URL,
  so this is both correct and a cheap guard against pathological inputs.
- Added `SECURITY.md` and Dependabot (pip + GitHub Actions).
- Capped `phonenumbers` at `<10` for parsing stability while allowing 8.x/9.x.

### Testing

- Added labeled **golden corpora (HubSpot/Salesforce/Google/Mailchimp/Outlook)**
  with measured precision/recall floors and a no-misroute guard, plus
  **Hypothesis** property tests (determinism, never-crashes, idempotent
  normalization). Suite is now 861 tests at ~96% branch coverage.

## [2.7.0] - 2026-05-28

Code-health audit follow-up: scalability, reliability, and data-quality fixes.

### Performance

- **Header resolution is cached across rows.** The header-only strategies
  (exact / normalized / fuzzy) are deterministic per header, so `map_payload`
  / `map_batch` now resolve each unique header once and reuse the verdict for
  every subsequent row. Bulk ingestion of CSV/exports (where every row shares
  the same headers) now scales with the number of *unique headers*, not rows;
  a 20k-row mixed-header batch drops from ~33 s to ~1 s. Value-dependent
  heuristics still run per row, so per-row correctness is unchanged.

### Changed

- **`PatternRegistry` / `ContactMapper` no longer translate over the network
  during construction.** Requesting a language now loads only pre-generated
  cache files; a supported-but-uncached language is skipped with a logged
  warning explaining how to generate it offline (`python -m rolodexter.i18n`).
  This removes unbounded network latency and silent rate-limit failures from
  the object constructor. Translation generation remains available as an
  explicit step via `i18n.generate_language()` / the CLI.
- **`AddressNormalizer` no longer uses `str.title()`**, which mangled common
  address tokens (`MCDONALD` → `Mcdonald`, `5TH` → `5Th`, `Macy's` → `Macy'S`).
  Title-casing now preserves ordinals, Mc-names, already-mixed-case tokens, and
  apostrophe segments (`O'Brien`, `Macy's`).

### Added

- **`default_region` parameter** on `ContactMapper()`, `map_payload()`, and
  `map_batch()` (and `HeuristicMatchStrategy()`), default `"US"`. Controls the
  region used by value-shape phone detection and embedded-phone extraction, so
  non-US data no longer relies on a hardcoded US assumption.
- **`MatchStrategy.header_only`** class flag (default `False`) marking
  strategies whose verdict depends only on the header, enabling the per-header
  cache above. Custom strategies opt in explicitly.

### Fixed

- **Phone values now normalize to E.164 through `map_payload` / `map_batch`.**
  `default_region` previously reached only header matching, not the
  value-normalization layer, so a national-format number without a `+` prefix
  (e.g. `"(202) 555-0143"`) was silently left raw even with `default_region`
  set. `normalize_value()` now accepts and forwards `default_region` to phone
  normalization, so `map_payload({"mobile": "(202) 555-0143"})` yields
  `"+12025550143"`.
- **Fuzzy matching no longer misroutes columns via short embedded aliases.**
  `WRatio`'s partial-ratio component ranked a short alias contained in a longer
  header (e.g. `tel` inside `job_titel`) above the intended field, sending
  `"Job Titel"` to `phone` instead of `job_title`. Fuzzy matching now considers
  the top candidates and rejects any whose length is far from the header's
  (`FUZZY_LENGTH_RATIO`), keeping genuine typo recovery while dropping the
  degenerate substring matches.
- **`FuzzyMatchStrategy` alias-cache thread-safety.** The length-filtered
  alias cache is now guarded by a lock, so a single `ContactMapper` is safe to
  share across worker threads. Thread-safety is now documented on
  `ContactMapper`.
- Removed a stray committed `logs/mcp-calls.jsonl` artifact and ignored the
  `logs/` directory.

### Security

- **Removed a PyPI upload token from the working-tree `.env`.** Releases use
  OIDC trusted publishing, so no token is needed. Added a `gitleaks` secret
  scan to CI to prevent recurrence. (The previously-stored token must be
  revoked on pypi.org; it cannot be revoked from the repo.)

## [2.6.6] - 2026-05-23

### Fixed

- **`_merge()` deduplication.** When multiple aliases on a payload (e.g. `phone` and `mobile`) carry the same normalized value, the result no longer contains duplicate list entries.
- **`PatternRegistry._all_aliases` deduplication.** Aliases that appeared in both the `fields` table and expansion rules (e.g. `"first"`), or across English + i18n layers, are no longer counted multiple times.  Cuts the fuzzy-match scan list to unique entries.
- **`HeuristicMatchStrategy` phone false-positives.** Bare-digit strings that match the loose phone regex are now confirmed against libphonenumber's `is_possible_number`, so 10-digit numeric IDs are no longer misclassified as phones.
- **`NameNormalizer._ensure_prefixes` thread-safety.** The one-time `nameparser` prefix patch is now guarded by a double-checked lock.  The i18n CLI's worker pool could previously race on first use.
- **`_phone._wrap()` italian leading zero.** Reads `national_number` directly while preserving `italian_leading_zero` (e.g. Italian numbers).
- **i18n `_translate_batch`** logs warnings on batch + per-phrase failures instead of swallowing them silently.
- **i18n `generate_language`** no longer writes an empty cache file when zero translations succeed and no prior cache exists; the next invocation can retry instead of short-circuiting.
- **i18n `_package_i18n_dir`** probe uses `unlink(missing_ok=True)` to survive transient races (AV scanners, parallel probes).

### Performance

- **`FuzzyMatchStrategy`** caches the length-filtered alias list across calls instead of rebuilding it per header.  Invalidates only when the alias set grows.
- **`NormalizedMatchStrategy` / `FuzzyMatchStrategy`** use module-level compiled regexes instead of recompiling per call.

### Removed

- 11 redundant aliases from `patterns.json` that the expansion engine already generates (`primary_email`, `personal_email`, `primary_phone`, `secondary_phone`, `personal_phone`, `business_fax`, `mailing_city`, `mailing_state`, `mailing_zip`, `mailing_country`, `personal_website`).  Total aliases: 615 → 604; no behavior change.

## [2.6.5] - 2026-03-01

### Added

- **`ListNormalizer`.** Tags and other list-adjacent fields now auto-normalise comma/semicolon-separated strings, JSON arrays, and Python lists to `list[str]`.
- **`MappingResult.get_all_phones()`.** Returns all phone values from `normalized` (across `phone`, `home_phone`, `work_phone`, `fax`, `whatsapp`), deduplicated and in order.
- **`extract_embedded_phones` parameter on `map_payload()`.** When `True`, scans all non-phone string values with `PhoneNumberMatcher` and merges discovered numbers into the result.
- **`overrides` parameter on `ContactMapper()` and `PatternRegistry()`.** Caller-supplied `{alias: canonical}` dict applied before any strategy runs.  Intended for vendor-specific merge fields (e.g. Mailchimp `MMERGE*`).
- **`depth` parameter on `map_payload()` and `map_batch()`.** Flatten nested payloads up to `depth` levels (default `1`; max `5`).
- Exported `ListNormalizer` from `rolodexter.__init__`.

### Fixed

- `_flatten()` docstring incorrectly stated the depth=2 joiner was `_`; it is `.`  (functionality was always correct).
- `# type: ignore[import-untyped]` was attached to the wrong line of the multi-line `deep_translator` import in `i18n.py`.
- All ruff lint (`RUF012`, `E402`, `F401`, `F811`) and format violations resolved.

### Removed

- **Service-specific override system.** `service_overrides` section removed from `patterns.json`.  `service` / `available_services` properties and `_apply_service_overrides()` removed from `PatternRegistry`.  The generic `overrides` dict supersedes this.

## [2.5.0] - 2025-07-10

### Changed

- **`_phone.py`: complete rewrite** using `phonenumbers` (Google's libphonenumber).
  Deleted ~510 lines of manual ITU metadata (`_CC`, `_REGION`, `_NO_TRUNK`,
  `_MOBILE_PREFIXES`, `_TOLL_FREE_PREFIXES`, `_PREMIUM_PREFIXES`), 19 grouping
  pattern constants, `_FORMAT_TEMPLATES` dict (45 countries), compiled regexes
  (`_E164_RE`, `_STRIP_RE`, `_VANITY_MAP`, `_EXT_RE`, `_TEL_URI_RE`), and all
  manual parsing / formatting logic.  Replaced with a thin wrapper (~280 lines)
  delegating to `phonenumbers` for parsing, validation, E.164 / international /
  national formatting, number-type detection, number matching, and text extraction.
- **`NameNormalizer`.** Replaced 24-entry `_PARTICLES` frozenset and manual
  capitalize logic with `nameparser.HumanName`.  Added 9 extra prefixes
  (`ten`, `ter`, `zur`, `zum`, `das`, `des`, `op`, `el`, `af`) via
  `CONSTANTS.prefixes.add()`.  New `parse()` class method returns structured
  `{"title", "first", "middle", "last", "suffix", "nickname"}` dict.
- **`PhoneNormalizer`.** Removed regex fallback branch (`_PHONE_STRIP`).
  Now delegates solely to `_phone.format_e164()`.

### Added

- **Hard dependencies**: `phonenumbers>=8.0`, `nameparser>=1.1`.
- `PhoneNumber.is_possible` property (delegates to `is_possible_number()`).
- `NameNormalizer.parse()`: structured name decomposition via `nameparser`.
- Tel: URI pre-processing (RFC 3966); strips `tel:` scheme, extracts `;ext=`
  extensions, removes `;phone-context=` and other params before delegating to
  `phonenumbers`.
- `00` / `011` international dial-out prefix pre-processing.

### Removed

- All manual phone metadata (~230 calling codes, ~80 country regions, mobile /
  toll-free / premium prefix tables, 45-country format templates).
- Manual `_PARTICLES` frozenset in `NameNormalizer`.
- `_PHONE_STRIP` regex fallback in `PhoneNormalizer`.

## [1.0.0] - 2026-01-01

### Added

- **ContactMapper.** Multi-layer strategy pipeline (exact → normalized → fuzzy → heuristic).
- **PatternRegistry.** O(1) indexed lookup over 400+ field aliases across 50+ canonical fields.
- **4 matching strategies.** `ExactMatchStrategy`, `NormalizedMatchStrategy`, `FuzzyMatchStrategy`, `HeuristicMatchStrategy`.
- **5 value normalizers.** Phone, Email, Name (with surname particle awareness), Address, String.
- **Batch processing** via `mapper.map_batch()`.
- **Confidence scoring** on every match (0.0–1.0).
- **MappingResult diagnostics.** Match rate, per-field details, JSON serialisation.
- **CanonicalField enum.** Standardised fields with `str` mixin for easy JSON compat.
- Full type annotations + PEP 561 `py.typed` marker.
- Comprehensive test suite.
- GitHub Actions CI + PyPI publish workflows.
