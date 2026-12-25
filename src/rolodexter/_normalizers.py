"""Per-field value normalizers and the dispatch that picks one.

Extracted verbatim from ``core.py``, which re-imports every name here so
``rolodexter.core`` keeps the whole surface its callers and tests import.
"""

from __future__ import annotations

import functools
import importlib
import json
import math
import numbers
import re
import threading
from typing import Any

from ._geo import CountryNormalizer, StateNormalizer
from ._models import MappingWarning, WarningCategory
from ._tables import TABLES
from ._text import _smart_titlecase

# ═══════════════════════════════════════════════════════════════════════
#  NORMALIZERS
# ═══════════════════════════════════════════════════════════════════════


def _whole_number_text(value: Any) -> str | None:
    """The digit text of a whole number (``4155550100``, ``94107.0``), else None.

    Phones and postcodes arrive as numbers from JSON and from spreadsheet or
    DataFrame columns of digits.  ``True`` is not a number here, and a float
    with a fraction is not a whole number.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, numbers.Integral):
        return str(int(value))
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return None


def _is_missing(value: Any) -> bool:
    """True for an empty cell: ``None``, a float NaN, or pandas' ``NA``."""
    if value is None or type(value).__name__ == "NAType":
        return True
    return isinstance(value, float) and math.isnan(value)


class PhoneNormalizer:
    """Normalize phone values to E.164 via ``phonenumbers``.

    Delegates to Google's libphonenumber (via the ``phonenumbers`` hard
    dependency) for parsing and E.164 formatting.  Returns the original
    value unchanged if the input cannot be interpreted as a phone number.

    .. versionchanged:: 2.5.0
       Manual regex fallback removed; ``phonenumbers`` handles all cases.
    """

    @classmethod
    def normalize(cls, value: str, *, default_region: str | None = None) -> str:
        digits = _whole_number_text(value)
        if digits is not None:
            value = digits
        if not value or not isinstance(value, str):
            return value

        raw = value.strip()
        if not raw:
            return value

        from . import _phone

        result = _phone.format_e164(raw, default_region)
        if result is not None:
            return result

        return value


class EmailNormalizer:
    @staticmethod
    def normalize(value: str) -> str:
        if not value or not isinstance(value, str):
            return value
        return value.strip().lower()


# The JavaScript package splits a name word on "@" and "-" before deciding
# how to case each piece, so "Smith-DeAngelo" keeps its second half and
# re-cases its first, and "ada@EXAMPLE.com" (an email that landed in a name
# field) keeps only the part that was cased on purpose.  Kept identical so
# both packages restore the same pieces.  The comma is here because
# nameparser consumes it: "DiCaprio, LaToya" reaches the result as
# "LaToya Dicaprio", and the piece to restore is "dicaprio", not "dicaprio,".
_NAME_SEGMENT_RE = re.compile(r"([@,-])")


def _has_deliberate_capital(segment: str) -> bool:
    """True when *segment* mixes case with a capital after its first letter.

    That is the signal both packages read as "cased on purpose": ``DeAngelo``,
    ``LaToya``, ``eBay``.  All-upper (``DEANGELO``), all-lower and
    conventionally-cased (``Jane``) words return False and are re-cased from
    rules.  Same test :func:`_smart_titlecase` applies to address tokens.
    """
    return (
        not segment.isupper()
        and not segment.islower()
        and any(c.isupper() for c in segment[1:])
    )


def _restore_deliberate_capitals(source: str, result: str) -> str:
    """Put back the inner capitals that lowercasing *source* discarded.

    **The decision.**  A source system that wrote ``DeAngelo`` is a better
    authority on that name than a casing rule is, and flattening it to
    ``Deangelo`` is a visible error in anything user-facing.  The cost is
    that ``DeAngelo`` and ``deangelo`` no longer normalize to one string, so
    a caller who compares names for equality must compare them
    case-insensitively - which is how names should be compared anyway, and
    is how this package's own identity keys already compare emails.  It was
    an open question between the two packages until 2.12.0; JavaScript and
    :class:`AddressNormalizer` had both answered it this way already, and
    ``nameparser``'s own default is to leave a mixed-case name alone.

    ``nameparser`` may reorder words (``"Smith, DeAngelo"`` becomes
    ``"DeAngelo Smith"``) and drop punctuation, so restoration matches by
    lowercase form rather than by position.  A piece is restored wherever
    nameparser *capitalized* it, whichever rule it used - the generic one
    (``Deangelo``), the per-run one around an apostrophe (``O'Deangelo``) or
    the Mac/Mc one (``McDeangelo``) - because in each case the source's own
    casing is the better authority.  A piece nameparser deliberately
    lowercased (a particle inside the name: ``"jane VanDer berg"`` stays
    ``"Jane vander Berg"``) is left alone, and a suffix it expanded (``PhD``
    to ``Ph.D.``) no longer matches by lowercase form and is left expanded.
    Both are what the JavaScript package does with the same input.
    """
    preserved: dict[str, str] = {}
    for word in source.split():
        for segment in _NAME_SEGMENT_RE.split(word):
            if _has_deliberate_capital(segment):
                preserved.setdefault(segment.lower(), segment)
    if not preserved:
        return result
    # Split keeping the whitespace nameparser emitted, so nothing but the
    # cased pieces changes.
    out: list[str] = []
    for chunk in re.split(r"(\s+)", result):
        if not chunk or chunk.isspace():
            out.append(chunk)
            continue
        pieces = _NAME_SEGMENT_RE.split(chunk)
        for i, piece in enumerate(pieces):
            original = preserved.get(piece.lower())
            # nameparser lowercased this piece on purpose (a particle or a
            # conjunction inside the name) when it is all-lower yet has a
            # letter it could have capitalized.  Everything else it either
            # cased or could not case ("0x1f" has no first letter to raise),
            # and there the source's own casing wins.
            lowered_on_purpose = piece == piece.lower() and piece != piece.capitalize()
            if original is not None and not lowered_on_purpose:
                pieces[i] = original
        out.append("".join(pieces))
    return "".join(out)


# nameparser 2.x splits a name on U+FEFF (a byte-order mark), which this
# package's whitespace contract does not count as whitespace: a BOM is data
# (tests/test_whitespace_contract.py). Swap it for a private-use stand-in that
# nameparser keeps inside its word, then swap it back on the way out.
_BOM = "\ufeff"
_BOM_STAND_IN = "\ue000"

# HumanName's own string format, which the tests and the JavaScript package
# match: the nickname in parentheses after the suffix.
_CAPITAL_AFTER_DOT = re.compile(r"(?<=[^\W\d_]\.)([^\W\d_])")
_LEGACY_RENDER = "{title} {given} {middle} {family} {suffix} ({nickname})"


def _protect_bom(text: str) -> str:
    return text.replace(_BOM, _BOM_STAND_IN)


def _unprotect_bom(text: str) -> str:
    return text.replace(_BOM_STAND_IN, _BOM)


def _modern_nameparser() -> bool:
    """True when the installed nameparser deprecates ``HumanName`` (2.8+).

    From 2.8 ``HumanName`` warns on every construction and ``nameparser.parse``
    is the supported entry point.  Older releases only have ``HumanName``.
    """
    import nameparser

    version = getattr(nameparser, "VERSION", ())
    return isinstance(version, tuple) and tuple(version[:2]) >= (2, 8)


# Names that begin "Mac"/"Mc" but are not Mac-names, so an all-caps or
# all-lower spelling is not re-cased to "MacHado".  The JavaScript package
# carries the same list in _names.ts.  Real Mac-names ("Macaulay",
# "Macdonald") stay out so the rule still applies to them; "Mackenzie" is in
# because the plain spelling is the usual one, as a given name especially.
_NOT_MAC_NAMES: frozenset[str] = frozenset(TABLES["mac_exceptions"])

# What nameparser's Mac/Mc rule produced: "MacHado", "McDonald".
_MAC_CASED_RE = re.compile(r"^(?:Mac|Mc)[A-Z]")


# nameparser 1.x's suffix acronyms that 2.8 does not write in capitals: it
# writes the first group in mixed case ("BSc", "MDiv") or as a word ("Esq"),
# and reads the second as a family name ("Thi Mai", "Kim Sa"). Derived by
# running every 1.4.0 suffix acronym through nameparser 2.8.2.
_NOT_CAPITALIZED_SUFFIXES = frozenset(
    {
        "bsc", "bt", "chfc", "cpht", "diplac", "dmin", "drph", "dsc", "esq",
        "kt", "mdiv", "msc", "pharmd", "phc", "phd", "psyd", "rph", "thd",
        "thm",
        "ap", "cha", "gc", "leed", "mai", "nicet", "ph", "rai", "sa", "sra",
    }
)  # fmt: skip


def _case_like_modern_nameparser(hn: Any) -> None:
    """Case a capitalized ``HumanName`` (nameparser < 2.8) as 2.8 and npm do.

    nameparser 1.x lowercases a family name made only of a particle
    ("Jennifer le", "Ludwig van") and title-cases a credential suffix
    ("Cpa", "Mba"); 2.x and the JavaScript package write "Jennifer Le" and
    "CPA". A particle inside a name ("Jean le Pen") is not the family name on
    its own, so it is left as nameparser cased it. Releases 2.0-2.7 already
    case both, and their ``HumanName`` refuses assignment, so nothing is
    assigned unless it changes.
    """
    if hn.last and hn.last.islower():
        hn.last = hn.last[:1].upper() + hn.last[1:]
    acronyms = hn.C.suffix_acronyms
    suffixes = [
        word.upper()
        if word.isalpha()
        and word.lower() in acronyms
        and word.lower() not in _NOT_CAPITALIZED_SUFFIXES
        else word
        for word in hn.suffix_list
    ]
    if suffixes != list(hn.suffix_list):
        hn.suffix_list = suffixes


# A single letter after a dot, itself ending a dotted run: the second and later
# initials of "J.R.R." and the last letter of "Ph.D".
_DOTTED_INITIAL_RE = re.compile(r"(?<=\.)[^\W\d_](?=\.|$)")


def _capitalize_dotted_initials(result: str) -> str:
    """Write dotted initials in capitals: ``J.r.r. Tolkien`` -> ``J.R.R. Tolkien``.

    The casing rules capitalize the first letter of a word, which leaves the
    other initials of one written without spaces in lower case.  An email that
    landed in a name field is left alone.
    """
    if "." not in result:
        return result
    return "".join(
        word
        if "@" in word
        else _DOTTED_INITIAL_RE.sub(lambda m: m.group(0).upper(), word)
        for word in re.split(r"(\s+)", result)
    )


def _undo_unwanted_mac_case(source: str, result: str) -> str:
    """Re-case a "MacHado" nameparser made where the Mac rule does not belong.

    The rule fits only a word that arrived without casing of its own (all
    upper or all lower) and is not a known non-Mac name: ``mcdonald`` and
    ``MACARTHUR`` become ``McDonald`` and ``MacArthur``, while ``Machado``,
    ``MACHADO`` and ``Mcdonald`` (cased that way by the source) keep the
    plain spelling.  A word cased on purpose (``MacArthur``) is put back
    afterwards by :func:`_restore_deliberate_capitals`.
    """
    sources: dict[str, str] = {}
    for word in source.split():
        for segment in _NAME_SEGMENT_RE.split(word):
            sources.setdefault(segment.lower(), segment)
    out: list[str] = []
    for chunk in re.split(r"(\s+)", result):
        pieces = _NAME_SEGMENT_RE.split(chunk)
        for i, piece in enumerate(pieces):
            if not _MAC_CASED_RE.match(piece):
                continue
            original = sources.get(piece.lower())
            if original is None:
                continue
            uncased = original.isupper() or original.islower()
            if not uncased or original.lower() in _NOT_MAC_NAMES:
                pieces[i] = piece.capitalize()
        out.append("".join(pieces))
    return "".join(out)


class NameNormalizer:
    """Normalize and parse names via ``nameparser``.

    Delegates to the ``nameparser`` library for culturally-aware
    capitalisation, particle handling ("van der", "de la", etc.),
    title recognition, and suffix detection.

    .. versionchanged:: 2.5.0
       Replaced manual particle set with ``nameparser.HumanName``.
    """

    # Particles missing from nameparser's built-in prefix set.
    _EXTRA_PREFIXES: tuple[str, ...] = (
        "ten",
        "ter",
        "zur",
        "zum",
        "das",
        "des",
        "op",
        "el",
        "af",
        # nameparser 2.8 dropped these two from its own particles; 1.x and the
        # JavaScript package keep them.
        "bon",
        "heer",
    )
    _constants: Any = None
    _constants_lock = threading.Lock()

    @classmethod
    def _nameparser_constants(cls) -> Any:
        """A private ``nameparser`` ``Constants`` carrying our extra particles.

        Built once, under a lock - the i18n CLI calls this from a worker pool.
        A private instance rather than the shared ``CONSTANTS`` singleton:
        mutating the singleton is deprecated in nameparser 2.2 for removal in
        3.0 (it raised under ``-W error`` on every first ``map_payload``), and
        it leaked this package's particle set into every other ``HumanName``
        in the process.

        .. versionchanged:: 2.12.0
           Was ``_ensure_prefixes()``, which mutated the shared singleton.
        """
        if cls._constants is None:
            with cls._constants_lock:
                if cls._constants is None:
                    from nameparser.config import Constants

                    constants = Constants()
                    constants.prefixes.add(*cls._EXTRA_PREFIXES)
                    cls._constants = constants
        return cls._constants

    @classmethod
    def _parse_modern(cls, text: str) -> Any:
        """``nameparser.parse`` (2.8+) with this package's extra particles.

        nameparser 2.8 deprecates ``HumanName`` and every way of adding a
        particle to a parser (the Lexicon set fields), so the extras are
        applied here instead: a particle the parser left at the end of the middle
        names belongs to the family name that follows it.
        """
        # nameparser < 2 has no ``parse``; this path only runs on 2.8+.  Typed
        # as Any so the type checker, run against 1.x, does not reject it.
        nameparser: Any = importlib.import_module("nameparser")
        parsed = nameparser.parse(text)
        given = parsed.given.split()
        middle = parsed.middle.split()
        family = parsed.family.split()
        extra = cls._EXTRA_PREFIXES
        moved = False
        while middle and family and middle[-1].lower() in extra:
            family.insert(0, middle.pop())
            moved = True
        if moved:
            parsed = parsed.replace(
                given=" ".join(given),
                middle=" ".join(middle),
                family=" ".join(family),
            )
        return parsed

    @classmethod
    def _capitalize_modern(cls, text: str) -> str:
        """Capitalized, rendered form of an already-lowercased name (2.8+)."""
        parsed = cls._parse_modern(text).capitalized()
        family = parsed.family.split()
        lowered = [
            w.lower() if w.lower() in cls._EXTRA_PREFIXES and i < len(family) - 1 else w
            for i, w in enumerate(family)
        ]
        if lowered != family:
            parsed = parsed.replace(family=" ".join(lowered))
        # nameparser 2.8 also capitalizes a letter after a dot inside a word
        # ("a@example.com" -> "A@Example.Com"); 1.4 and the JavaScript package
        # capitalize only the first letter of each whitespace-separated word.
        # A suffix ("Ph.D.", "M.D.") keeps its capitals on both.
        suffix_words = set(parsed.suffix.split())
        return " ".join(
            word
            if word in suffix_words
            else _CAPITAL_AFTER_DOT.sub(lambda m: m.group(1).lower(), word)
            for word in parsed.render(_LEGACY_RENDER).split(" ")
        )

    @classmethod
    def normalize(cls, value: str) -> str:
        """Capitalize a name string with culturally-aware rules.

        .. versionchanged:: 2.12.0
           A word that arrives with a deliberate inner capital keeps the
           casing it arrived with: ``DeAngelo``, ``LaToya`` and ``DiCaprio``
           no longer flatten to ``Deangelo``, ``Latoya`` and ``Dicaprio``.
           All-lower and all-upper input is still re-cased from rules, so
           ``deangelo`` and ``DEANGELO`` both normalize to ``Deangelo``.
           This is the rule the JavaScript package and this package's own
           :class:`AddressNormalizer` already applied.
        """
        if not value or not isinstance(value, str):
            return value
        text = value.strip()
        if not text:
            return value
        if _is_plain_word(text):
            return text.capitalize()
        # Keep the value when nameparser finds no name in it: 2.x returns an
        # empty string for punctuation or invisible characters alone, where
        # 1.x and the JavaScript package keep the value as written.
        return _cased_name(text) or text

    @classmethod
    def _case(cls, text: str) -> str:
        """Case one stripped, non-empty name; :func:`_cased_name` caches it."""
        from nameparser import HumanName  # legacy path only; 2.8+ warns on use

        # nameparser re-derives casing from an all-lowercase copy.  That is
        # what turns "JANE DOE" and "jane doe" into "Jane Doe" and what gives
        # us its particle, Mc/Mac, title and suffix handling.  Lowercasing
        # first also discards a capital the source system placed on purpose
        # ("DeAngelo"), and a source that took the trouble to case a name is
        # a better authority on it than a rule is.  Those capitals are put
        # back afterwards by _restore_deliberate_capitals(); the decision and
        # its trade-off are written on that function.
        if _modern_nameparser():
            result = _unprotect_bom(cls._capitalize_modern(_protect_bom(text.lower())))
        else:
            hn = HumanName(
                _protect_bom(text.lower()), constants=cls._nameparser_constants()
            )
            hn.capitalize()
            _case_like_modern_nameparser(hn)
            result = _unprotect_bom(str(hn))
        # ``nameparser`` >= 1.2 leaves a *leading* recognized particle
        # lowercase (e.g. "ter braak" -> "ter Braak"), whereas older
        # releases capitalized it. A normalized display name should always
        # begin with an uppercase letter, so fix the first character here
        # without disturbing internal particle casing ("Jan van der Berg").
        if result[:1].islower():
            result = result[:1].upper() + result[1:]
        result = _undo_unwanted_mac_case(text, result)
        result = _capitalize_dotted_initials(result)
        result = _restore_deliberate_capitals(text, result)
        # nameparser 2.4 keeps a post-nominal "PhD" as written; 2.3 wrote
        # "Ph.D.", which the tests and the JavaScript package both return.
        return re.sub(r"\bPhD\b", "Ph.D.", result)

    @classmethod
    def parse(cls, value: str) -> dict[str, str]:
        """Parse a name string into structured components.

        Returns a dict with keys: ``title``, ``first``, ``middle``,
        ``last``, ``suffix``, ``nickname``.

        .. versionadded:: 2.5.0
        """
        from nameparser import HumanName

        if _modern_nameparser():
            parsed = cls._parse_modern(_protect_bom(value.strip()))
            return {
                "title": _unprotect_bom(parsed.title),
                "first": _unprotect_bom(parsed.given),
                "middle": _unprotect_bom(parsed.middle),
                "last": _unprotect_bom(parsed.family),
                "suffix": _unprotect_bom(parsed.suffix),
                "nickname": _unprotect_bom(parsed.nickname),
            }
        hn = HumanName(
            _protect_bom(value.strip()), constants=cls._nameparser_constants()
        )
        return {
            "title": _unprotect_bom(str(hn.title)),
            "first": _unprotect_bom(str(hn.first)),
            "middle": _unprotect_bom(str(hn.middle)),
            "last": _unprotect_bom(str(hn.last)),
            "suffix": _unprotect_bom(str(hn.suffix)),
            "nickname": _unprotect_bom(str(hn.nickname)),
        }


@functools.lru_cache(maxsize=1)
def _specially_cased_words() -> frozenset[str]:
    """Single words nameparser writes its own way: ``iii`` -> ``III``, ``bsc`` -> ``BSc``."""
    if _modern_nameparser():
        nameparser: Any = importlib.import_module("nameparser")
        words = nameparser.Lexicon.default().capitalization_exceptions_map
    else:
        words = NameNormalizer._nameparser_constants().capitalization_exceptions  # pylint: disable=protected-access
    return frozenset(str(word).lower() for word in words)


def _is_plain_word(text: str) -> bool:
    """True when casing *text* needs no parser: one all-lower or all-upper word.

    Most cells of a first-name or last-name column are exactly that, and the
    parser is the costliest cleaning step by far.  Left to it are the words it
    would not simply capitalize: ``Mc``/``Mac`` names, numerals and credentials
    (``iii``, ``phd``), and letters whose casing is not one to one or that lie
    beyond Latin.
    """
    lower = text.lower()
    return (
        text.isalpha()
        and text in (lower, text.upper())
        and max(text) < "\u0180"
        and lower.upper().lower() == lower
        and len(lower) == len(text) == len(text.upper())
        and not lower.startswith(("mc", "mac"))
        and lower not in _specially_cased_words()
    )


# Contact exports repeat the same names row after row; parsing one is the
# costliest cleaning step, so each distinct stripped name is cased once.
@functools.lru_cache(maxsize=4096)
def _cased_name(text: str) -> str:
    return NameNormalizer._case(text)  # pylint: disable=protected-access


class AddressNormalizer:
    @staticmethod
    def normalize(value: str) -> str:
        if not value or not isinstance(value, str):
            return value
        collapsed = " ".join(value.strip().split())
        if not collapsed:
            return value
        return _smart_titlecase(collapsed)


class StringNormalizer:
    @staticmethod
    def normalize(value: str) -> str:
        if not value or not isinstance(value, str):
            return value
        return value.strip()


class PostalCodeNormalizer:
    """Uppercase and format postal codes."""

    _CA_RE = re.compile(r"^([A-Z]\d[A-Z])(\d[A-Z]\d)$")

    @classmethod
    def normalize(cls, value: str) -> str:
        digits = _whole_number_text(value)
        if digits is not None:
            value = digits
        if not value or not isinstance(value, str):
            return value
        cleaned = value.strip().upper()
        m = cls._CA_RE.match(cleaned)
        if m:
            return f"{m.group(1)} {m.group(2)}"
        return cleaned


class DateNormalizer:
    """Normalize unambiguous date strings to ISO-8601 (``YYYY-MM-DD``).

    **Refuses to guess.**  ``03/04/2024`` is 3 April in most of the world and
    4 March in the United States, and there is nothing in the value to say
    which.  Silently picking one would corrupt a birthday in half the data
    it touches, so ambiguous values are returned unchanged and reported via
    :func:`value_warnings`.  What is normalized:

    * already-ISO values, with or without a time part (``2024-03-15``,
      ``2024-03-15T09:30:00Z``) — the time is dropped, except on the
      timestamp fields (``created_at``, ``updated_at``, ``last_contacted``),
      which keep it and its zone (``2024-03-15T09:30:00Z``);
    * slash- or dot-separated values where one component is unambiguous
      because it exceeds 12 (``25/03/2024``, ``2024/03/15``, ``15.03.2024``);
    * ``YYYY/MM/DD``, where a four-digit leading year fixes the order.

    Two-digit years are treated as ambiguous and left alone: mapping ``68`` to
    1968 or 2068 is a guess of exactly the kind this class exists to avoid.
    A day the month does not have (``2024-02-31``) is not a date and is left
    unchanged.

    .. versionadded:: 2.11.0
    """

    _ISO_RE = re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$")
    _YMD_RE = re.compile(r"^(\d{4})[/.](\d{1,2})[/.](\d{1,2})$")
    _DMY_RE = re.compile(r"^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})$")
    # The time part of an ISO value: 09:30, 09:30:00, 09:30:00.123, then an
    # optional zone (Z, +05:30, +0530, +05).
    _TIME_RE = re.compile(
        r"^[T ](\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?"
        r"\s*(?:([Zz])|([+-])(\d{2}):?(\d{2})?)?$"
    )
    _MONTH_DAYS = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)

    @classmethod
    def _iso(cls, year: int, month: int, day: int) -> str | None:
        if not 1 <= month <= 12 or day < 1:
            return None
        leap = year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)
        last = 29 if month == 2 and leap else cls._MONTH_DAYS[month - 1]
        if day > last:
            return None
        return f"{year:04d}-{month:02d}-{day:02d}"

    @classmethod
    def _iso_time(cls, tail: str) -> str | None:
        """The ISO time and zone of *tail* (``" 9:30+0530"``), or None."""
        m = cls._TIME_RE.match(tail)
        if not m:
            return None
        hour, minute = int(m.group(1)), int(m.group(2))
        second = m.group(3)
        if hour > 23 or minute > 59 or (second is not None and int(second) > 59):
            return None
        out = f"T{hour:02d}:{minute:02d}"
        if second is not None:
            out += f":{second}{m.group(4) or ''}"
        if m.group(5):
            out += "Z"
        elif m.group(6):
            zone_hour, zone_minute = int(m.group(7)), int(m.group(8) or 0)
            if zone_hour > 14 or zone_minute > 59:
                return None
            out += f"{m.group(6)}{zone_hour:02d}:{zone_minute:02d}"
        return out

    @classmethod
    def normalize(cls, value: str) -> str:
        return cls._normalize(value, keep_time=False)

    @classmethod
    def _normalize(cls, value: str, *, keep_time: bool) -> str:
        """Return *value* as ``YYYY-MM-DD``, or unchanged when it is not a date.

        With *keep_time* (the timestamp fields) an ISO value's time and zone
        are kept (``2024-03-15T09:30:00Z``); a time part that cannot be read
        leaves the value unchanged rather than losing it.
        """
        if not value or not isinstance(value, str):
            return value
        text = value.strip()
        if not text:
            return value

        m = cls._ISO_RE.match(text) or cls._YMD_RE.match(text)
        if m:
            iso = cls._iso(int(m.group(1)), int(m.group(2)), int(m.group(3)))
            if iso is None:
                return value
            tail = text[m.end(3) :]
            if keep_time and tail:
                time = cls._iso_time(tail)
                return iso + time if time is not None else value
            return iso

        m = cls._DMY_RE.match(text)
        if m:
            first, second, year = int(m.group(1)), int(m.group(2)), int(m.group(3))
            # Only one ordering can be valid when a component exceeds 12.
            if first > 12 and second <= 12:
                iso = cls._iso(year, second, first)  # DD/MM/YYYY
                return iso if iso is not None else value
            if second > 12 and first <= 12:
                iso = cls._iso(year, first, second)  # MM/DD/YYYY
                return iso if iso is not None else value
        return value

    @classmethod
    def is_ambiguous(cls, value: str) -> bool:
        """True if *value* looks like a date this class deliberately won't reorder."""
        if not isinstance(value, str):
            return False
        text = value.strip()
        if not text or cls.normalize(text) != text:
            return False
        m = cls._DMY_RE.match(text)
        if m and int(m.group(1)) <= 12 and int(m.group(2)) <= 12:
            return True
        return bool(re.match(r"^\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2}$", text))


class BooleanNormalizer:
    """Normalize boolean-like strings to Python bools.

    Plain answers (``yes``/``no``, ``true``/``false``, ``1``/``0``,
    ``on``/``off``, ``y``/``n``) mean the same on every field.  The
    subscription status words answer a different question on each field:
    ``unsubscribed`` is True for ``email_opt_out`` and False for
    ``subscribed``, and on ``verified`` it answers nothing and stays text.
    :meth:`normalize` reads them as ``subscribed`` does.

    """

    _TRUE = frozenset({"true", "yes", "1", "on", "y"})
    _FALSE = frozenset({"false", "no", "0", "off", "n"})
    _SUBSCRIBED_WORDS = frozenset({"subscribed", "opted_in", "opt_in"})
    _UNSUBSCRIBED_WORDS = frozenset({"unsubscribed", "opted_out", "opt_out"})

    @classmethod
    def normalize(cls, value: str) -> bool | str:
        return cls._for_field(value, "subscribed")

    @classmethod
    def _for_field(cls, value: str, field: str) -> bool | str:
        """Clean *value* as the yes/no answer of *field*."""
        if not isinstance(value, str):
            return value
        lower = value.strip().lower()
        if lower in cls._TRUE:
            return True
        if lower in cls._FALSE:
            return False
        if field == "subscribed" and lower in cls._SUBSCRIBED_WORDS:
            return True
        if field == "subscribed" and lower in cls._UNSUBSCRIBED_WORDS:
            return False
        if field == "email_opt_out" and lower in cls._UNSUBSCRIBED_WORDS:
            return True
        if field == "email_opt_out" and lower in cls._SUBSCRIBED_WORDS:
            return False
        return value.strip()


class ListNormalizer:
    """Normalize list-like values to Python lists.

    Handles JSON arrays (``'["a", "b"]'``), comma-separated strings
    (``'marketing, sales'``), semicolon-separated strings, the ``" ::: "``
    that Google Contacts puts between labels, and pre-existing Python lists.
    Single bare strings become a one-element list.

    .. versionadded:: 2.6.0
    .. versionchanged:: 3.1.0
       Splits ``"* myContacts ::: Friends"`` into two labels.
    """

    @staticmethod
    def normalize(value: Any) -> list[str] | Any:  # pylint: disable=too-many-return-statements
        if isinstance(value, list):
            return [str(v).strip() for v in value if str(v).strip()]
        if not isinstance(value, str):
            return value
        text = value.strip()
        if not text:
            return value
        # Try JSON array first
        if text.startswith("["):
            try:
                parsed = json.loads(text)
                if isinstance(parsed, list):
                    return [str(v).strip() for v in parsed if str(v).strip()]
            except (json.JSONDecodeError, ValueError):
                pass
        # Google Contacts' ":::", then semicolons, then commas
        for separator in (":::", ";", ","):
            if separator in text:
                items = [s.strip() for s in text.split(separator) if s.strip()]
                if items:
                    return items
        # Single value → single-element list
        return [text]


# Category sets — each canonical field belongs to exactly one normalizer group.
# Adding a new CanonicalField? Just add it to the right set below.
_PHONE_FIELDS: frozenset[str] = frozenset(TABLES["field_sets"]["phone"])
_NAME_FIELDS: frozenset[str] = frozenset(TABLES["field_sets"]["name"])
_ADDRESS_FIELDS: frozenset[str] = frozenset(TABLES["field_sets"]["address"])
_BOOLEAN_FIELDS: frozenset[str] = frozenset(TABLES["field_sets"]["boolean"])
_LIST_FIELDS: frozenset[str] = frozenset(TABLES["field_sets"]["list"])
_DATE_FIELDS: frozenset[str] = frozenset(TABLES["field_sets"]["date"])
# Date fields that record a moment, so their time and zone are kept.
_TIMESTAMP_FIELDS: frozenset[str] = frozenset(TABLES["field_sets"]["timestamp"])
_SOCIAL_FIELDS: frozenset[str] = frozenset(TABLES["field_sets"]["social"])

# Suffixes that mark a header as naming a *reference* to a record rather than
# holding the record's value.  Used to veto a derived (normalized/fuzzy) match
# onto a value-bearing field; an explicit alias in patterns.json still wins,
# since the truth table is allowed to say that e.g. ``twitter_id`` really is
# the handle for a given export format.
_REFERENCE_SUFFIX_RE = re.compile(
    "_(?:" + "|".join(TABLES["header_hints"]["reference_suffixes"]) + ")$"
)


def _is_reference_header(header: str) -> bool:
    """True if *header* names a foreign key (``primary_phone_id``, ``email_ref``)."""
    return bool(_REFERENCE_SUFFIX_RE.search(_normalize_header(header)))


# Build the lookup dict programmatically from the category sets.
_FIELD_NORMALIZERS: dict[str, Any] = {  # maps canonical field → normalizer class
    **{f: PhoneNormalizer for f in _PHONE_FIELDS},
    **{f: NameNormalizer for f in _NAME_FIELDS},
    **{f: AddressNormalizer for f in _ADDRESS_FIELDS},
    **{f: BooleanNormalizer for f in _BOOLEAN_FIELDS},
    **{f: ListNormalizer for f in _LIST_FIELDS},
    **{f: DateNormalizer for f in _DATE_FIELDS},
    **{f: StringNormalizer for f in _SOCIAL_FIELDS},
    "email": EmailNormalizer,
    "postal_code": PostalCodeNormalizer,
    "country": CountryNormalizer,
    "state": StateNormalizer,
    # Remaining fields default to StringNormalizer via normalize_value()
}


# Deliberately permissive: this drives a *warning*, not a rejection, so it
# should flag obvious junk ("n/a", "see notes", a bare name) without
# second-guessing unusual-but-valid addresses.  No network lookup is performed.
_EMAIL_SHAPE_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _is_unreadable_phone(value: Any) -> bool:
    """True for a phone value that is not text and could not become text.

    Whole numbers are turned into digit text by :class:`PhoneNormalizer`, so
    what is left here (a float with a fraction, a bool, a dict, a list
    holding anything but text) cannot be a phone number.  An empty cell
    (``None``, NaN) is not a value at all and is not reported.
    """
    if _is_missing(value):
        return False
    if isinstance(value, list):
        return not all(isinstance(item, str) for item in value)
    return True


def _phone_warning(key: str, value: Any) -> MappingWarning:
    return MappingWarning(
        f"{key!r}: phone value {value!r} could not be normalized to "
        "E.164 (set a matching default_region?)",
        WarningCategory.PHONE_NORMALIZATION,
    )


def value_warnings(key: str, canonical_field: str, value: Any) -> list[MappingWarning]:
    """Return warnings about a *normalized* value that silently degraded.

    Shared by :meth:`ContactMapper.map_payload` and
    :meth:`ContactMapper.map_dataframe` so the two cannot drift on what counts
    as a suspicious value.

    .. versionadded:: 2.11.0
       Extracted from ``map_payload``; adds the email shape check, which
       previously had no equivalent to the phone E.164 check even though
       ``email`` is the primary key :meth:`MappingResult.get_identity_keys`
       builds on.
    """
    if not isinstance(value, str):
        if canonical_field in _PHONE_FIELDS and _is_unreadable_phone(value):
            return [_phone_warning(key, value)]
        return []
    text = value.strip()
    if not text:
        return []
    if canonical_field in _PHONE_FIELDS and not text.startswith("+"):
        return [_phone_warning(key, value)]
    if canonical_field == "email" and not _EMAIL_SHAPE_RE.match(text):
        return [
            MappingWarning(
                f"{key!r}: value {value!r} does not look like an email address",
                WarningCategory.EMAIL_VALIDATION,
            )
        ]
    if canonical_field in _DATE_FIELDS and DateNormalizer.is_ambiguous(text):
        return [
            MappingWarning(
                f"{key!r}: date {value!r} is ambiguous (day/month order or a "
                "two-digit year) and was left unchanged",
                WarningCategory.DATE_AMBIGUOUS,
            )
        ]
    return []


def normalize_value(
    canonical_field: str, value: Any, *, default_region: str | None = None
) -> Any:
    """Apply the correct normalizer for *canonical_field*.

    *default_region* (ISO 3166-1 alpha-2) is forwarded to phone
    normalization so national-format numbers without a ``+`` prefix
    (e.g. ``"(202) 555-0143"``) still format to E.164.  It is ignored by
    normalizers that don't take a region.

    .. versionchanged:: 2.7.0
       Honours *default_region* for phone fields.
    """
    cls = _FIELD_NORMALIZERS.get(canonical_field, StringNormalizer)
    if cls is PhoneNormalizer:
        return cls.normalize(value, default_region=default_region)
    if cls is BooleanNormalizer:
        return cls._for_field(value, canonical_field)  # pylint: disable=protected-access
    if canonical_field in _TIMESTAMP_FIELDS:
        return DateNormalizer._normalize(value, keep_time=True)  # pylint: disable=protected-access
    return cls.normalize(value)


# ═══════════════════════════════════════════════════════════════════════
#  MATCHING STRATEGIES
# ═══════════════════════════════════════════════════════════════════════

# Shared header-normalization regex trio.  Every strategy below needs the
# same three transforms — split CamelCase/PascalCase, collapse non-word
# runs, and collapse underscore runs — before it can compare a raw header
# against the alias index.  Kept as one compiled set so the three strategy
# classes can't drift on the underlying pattern.
_HEADER_CAMEL_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
_HEADER_NONWORD_RE = re.compile(r"[^\w]+")
_HEADER_UNDERSCORE_RUN_RE = re.compile(r"_+")


def _normalize_header(header: str, *, camel_split: bool = True) -> str:
    """Lowercase-and-underscore a header via the shared regex trio.

    With *camel_split* (the default), CamelCase/PascalCase boundaries are
    split into underscores before non-word collapsing — used wherever a
    header may arrive in camelCase (e.g. ``leadStatus``).  Pass ``False`` to
    skip that step when the caller only wants separator/non-word collapsing
    (e.g. an already-delimited fragment).
    """
    text = header.strip()
    if camel_split:
        text = _HEADER_CAMEL_RE.sub("_", text)
    normalized = _HEADER_NONWORD_RE.sub("_", text.lower())
    return _HEADER_UNDERSCORE_RUN_RE.sub("_", normalized).strip("_")
