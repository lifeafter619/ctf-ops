"""Check CLI/login availability without invoking a model or returning credentials."""
import json
import os
import shutil
import subprocess


def check(engine):
    if not shutil.which(engine):
        return "missing"
    keys = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN") if engine == "claude" else ("CODEX_API_KEY",)
    if any(os.environ.get(key, "").strip() for key in keys):
        return "ready"
    try:
        args = [engine, "auth", "status"] if engine == "claude" else [engine, "login", "status"]
        result = subprocess.run(args, capture_output=True, text=True, timeout=8)
        if result.returncode == 0:
            return "ready"
        if engine == "claude":
            status = json.loads(result.stdout)
            if isinstance(status, dict) and status.get("loggedIn") is False:
                return "unauthenticated"
        elif "not logged in" in (result.stdout + result.stderr).lower():
            return "unauthenticated"
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    return "unknown"


if __name__ == "__main__":
    print(json.dumps({engine: check(engine) for engine in ("claude", "codex")}))
