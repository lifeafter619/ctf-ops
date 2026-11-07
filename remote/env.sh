if [ -f "$HOME/.config/ctf-ops/env" ]; then
  set -a
  . "$HOME/.config/ctf-ops/env" >/dev/null 2>&1 || exit 1
  set +a
fi
