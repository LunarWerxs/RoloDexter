// Everything below was extracted into the sibling modules named here.
// index.ts imports what it still uses and re-exports exactly what it used to
// export, so ./public.ts, ./core.ts, ./cli.ts and ./i18n.ts see no change.
import { dataframeColumnValues, dataframeColumns, flatten, isDataFrameLike, iterableColumnValues, mappedColumnValues, setDataframeColumn } from "./_dataframe.js";
import { CANONICAL_FIELD_MEMBERS, CanonicalField, EXACT_MATCH_CONFIDENCE, FieldMatch, NormalizationError, PHONE_FIELDS, PatternLoadError, cellValues, fieldMatch, isMatched, mergeValue, normalizeAlias, unknown, valueForMatching, warningCategory, warningLogLine } from "./_models.js";
import type { CanonicalFieldMember, CompileSchemaOptions, DataFrameLike, MapDataFrameOptions, MapPayloadOptions, ProfileOptions } from "./_models.js";
import { normalizeValue, valueWarnings } from "./_normalizers.js";
import { extractEmbeddedPhones, regionProblem } from "./_phone.js";
import { assertMappingPayload, assertPythonMethodOptions, assertPythonOptionsKeys, attributeError, emitDeprecationWarning, emitRolodexterWarning, emitRolodexterWarnings, isPlainObject, lockPythonFrozenFields, pyRepr, pyString, pythonPositionalTypeError, pythonTypeName, pyStrip, setOwnProperty, validateConfidenceThreshold, valueError } from "./_pycompat.js";
import { PatternRegistry } from "./_registry.js";
import { IDENTITY_VALUE_FIELDS, MappingProfile, MappingResult, makeMappingMatches, noteNamedValues } from "./_results.js";
import type { MappingMatches } from "./_results.js";
import { ExactMatchStrategy, FuzzyMatchStrategy, HeuristicMatchStrategy, MatchStrategy, NormalizedMatchStrategy, isHeaderOnlyStrategy } from "./_strategies.js";
import type { ContactMapperOptions } from "./_strategies.js";

// Only names that survive `stripInternal` are re-exported here. The camelCase
// i18n helpers (generateLanguage, loadCachedLanguage, ...) and the translator
// function types carry the internal tag in their own modules and are stripped
// from those modules' .d.ts, so a re-export of them from this file would name
// members that do not exist in the shipped declarations, and every consumer's
// `tsc` would fail with skipLibCheck at its default. Tests import them from
// the owning module. (Do not write the tag itself in this comment: TypeScript
// reads it from ANY leading comment, and a re-export line beneath a comment
// that merely mentions it is stripped too - which is how SUPPORTED_LANGUAGES
// briefly vanished from index.d.ts.)
export { SUPPORTED_LANGUAGES, discover_cached, get_all_cache_dirs, get_cache_dir, get_writable_cache_dir, load_cached, normalizeLanguageCode } from "./_i18n_cache.js";
export { generate_language } from "./_i18n_generate.js";
export { CanonicalField, EXACT_MATCH_CONFIDENCE, FUZZY_HIGH_CONFIDENCE, FUZZY_LENGTH_RATIO, FUZZY_LOW_CONFIDENCE, FUZZY_MATCH_THRESHOLD, FieldMatch, HEURISTIC_CONFIDENCE, NORMALIZED_MATCH_CONFIDENCE, NormalizationError, PatternLoadError, RolodexterError } from "./_models.js";
export type { CanonicalFieldValue, CompileSchemaOptions, DataFrameLike, GenerateLanguageOptions, LanguageData, MapDataFrameOptions, MapPayloadOptions, PatternData, ProfileOptions } from "./_models.js";
export { AddressNormalizer, BooleanNormalizer, EmailNormalizer, ListNormalizer, NameNormalizer, PhoneNormalizer, PostalCodeNormalizer, StringNormalizer, normalizeValue, normalize_value } from "./_normalizers.js";
export { EMBEDDED_PHONE_MAX_MATCHES_PER_FIELD, EMBEDDED_PHONE_MAX_MATCHES_PER_PAYLOAD, EMBEDDED_PHONE_MAX_TEXT_CHARS, MatchType, NumberType, PhoneNumber, PhoneNumberMatch, PhoneNumberMatcher, format_e164, format_international, format_national, is_number_match, is_valid, number_type, parse } from "./_phone.js";
export { PatternRegistry } from "./_registry.js";
export { MappingProfile, MappingResult } from "./_results.js";
export { ExactMatchStrategy, FuzzyMatchStrategy, HeuristicMatchStrategy, MatchStrategy, NormalizedMatchStrategy } from "./_strategies.js";
export type { ContactMapperOptions, MatchOptions } from "./_strategies.js";
export const DEFAULT_HEADER_CACHE_MAX_SIZE = 4096;

// Strategies that read the cell instead of the header. What they find may be
// somebody else's (a manager's email, a number quoted in a note), so it never
// becomes an identity key.
const GUESS_STRATEGIES: ReadonlySet<string> = new Set(["heuristic", "embedded_phone"]);

/** The email and phone values of one row, kept apart by how their column was matched. */
interface ValueSources {
  /** What the header-matched columns held. */
  named: Array<[string, unknown]>;
  /** Fields that a value-shape guess also filled. */
  guessed: Set<string>;
}

/** Text of the deprecation warning for an ignored argument; Python warns with the same text. */
function serviceDeprecationMessage(name: string): string {
  return `the '${name}' argument is ignored since rolodexter 2.0 and will be removed in a future release`;
}

/**
 * The value warnings for one cleaned cell: the shared valueWarnings, plus the
 * phone warning for a phone value that is not text (a float with a fraction,
 * a boolean, an object, a list that is not all text), with the same text and
 * value repr Python's value_warnings gives. A whole number never gets here as
 * a number: the phone cleaner turns it into digit text first.
 */
function fieldValueWarnings(key: string, canonical: string, value: unknown): string[] {
  if (
    PHONE_FIELDS.has(canonical) &&
    value !== null &&
    value !== undefined &&
    // An empty cell (NaN from a numeric column) is not a phone value, as in Python.
    !(typeof value === "number" && Number.isNaN(value)) &&
    typeof value !== "string" &&
    !(Array.isArray(value) && value.every((item) => typeof item === "string"))
  ) {
    return [
      `${pyRepr(key)}: phone value ${pyRepr(value)} could not be normalized to E.164 (set a matching default_region?)`,
    ];
  }
  return valueWarnings(key, canonical, value);
}

/**
 * Emit the log form of each warning (header and category only) and throw it in
 * strict mode. With `counted`, equal lines are reported once with their number:
 * a dataframe column of 100,000 "n/a" emails is one problem, not 100,000.
 */
function reportWarnings(warnings: readonly string[], headers: Iterable<string>, isStrict: boolean, counted = false): void {
  const known = [...headers];
  let logLines = warnings.map((warning) => warningLogLine(warning, known));
  if (counted) {
    const counts = new Map<string, number>();
    for (const line of logLines) {
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    logLines = [...counts].map(([line, count]) => (count === 1 ? line : `${line} (${count} values)`));
  }
  emitRolodexterWarnings(logLines);
  if (isStrict) {
    throw new NormalizationError(logLines.join("; "));
  }
}

Object.defineProperty(CanonicalField, Symbol.iterator, {
  value: function* iterCanonicalFields(): IterableIterator<CanonicalFieldMember> {
    yield* Object.values(CANONICAL_FIELD_MEMBERS);
  },
});
Object.freeze(CanonicalField);

export class MappingSchema {
  readonly matches: MappingMatches;
  readonly default_region: string | null | undefined;
  readonly mapper: ContactMapper;

  constructor(matches: Record<string, FieldMatch> | Map<string, FieldMatch>, mapper: ContactMapper, default_region?: string | null) {
    if (arguments.length === 0) {
      throw new TypeError("MappingSchema.__init__() missing 2 required positional arguments: 'matches' and 'mapper'");
    }
    if (arguments.length === 1) {
      throw new TypeError("MappingSchema.__init__() missing 1 required positional argument: 'mapper'");
    }
    if (arguments.length > 3) {
      throw new TypeError(`MappingSchema.__init__() takes from 3 to 4 positional arguments but ${arguments.length + 1} were given`);
    }
    this.matches = makeMappingMatches(matches);
    this.mapper = mapper;
    this.default_region = default_region;
    lockPythonFrozenFields(this, ["matches", "mapper", "default_region"]);
  }

  column_map(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [header, match] of this.matches.entries()) {
      if (isMatched(match)) {
        setOwnProperty(out, header, match.canonical);
      }
    }
    return out;
  }

  unmatched_headers(): string[] {
    return [...this.matches.entries()]
      .filter(([, match]) => !isMatched(match))
      .map(([header]) => header);
  }

  apply(row: Record<string, unknown>, options: MapPayloadOptions = {}): MappingResult {
    assertPythonMethodOptions("MappingSchema.apply", "row", arguments.length, options);
    assertPythonOptionsKeys("ContactMapper.map_payload", options, MAP_PAYLOAD_OPTION_KEYS);
    const default_region = options.default_region !== undefined
        ? options.default_region
        : this.default_region;
    return this.mapper.map_payload(row, {
      ...options,
      default_region,
    });
  }

  static readonly SCHEMA_VERSION = 1;

  /**
   * Return a JSON-serializable mapping plan (a "mapping lockfile").
   *
   * Load it back with from_dict to get byte-identical column routing on every
   * later run, including after a patterns.json update that would otherwise
   * resolve a header differently.
   */
  to_dict(): Record<string, unknown> {
    const columns: Record<string, unknown> = {};
    for (const [header, match] of this.matches.entries()) {
      setOwnProperty(columns, header, {
        canonical: match.canonical,
        confidence: match.confidence,
        strategy: match.strategy,
        service: match.service ?? null,
      });
    }
    return {
      schema_version: MappingSchema.SCHEMA_VERSION,
      default_region: this.default_region ?? null,
      columns,
    };
  }

  /**
   * Rebuild a plan saved by to_dict and bind it to `mapper`.
   *
   * The restored verdicts are seeded into the mapper (seed_header_cache), so
   * later map_payload calls route columns exactly as the saved plan says rather
   * than re-resolving them. Seeded verdicts are kept apart from the size-limited
   * header cache, so header_cache_max_size 0, clear_cache() and eviction do not
   * drop them. The one thing that outranks the plan is an override given to the
   * mapper: it corrects a single column without editing the plan. Headers the
   * plan records as `unknown` are skipped, so per-row value heuristics can still
   * match them. A column naming a field that is not
   * a CanonicalField, a field of the mapper's alias table or an override target
   * is refused with PatternLoadError.
   */
  static from_dict(
    data: Record<string, unknown>,
    mapper: ContactMapper,
    options: { default_region?: string | null } = {},
  ): MappingSchema {
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      throw new PatternLoadError("Invalid mapping schema: expected an object");
    }
    const version = (data as { schema_version?: unknown }).schema_version;
    if (version !== MappingSchema.SCHEMA_VERSION) {
      throw new PatternLoadError(
        `Unsupported mapping schema version ${pyRepr(version)}; this rolodexter reads version ${MappingSchema.SCHEMA_VERSION}`,
      );
    }
    const columns = (data as { columns?: unknown }).columns;
    if (columns === null || typeof columns !== "object" || Array.isArray(columns)) {
      throw new PatternLoadError("Invalid mapping schema: 'columns' must be an object");
    }

    const knownFields = new Set<string>([
      ...Object.values(CANONICAL_FIELD_MEMBERS).map((member) => member.value),
      ...mapper.registry.canonical_fields,
      ...mapper.overrideFields,
    ]);
    const matches: Record<string, FieldMatch> = {};
    for (const [header, rawEntry] of Object.entries(columns as Record<string, unknown>)) {
      if (rawEntry === null || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        throw new PatternLoadError(
          "Invalid mapping schema: each column must map a string header to an object",
        );
      }
      const entry = rawEntry as Record<string, unknown>;
      const canonical = entry.canonical;
      const strategy = entry.strategy ?? "schema";
      const confidence = entry.confidence ?? EXACT_MATCH_CONFIDENCE;
      const service = entry.service;
      if (typeof canonical !== "string" || !pyStrip(canonical)) {
        throw new PatternLoadError(
          `Invalid mapping schema: column ${pyRepr(header)} has no canonical field`,
        );
      }
      if (!knownFields.has(canonical)) {
        throw new PatternLoadError(
          `Invalid mapping schema: column ${pyRepr(header)} names ${pyRepr(canonical)}, which is not a canonical field`,
        );
      }
      if (typeof strategy !== "string" || typeof confidence !== "number") {
        throw new PatternLoadError(
          `Invalid mapping schema: column ${pyRepr(header)} has a malformed strategy or confidence`,
        );
      }
      setOwnProperty(matches, header, fieldMatch(
        header,
        canonical,
        confidence,
        strategy,
        typeof service === "string" ? service : null,
      ));
    }

    let region = options.default_region;
    if (region === undefined) {
      const stored = (data as { default_region?: unknown }).default_region;
      region = typeof stored === "string" ? stored : null;
    }

    if (!mapper.cache_info().cacheable_pipeline) {
      // A custom strategy order that interleaves value-dependent strategies
      // bypasses the header cache entirely, so a replayed plan would be
      // silently ignored. Say so rather than pretend.
      emitRolodexterWarning(
        "MappingSchema.from_dict: this mapper's strategy pipeline is not cacheable, so the saved plan cannot override live resolution; use column_map() explicitly instead",
      );
    }
    mapper.seed_header_cache(matches);
    for (const header of Object.keys(matches)) {
      if (mapper.isOverridden(header)) {
        setOwnProperty(matches, header, mapper.identify(header, { default_region: region }));
      }
    }
    return new MappingSchema(matches, mapper, region);
  }
}

const CONTACT_MAPPER_OPTION_KEYS = new Set([
  "patterns",
  "patterns_path",
  "default_service",
  "normalize",
  "strategies",
  "languages",
  "overrides",
  "default_region",
  "strict",
  "confidence_threshold",
  "header_cache_max_size",
]);

const IDENTIFY_OPTION_KEYS = new Set(["value", "service", "default_region"]);
const TRACE_HEADER_OPTION_KEYS = new Set(["value", "default_region"]);

/** One pipeline layer's verdict on a header, as `ContactMapper.trace_header` logs it. */
export interface HeaderTraceStep {
  layer: string;
  canonical: string | null;
  confidence: number | null;
  selected: boolean;
}
const MAP_PAYLOAD_OPTION_KEYS = new Set(["depth", "service", "default_region", "extract_embedded_phones", "strict", "confidence_threshold", "normalize"]);
const PROFILE_OPTION_KEYS = new Set(["max_rows", "depth", "default_region", "extract_embedded_phones", "strict", "confidence_threshold", "normalize"]);
const COMPILE_SCHEMA_OPTION_KEYS = new Set(["default_region", "strict", "confidence_threshold"]);
const MAP_DATAFRAME_OPTION_KEYS = new Set(["default_region", "normalize", "strict", "confidence_threshold"]);

export class ContactMapper {
  #registry: PatternRegistry;
  #normalize: boolean;
  #defaultRegion: string | null;
  #strict: boolean;
  #confidenceThreshold: number;
  #headerCacheMaxSize: number | null;
  #strategies: MatchStrategy[];
  #headerStrategies: MatchStrategy[];
  #valueStrategies: MatchStrategy[];
  #cacheablePipeline: boolean;
  #headerCache = new Map<string, FieldMatch | undefined>();
  // Verdicts replayed from a saved plan (MappingSchema.from_dict). Kept apart
  // from the LRU header cache and checked first, so a plan survives
  // header_cache_max_size 0, clear_cache() and eviction.
  #seededHeaders = new Map<string, FieldMatch>();
  #overrideFields: ReadonlySet<string>;
  // The headers the overrides name, in the form the alias index keeps.
  #overrideHeaders: ReadonlySet<string>;
  // Row key -> the column name it stands for (see aliasHeaders).
  #headerAliases = new Map<string, string>();

  constructor(options: ContactMapperOptions = {}) {
    if (arguments.length > 1 || (arguments.length === 1 && options !== undefined && !isPlainObject(options))) {
      throw pythonPositionalTypeError("ContactMapper.__init__", 1, arguments.length + 1);
    }
    const opts = options ?? {};
    assertPythonOptionsKeys("ContactMapper.__init__", opts as Record<string, unknown>, CONTACT_MAPPER_OPTION_KEYS);
    this.#registry = new PatternRegistry({
      patterns: opts.patterns,
      patterns_path: opts.patterns_path,
      languages: opts.languages,
      overrides: opts.overrides,
    });
    if (opts.default_service !== undefined && opts.default_service !== null) {
      emitDeprecationWarning(serviceDeprecationMessage("default_service"));
    }
    const overrides = opts.overrides;
    this.#overrideFields = new Set(
      overrides && typeof overrides === "object"
        ? Object.values(overrides).filter((target): target is string => typeof target === "string")
        : [],
    );
    this.#normalize = opts.normalize ?? true;
    const defaultRegion = opts.default_region;
    this.#defaultRegion = defaultRegion === undefined ? "US" : defaultRegion;
    this.#overrideHeaders = new Set(
      overrides && typeof overrides === "object" ? Object.keys(overrides).map(normalizeAlias) : [],
    );
    const problem = regionProblem(this.#defaultRegion);
    if (problem !== undefined) {
      emitRolodexterWarning(`${problem}; phone numbers written without a country code will not be normalized`);
    }
    this.#strict = opts.strict ?? false;
    this.#confidenceThreshold = validateConfidenceThreshold(opts.confidence_threshold ?? 0);
    const headerCacheMaxSize = opts.header_cache_max_size;
    if (headerCacheMaxSize != null && typeof headerCacheMaxSize !== "number") {
      throw new TypeError(`'<' not supported between instances of '${pythonTypeName(headerCacheMaxSize)}' and 'int'`);
    }
    this.#headerCacheMaxSize = headerCacheMaxSize === undefined ? DEFAULT_HEADER_CACHE_MAX_SIZE : headerCacheMaxSize;
    if (this.#headerCacheMaxSize !== null && this.#headerCacheMaxSize < 0) {
      throw valueError("header_cache_max_size must be non-negative or None");
    }
    this.#strategies = opts.strategies
      ? [...opts.strategies]
      : [
          new ExactMatchStrategy(this.#registry),
          new NormalizedMatchStrategy(this.#registry),
          new FuzzyMatchStrategy(this.#registry),
          new HeuristicMatchStrategy(this.#defaultRegion),
        ];

    let seenValueDependent = false;
    let cacheablePipeline = true;
    for (const strategy of this.#strategies) {
      if (isHeaderOnlyStrategy(strategy)) {
        if (seenValueDependent) {
          cacheablePipeline = false;
          break;
        }
      } else {
        seenValueDependent = true;
      }
    }
    this.#cacheablePipeline = cacheablePipeline;
    this.#headerStrategies = this.#strategies.filter(isHeaderOnlyStrategy);
    this.#valueStrategies = this.#strategies.filter((strategy) => !isHeaderOnlyStrategy(strategy));
  }

  get registry(): PatternRegistry {
    return this.#registry;
  }

  /** @internal Override targets a saved plan may name besides the built-in fields. */
  get overrideFields(): ReadonlySet<string> {
    return this.#overrideFields;
  }

  /** @internal True when a caller override names `header` itself. */
  isOverridden(header: string): boolean {
    return this.#overrideHeaders.has(normalizeAlias(header));
  }

  /**
   * Resolve each key of `aliases` as if it were the header it maps to.
   *
   * A row cannot hold one key twice, so the CLI stores the second "Address"
   * column of a file under "Address__2". That name is only a key: read as a
   * header it means "address line 2". A saved plan or an override that names
   * the key itself still wins. Python: `ContactMapper._alias_headers`.
   *
   * @internal
   */
  aliasHeaders(aliases: ReadonlyMap<string, string>): void {
    for (const [key, header] of aliases) {
      this.#headerAliases.set(key, header);
    }
  }

  identify(header: string, options: { value?: string; service?: string | null; default_region?: string | null } = {}): FieldMatch {
    assertPythonMethodOptions("ContactMapper.identify", "header", arguments.length, options);
    assertPythonOptionsKeys("ContactMapper.identify", options, IDENTIFY_OPTION_KEYS);
    const opts = options ?? {};
    if (opts.service !== undefined && opts.service !== null) {
      emitDeprecationWarning(serviceDeprecationMessage("service"));
    }
    const region = opts.default_region ?? this.#defaultRegion;
    for (const strategy of this.#strategies) {
      const result = strategy.match(header, opts.value ?? null, {
        default_region: region,
      });
      if (result) {
        return result;
      }
    }
    return unknown(header);
  }

  /**
   * Log every pipeline layer's verdict on one header, in pipeline order.
   *
   * WHY: `identify` reports only the layer that won. When the Python and
   * JavaScript packages disagree on a header, the question is which layer
   * drifted first, and that needs every layer's decision side by side.
   * scripts/parity_sweep.py diffs this log across the two packages to charge a
   * divergence to the first stage that differs. Every layer runs, even after
   * one has matched; `selected` marks the one `map_payload` would take.
   * Header-only layers see no value, and the header cache is not touched.
   */
  trace_header(header: string, options: { value?: unknown; default_region?: string | null } = {}): HeaderTraceStep[] {
    assertPythonMethodOptions("ContactMapper.trace_header", "header", arguments.length, options);
    assertPythonOptionsKeys("ContactMapper.trace_header", options, TRACE_HEADER_OPTION_KEYS);
    const opts = options ?? {};
    const region = opts.default_region ?? this.#defaultRegion;
    const matchValue = valueForMatching(opts.value);
    const steps: HeaderTraceStep[] = [];
    let selected = false;
    for (const strategy of this.#strategies) {
      const result = strategy.match(header, isHeaderOnlyStrategy(strategy) ? null : matchValue, {
        default_region: region,
      });
      steps.push({
        layer: strategy.name,
        canonical: result ? result.canonical : null,
        confidence: result ? result.confidence : null,
        selected: Boolean(result) && !selected,
      });
      selected = selected || Boolean(result);
    }
    return steps;
  }

  /** Resolve, normalize, and record one `key`/`value` entry of a payload during `map_payload`, mutating the accumulators in place. */
  #mapField(
    key: string,
    value: unknown,
    region: string | null,
    threshold: number,
    normalizeValues: boolean,
    normalized: Record<string, unknown>,
    unmapped: Record<string, unknown>,
    fieldMatches: FieldMatch[],
    warnings: string[],
    sources: ValueSources,
  ): void {
    let match = this.#resolve(key, value, region);

    if (isMatched(match) && match.confidence < threshold) {
      warnings.push(
        `${pyRepr(key)}: dropped low-confidence match to ${pyRepr(match.canonical)} (confidence ${match.confidence.toFixed(2)} < threshold ${threshold.toFixed(2)})`,
      );
      match = unknown(key);
    }

    fieldMatches.push(match);

    if (!isMatched(match)) {
      setOwnProperty(unmapped, key, value);
      return;
    }

    for (const cell of normalizeValues ? cellValues(match.canonical, value) : [value]) {
      const finalValue = normalizeValues ? normalizeValue(match.canonical, cell, region) : cell;
      if (normalizeValues) {
        // Surface silent degradation, as Python's value_warnings does: a phone
        // that did not reach E.164 (or is not text at all), an "email" that is
        // not shaped like one, a date whose day/month order cannot be known.
        warnings.push(...fieldValueWarnings(key, match.canonical, finalValue));
      }
      mergeValue(normalized, match.canonical, finalValue);
      if (IDENTITY_VALUE_FIELDS.has(match.canonical)) {
        if (GUESS_STRATEGIES.has(match.strategy)) {
          sources.guessed.add(match.canonical);
        } else {
          sources.named.push([match.canonical, finalValue]);
        }
      }
    }
  }

  /**
   * Map one contact record. A canonical field holds one value, or a list only
   * when two or more columns of the payload map to it with different values;
   * `tags` is always a list. With `depth` > 1 only plain objects are
   * flattened (arrays, including arrays of objects, stay one value); two keys
   * that flatten to one name keep the later value and record a warning.
   * `service` is ignored since 2.0 and emits a DeprecationWarning.
   */
  map_payload(payload: Record<string, unknown>, options: MapPayloadOptions = {}): MappingResult {
    assertPythonMethodOptions("ContactMapper.map_payload", "payload", arguments.length, options);
    assertPythonOptionsKeys("ContactMapper.map_payload", options, MAP_PAYLOAD_OPTION_KEYS);
    assertMappingPayload(payload);
    const opts = options ?? {};
    if (opts.service !== undefined && opts.service !== null) {
      emitDeprecationWarning(serviceDeprecationMessage("service"));
    }
    const depth = Math.max(1, Math.min(opts.depth ?? 1, 5));
    const collisions: string[] = [];
    const flat = depth > 1 ? flatten(payload, depth, "", 1, collisions) : payload;
    const regionOption = opts.default_region;
    const region = regionOption === undefined || regionOption === null ? this.#defaultRegion : regionOption;
    const threshold = validateConfidenceThreshold(opts.confidence_threshold ?? this.#confidenceThreshold);
    const isStrict = opts.strict ?? this.#strict;
    const normalizeValues = opts.normalize === null || opts.normalize === undefined ? this.#normalize : opts.normalize;
    const shouldExtractEmbeddedPhones = opts.extract_embedded_phones ?? false;

    const normalized: Record<string, unknown> = {};
    const unmapped: Record<string, unknown> = {};
    const fieldMatches: FieldMatch[] = [];
    const warnings: string[] = collisions.map(
      (key) => `${pyRepr(key)}: two payload keys flatten to this name; the later value replaced the earlier one`,
    );

    // Kept only to tell header-matched emails and phones from guessed ones
    // (MappingResult.get_identity_keys).
    const sources: ValueSources = { named: [], guessed: new Set() };
    for (const [key, value] of Object.entries(flat)) {
      this.#mapField(key, value, region, threshold, normalizeValues, normalized, unmapped, fieldMatches, warnings, sources);
    }

    if (shouldExtractEmbeddedPhones) {
      const columns = fieldMatches.length;
      extractEmbeddedPhones(normalized, unmapped, fieldMatches, warnings, region);
      if (fieldMatches.length > columns) {
        sources.guessed.add("phone");
      }
    }

    if (warnings.length > 0) {
      // Log and throw header + category only; the values stay on
      // result.warnings, which goes back to the caller alone.
      reportWarnings(warnings, Object.keys(flat), isStrict);
    }

    const result = new MappingResult(normalized, unmapped, fieldMatches, warnings);
    if (sources.guessed.size > 0) {
      const named: Record<string, unknown> = {};
      for (const field of sources.guessed) {
        named[field] = null;
      }
      for (const [field, held] of sources.named) {
        if (field in named) {
          mergeValue(named, field, held);
        }
      }
      noteNamedValues(result, named);
    }
    return result;
  }

  map_batch(payloads: Iterable<Record<string, unknown>>, options: MapPayloadOptions = {}): MappingResult[] {
    assertPythonMethodOptions("ContactMapper.map_batch", "payloads", arguments.length, options);
    assertPythonOptionsKeys("ContactMapper.map_batch", options, MAP_PAYLOAD_OPTION_KEYS);
    return [...this.#mapStream(payloads, this.#withoutService(options))];
  }

  map_stream(payloads: Iterable<Record<string, unknown>>, options: MapPayloadOptions = {}): Generator<MappingResult> {
    assertPythonMethodOptions("ContactMapper.map_stream", "payloads", arguments.length, options);
    assertPythonOptionsKeys("ContactMapper.map_stream", options, MAP_PAYLOAD_OPTION_KEYS);
    return this.#mapStream(payloads, this.#withoutService(options));
  }

  /** Warn once about a passed `service`, then drop it so rows do not warn again. */
  #withoutService(options: MapPayloadOptions): MapPayloadOptions {
    const opts = options ?? {};
    if (opts.service === undefined || opts.service === null) {
      return opts;
    }
    emitDeprecationWarning(serviceDeprecationMessage("service"));
    const rest: MapPayloadOptions = { ...opts };
    delete rest.service;
    return rest;
  }

  *#mapStream(payloads: Iterable<Record<string, unknown>>, options: MapPayloadOptions = {}): Generator<MappingResult> {
    for (const payload of payloads) {
      yield this.map_payload(payload, options);
    }
  }

  profile(payloads: Iterable<Record<string, unknown>>, options: ProfileOptions = {}): MappingProfile {
    assertPythonMethodOptions("ContactMapper.profile", "payloads", arguments.length, options);
    assertPythonOptionsKeys("ContactMapper.profile", options, PROFILE_OPTION_KEYS);
    const opts = options ?? {};
    const maxRows = opts.max_rows;
    if (
      maxRows != null &&
      (typeof maxRows !== "number" || !Number.isInteger(maxRows))
    ) {
      throw new TypeError("max_rows must be an integer or None");
    }
    if (maxRows != null && maxRows < 0) {
      throw valueError("max_rows must be non-negative or None");
    }

    const canonicalCounts = new Map<string, number>();
    const unmappedCounts = new Map<string, number>();
    const strategyCounts = new Map<string, number>();
    const warningCounts = new Map<string, number>();
    const increment = (counts: Map<string, number>, key: string): void => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    };
    let rowsSeen = 0;
    let matchedCount = 0;
    let unmatchedCount = 0;
    // Phones found in free text are not columns: counted apart (L18).
    let embeddedPhoneCount = 0;
    const iterator = payloads[Symbol.iterator]();

    while (maxRows === null || maxRows === undefined || rowsSeen < maxRows) {
      const next = iterator.next();
      if (next.done) {
        break;
      }
      const result = this.map_payload(next.value, {
        depth: opts.depth,
        default_region: opts.default_region,
        extract_embedded_phones: opts.extract_embedded_phones,
        strict: opts.strict,
        confidence_threshold: opts.confidence_threshold,
        normalize: opts.normalize,
      });
      rowsSeen += 1;
      for (const match of result.field_matches) {
        increment(strategyCounts, match.strategy);
        if (match.strategy === "embedded_phone") {
          embeddedPhoneCount += 1;
        } else if (isMatched(match)) {
          matchedCount += 1;
          increment(canonicalCounts, match.canonical);
        } else {
          unmatchedCount += 1;
          increment(unmappedCounts, match.original);
        }
      }
      for (const warning of result.warnings) {
        increment(warningCounts, warningCategory(warning));
      }
    }

    return new MappingProfile(
      rowsSeen,
      matchedCount + unmatchedCount,
      matchedCount,
      unmatchedCount,
      Object.fromEntries(canonicalCounts),
      Object.fromEntries(unmappedCounts),
      Object.fromEntries(strategyCounts),
      Object.fromEntries(warningCounts),
      embeddedPhoneCount,
    );
  }

  compile_schema(headers: Iterable<unknown>, options: CompileSchemaOptions = {}): MappingSchema {
    assertPythonMethodOptions("ContactMapper.compile_schema", "headers", arguments.length, options);
    assertPythonOptionsKeys("ContactMapper.compile_schema", options, COMPILE_SCHEMA_OPTION_KEYS);
    const opts = options ?? {};
    const regionOption = opts.default_region;
    const region = regionOption === undefined || regionOption === null ? this.#defaultRegion : regionOption;
    const threshold = validateConfidenceThreshold(opts.confidence_threshold ?? this.#confidenceThreshold);
    const isStrict = opts.strict ?? this.#strict;
    const matches = new Map<string, FieldMatch>();
    const warnings: string[] = [];

    for (const header of headers) {
      const key = pyString(header);
      let match = this.#resolve(key, undefined, region);
      if (isMatched(match) && match.confidence < threshold) {
        warnings.push(
          `${pyRepr(key)}: dropped low-confidence match to ${pyRepr(match.canonical)} (confidence ${match.confidence.toFixed(2)} < threshold ${threshold.toFixed(2)})`,
        );
        match = unknown(key);
      }
      matches.set(key, match);
    }

    if (warnings.length > 0) {
      reportWarnings(warnings, matches.keys(), isStrict);
    }

    return new MappingSchema(matches, this, region);
  }

  /** Build the collision-free output-column rename plan for `map_dataframe`, warning on any collision. */
  #buildDataframeRenamePlan(columns: string[], schema: MappingSchema): Map<string, string> {
    const rename = new Map<string, string>();
    const usedNames = new Set(
      columns.filter((column) => {
        const match = schema.matches.get(column);
        return !match || !isMatched(match);
      }),
    );
    const nextSuffix = new Map<string, number>();
    for (const column of columns) {
      const match = schema.matches.get(column);
      if (!match || !isMatched(match)) {
        continue;
      }
      let suffix = nextSuffix.get(match.canonical) ?? 1;
      let newName = suffix === 1 ? match.canonical : `${match.canonical}__${suffix}`;
      while (usedNames.has(newName)) {
        suffix += 1;
        newName = `${match.canonical}__${suffix}`;
      }
      nextSuffix.set(match.canonical, suffix + 1);
      usedNames.add(newName);
      if (newName !== match.canonical) {
        emitRolodexterWarning(
          `map_dataframe: column ${pyRepr(column)} also maps to ${pyRepr(match.canonical)}; renamed to ${pyRepr(newName)} to avoid a collision`,
        );
      }
      rename.set(column, newName);
    }
    return rename;
  }

  /** Normalize the renamed output columns in place for `map_dataframe`, pushing every value warning (phones, emails, dates). */
  #normalizeDataframeColumns(out: DataFrameLike, rename: Map<string, string>, schema: MappingSchema, region: string | null, warnings: string[]): void {
    const cleaned = new Map<string, Map<string, Map<unknown, unknown>>>();
    const clean = (fieldName: string, value: unknown): unknown => {
      if (value !== null && (typeof value === "object" || typeof value === "function" || typeof value === "symbol")) {
        return normalizeValue(fieldName, value, region);
      }
      const typeKey = value === null ? "null" : typeof value;
      let byType = cleaned.get(fieldName);
      if (!byType) {
        byType = new Map();
        cleaned.set(fieldName, byType);
      }
      let byValue = byType.get(typeKey);
      if (!byValue) {
        byValue = new Map();
        byType.set(typeKey, byValue);
      }
      if (byValue.has(value)) {
        // A cleaned list (tags) is copied for each cell, so editing one
        // contact's list leaves the others alone.
        const known = byValue.get(value);
        return Array.isArray(known) ? [...known] : known;
      }
      const result = normalizeValue(fieldName, value, region);
      byValue.set(value, result);
      return result;
    };

    for (const [oldName, newName] of rename) {
      const canonical = schema.matches.get(oldName)?.canonical ?? newName;
      const values = dataframeColumnValues(out, newName);
      const mapped = mappedColumnValues(values, (value) => clean(canonical, value));
      if (mapped === undefined) {
        continue;
      }
      setDataframeColumn(out, newName, mapped);
      for (const finalValue of iterableColumnValues(mapped)) {
        warnings.push(...fieldValueWarnings(oldName, canonical, finalValue));
      }
    }
  }

  /**
   * Rename a dataframe's columns to canonical fields and clean their values.
   *
   * No JS dataframe library is a dependency, and none is tested against. What
   * is supported is the DataFrameLike shape: a `columns` list (iterable or
   * array-like) and a `rename()` that accepts the pandas-style
   * `{ columns: { old: new } }` argument (or, failing that, a plain
   * `{ old: new }` record) and returns the renamed frame. Column values are
   * read with `get(column)` (or a property of that name) and written back with
   * `set(column, values)` (or a property); values must be an array or have a
   * `map()`. Every value warning (phones, emails, dates) is reported, one line
   * per column and category with the number of cells when there are several.
   */
  map_dataframe(rows: DataFrameLike, options: MapDataFrameOptions = {}): unknown {
    assertPythonMethodOptions("ContactMapper.map_dataframe", "df", arguments.length, options);
    assertPythonOptionsKeys("ContactMapper.map_dataframe", options, MAP_DATAFRAME_OPTION_KEYS);
    const opts = options ?? {};
    const region = opts.default_region ?? this.#defaultRegion;
    const normalizeValues = opts.normalize === null || opts.normalize === undefined ? this.#normalize : opts.normalize;
    const isStrict = opts.strict === null || opts.strict === undefined ? this.#strict : opts.strict;
    const thresholdOption = opts.confidence_threshold;
    const threshold = validateConfidenceThreshold(thresholdOption === null || thresholdOption === undefined ? this.#confidenceThreshold : thresholdOption);
    const columns: string[] = [];
    if (Array.isArray(rows)) {
      throw attributeError("'list' object has no attribute 'columns'");
    } else if (isDataFrameLike(rows)) {
      columns.push(...dataframeColumns(rows));
    } else {
      throw new TypeError("map_dataframe expects an array of row objects or a DataFrame-like object with columns and rename()");
    }

    const schema = this.compile_schema(columns, {
      default_region: region,
      strict: isStrict,
      confidence_threshold: threshold,
    });
    if (new Set(columns).size !== columns.length) {
      throw valueError(
        "map_dataframe requires unique input column labels; duplicate labels cannot be renamed without ambiguity",
      );
    }
    const rename = this.#buildDataframeRenamePlan(columns, schema);

    const warnings: string[] = [];
    if (isDataFrameLike(rows)) {
      const renameRecord = Object.fromEntries(rename);
      const renamed = rows.rename({ columns: renameRecord }) ?? rows.rename(renameRecord);
      const out = (renamed ?? rows) as DataFrameLike;
      if (normalizeValues) {
        this.#normalizeDataframeColumns(out, rename, schema, region, warnings);
      }
      if (warnings.length > 0) {
        reportWarnings(warnings, columns, isStrict, true);
      }
      return out;
    }

    throw attributeError("'list' object has no attribute 'columns'");
  }

  /**
   * Pre-load header verdicts so a replayed plan wins over live resolution.
   *
   * Entries whose canonical field is `unknown` are skipped rather than cached
   * as a miss, so a column the plan could not resolve statically can still be
   * matched from its value by the per-row heuristics. Seeded verdicts are held
   * apart from the size-limited header cache and checked before it, so they
   * survive header_cache_max_size 0, clear_cache() and eviction. A header named
   * by one of this mapper's overrides is not seeded: the override is the later,
   * explicit word.
   */
  seed_header_cache(matches: Record<string, FieldMatch> | Map<string, FieldMatch>): void {
    const entries = matches instanceof Map ? matches.entries() : Object.entries(matches);
    for (const [header, match] of entries) {
      if (match.canonical === "unknown" || this.isOverridden(header)) {
        this.#seededHeaders.delete(header);
        continue;
      }
      this.#seededHeaders.set(header, match);
      this.#headerCache.delete(header);
    }
  }

  /** Clear cached header verdicts. Verdicts seeded from a saved plan are kept. */
  clear_cache(): void {
    if (arguments.length > 0) {
      throw pythonPositionalTypeError("ContactMapper.clear_cache", 1, arguments.length + 1);
    }
    this.#headerCache.clear();
  }

  cache_info(): { size: number; max_size: number | null; cacheable_pipeline: boolean } {
    if (arguments.length > 0) {
      throw pythonPositionalTypeError("ContactMapper.cache_info", 1, arguments.length + 1);
    }
    return {
      size: this.#headerCache.size,
      max_size: this.#headerCacheMaxSize,
      cacheable_pipeline: this.#cacheablePipeline,
    };
  }

  #resolve(header: string, value: unknown, region: string | null | undefined): FieldMatch {
    if (!this.#cacheablePipeline) {
      return this.identify(header, {
        value: valueForMatching(value),
        default_region: region,
      });
    }

    const seeded = this.#seededHeaders.get(header);
    if (seeded) {
      return seeded;
    }
    const source = this.#headerAliases.get(header);
    if (source !== undefined && !this.isOverridden(header)) {
      const match = this.#resolve(source, value, region);
      return fieldMatch(header, match.canonical, match.confidence, match.strategy, match.service);
    }
    if (this.#headerCache.has(header)) {
      const cached = this.#headerCache.get(header);
      this.#headerCache.delete(header);
      this.#headerCache.set(header, cached);
      if (cached) {
        return cached;
      }
    } else {
      let headerOnlyMatch: FieldMatch | undefined;
      for (const strategy of this.#headerStrategies) {
        const result = strategy.match(header, null, {
          default_region: region,
        });
        if (result) {
          headerOnlyMatch = result;
          break;
        }
      }
      if (this.#headerCacheMaxSize !== 0) {
        this.#headerCache.set(header, headerOnlyMatch);
        if (this.#headerCacheMaxSize !== null) {
          while (this.#headerCache.size > this.#headerCacheMaxSize) {
            const oldest = this.#headerCache.keys().next().value as string | undefined;
            if (oldest === undefined) {
              break;
            }
            this.#headerCache.delete(oldest);
          }
        }
      }
      if (headerOnlyMatch) {
        return headerOnlyMatch;
      }
    }

    const matchValue = valueForMatching(value);
    for (const strategy of this.#valueStrategies) {
      const result = strategy.match(header, matchValue, {
        default_region: region,
      });
      if (result) {
        return result;
      }
    }
    return unknown(header);
  }
}

export const __all__ = [
  "SUPPORTED_LANGUAGES",
  "AddressNormalizer",
  "BooleanNormalizer",
  "CanonicalField",
  "ContactMapper",
  "EmailNormalizer",
  "ExactMatchStrategy",
  "FieldMatch",
  "FuzzyMatchStrategy",
  "HeuristicMatchStrategy",
  "ListNormalizer",
  "MappingProfile",
  "MappingResult",
  "MappingSchema",
  "MatchStrategy",
  "MatchType",
  "NameNormalizer",
  "NormalizationError",
  "NormalizedMatchStrategy",
  "NumberType",
  "PatternLoadError",
  "PatternRegistry",
  "PhoneNormalizer",
  "PhoneNumber",
  "PhoneNumberMatch",
  "PhoneNumberMatcher",
  "PostalCodeNormalizer",
  "RolodexterError",
  "StringNormalizer",
  "format_e164",
  "format_international",
  "format_national",
  "generate_language",
  "is_number_match",
  "is_valid",
  "normalize_value",
  "number_type",
  "parse",
] as const;

// Kept in step with packages/js/package.json by
// scripts/check_release_versions.py, which the publish workflows run before
// building. This literal silently shipped 2.10.0 inside the 2.11.0 package
// because nothing compared the two.
export const version = "3.1.0";
export const __version__ = version;
