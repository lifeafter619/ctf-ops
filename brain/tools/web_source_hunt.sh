#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  brain/tools/web_source_hunt.sh --url <target> --output <题目录>/artifacts/web-source-hunt-<ts> [--cookie <cookie>] [--header 'K: V']...

Purpose:
  Low-noise source/backup-oriented enumeration for complex Web challenges.
  It prioritizes backup files, source packages, config files, source maps, jars/wars,
  and other "implementation first" artifacts before broad brute-force.

Examples:
  brain/tools/web_source_hunt.sh --url https://target/ --output tasks/<题名>/artifacts/web-source-hunt-<ts>
  brain/tools/web_source_hunt.sh --url https://target/ --output tasks/<题名>/artifacts/web-source-hunt-<ts> --cookie 'token=abc' --header 'X-Token: 1'

Output:
  Writes artifacts under the output directory. The output directory must be inside the current task's 题目录/artifacts/:
    - fingerprint/
    - wordlist.txt
    - dirsearch.{json,txt}
    - exact-probes.txt
    - README.txt
EOF
}

URL=""
OUTDIR=""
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

timestamp="$(date +%Y%m%d-%H%M%S)"
if [[ -z "$OUTDIR" ]]; then
  echo "[!] --output is required and must point inside 题目录/artifacts/" >&2
  usage
  exit 1
fi

case "$OUTDIR" in
  */artifacts/*|*/artifacts) ;;
  *)
    echo "[!] --output must be inside the current task's 题目录/artifacts/" >&2
    exit 1
    ;;
esac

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

curl_args=(-ksS --max-time 15)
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
  --threads 20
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
