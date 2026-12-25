"""Fixes from the December 2026 audit (HA-01 to HA-31).

Each test names its finding id. The JS twin lives in
``packages/js/test/audit_holistic.test.ts``; both read the shared cases in
``tests/fixtures/audit_holistic_cases.json``.
"""

from __future__ import annotations

import json
import logging
import os
import re
import signal
import stat
import subprocess
import sys
import textwrap
import time
from pathlib import Path
from typing import Any

import pytest

from rolodexter import ContactMapper, MappingSchema, _normalizers, is_number_match
from rolodexter import __main__ as cli
from rolodexter._normalizers import ListNormalizer, NameNormalizer
from rolodexter._phone import PhoneNumberMatcher

ROOT = Path(__file__).resolve().parents[1]
CASES: dict[str, Any] = json.loads(
    (ROOT / "tests" / "fixtures" / "audit_holistic_cases.json").read_text("utf-8")
)
posix_only = pytest.mark.skipif(
    sys.platform == "win32", reason="POSIX permissions and signals"
)


def run(capsys: pytest.CaptureFixture[str], *argv: str | Path) -> tuple[int, str, str]:
    code = cli.main([str(arg) for arg in argv])
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def write(path: Path, text: str) -> Path:
    path.write_text(text, encoding="utf-8", newline="")
    return path


# ── Shared cases: HA-02, 03, 06, 07, 08, 09, 11, 24, 25, 27, 28 ────────


@pytest.mark.parametrize(("header", "canonical"), CASES["headers"].items())
def test_header_resolves_to_the_shared_verdict(header: str, canonical: str) -> None:
    assert ContactMapper().identify(header).canonical == canonical


@pytest.mark.parametrize("case", CASES["rows"], ids=lambda case: case["name"])
def test_row_maps_to_the_shared_result(
    case: dict[str, Any], caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.WARNING, logger="rolodexter")
    mapper = ContactMapper(**case.get("opts", {}))
    if "plan" in case:
        MappingSchema.from_dict(case["plan"], mapper)

    result = mapper.map_payload(case["row"], **case.get("call", {}))

    assert result.normalized == case["normalized"]
    assert result.get_identity_keys() == case["identity_keys"]
    assert [record.getMessage() for record in caplog.records] == case["log"]


# ── Library ────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "header",
    ["Marketing Opt Out", "Email Unsubscribed", "Is Unsubscribed", "Marketing Optout"],
)
def test_an_opt_out_is_never_recorded_as_consent(header: str) -> None:
    normalized = ContactMapper().map_payload({header: "yes"}).normalized
    assert normalized == {"email_opt_out": True}


def test_an_opt_in_is_never_recorded_as_a_refusal() -> None:
    normalized = ContactMapper().map_payload({"Email Opt In": "yes"}).normalized
    assert normalized == {"subscribed": True}


def test_ha02_map_payload_leaves_the_callers_list_alone() -> None:
    emails = ["a@example.com"]
    ContactMapper().map_payload({"Email": emails, "E-mail": "b@example.com"})
    assert emails == ["a@example.com"]


def test_ha06_a_lower_case_region_works_everywhere() -> None:
    found = list(PhoneNumberMatcher("ring 020 7946 0958 now", default_region="gb"))
    assert [match.number.e164 for match in found] == ["+442079460958"]


@pytest.mark.parametrize(
    ("a", "b", "expected"),
    [
        ("+1 202 555 0143", "2025550143", 3),
        ("2025550143", "202-555-0143", 3),
        ("+1 202 555 0143", "555-0143", 2),
        ("+1 202 555 0143", "020 7946 0958", 1),
        ("0044 20 7946 0958", "+44 20 7946 0958", 4),
        ("junk", "2025550143", 0),
    ],
)
def test_ha29_numbers_without_a_region_compare_alike_in_both_packages(
    a: str, b: str, expected: int
) -> None:
    assert is_number_match(a, b) == expected


@pytest.mark.parametrize(
    "word",
    ["ada", "ADA", "bob", "JOSÉ", "müller", "iii", "phd", "mcdonald", "MACK", "ii"],
)
def test_ha16_plain_words_skip_the_parser_without_changing_a_name(
    word: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    shortcut = NameNormalizer.normalize(word)
    monkeypatch.setattr(_normalizers, "_is_plain_word", lambda _text: False)
    _normalizers._cased_name.cache_clear()
    try:
        assert NameNormalizer.normalize(word) == shortcut
    finally:
        _normalizers._cased_name.cache_clear()


def test_ha27_google_label_cells_split() -> None:
    assert ListNormalizer.normalize("* myContacts ::: Friends") == [
        "* myContacts",
        "Friends",
    ]


def test_ha31_dataframe_lists_are_not_shared_and_warnings_are_counted(
    caplog: pytest.LogCaptureFixture,
) -> None:
    pd = pytest.importorskip("pandas")
    caplog.set_level(logging.WARNING, logger="rolodexter")
    frame = pd.DataFrame(
        {"Tags": ["a, b", "a, b"], "Email": ["n/a", "none"], "Phone": ["1", "2"]}
    )

    mapped = ContactMapper().map_dataframe(frame)

    mapped["tags"][0].append("c")
    assert mapped["tags"][1] == ["a", "b"]
    lines = [record.getMessage() for record in caplog.records]
    assert len(lines) == len(set(lines)) == 2
    assert all(line.endswith("(2 values)") for line in lines)


# ── Command line ───────────────────────────────────────────────────────


def test_dedupe_reads_a_customer_id_as_one_person_unless_told_otherwise(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = write(tmp_path / "in.csv", "Customer ID,Email\nC9,ada@x.co\nC9,bob@x.co\n")
    _, out, _ = run(capsys, "map", source, "--dedupe")
    assert [row["email"] for row in json.loads(out)] == ["ada@x.co"]

    _, out, _ = run(
        capsys, "map", source, "--dedupe", "--override", "Customer ID=metadata"
    )
    assert [row["email"] for row in json.loads(out)] == ["ada@x.co", "bob@x.co"]


def test_ha04_a_plan_never_replaces_another_file_of_the_run(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = write(tmp_path / "in.csv", "Email\na@example.com\n")
    out = tmp_path / "out.csv"
    side = tmp_path / "side.jsonl"

    code, _, err = run(capsys, "map", source, "-o", out, "--schema-out", source)
    assert (code, "schema output must differ from the input path" in err) == (1, True)
    assert source.read_text("utf-8") == "Email\na@example.com\n"

    code, _, err = run(capsys, "map", source, "-o", out, "--schema-out", out)
    assert (code, "differ from the mapped output path" in err) == (1, True)
    assert not out.exists()

    code, _, err = run(
        capsys, "map", source, "--dedupe", "--duplicates-output", side,
        "--schema-out", side,
    )  # fmt: skip
    assert (code, "differ from the duplicates output path" in err) == (1, True)


def test_ha05_map_reports_uncleaned_values_and_missing_languages(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ROLODEXTER_CACHE_DIR", str(tmp_path / "cache"))
    source = write(
        tmp_path / "in.csv",
        "Email,Phone,Birthday\nnope,020 7946 0958,03/04/2024\nnope,n/a,\n",
    )

    code, _, err = run(capsys, "map", source, "--languages", "es,xx")

    assert code == 0
    assert "warning: 2 phone value(s) could not be normalized" in err
    assert "check --region" in err
    assert "warning: 2 email value(s) do not look like" in err
    assert "warning: 1 date value(s) are ambiguous" in err
    assert "rolodexter-i18n --languages es" in err
    assert "unsupported language code(s) 'xx'" in err


def test_ha06_an_unknown_region_is_a_usage_error(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = write(tmp_path / "in.csv", "Phone\n020 7946 0958\n")
    with pytest.raises(SystemExit) as stop:
        cli.main(["map", str(source), "--region", "UK"])
    assert stop.value.code == 2
    assert "unknown region 'UK' (did you mean GB?)" in capsys.readouterr().err

    code, out, _ = run(capsys, "map", source, "--region", "gb")
    assert (code, json.loads(out)) == (0, [{"phone": "+442079460958"}])


def test_ha07_a_second_address_column_is_not_address_line_2(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = write(
        tmp_path / "in.csv",
        "Address,Address,Email,Email__2,Email\n1 Main St,9 Lake Rd,a@x.co,b@x.co,c@x.co\n",
    )
    _, out, _ = run(capsys, "map", source)
    assert json.loads(out) == [
        {
            "address_line1": ["1 Main St", "9 Lake Rd"],
            "email": ["a@x.co", "b@x.co", "c@x.co"],
        }
    ]


def test_ha12_a_very_long_cell_maps(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = write(tmp_path / "in.csv", f"Email,Notes\na@x.co,{'x' * 200_000}\n")
    code, out, _ = run(capsys, "map", source)
    assert (code, len(json.loads(out)[0]["notes"])) == (0, 200_000)


@posix_only
def test_ha13_output_has_the_permissions_a_plain_write_gives(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = write(tmp_path / "in.csv", "Email\na@x.co\n")
    plain = write(tmp_path / "plain.txt", "")
    fresh, kept = tmp_path / "fresh.csv", write(tmp_path / "kept.csv", "")
    kept.chmod(0o640)

    run(capsys, "map", source, "-o", fresh)
    run(capsys, "map", source, "-o", kept)

    assert stat.S_IMODE(fresh.stat().st_mode) == stat.S_IMODE(plain.stat().st_mode)
    assert stat.S_IMODE(kept.stat().st_mode) == 0o640


def test_ha14_a_stuck_translation_does_not_keep_python_alive() -> None:
    script = textwrap.dedent(
        """
        import time
        from rolodexter.i18n import _call_with_timeout
        try:
            _call_with_timeout(lambda: time.sleep(60), 0.1)
        except TimeoutError as exc:
            print(exc)
        """
    )
    started = time.monotonic()
    done = subprocess.run(
        [sys.executable, "-c", script],
        env={**os.environ, "PYTHONPATH": str(ROOT / "src")},
        capture_output=True,
        text=True,
        timeout=50,
        check=True,
    )
    assert done.stdout.strip() == "no answer within 0.1 seconds"
    assert time.monotonic() - started < 40


@pytest.mark.parametrize("fmt", ["csv", "json"])
def test_ha17_output_is_the_same_from_memory_and_from_disk(
    fmt: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rows = [
        {"Email": f"u{i}@x.co", "Notes": 'a "b"\nc, é', **({"Zed": i} if i % 7 else {})}
        for i in range(50)
    ]
    source = write(tmp_path / "in.json", json.dumps(rows))
    args = ["map", str(source), "--format", fmt, "--keep-unmapped"]

    in_memory = run(capsys, *args)
    monkeypatch.setattr(cli, "SPOOL_MEMORY_BYTES", 200)
    on_disk = run(capsys, *args)

    assert in_memory == on_disk
    assert in_memory[0] == 0
    if fmt == "json":
        assert [row["email"] for row in json.loads(in_memory[1])] == [
            row["Email"] for row in rows
        ]


def test_ha17_more_than_100_000_rows_need_no_flag() -> None:
    args = cli._build_parser().parse_args(["map", "x.csv"])
    assert cli._optional_limit(args.max_materialized_rows) is None


def test_ha18_a_tsv_output_is_tab_separated(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = write(tmp_path / "in.csv", 'Email,City\na@x.co,"Paris, TX"\n')
    out = tmp_path / "out.tsv"
    run(capsys, "map", source, "-o", out)
    assert out.read_bytes() == b"email\tcity\r\na@x.co\tParis, TX\r\n"
    _, again, _ = run(capsys, "map", out)
    assert json.loads(again) == [{"email": "a@x.co", "city": "Paris, TX"}]


def test_ha19_profile_counts_malformed_rows(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = write(
        tmp_path / "in.jsonl", '{"Email":"a@x.co"}\nnope\n[1]\n{"Email":"b@x.co"}\n'
    )
    code, out, err = run(capsys, "profile", source, "--json")
    assert code == cli.EXIT_PARTIAL
    assert json.loads(out)["rows_seen"] == 2
    assert "2 malformed row(s)" in err
    assert "the first is row 2: invalid JSON" in err


@pytest.mark.parametrize("start", [b"PK\x03\x04", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"])
@pytest.mark.parametrize("command", ["map", "profile"])
def test_ha20_an_excel_file_is_named_as_one(
    start: bytes, command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = tmp_path / "contacts.csv"
    source.write_bytes(start + bytes(range(256)))
    code, _, err = run(capsys, command, source)
    assert code == 1
    assert "is an Excel workbook" in err
    assert "--encoding" not in err

    text = write(tmp_path / "text.xls", "Email\na@x.co\n")
    assert run(capsys, command, text)[0] == 0


def test_ha22_dropped_columns_mention_missing_typo_matching(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    source = write(tmp_path / "in.csv", "Email,Qqqq\na@x.co,1\n")
    pytest.importorskip("rapidfuzz")
    assert "rolodexter[fuzzy]" not in run(capsys, "map", source)[2]
    monkeypatch.setattr("importlib.util.find_spec", lambda _name: None)
    assert "rolodexter[fuzzy]" in run(capsys, "map", source)[2]


def test_ha26_two_spellings_of_one_file_are_the_same_path(tmp_path: Path) -> None:
    source = write(tmp_path / "in.csv", "Email\n")
    link = tmp_path / "link.csv"
    os.link(source, link)
    assert cli._same_path(str(source), str(link))
    assert not cli._same_path(str(source), str(write(tmp_path / "b.csv", "Email\n")))


@posix_only
@pytest.mark.parametrize(
    ("sent", "code", "word"),
    [(signal.SIGINT, 130, "interrupted"), (signal.SIGTERM, 143, "terminated")],
)
def test_ha30_a_stopped_run_leaves_no_temp_file(
    sent: signal.Signals, code: int, word: str, tmp_path: Path
) -> None:
    source = tmp_path / "in.csv"
    with source.open("w", encoding="utf-8") as fh:
        fh.write("Email,Name\n")
        fh.writelines(f"u{i}@x.co,Name{i} Surname{i}\n" for i in range(300_000))
    out = tmp_path / "out.jsonl"
    with subprocess.Popen(
        [sys.executable, "-m", "rolodexter", "map", str(source), "-o", str(out)],
        env={**os.environ, "PYTHONPATH": str(ROOT / "src")},
        stderr=subprocess.PIPE,
        text=True,
        # A test run started in the background inherits "ignore Ctrl+C".
        preexec_fn=lambda: signal.signal(sent, signal.SIG_DFL),
    ) as process:
        deadline = time.monotonic() + 30
        while not list(tmp_path.glob(".*.tmp")) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert list(tmp_path.glob(".*.tmp")), "the run never opened its output"
        process.send_signal(sent)
        _, err = process.communicate(timeout=30)
    assert err == f"error: {word}\n"
    # Python ends itself with SIGINT, whatever main() returns, when Ctrl+C landed
    # in code run from a string (a dataclass being built by a late import).  A
    # shell reports 130 for both.
    assert process.returncode in ({code, -sent} if sent == signal.SIGINT else {code})
    assert [path.name for path in tmp_path.iterdir()] == ["in.csv"]


@pytest.mark.skipif(sys.platform != "win32", reason="Ctrl+Break is Windows only")
def test_ha30_ctrl_break_leaves_no_temp_file(tmp_path: Path) -> None:
    source = tmp_path / "in.csv"
    with source.open("w", encoding="utf-8") as fh:
        fh.write("Email,Name\n")
        fh.writelines(f"u{i}@x.co,Name{i} Surname{i}\n" for i in range(300_000))
    with subprocess.Popen(
        [
            sys.executable,
            "-m",
            "rolodexter",
            "map",
            str(source),
            "-o",
            str(tmp_path / "out.jsonl"),
        ],
        env={**os.environ, "PYTHONPATH": str(ROOT / "src")},
        stderr=subprocess.PIPE,
        text=True,
        creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
    ) as process:
        deadline = time.monotonic() + 30
        while not list(tmp_path.glob(".*.tmp")) and time.monotonic() < deadline:
            time.sleep(0.02)
        process.send_signal(getattr(signal, "CTRL_BREAK_EVENT", signal.SIGTERM))
        _, err = process.communicate(timeout=30)
    assert (process.returncode, err) == (143, "error: terminated\n")
    assert [path.name for path in tmp_path.iterdir()] == ["in.csv"]


@pytest.mark.parametrize(
    ("cause", "code", "said"),
    [
        (KeyboardInterrupt(), 130, "error: interrupted\n"),
        (cli._Terminated(), 143, "error: terminated\n"),
        (KeyError("x"), 1, "error: internal error: RuntimeError: in a class body\n"),
    ],
)
def test_ha30_an_interrupt_wrapped_by_an_import_is_still_an_interrupt(
    cause: BaseException,
    code: int,
    said: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def stop(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("in a class body") from cause

    monkeypatch.setattr(cli, "ContactMapper", stop)
    source = write(tmp_path / "in.csv", "Email\na@x.co\n")
    assert run(capsys, "map", source) == (code, "", said)


# ── Release workflow ───────────────────────────────────────────────────


def test_ha01_a_job_that_packs_the_npm_package_has_bun() -> None:
    for workflow in (ROOT / ".github" / "workflows").glob("*.yml"):
        jobs = re.split(r"(?m)^  (?=[\w-]+:\s*$)", workflow.read_text("utf-8"))
        for job in jobs:
            # `npm pack` and `npm publish` run the prepack script, which is Bun.
            if re.search(r"(?m)^\s*(?:- )?(?:run: )?npm (?:pack|publish)\b", job):
                name = f"{workflow.name}: {job.splitlines()[0]}"
                assert "oven-sh/setup-bun@" in job, name


def test_ha01_pypi_waits_for_npm() -> None:
    text = (ROOT / ".github" / "workflows" / "publish.yml").read_text("utf-8")
    pypi = re.split(r"(?m)^  (?=[\w-]+:\s*$)", text)
    job = next(part for part in pypi if part.startswith("pypi:"))
    needs = re.search(r"needs: \[(.*)\]", job)
    assert needs is not None
    assert "npm" in needs.group(1)
