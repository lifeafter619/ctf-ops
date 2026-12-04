#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  brain/tools/web_source_hunt.sh --url <target> --state-dir <题目录> --output <题目录>/artifacts/web-source-hunt-<ts> [--cookie <cookie>] [--header 'K: V']...
  CTF_STATE_DIR may replace --state-dir. The task directory must already exist. Requires native Python, curl and dirsearch on PATH.

Purpose:
  Low-noise source/backup-oriented enumeration for complex Web challenges.
  It prioritizes backup files, source packages, config files, source maps, jars/wars,
  and other "implementation first" artifacts before broad brute-force.

Examples:
  brain/tools/web_source_hunt.sh --url https://target/ --state-dir <实际题目录> --output <实际题目录>/artifacts/web-source-hunt-<ts>
  brain/tools/web_source_hunt.sh --url https://target/ --state-dir <实际题目录> --output <实际题目录>/artifacts/web-source-hunt-<ts> --cookie 'token=abc' --header 'X-Token: 1'

Output:
  Writes artifacts under a new or empty output directory inside the current task's 题目录/artifacts/:
    - fingerprint/
    - wordlist.txt
    - dirsearch.{json,txt}
    - exact-probes.txt
    - README.txt
EOF
}

URL=""
OUTDIR=""
STATE_DIR="${CTF_STATE_DIR:-}"
COOKIE=""
HEADERS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url|-u)
      URL="${2:-}"
      shift 2
      ;;
    --output|-o)
      OUTDIR="${2:-}"
      shift 2
      ;;
    --state-dir)
      STATE_DIR="${2:-}"
      shift 2
      ;;
    --cookie)
      COOKIE="${2:-}"
      shift 2
      ;;
    --header|-H)
      HEADERS+=("${2:-}")
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "[!] Unknown argument: $1" >&2
      usage
      exit 1
      ;;
  esac
done

if [[ -z "$URL" ]]; then
  echo "[!] --url is required" >&2
  usage
  exit 1
fi

if [[ -z "$OUTDIR" ]]; then
  echo "[!] --output is required and must point inside 题目录/artifacts/" >&2
  usage
  exit 1
fi

if [[ -z "$STATE_DIR" ]]; then
  echo "[!] --state-dir or CTF_STATE_DIR is required" >&2
  exit 1
fi

for prerequisite in python curl dirsearch; do
  if ! command -v "$prerequisite" >/dev/null 2>&1; then
    echo "[!] Missing native $prerequisite on PATH; make it available before running. If dirsearch is unavailable, use installed ffuf directly." >&2
    exit 1
  fi
done

SCRIPT_PATH="${BASH_SOURCE[0]}"
if command -v cygpath >/dev/null 2>&1; then
  STATE_DIR="$(cygpath -am "$STATE_DIR")"
  OUTDIR="$(cygpath -am "$OUTDIR")"
  SCRIPT_PATH="$(cygpath -am "$SCRIPT_PATH")"
fi
OUTDIR="$(python -I -X utf8 - "$STATE_DIR" "$OUTDIR" "$SCRIPT_PATH" <<'PY'
from pathlib import Path
import os
import sys

state = Path(os.path.abspath(sys.argv[1]))
if not state.is_dir():
    sys.exit('[!] --state-dir must name an existing task directory')
if any(p.is_symlink() or getattr(p.lstat(), 'st_reparse_tag', 0) for p in (state, *state.parents)):
    sys.exit('[!] --state-dir must not traverse a symlink or junction')
state = state.resolve()
repo = Path(sys.argv[3]).resolve().parents[2]
if state.is_relative_to(repo) and state.parent != repo / 'tasks':
    sys.exit('[!] --state-dir inside the repo must name one task under tasks/')
artifacts = (state / 'artifacts').resolve()
output = Path(sys.argv[2]).resolve()
if artifacts == state or not artifacts.is_relative_to(state) or output == artifacts or not output.is_relative_to(artifacts):
    sys.exit("[!] --output must stay inside the current task's artifacts directory, without symlink escapes")
if output.exists() and (not output.is_dir() or any(output.iterdir())):
    sys.exit('[!] Output directory is not empty; choose a new directory to preserve existing evidence')
print(output.as_posix())
PY
)"
URL="${URL%/}"

mkdir -p "$OUTDIR/fingerprint"

WORDLIST="$OUTDIR/wordlist.txt"
README="$OUTDIR/README.txt"
DIRSEARCH_JSON="$OUTDIR/dirsearch.json"
DIRSEARCH_TXT="$OUTDIR/dirsearch.txt"
EXACT="$OUTDIR/exact-probes.txt"

cat > "$WORDLIST" <<'EOF'
backup
back
source
src
www
wwwroot
site
web
app
application
archive
dump
db
database
config
configs
swagger
openapi
api-docs
plugin-note
plugin
plugins
note
admin
static
dist
build
main
bundle
index
package
release
old
dev
test
prod
staging
debug
upload
uploads
download
exports
logs
log
docker-compose
Dockerfile
web
ROOT
EOF

cat > "$README" <<EOF
web_source_hunt output
======================
Target: $URL
Generated: $(date -Is)

Intent:
- Prefer implementation artifacts over blind guessing.
- Enumerate backups, source packages, source maps, deploy files, config files.
- Use findings to switch into source analysis rather than prolonged front-end guessing.

Next analysis checklist once source/backup is found:
1. Framework / language / build system
2. Routes / hidden endpoints / admin-only functionality
3. AuthN / AuthZ / JWT / session / API key / nonce / signing derivation
4. Template / plugin / import-export / file handling / XML / deserialization
5. Internal services / hostnames / SSRF surfaces / proxy rules / reverse proxy config
6. Secrets in config / env / compose / supervisor / startup scripts
7. DB schema / migration / seed data / debug endpoints / backup comments
8. Runtime memory or structure assumptions (WASM/plugin/FFI/unsafe paths)
EOF

curl_args=(-ksS --max-time 10)
if [[ -n "$COOKIE" ]]; then
  curl_args+=(-b "$COOKIE")
fi
for h in "${HEADERS[@]}"; do
  curl_args+=(-H "$h")
done

{
  echo "### HEAD /"
  curl "${curl_args[@]}" -I "$URL" || true
  echo
  echo "### GET /robots.txt"
  curl "${curl_args[@]}" "$URL/robots.txt" || true
  echo
  echo "### GET /sitemap.xml"
  curl "${curl_args[@]}" "$URL/sitemap.xml" || true
  echo
  echo "### GET /.git/HEAD"
  curl "${curl_args[@]}" "$URL/.git/HEAD" || true
  echo
  echo "### GET /.env"
  curl "${curl_args[@]}" "$URL/.env" || true
  echo
  echo "### GET /swagger-ui/"
  curl "${curl_args[@]}" -I "$URL/swagger-ui/" || true
  echo
  echo "### GET /v3/api-docs"
  curl "${curl_args[@]}" -I "$URL/v3/api-docs" || true
} > "$EXACT"

EXTS="bak,old,orig,save,swp,tmp,zip,tar.gz,7z,rar,jar,war,sql,db,sqlite,sqlite3,env,conf,config,ini,yml,yaml,json,map,log,txt"

dirsearch_cmd=(
  dirsearch
  --url "$URL"
  --wordlists "$WORDLIST"
  --extensions "$EXTS"
  --force-extensions
  --threads 10
  --timeout 10
  --max-rate 30
  --max-time 600
  --include-status 200,204,301,302,307,308,401,403
  --full-url
  --random-agent
  --format json
  --output "$DIRSEARCH_JSON"
)

if [[ -n "$COOKIE" ]]; then
  dirsearch_cmd+=(--cookie "$COOKIE")
fi
for h in "${HEADERS[@]}"; do
  dirsearch_cmd+=(--header "$h")
done

echo "[*] Running exact probes -> $EXACT"
echo "[*] Running dirsearch source-oriented scan -> $DIRSEARCH_JSON"
"${dirsearch_cmd[@]}" | tee "$DIRSEARCH_TXT"

echo
echo "[+] Done"
echo "    Output dir: $OUTDIR"
echo "    Exact probes: $EXACT"
echo "    Dirsearch JSON: $DIRSEARCH_JSON"
echo "    Dirsearch text: $DIRSEARCH_TXT"
echo "    Checklist: $README"
