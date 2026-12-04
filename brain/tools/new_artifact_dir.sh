#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  brain/tools/new_artifact_dir.sh <phase> <tool> [--state-dir <dir>]
  CTF_STATE_DIR=<题目录> brain/tools/new_artifact_dir.sh triage file
  Requires an existing task directory and native Python on PATH.

Creates and prints:
  <题目录>/artifacts/<phase>-<tool>-<YYYYmmdd-HHMMSS>[-<collision>]/

Phase suggestions: triage, enum, exploit, decode, solve, evidence
EOF
}

STATE_DIR="${CTF_STATE_DIR:-}"
PHASE=""
TOOL=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --state-dir)
      STATE_DIR="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      if [[ -z "$PHASE" ]]; then
        PHASE="$1"
      elif [[ -z "$TOOL" ]]; then
        TOOL="$1"
      else
        echo "[!] unexpected argument: $1" >&2
        usage
        exit 1
      fi
      shift
      ;;
  esac
done

if [[ -z "$STATE_DIR" || -z "$PHASE" || -z "$TOOL" ]]; then
  usage >&2
  exit 1
fi

sanitize() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9._-]/-/g; s/-\+/-/g; s/^-//; s/-$//'
}

phase="$(sanitize "$PHASE")"
tool="$(sanitize "$TOOL")"
ts="$(date +%Y%m%d-%H%M%S)"
if ! command -v python >/dev/null 2>&1; then
  echo "[!] Native Python is required on PATH to validate the task directory" >&2
  exit 1
fi
SCRIPT_PATH="${BASH_SOURCE[0]}"
if command -v cygpath >/dev/null 2>&1; then
  STATE_DIR="$(cygpath -am "$STATE_DIR")"
  SCRIPT_PATH="$(cygpath -am "$SCRIPT_PATH")"
fi
artifacts="$(python -I -X utf8 - "$STATE_DIR" "$SCRIPT_PATH" <<'PY'
from pathlib import Path
import os
import sys

state = Path(os.path.abspath(sys.argv[1]))
if not state.is_dir():
    sys.exit('[!] --state-dir must name an existing task directory')
if any(p.is_symlink() or getattr(p.lstat(), 'st_reparse_tag', 0) for p in (state, *state.parents)):
    sys.exit('[!] --state-dir must not traverse a symlink or junction')
state = state.resolve()
repo = Path(sys.argv[2]).resolve().parents[2]
if state.is_relative_to(repo) and state.parent != repo / 'tasks':
    sys.exit('[!] --state-dir inside the repo must name one task under tasks/')
artifacts = (state / 'artifacts').resolve()
if artifacts == state or not artifacts.is_relative_to(state):
    sys.exit('[!] Artifacts directory must stay inside the current task, without symlink escapes')
print(artifacts.as_posix())
PY
)"
mkdir -p "$artifacts"
base="$artifacts/${phase}-${tool}-${ts}"
dir="$base"
suffix=0
while ! mkdir "$dir" 2>/dev/null; do
  if [[ ! -e "$dir" && ! -L "$dir" ]]; then
    echo "[!] Cannot create artifact directory: $dir" >&2
    exit 1
  fi
  suffix=$((suffix + 1))
  dir="$base-$suffix"
done
printf '%s\n' "$dir"
