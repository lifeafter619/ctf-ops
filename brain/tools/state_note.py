#!/usr/bin/env python3
from __future__ import annotations

import argparse
import os
import re
from datetime import datetime
from pathlib import Path


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8") if path.exists() else ""


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def insert_section(text: str, heading: str, lines: list[str]) -> str:
    if not lines:
        return text
    marker = f"## {heading}"
    chunk = "\n".join(lines) + "\n"
    match = re.search(r"(?m)^" + re.escape(marker) + r"[ \t]*$", text)
    pos = match.start() if match else -1
    if pos == -1:
        return text.rstrip() + f"\n\n{marker}\n{chunk}"
    start = text.find("\n", pos)
    if start == -1:
        return text.rstrip() + "\n" + chunk
    next_pos = text.find("\n## ", start + 1)
    if next_pos == -1:
        return text.rstrip() + "\n" + chunk
    return text[:next_pos].rstrip() + "\n" + chunk + text[next_pos:]


def table_cell(value: str) -> str:
    return value.replace("|", r"\|").replace("\n", " ").strip()


def main() -> int:
    parser = argparse.ArgumentParser(description="Append lightweight CTF task notes into state.md/evidence.md.")
    parser.add_argument("--state-dir", default=os.environ.get("CTF_STATE_DIR", ""), help="题目录（tasks/<题名>/）")
    parser.add_argument("--fact", action="append", default=[], help="Verified/current fact to append to state.md")
    parser.add_argument("--evidence", action="append", default=[], help="Verified evidence to append to evidence.md")
    parser.add_argument("--ruled-out", action="append", default=[], help="Ruled-out path to append to evidence.md")
    parser.add_argument("--confidence-change", action="append", default=[], help="Confidence change note")
    parser.add_argument("--next", action="append", default=[], help="Next step to append to state.md")
    parser.add_argument("--artifact", action="append", default=[], help="Artifact path to index in evidence.md")
    parser.add_argument("--conclusion", default="", help="Conclusion for --artifact or --command")
    parser.add_argument("--command", default="", help="Command/artifact ledger entry")
    parser.add_argument("--purpose", default="", help="Purpose for --command")
    parser.add_argument("--decisive", default="", help="Decisive output for --command")
    parser.add_argument("--confidence", default="", help="Optional confidence label for --fact/--evidence")
    args = parser.parse_args()

    if not args.state_dir:
        parser.error("--state-dir or CTF_STATE_DIR is required")

    state_dir = Path(args.state_dir)
    # 工件隔离：--state-dir 必须是已存在的目录，不接受符号链接/联接；
    # 落在仓库内时只允许 <repo>/tasks/ 下的题目录，禁止污染仓库根、data/、brain/ 等。
    if not state_dir.is_dir():
        parser.error(f"--state-dir must name an existing directory: {state_dir}")
    if state_dir.is_symlink():
        parser.error(f"--state-dir must not be a symlink or junction: {state_dir}")
    resolved = Path(os.path.realpath(state_dir))
    if resolved != state_dir.resolve():
        parser.error(f"--state-dir must not traverse a symlink or junction: {state_dir}")
    repo_root = Path(__file__).resolve().parents[2]
    if resolved.is_relative_to(repo_root) and not resolved.is_relative_to(repo_root / "tasks"):
        parser.error(f"--state-dir inside the repo must live under {repo_root / 'tasks'}: {state_dir}")
    state_path = state_dir / "state.md"
    evidence_path = state_dir / "evidence.md"
    ts = datetime.now().isoformat(timespec="seconds")
    confidence = f" [{args.confidence}]" if args.confidence else ""

    state = read(state_path)
    evidence = read(evidence_path)

    state = insert_section(state, "已验证事实", [f"- {ts}{confidence} {item}" for item in args.fact])
    state = insert_section(state, "下一步（最多 3 条）", [f"- {ts} {item}" for item in args.next])

    if args.command:
        row = (
            f"| {table_cell(args.purpose or '-')}"
            f" | `{table_cell(args.command)}`"
            f" | {table_cell(args.decisive or '-')}"
            f" | {table_cell(args.conclusion or '-')} |"
        )
        state = insert_section(state, "Command Ledger", [row])

    evidence = insert_section(evidence, "Verified", [f"- {ts}{confidence} {item}" for item in args.evidence])
    evidence = insert_section(evidence, "Ruled Out", [f"- {ts} {item}" for item in args.ruled_out])
    evidence = insert_section(evidence, "Confidence Changes", [f"- {ts} {item}" for item in args.confidence_change])

    artifact_lines = []
    for artifact in args.artifact:
        suffix = f" — {args.conclusion}" if args.conclusion else ""
        artifact_lines.append(f"- {ts} `{artifact}`{suffix}")
    evidence = insert_section(evidence, "Artifact Index", artifact_lines)

    # 只写真正收到内容的文件，避免生成空文件。
    if args.fact or args.next or args.command:
        write(state_path, state.rstrip() + "\n")
        print(f"[+] updated {state_path}")
    if args.evidence or args.ruled_out or args.confidence_change or args.artifact:
        write(evidence_path, evidence.rstrip() + "\n")
        print(f"[+] updated {evidence_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
