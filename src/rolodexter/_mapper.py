"""The header/value resolution half of :class:`~rolodexter.core.ContactMapper`.

Extracted verbatim from ``core.py``. What stayed behind is exactly the part that
touches :class:`MappingSchema`: ``compile_schema`` and the dataframe helpers.
``ContactMapper`` and ``MappingSchema`` reference each other, so they cannot be
separated - this splits the mapper along the one seam that is not part of that
cycle.
"""

from __future__ import annotations

import math
import threading
import warnings as _warnings
from collections import Counter, OrderedDict
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import replace
from typing import Any, cast

from . import _phone
from ._models import (
    _IDENTITY_VALUE_FIELDS,
    CanonicalField,
    FieldMatch,
    MappingProfile,
    MappingResult,
    MappingWarning,
    NormalizationError,
    WarningCategory,
    _validate_confidence_threshold,
    _value_for_matching,
    _warning_category,
    _warning_log_line,
    logger,
)
from ._normalizers import _LIST_FIELDS, _PHONE_FIELDS, normalize_value, value_warnings
from ._patterns import PatternRegistry
from ._strategies import (
    HEURISTIC_CONFIDENCE,
    ExactMatchStrategy,
    FuzzyMatchStrategy,
    HeuristicMatchStrategy,
    MatchStrategy,
    NormalizedMatchStrategy,
)

EMBEDDED_PHONE_MAX_TEXT_CHARS: int = 8192
EMBEDDED_PHONE_MAX_MATCHES_PER_FIELD: int = 5
EMBEDDED_PHONE_MAX_MATCHES_PER_PAYLOAD: int = 20
DEFAULT_HEADER_CACHE_MAX_SIZE: int = 4096

# Sentinel distinguishing "no cache entry" from a cached miss (``None``), so
# the header cache can be read without holding the lock across matching.
_CACHE_MISS: Any = object()

# Strategies that read the cell instead of the header.  What they find may be
# somebody else's (a manager's email, a number quoted in a note), so it never
# becomes an identity key.
_GUESS_STRATEGIES: frozenset[str] = frozenset({"heuristic", "embedded_phone"})


def _service_deprecation_message(name: str) -> str:
    """Text of the deprecation warning for the ignored *name* argument.

    The JS port emits the same text through ``process.emitWarning``.
    """
    return (
        f"the {name!r} argument is ignored since rolodexter 2.0 and will be "
        "removed in a future release"
    )


def _merge(target: dict[str, Any], key: str, value: Any) -> None:
    """Merge *value* into *target[key]*, promoting to list on collision.

    A field is therefore a list only when two or more columns of the same
    payload map to it with different values; otherwise it keeps the single
    cleaned value.  ``tags`` (and the other list fields) are always lists.

    Duplicate values are dropped so the same normalized phone/email
    from multiple aliases (e.g. ``phone`` + ``mobile`` carrying the
    same number) appears only once.

    .. versionchanged:: 2.11.0
       Blank values (``None`` or whitespace-only) never join a collision: an
       export with two columns for one field and only one of them filled in
       yields the value, not ``["value", ""]``.
    .. versionchanged:: 3.1.0
       The caller's own lists are copied, never appended to.  NaN (an empty
       cell in pandas) counts as blank, and blanks stay out of the list
       fields and out of merged lists too.  Two lists merge into one flat list.
    """
    if key not in target:
        target[key] = list(value) if isinstance(value, list) else value
        return
    # An empty cell carries no information, so it must not turn a good value
    # into a two-element list. This shows up whenever an export has two columns
    # meaning the same field and only one is filled in.
    incoming = [
        item
        for item in (value if isinstance(value, list) else [value])
        if not _is_blank(item)
    ]
    if not incoming:
        return
    existing = target[key]
    if not isinstance(existing, list) and _is_blank(existing):
        target[key] = (
            incoming if key in _LIST_FIELDS or isinstance(value, list) else value
        )
        return
    merged = [
        item
        for item in (existing if isinstance(existing, list) else [existing])
        if not _is_blank(item)
    ]
    for item in incoming:
        if item not in merged:
            merged.append(item)
    if key in _LIST_FIELDS or isinstance(existing, list) or len(merged) > 1:
        target[key] = merged


def _is_blank(value: Any) -> bool:
    """True for a cell that holds nothing: ``None``, blank text or NaN."""
    if value is None:
        return True
    if isinstance(value, str):
        return not value.strip()
    return isinstance(value, float) and math.isnan(value)


def _cell_values(canonical: str, value: Any) -> list[Any]:
    """Split a Google Contacts multi-value cell into its values.

    Google writes several values of one kind into one cell, joined by
    ``" ::: "`` (``212-555-0101 ::: 212-555-0102``).  Cleaned whole, such a
    cell is neither a phone nor an email.  Every other cell is one value.
    """
    if (
        isinstance(value, str)
        and ":::" in value
        and (canonical == "email" or canonical in _PHONE_FIELDS)
    ):
        return [part.strip() for part in value.split(":::") if part.strip()] or [value]
    return [value]


class ContactMapper:
    """Construction, header resolution, payload/batch/stream mapping and profiling.

    Subclassed by :class:`rolodexter.core.ContactMapper`, which adds the
    ``MappingSchema`` half; never instantiated on its own.

    THE NAME IS LOAD-BEARING - do not rename it to ``...Base``. Python builds
    its argument-binding TypeErrors from the DEFINING class's ``__qualname__``,
    so a method that lives on ``ContactMapperBase`` reports
    ``ContactMapperBase.map_payload() missing 1 required positional argument``.
    ``scripts/parity_probe.py`` compares that text against the JavaScript port
    character for character, and four probes failed on exactly that when this
    class was first called ``ContactMapperBase``. Keeping the name keeps the
    qualnames - and the messages - identical to before the split.
    """

    def __init__(  # pylint: disable=too-many-arguments
        self,
        *,
        patterns: dict[str, Any] | None = None,
        patterns_path: str | None = None,
        default_service: str | None = None,
        normalize: bool = True,
        strategies: Sequence[MatchStrategy] | None = None,
        languages: str | Sequence[str] | None = None,
        overrides: dict[str, str] | None = None,
        default_region: str | None = "US",
        strict: bool = False,
        confidence_threshold: float = 0.0,
        header_cache_max_size: int | None = DEFAULT_HEADER_CACHE_MAX_SIZE,
    ) -> None:
        self._registry = PatternRegistry(
            patterns=patterns,
            patterns_path=patterns_path,
            languages=languages,
            overrides=overrides,
        )
        self._normalize = normalize
        self._default_region = default_region
        problem = _phone.region_problem(default_region)
        if problem is not None:
            logger.warning(
                "%s; phone numbers written without a country code will not be "
                "normalized",
                problem,
            )
        self._strict = strict
        self._confidence_threshold = _validate_confidence_threshold(
            confidence_threshold
        )
        if header_cache_max_size is not None and header_cache_max_size < 0:
            raise ValueError("header_cache_max_size must be non-negative or None")
        self._header_cache_max_size = header_cache_max_size
        if default_service is not None:
            _warnings.warn(
                _service_deprecation_message("default_service"),
                DeprecationWarning,
                stacklevel=2,
            )
        self._default_service = (
            default_service  # accepted for backward compat; not used since v2.0
        )
        # Fields a saved plan may name besides the built-in ones: the targets
        # of caller overrides (see MappingSchema.from_dict).
        self._override_fields: frozenset[str] = frozenset(
            target
            for target in (overrides if isinstance(overrides, dict) else {}).values()
            if isinstance(target, str)
        )
        # The headers those overrides name, in the form the alias index keeps.
        # An override outranks a saved plan (see seed_header_cache).
        self._override_headers: frozenset[str] = frozenset(
            alias.lower().strip()
            for alias in (overrides if isinstance(overrides, dict) else {})
            if isinstance(alias, str)
        )

        if strategies is not None:
            self._strategies = list(strategies)
        else:
            self._strategies = [
                ExactMatchStrategy(self._registry),
                NormalizedMatchStrategy(self._registry),
                FuzzyMatchStrategy(self._registry),
                HeuristicMatchStrategy(default_region=default_region),
            ]

        # ── Header-resolution cache (per unique header) ──────────────
        # Steps 1-3 are header_only=True (deterministic per header).  We can
        # split the pipeline and cache the header-only verdict ONLY when every
        # header-only strategy precedes every value-dependent one; otherwise a
        # value-dependent strategy could pre-empt a header-only match on some
        # rows and caching would change results.  Fall back to per-call
        # resolution for such custom pipelines.
        seen_value = False
        cacheable = True
        for strat in self._strategies:
            if strat.header_only:
                if seen_value:
                    cacheable = False
                    break
            else:
                seen_value = True
        self._cacheable_pipeline = cacheable
        self._header_strategies = [s for s in self._strategies if s.header_only]
        self._value_strategies = [s for s in self._strategies if not s.header_only]
        # header -> cached header-only verdict (None = all header-only missed)
        self._header_cache: OrderedDict[str, FieldMatch | None] = OrderedDict()
        self._header_cache_lock = threading.Lock()
        # header -> verdict replayed from a saved plan (MappingSchema.from_dict).
        # Kept apart from the LRU cache and checked first, so a plan survives
        # header_cache_max_size=0, clear_cache() and eviction.
        self._seeded_headers: dict[str, FieldMatch] = {}
        # row key -> the column name it stands for (see _alias_headers).
        self._header_aliases: dict[str, str] = {}

    @staticmethod
    def _unknown(header: str) -> FieldMatch:
        return FieldMatch(
            original=header,
            canonical=CanonicalField.UNKNOWN.value,
            confidence=0.0,
            strategy="none",
        )

    def identify(  # pylint: disable=unused-argument
        self,
        header: str,
        *,
        value: str | None = None,
        service: str | None = None,
        default_region: str | None = None,
    ) -> FieldMatch:
        """Resolve a single header to its canonical field.

        The *service* parameter is accepted for backward compatibility
        but is ignored since v2.0; passing it emits a
        :class:`DeprecationWarning`.  *default_region* overrides the mapper's
        region for value-shape phone detection on this call only.
        """
        if service is not None:
            _warnings.warn(
                _service_deprecation_message("service"),
                DeprecationWarning,
                stacklevel=2,
            )
        region = default_region if default_region is not None else self._default_region
        for strategy in self._strategies:
            result = strategy.match(header, value=value, default_region=region)
            if result is not None:
                return result
        return self._unknown(header)

    def trace_header(
        self,
        header: str,
        *,
        value: Any = None,
        default_region: str | None = None,
    ) -> list[dict[str, Any]]:
        """Log every pipeline layer's verdict on one header, in pipeline order.

        WHY: :meth:`identify` reports only the layer that won.  When the
        Python and JavaScript packages disagree on a header, the question is
        which layer drifted first, and that needs every layer's decision side
        by side.  ``scripts/parity_sweep.py`` diffs this log across the two
        packages to charge a divergence to the first stage that differs.

        Each step is ``{"layer", "canonical", "confidence", "selected"}``:
        ``canonical``/``confidence`` are ``None`` when the layer did not
        match, and ``selected`` is ``True`` on the one layer
        :meth:`map_payload` would take (the first that matched).  Every layer
        runs, even after one has matched, so a later layer's verdict is
        visible too.  Header-only layers see no value, exactly as in
        :meth:`map_payload`; the header cache is neither read nor written.

        .. versionadded:: 2.13.0
        """
        region = default_region if default_region is not None else self._default_region
        match_value = _value_for_matching(value)
        steps: list[dict[str, Any]] = []
        selected = False
        for strategy in self._strategies:
            result = strategy.match(
                header,
                value=None if strategy.header_only else match_value,
                default_region=region,
            )
            steps.append(
                {
                    "layer": strategy.name,
                    "canonical": None if result is None else result.canonical,
                    "confidence": None if result is None else result.confidence,
                    "selected": result is not None and not selected,
                }
            )
            selected = selected or result is not None
        return steps

    def _resolve(self, header: str, value: Any, region: str | None) -> FieldMatch:
        """Resolve a header, caching the deterministic header-only verdict.

        For a cache-friendly pipeline, header-only strategies (exact /
        normalized / fuzzy) are run at most once per unique header; only the
        value-dependent strategies (heuristic) run per call.  This is what
        makes :meth:`map_batch` scale to large, repetitive exports.
        """
        if not self._cacheable_pipeline:
            return self.identify(
                header, value=_value_for_matching(value), default_region=region
            )

        # Hold the lock only around the cache read and the cache write — never
        # across the strategy chain, which includes rapidfuzz scoring over the
        # whole alias length band.  The class docstring invites callers to
        # share one mapper across threads, and holding the lock through
        # matching serialized exactly that case.  Two threads racing the same
        # cold header may each compute the verdict; that is harmless, because
        # header-only strategies are deterministic per header.
        seeded = self._seeded_headers.get(header)
        if seeded is not None:
            return seeded
        if self._header_aliases:
            source = self._header_aliases.get(header)
            if source is not None and not self._is_overridden(header):
                match = self._resolve(source, value, region)
                return replace(match, original=header)
        with self._header_cache_lock:
            cached = self._header_cache.get(header, _CACHE_MISS)
            if cached is not _CACHE_MISS:
                self._header_cache.move_to_end(header)

        if cached is not _CACHE_MISS:
            verdict = cast("FieldMatch | None", cached)
        else:
            verdict = None
            for strategy in self._header_strategies:
                result = strategy.match(header, value=None, default_region=region)
                if result is not None:
                    verdict = result
                    break
            if self._header_cache_max_size != 0:
                with self._header_cache_lock:
                    self._header_cache[header] = verdict
                    self._header_cache.move_to_end(header)
                    if self._header_cache_max_size is not None:
                        while len(self._header_cache) > self._header_cache_max_size:
                            self._header_cache.popitem(last=False)

        if verdict is not None:
            return verdict

        # Header-only strategies missed — the value-dependent ones may still
        # match, and their result can differ per row, so never cache them.
        match_value = _value_for_matching(value)
        for strategy in self._value_strategies:
            result = strategy.match(header, value=match_value, default_region=region)
            if result is not None:
                return result
        return self._unknown(header)

    def _is_overridden(self, header: str) -> bool:
        """True when a caller override names *header* itself."""
        return header.lower().strip() in self._override_headers

    def _alias_headers(self, aliases: dict[str, str]) -> None:
        """Resolve each key of *aliases* as if it were the header it maps to.

        A row cannot hold one key twice, so the CLI stores the second
        ``Address`` column of a file under ``Address__2``.  That name is only a
        key: read as a header it means "address line 2".  A saved plan or an
        override that names the key itself still wins.
        """
        self._header_aliases.update(aliases)

    def seed_header_cache(self, matches: dict[str, FieldMatch]) -> None:
        """Pre-load header verdicts so they win over live resolution.

        Used by :meth:`MappingSchema.from_dict` to replay a saved mapping plan.
        A seeded header resolves to the supplied :class:`FieldMatch` instead of
        being re-derived from the alias table, which is what makes an import
        reproducible across a ``patterns.json`` change.

        Entries whose canonical field is ``unknown`` are skipped rather than
        cached as a miss, so a column the plan could not resolve statically can
        still be matched from its value by the per-row heuristics.

        Seeded verdicts are held apart from the size-limited header cache and
        are checked before it, so they survive ``header_cache_max_size=0``,
        :meth:`clear_cache` and eviction.  Seeding the same header again
        replaces its verdict.  A header named by one of this mapper's
        *overrides* is not seeded: the override is the later, explicit word.

        .. versionadded:: 2.11.0
        .. versionchanged:: 2.14.0
           Seeded verdicts no longer live in the evictable header cache.
        .. versionchanged:: 3.1.0
           An override wins over a seeded verdict.
        """
        with self._header_cache_lock:
            for header, match in matches.items():
                if match.canonical == CanonicalField.UNKNOWN.value or (
                    self._is_overridden(header)
                ):
                    self._seeded_headers.pop(header, None)
                    continue
                self._seeded_headers[header] = match
                self._header_cache.pop(header, None)

    def clear_cache(self) -> None:
        """Clear cached header-resolution verdicts.

        Long-lived mapper instances can call this after processing a tenant or
        import job to release header cache memory without rebuilding the mapper.
        Verdicts seeded from a saved plan (:meth:`seed_header_cache`) are kept.
        """
        with self._header_cache_lock:
            self._header_cache.clear()

    def cache_info(self) -> dict[str, Any]:
        """Return lightweight header-cache diagnostics."""
        with self._header_cache_lock:
            return {
                "size": len(self._header_cache),
                "max_size": self._header_cache_max_size,
                "cacheable_pipeline": self._cacheable_pipeline,
            }

    def map_payload(  # pylint: disable=unused-argument,too-many-locals,too-many-branches
        self,
        payload: dict[str, Any],
        *,
        service: str | None = None,
        depth: int = 1,
        extract_embedded_phones: bool = False,
        default_region: str | None = None,
        strict: bool | None = None,
        confidence_threshold: float | None = None,
        normalize: bool | None = None,
    ) -> MappingResult:
        """Normalize an entire contact data dictionary.

        Parameters
        ----------
        payload : dict
            Raw contact data to normalize.
        service : str, optional
            Accepted for backward compatibility; ignored since v2.0.  Passing
            it emits a :class:`DeprecationWarning`.
        depth : int, default 1
            Recursion depth for nested payloads.  ``1`` (default) processes
            only the top-level keys.  ``2`` also recurses one level into
            nested dicts.  Maximum supported value is ``5``.  Only dicts are
            flattened: a list (including a list of dicts, the shape many
            contact APIs return) is kept as one value.  When two keys flatten
            to the same name (``{"a.b": 1, "a": {"b": 2}}``) the later value
            wins and a warning is recorded.
        extract_embedded_phones : bool, default False
            When ``True``, scan all non-phone string values for embedded
            phone numbers (e.g. ``"reach me at +1-555-123-4567"``) using
            :class:`PhoneNumberMatcher` and merge any found numbers into
            the ``phone`` field of the result.

            .. versionadded:: 2.6.0
        default_region : str, optional
            Overrides the mapper's region for value-shape phone detection and
            embedded-phone extraction on this call only.  Falls back to the
            region given at construction (``"US"`` by default).

            .. versionadded:: 2.7.0
        strict : bool, optional
            Overrides the mapper's ``strict`` setting for this call.  When
            truthy, any non-fatal issue (a phone that could not be normalized
            to E.164, or a match dropped by *confidence_threshold*) raises
            :class:`NormalizationError` instead of being recorded on
            :attr:`MappingResult.warnings`.

            .. versionadded:: 2.8.0
        confidence_threshold : float, optional
            Overrides the mapper's threshold for this call.  Matches whose
            confidence is below the threshold are dropped to ``unmapped`` and
            recorded as a warning.  Defaults to ``0.0`` (keep everything).

            .. versionadded:: 2.8.0

        Returns
        -------
        MappingResult
            A canonical field holds one value, or a list only when two or
            more columns of the payload map to it with different values;
            ``tags`` is always a list.

        A key that is not text never stops the mapping: a ``None`` key (what
        :class:`csv.DictReader` uses for the extra cells of an over-long row)
        is never matched and its value goes to ``unmapped`` under ``None``;
        any other non-text key is matched on ``str(key)``.
        """
        if service is not None:
            _warnings.warn(
                _service_deprecation_message("service"),
                DeprecationWarning,
                stacklevel=2,
            )
        depth = max(1, min(depth, 5))
        collisions: list[str] = []
        flat = (
            self._flatten(payload, depth, _collisions=collisions)
            if depth > 1
            else payload
        )
        region = default_region if default_region is not None else self._default_region
        threshold = (
            confidence_threshold
            if confidence_threshold is not None
            else self._confidence_threshold
        )
        threshold = _validate_confidence_threshold(threshold)
        is_strict = self._strict if strict is None else strict
        do_normalize = self._normalize if normalize is None else normalize

        normalized: dict[str, Any] = {}
        unmapped: dict[str, Any] = {}
        matches: list[FieldMatch] = []
        warnings: list[str] = [
            MappingWarning(
                f"{key!r}: two payload keys flatten to this name; the later "
                "value replaced the earlier one",
                WarningCategory.OTHER,
            )
            for key in collisions
        ]
        # What the header-matched email and phone columns held, kept only to
        # tell those values from guessed ones (MappingResult.get_identity_keys).
        named_values: list[tuple[str, Any]] = []
        guessed_fields: set[str] = set()

        for raw_key, value in flat.items():
            if raw_key is None:
                unmapped[cast("str", None)] = value
                continue
            key = raw_key if isinstance(raw_key, str) else str(raw_key)
            match = self._resolve(key, value, region)

            # Drop matches below the confidence floor (recorded, not silent).
            if match.is_matched and match.confidence < threshold:
                warnings.append(
                    MappingWarning(
                        f"{key!r}: dropped low-confidence match to "
                        f"{match.canonical!r} (confidence {match.confidence:.2f} "
                        f"< threshold {threshold:.2f})",
                        WarningCategory.LOW_CONFIDENCE,
                    )
                )
                match = self._unknown(key)

            matches.append(match)

            if match.is_matched:
                canonical = match.canonical
                for cell in _cell_values(canonical, value) if do_normalize else [value]:
                    if do_normalize:
                        final = normalize_value(canonical, cell, default_region=region)
                        # Surface silent degradation: a phone that didn't reach
                        # E.164, or an "email" that isn't shaped like one.
                        warnings.extend(value_warnings(key, canonical, final))
                    else:
                        final = cell
                    _merge(normalized, canonical, final)
                    if canonical in _IDENTITY_VALUE_FIELDS:
                        if match.strategy in _GUESS_STRATEGIES:
                            guessed_fields.add(canonical)
                        else:
                            named_values.append((canonical, final))
            else:
                unmapped[key] = value

        # ── Embedded phone extraction (opt-in) ─────────────────────
        if extract_embedded_phones:
            columns = len(matches)
            self._extract_embedded_phones(
                normalized, unmapped, matches, warnings, region
            )
            if len(matches) > columns:
                guessed_fields.add("phone")

        if warnings:
            # Log and raise header + category only; the values stay on
            # MappingResult.warnings, which goes back to the caller alone.
            headers = [str(k) for k in flat if k is not None]
            log_lines = [_warning_log_line(w, headers) for w in warnings]
            for line in log_lines:
                logger.warning("%s", line)
            if is_strict:
                raise NormalizationError("; ".join(log_lines))

        result = MappingResult(
            normalized=normalized,
            unmapped=unmapped,
            field_matches=tuple(matches),
            warnings=tuple(warnings),
        )
        if guessed_fields:
            named: dict[str, Any] = {field: None for field in guessed_fields}
            for field, held in named_values:
                if field in named:
                    _merge(named, field, held)
            object.__setattr__(result, "_named_values", named)
        return result

    @staticmethod
    def _extract_embedded_phones(
        normalized: dict[str, Any],
        unmapped: dict[str, Any],
        matches: list[FieldMatch],
        warnings: list[str],
        default_region: str | None = None,
    ) -> None:
        """Scan non-phone string values for embedded phone numbers.

        Found numbers are merged into ``normalized["phone"]`` and
        recorded in *matches* with ``strategy="embedded_phone"``.  Scans are
        bounded by text length and match-count caps so an overlong notes field
        cannot monopolize CPU/memory; any truncation is reported in *warnings*.

        .. versionadded:: 2.6.0
        .. versionchanged:: 2.7.0 Honours *default_region*.
        """

        def candidates() -> Iterator[tuple[str, str]]:
            for key, val in unmapped.items():
                if isinstance(val, str) and len(val) > 6:
                    yield key, val
            for key, val in tuple(normalized.items()):
                if key not in _PHONE_FIELDS and isinstance(val, str) and len(val) > 6:
                    yield key, val

        found_total = 0
        warned_payload_limit = False

        def warn_payload_limit() -> None:
            """Report the payload cap once, whichever site reaches it first.

            The cap is reached from two directions - a field that overflows it,
            or a later candidate that finds it already spent - so both sites go
            through one emitter.
            """
            nonlocal warned_payload_limit
            if warned_payload_limit:
                return
            warnings.append(
                MappingWarning(
                    "embedded phone extraction stopped after "
                    f"{EMBEDDED_PHONE_MAX_MATCHES_PER_PAYLOAD} matches "
                    "for this payload",
                    WarningCategory.EMBEDDED_PHONE_LIMIT,
                )
            )
            warned_payload_limit = True

        for key, text in candidates():
            if found_total >= EMBEDDED_PHONE_MAX_MATCHES_PER_PAYLOAD:
                warn_payload_limit()
                break

            scan_text = text
            if len(scan_text) > EMBEDDED_PHONE_MAX_TEXT_CHARS:
                warnings.append(
                    MappingWarning(
                        f"{key!r}: embedded phone scan truncated at "
                        f"{EMBEDDED_PHONE_MAX_TEXT_CHARS} characters",
                        WarningCategory.EMBEDDED_PHONE_LIMIT,
                    )
                )
                scan_text = scan_text[:EMBEDDED_PHONE_MAX_TEXT_CHARS]

            remaining_payload = EMBEDDED_PHONE_MAX_MATCHES_PER_PAYLOAD - found_total
            field_limit = min(
                EMBEDDED_PHONE_MAX_MATCHES_PER_FIELD,
                remaining_payload,
            )
            overflow_for_field = False
            for found_for_field, pm in enumerate(
                _phone.PhoneNumberMatcher(
                    scan_text,
                    default_region=default_region,
                    max_matches=field_limit + 1,
                )
            ):
                if found_for_field >= field_limit:
                    overflow_for_field = True
                    break
                number = pm.number
                # Same shape as format_e164: an extension rides along as ";ext=".
                e164 = (
                    f"{number.e164};ext={number.extension}"
                    if number.extension
                    else number.e164
                )
                _merge(normalized, "phone", e164)
                matches.append(
                    FieldMatch(
                        original=key,
                        canonical="phone",
                        confidence=HEURISTIC_CONFIDENCE,
                        strategy="embedded_phone",
                    )
                )
                found_total += 1

            if overflow_for_field:
                if field_limit == EMBEDDED_PHONE_MAX_MATCHES_PER_FIELD:
                    warnings.append(
                        MappingWarning(
                            f"{key!r}: embedded phone extraction stopped after "
                            f"{EMBEDDED_PHONE_MAX_MATCHES_PER_FIELD} matches "
                            "for this field",
                            WarningCategory.EMBEDDED_PHONE_LIMIT,
                        )
                    )
                if found_total >= EMBEDDED_PHONE_MAX_MATCHES_PER_PAYLOAD:
                    warn_payload_limit()

    @staticmethod
    def _flatten(
        payload: dict[str, Any],
        depth: int,
        _prefix: str = "",
        _current: int = 1,
        *,
        _collisions: list[str] | None = None,
    ) -> dict[str, Any]:
        """Recursively flatten nested dicts up to *depth* levels.

        Nested keys are joined with ``.`` (dot).  Non-dict values and
        dicts beyond the depth limit are preserved as-is; lists, including
        lists of dicts, are never flattened.  The dot separator is consumed
        by :class:`NormalizedMatchStrategy`'s dot-path resolution.

        Two keys that flatten to one name (``{"a.b": 1, "a": {"b": 2}}``)
        keep the later value; each such name is appended to *_collisions*
        so :meth:`map_payload` can warn instead of losing data silently.
        """
        result: dict[str, Any] = {}

        def put(name: Any, item: Any) -> None:
            if name in result and _collisions is not None:
                _collisions.append(str(name))
            result[name] = item

        for key, value in payload.items():
            full_key = f"{_prefix}{key}" if _prefix else key
            if isinstance(value, dict) and _current < depth:
                nested = ContactMapper._flatten(
                    value,
                    depth,
                    f"{full_key}.",
                    _current + 1,
                    _collisions=_collisions,
                )
                for nested_key, nested_value in nested.items():
                    put(nested_key, nested_value)
            else:
                put(full_key, value)
        return result

    def map_batch(  # pylint: disable=unused-argument
        self,
        payloads: Sequence[dict[str, Any]],
        *,
        service: str | None = None,
        depth: int = 1,
        default_region: str | None = None,
        extract_embedded_phones: bool = False,
        strict: bool | None = None,
        confidence_threshold: float | None = None,
        normalize: bool | None = None,
    ) -> list[MappingResult]:
        """Process multiple payloads, materializing all results into a list.

        Header resolution is cached on the mapper, so payloads that share the
        same headers (the typical CSV/export case) resolve each unique header
        only once across the whole batch rather than once per row.

        For very large inputs prefer :meth:`map_stream`, which yields results
        lazily and keeps memory constant.  *service* is ignored since v2.0;
        passing it emits a :class:`DeprecationWarning`.
        """
        if service is not None:
            _warnings.warn(
                _service_deprecation_message("service"),
                DeprecationWarning,
                stacklevel=2,
            )
        return list(
            self.map_stream(
                payloads,
                depth=depth,
                default_region=default_region,
                extract_embedded_phones=extract_embedded_phones,
                strict=strict,
                confidence_threshold=confidence_threshold,
                normalize=normalize,
            )
        )

    def map_stream(
        self,
        payloads: Iterable[dict[str, Any]],
        *,
        depth: int = 1,
        default_region: str | None = None,
        extract_embedded_phones: bool = False,
        strict: bool | None = None,
        confidence_threshold: float | None = None,
        normalize: bool | None = None,
    ) -> Iterator[MappingResult]:
        """Lazily map an iterable of payloads, yielding one result at a time.

        Unlike :meth:`map_batch`, this never holds more than one result in
        memory, so it scales to million-row CSV/JSONL streams.  Header
        resolution is still cached across rows.

        Example::

            import csv
            with open("contacts.csv") as fh:
                for result in mapper.map_stream(csv.DictReader(fh)):
                    write(result.normalized)

        .. versionadded:: 2.8.0
        """
        for payload in payloads:
            yield self.map_payload(
                payload,
                depth=depth,
                default_region=default_region,
                extract_embedded_phones=extract_embedded_phones,
                strict=strict,
                confidence_threshold=confidence_threshold,
                normalize=normalize,
            )

    def profile(
        self,
        payloads: Iterable[dict[str, Any]],
        *,
        max_rows: int | None = None,
        depth: int = 1,
        default_region: str | None = None,
        extract_embedded_phones: bool = False,
        strict: bool | None = None,
        confidence_threshold: float | None = None,
        normalize: bool | None = None,
    ) -> MappingProfile:
        """Summarize mapping quality across a batch or stream.

        The profiler keeps counters rather than materializing mapped rows, so
        memory use stays bounded for large imports. ``max_rows`` can limit a
        preview without consuming an additional item from an input iterator.
        Existing mapping semantics and options are reused unchanged.

        *normalize* overrides value normalization for the profiling run only.
        Profiling reads nothing but ``field_matches`` and ``warnings``, so
        passing ``normalize=False`` skips all phone/name parsing and makes a
        pre-flight scan of a large export several times faster — at the cost
        of the value-level warning counts (``phone_normalization``,
        ``email_validation``), which can only be produced by normalizing.
        Left at ``None`` the mapper's own setting applies, so counts stay
        complete by default.

        Phones found in free text by *extract_embedded_phones* are not
        columns, so they are counted in
        :attr:`MappingProfile.embedded_phone_count` and left out of
        ``fields_seen``, ``matched_count`` and ``canonical_counts``.
        ``strategy_counts["embedded_phone"]`` still counts them.

        .. versionchanged:: 2.11.0
           Added *normalize*.
        .. versionchanged:: 2.14.0
           Embedded phones are counted apart from columns.
        """
        if max_rows is not None:
            if not isinstance(max_rows, int) or isinstance(max_rows, bool):
                raise TypeError("max_rows must be an integer or None")
            if max_rows < 0:
                raise ValueError("max_rows must be non-negative or None")

        canonical_counts: Counter[str] = Counter()
        unmapped_counts: Counter[str] = Counter()
        strategy_counts: Counter[str] = Counter()
        warning_counts: Counter[str] = Counter()
        rows_seen = 0
        matched_count = 0
        unmatched_count = 0
        embedded_phone_count = 0
        iterator = iter(payloads)

        while max_rows is None or rows_seen < max_rows:
            try:
                payload = next(iterator)
            except StopIteration:
                break
            result = self.map_payload(
                payload,
                depth=depth,
                default_region=default_region,
                extract_embedded_phones=extract_embedded_phones,
                strict=strict,
                confidence_threshold=confidence_threshold,
                normalize=normalize,
            )
            rows_seen += 1
            for match in result.field_matches:
                strategy_counts[match.strategy] += 1
                if match.strategy == "embedded_phone":
                    embedded_phone_count += 1
                elif match.is_matched:
                    matched_count += 1
                    canonical_counts[match.canonical] += 1
                else:
                    unmatched_count += 1
                    unmapped_counts[match.original] += 1
            for warning in result.warnings:
                warning_counts[_warning_category(warning)] += 1

        return MappingProfile(
            rows_seen=rows_seen,
            fields_seen=matched_count + unmatched_count,
            matched_count=matched_count,
            unmatched_count=unmatched_count,
            canonical_counts=dict(canonical_counts),
            unmapped_counts=dict(unmapped_counts),
            strategy_counts=dict(strategy_counts),
            warning_counts=dict(warning_counts),
            embedded_phone_count=embedded_phone_count,
        )
