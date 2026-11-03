#!/usr/bin/env python3
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path


DEFAULT_PATTERNS = [
    r"(?i)\bflag\{[^{}\s]{1,512}\}",
    r"(?i)\bctf\{[^{}\s]{1,512}\}",
    r"\b[a-zA-Z0-9_+-]{2,32}\{[^{}\s]{1,512}\}",
]


def iter_text(args: argparse.Namespace) -> str:
    # 只有未给定文件参数时才读 stdin；给了文件就忽略 stdin，
    # 避免非交互调用方（agent/subprocess/nohup）继承管道时阻塞到 EOF。
    if args.file:
        return "\n".join(Path(item).read_text(encoding="utf-8", errors="replace") for item in args.file)
    if sys.stdin.isatty():
        return ""
    return sys.stdin.read()


def find_flags(text: str, patterns: list[str]) -> list[str]:
    found: list[str] = []
    seen: set[str] = set()
    for pattern in patterns:
        for match in re.finditer(pattern, text):
            value = match.group(0).strip()
            value = value.rstrip(".,;:'\")]>")
            if value and value not in seen:
                seen.add(value)
                found.append(value)
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract candidate CTF flags from stdin or files.")
    parser.add_argument("file", nargs="*", help="Optional files to scan; stdin is read only when no files are given")
    parser.add_argument("--pattern", action="append", default=[], help="Extra regex pattern")
    parser.add_argument("--first", action="store_true", help="Print only the first candidate")
    parser.add_argument("--flag-line", action="store_true", help="Print the first externally verified value as a console protocol line; requires --verified")
    parser.add_argument("--verified", action="store_true", help="Assert that the caller already verified this value against original task evidence")
    args = parser.parse_args()
    if args.flag_line and not args.verified:
        parser.error("--flag-line requires --verified; extracted matches are candidates until checked against original evidence")

    text = iter_text(args)
    patterns = args.pattern or DEFAULT_PATTERNS
    flags = find_flags(text, patterns)
    if not flags:
        return 1

    if args.flag_line:
        print(f"FLAG: {flags[0]}")
        return 0

    output = flags[:1] if args.first else flags
    for item in output:
        print(item)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
