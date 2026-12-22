"""Measure ContactMapper.map_stream() on a generated CSV: rows per second and peak memory.

The speed figures on the landing page come from this file. Made-up contacts, one process, one core.

    python scripts/bench_stream.py            # 100,000 rows
    python scripts/bench_stream.py 20000      # fewer
"""

from __future__ import annotations

import csv
import io
import random
import sys
import time
import tracemalloc
from collections.abc import Iterator
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from rolodexter import ContactMapper

HEADERS = [
    "FNAME",
    "surname",
    "Column 3",
    "mobilephone",
    "Job Titel",
    "Organization 1 - Name",
    "Billing State",
    "Shoe size",
]
FIRST = ["jane", "MARCUS", "priya", "tomas", "Ana", "olu", "kei", "sofia"]
LAST = ["van der berg", "o'neil", "NAIR", "reyes", "okafor", "mori", "lind"]
STATES = ["california", "New York", "tx", "ohio", "Nevada", "WA"]


def lines(rows: int) -> Iterator[str]:
    """Yield CSV text one line at a time, so the input itself is never held in memory."""
    rng = random.Random(7)
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(HEADERS)
    yield buffer.getvalue()
    for i in range(rows):
        buffer.seek(0)
        buffer.truncate()
        first, last = rng.choice(FIRST), rng.choice(LAST)
        area, tail = rng.randint(201, 989), rng.randint(0, 9999)
        writer.writerow(
            [
                first,
                last,
                f"{first}{i}@Example.com",
                f"({area}) 555-{tail:04d}",
                "Head of Sales",
                f"Company {i % 5000}",
                rng.choice(STATES),
                rng.randint(35, 47),
            ]
        )
        yield buffer.getvalue()


def run(rows: int) -> tuple[int, float]:
    source = csv.DictReader(lines(rows))
    mapper = ContactMapper()
    start = time.perf_counter()
    done = sum(1 for _ in mapper.map_stream(source))
    return done, time.perf_counter() - start


def peak(rows: int) -> float:
    tracemalloc.start()
    run(rows)
    top = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    return top / 1024 / 1024


if __name__ == "__main__":
    total = int(sys.argv[1]) if len(sys.argv) > 1 else 100_000
    run(1_000)  # load the phone metadata before the clock starts
    count, seconds = run(total)
    print(f"{count:,} rows x {len(HEADERS)} columns in {seconds:.1f} s")
    print(f"{count / seconds:,.0f} rows per second")
    small, large = peak(total // 20), peak(total // 5)
    print(f"peak memory: {small:.1f} MB at {total // 20:,} rows")
    print(f"peak memory: {large:.1f} MB at {total // 5:,} rows")
