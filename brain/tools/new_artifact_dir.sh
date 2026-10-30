#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  brain/tools/new_artifact_dir.sh <phase> <tool> [--state-dir <dir>]
  CTF_STATE_DIR=<题目录> brain/tools/new_artifact_dir.sh triage file

Creates and prints:
  <题目录>/artifacts/<phase>-<tool>-<YYYYmmdd-HHMMSS>/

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
dir="${STATE_DIR%/}/artifacts/${phase}-${tool}-${ts}"
mkdir -p "$dir"
printf '%s\n' "$dir"
