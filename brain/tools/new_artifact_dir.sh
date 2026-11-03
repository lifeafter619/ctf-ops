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
if command -v cygpath >/dev/null 2>&1; then
  STATE_DIR="$(cygpath -am "$STATE_DIR")"
fi
artifacts="$(python -X utf8 - "$STATE_DIR" <<'PY'
from pathlib import Path
import sys

state = Path(sys.argv[1]).resolve()
if not state.is_dir():
    sys.exit('[!] --state-dir must name an existing task directory')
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
