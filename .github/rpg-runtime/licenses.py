#!/usr/bin/env python3
"""Collect GPLv3 and third-party notices for the TabStationToo WebAssembly candidate."""

from __future__ import annotations

import sys
from pathlib import Path


REQUIRED_SOURCES = ("COPYING.GPLv3", "bin/docs/ThirdPartyLicenses.html")


def collect_licenses(root: Path, output: Path, emscripten_license: Path | None = None) -> None:
    sections: list[str] = []
    for relative in REQUIRED_SOURCES:
        source = root / relative
        if not source.is_file():
            raise SystemExit(f"LICENSE_SOURCE_MISSING: {relative}")
        text = source.read_text(encoding="utf-8", errors="replace").strip()
        if not text:
            raise SystemExit(f"LICENSE_SOURCE_EMPTY: {relative}")
        sections.append(f"{relative}\n{'=' * len(relative)}\n{text}")
    if emscripten_license is not None:
        if not emscripten_license.is_file():
            raise SystemExit(f"LICENSE_SOURCE_MISSING: {emscripten_license}")
        text = emscripten_license.read_text(encoding="utf-8", errors="replace").strip()
        if not text:
            raise SystemExit(f"LICENSE_SOURCE_EMPTY: {emscripten_license}")
        sections.append(f"emscripten/LICENSE\n==================\n{text}")
    output.write_text("\n\n".join(sections) + "\n", encoding="utf-8")


def main() -> None:
    root = Path(sys.argv[1])
    output = Path(sys.argv[2])
    emscripten_license = Path(sys.argv[3]) if len(sys.argv) > 3 else None
    collect_licenses(root, output, emscripten_license)


if __name__ == "__main__":
    main()
