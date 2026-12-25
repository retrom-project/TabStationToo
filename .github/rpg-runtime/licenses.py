#!/usr/bin/env python3
"""Collect GPLv3 and third-party notices for the TabStationToo WebAssembly candidate."""

from __future__ import annotations

import sys
from pathlib import Path


def main() -> None:
    root = Path(sys.argv[1])
    output = Path(sys.argv[2])
    emscripten_license = Path(sys.argv[3]) if len(sys.argv) > 3 else None

    sections: list[str] = []
    for relative in ("COPYING.GPLv3", "bin/docs/ThirdPartyLicenses.html"):
        source = root / relative
        if source.is_file():
            sections.append(f"{relative}\n{'=' * len(relative)}\n{source.read_text(encoding='utf-8', errors='replace')}")
    if emscripten_license and emscripten_license.is_file():
        sections.append(
            f"emscripten/LICENSE\n==================\n{emscripten_license.read_text(encoding='utf-8', errors='replace')}"
        )
    if not sections:
        raise SystemExit("LICENSE_SOURCES_MISSING")
    output.write_text("\n\n".join(sections) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
