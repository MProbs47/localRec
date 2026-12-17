#!/usr/bin/env python3
"""Runs a recipe once with the source and test folders of every part
(scripts/layout.py), for checks that look across parts; without a part,
with none. A declared part the checks cannot read (scripts/readable.py)
fails the run.

usage: with-code-dirs.py <recipe>   runs `just <recipe> <folder>...`
"""

import subprocess
import sys

import layout
import readable

USAGE = "usage: with-code-dirs.py <recipe>\n"


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        sys.stderr.write(USAGE)
        return 2
    readable.check(layout.parts())
    folders = [folder.as_posix() for folder in layout.code_dirs()]
    return subprocess.call(["just", argv[0], *folders])  # noqa: S603, S607


if __name__ == "__main__":
    sys.exit(layout.report_layout_errors(main, sys.argv[1:]))
