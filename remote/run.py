"""Run one CLI turn; EOF on the SSH control input cancels its process group."""
import json
import os
import signal
import subprocess
import sys
import threading
import time


def main():
    line = sys.stdin.buffer.readline(8 * 1024 * 1024 + 1)
    if not line.endswith(b"\n"):
        raise ValueError("missing or oversized remote prompt")
    prompt = json.loads(line)
    if not isinstance(prompt, str):
        raise ValueError("remote prompt must be text")
    prompt = prompt.encode("utf-8")

    child = subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE, start_new_session=True)
    cancelled = threading.Event()

    def kill_group(sig):
        try:
            os.killpg(child.pid, sig)
            return True
        except ProcessLookupError:
            return False

    def cancel(*_):
        cancelled.set()
        kill_group(signal.SIGTERM)

    def watch_connection():
        try:
            os.read(sys.stdin.fileno(), 1)
        finally:
            cancel()

    def send_prompt():
        try:
            child.stdin.write(prompt)
            child.stdin.close()
        except OSError:
            pass

    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, cancel)
    threading.Thread(target=watch_connection, daemon=True).start()
    # A CLI that stops reading input must not block cancellation and KILL escalation.
    threading.Thread(target=send_prompt, daemon=True).start()
    try:
        while child.poll() is None:
            if cancelled.wait(.1):
                try:
                    child.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    kill_group(signal.SIGKILL)
                break
        code = child.wait()
        return code if code >= 0 else 128 - code
    finally:
        # Tools started by the CLI belong to this turn as well.
        if kill_group(signal.SIGTERM):
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline and kill_group(0):
                time.sleep(.05)
            kill_group(signal.SIGKILL)


if __name__ == "__main__":
    sys.exit(main())
