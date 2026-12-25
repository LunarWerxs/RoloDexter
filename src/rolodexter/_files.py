"""Whole-file replacement shared by the command line and the language cache.

Internal: not part of the public API.
"""

from __future__ import annotations

import contextlib
import os
import secrets
import stat
from collections.abc import Iterator
from pathlib import Path
from typing import IO


def _existing_mode(target: Path) -> int | None:
    """The permission bits of the file about to be replaced, if there is one."""
    try:
        return stat.S_IMODE(target.stat().st_mode)
    except OSError:
        return None


@contextlib.contextmanager
def atomic_output(path: str | os.PathLike[str]) -> Iterator[IO[str]]:
    """Write to a same-directory temp file, then replace *path* on success.

    On any failure, an interrupt included, the temp file is removed and *path*
    keeps its old content.  The result has the permissions a plain ``open()``
    would give: those of the file it replaces, else the process default.
    ``tempfile`` always creates a file only its owner can read, and the replace
    carried that over to the finished output.
    """
    target = Path(path)
    mode = _existing_mode(target)
    temp = target.parent / f".{target.name}.{os.getpid()}.{secrets.token_hex(8)}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    descriptor = os.open(temp, flags, 0o666 if mode is None else mode | stat.S_IWUSR)
    replaced = False
    try:
        with open(descriptor, "w", newline="", encoding="utf-8") as fh:
            yield fh
        if mode is not None:
            # Creation applies the umask; the old file's bits are the answer.
            with contextlib.suppress(OSError):
                temp.chmod(mode)
        os.replace(temp, target)
        replaced = True
    finally:
        if not replaced:
            with contextlib.suppress(OSError):
                temp.unlink()
