"""One zcode app-server turn over the existing SSH supervisor."""
import json
import os
import pathlib
import queue
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from contextlib import closing, contextmanager

INDEX_COLS = "workspace_key workspace_path workspace_identity task_id title task_status provider mode model last_unread_at created_at updated_at pinned archived deleted title_overridden searchable_text meta_json host_id root_path project_id cli_title cli_title_source cli_created_at cli_updated_at cli_last_outcome cli_deleted handoff_pending".split()


def prepare_task(root, name, owner):
    base = pathlib.Path(root).expanduser().resolve(strict=True) / 'tasks'
    task = base / name
    if base.is_symlink() or task.is_symlink() or task.parent != base or name in ('.', '..'):
        raise ValueError('unsafe remote task directory')
    task.mkdir(parents=True, exist_ok=True)
    marker = task / '.ctf-ops-owner'
    if marker.is_symlink():
        raise ValueError('unsafe remote task owner marker')
    if marker.exists():
        if marker.read_text(encoding='utf-8') != owner:
            raise ValueError('remote directory belongs to another challenge; choose a different title')
    else:
        if any(task.iterdir()):
            raise ValueError('remote directory contains existing files; choose a different title')
        with marker.open('x', encoding='utf-8') as file:
            file.write(owner)


class TaskIndex:
    def __init__(self, file, backup_dir, root, category="ctf"):
        self.file = pathlib.Path(file).resolve()
        self.backup_dir = pathlib.Path(backup_dir)
        self.root = root
        self.category = category.lower()
        self.backed_up = False
        with self.connect() as db:
            columns = {r[1] for r in db.execute("PRAGMA table_info(tasks)")}
            if not set(INDEX_COLS) <= columns:
                raise ValueError("zcode index schema is incompatible")
            rows = db.execute("SELECT DISTINCT p.project_id,p.host_id FROM projects p JOIN project_roots r USING(project_id) WHERE p.deleted=0 AND r.root_path=?", (root,)).fetchall()
            if len(rows) != 1:
                raise ValueError("expected one existing zcode project for " + root)
            self.project_id, self.host_id = rows[0]
        self.workspace_key = root if self.host_id == "local" else self.host_id + ":" + root
        self.workspace_identity = None if self.host_id == "local" else self.workspace_key

    @contextmanager
    def connect(self, write=False):
        with closing(sqlite3.connect(self.file.as_uri() + ("?mode=rw" if write else "?mode=ro"), uri=True, timeout=3)) as db:
            with db:
                yield db

    def backup(self):
        if self.backed_up:
            return
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        target = self.backup_dir / ("tasks-index-" + str(time.time_ns()) + "-" + uuid.uuid4().hex[:6] + ".sqlite")
        with self.connect() as source, closing(sqlite3.connect(target)) as dest:
            source.backup(dest)
        self.backed_up = True
        for old in sorted(self.backup_dir.glob("tasks-index-*.sqlite"))[:-4]:
            old.unlink(missing_ok=True)

    def verify_session(self, sid):
        if not re.fullmatch(r"sess_[A-Za-z0-9_-]+", sid):
            raise ValueError("refusing a non-console session ID")
        with self.connect() as db:
            row = db.execute("SELECT task_id FROM tasks WHERE task_id=? AND workspace_key=? AND project_id=? AND host_id=?", (sid, self.workspace_key, self.project_id, self.host_id)).fetchone()
        if not row:
            raise ValueError("session does not belong to this zcode project")

    def insert(self, sid, trace, title, model, mode, thought_level="high"):
        if not re.fullmatch(r"sess_[A-Za-z0-9_-]+", sid):
            raise ValueError("refusing a non-console session ID")
        self.backup()
        stamp = int(time.time() * 1000)
        label = self.category + "-" + title + "-解题中"
        meta = dict(taskId=sid, traceId=trace or sid, title=title, workspacePath=self.root,
                    createdAt=stamp, updatedAt=stamp, mode=mode, model=model,
                    thoughtLevel=thought_level, provider="glm", status="running", target=None, titleOverridden=True)
        if self.workspace_identity:
            meta['workspaceIdentity'] = self.workspace_identity
        values = dict(workspace_key=self.workspace_key, workspace_path=self.root, workspace_identity=self.workspace_identity, task_id=sid,
                      title=label, task_status="running", provider="glm", mode=mode, model=model,
                      last_unread_at=0, created_at=stamp, updated_at=stamp, pinned=0, archived=0, deleted=0,
                      title_overridden=1, searchable_text=title, meta_json=json.dumps(meta, ensure_ascii=False),
                      host_id=self.host_id, root_path=self.root, project_id=self.project_id,
                      cli_title=label, cli_title_source="custom", cli_created_at=stamp, cli_updated_at=stamp,
                      cli_last_outcome="running", cli_deleted=0, handoff_pending=0)
        with self.connect(write=True) as db:
            db.execute("INSERT INTO tasks (" + ",".join(INDEX_COLS) + ") VALUES (" + ",".join("?" for _ in INDEX_COLS) + ")", [values[c] for c in INDEX_COLS])

    def update(self, sid, title, status, solved=False, thought_level=None):
        self.verify_session(sid)
        self.backup()
        label = self.category + "-" + title + "-" + ("已解出" if solved else {"running": "解题中", "completed": "待续喂", "error": "失败", "interrupted": "中断"}[status])
        stamp = int(time.time() * 1000)
        with self.connect(write=True) as db:
            db.execute("UPDATE tasks SET title=?,cli_title=?,task_status=?,cli_last_outcome=?,updated_at=?,cli_updated_at=?, meta_json=CASE WHEN json_valid(meta_json) THEN json_set(meta_json,'$.title',?,'$.status',?,'$.updatedAt',?,'$.thoughtLevel',COALESCE(?,json_extract(meta_json,'$.thoughtLevel'))) ELSE meta_json END WHERE task_id=? AND workspace_key=? AND project_id=? AND host_id=?",
                       (label, label, status, status, stamp, stamp, label, 'error' if status == 'interrupted' else status, stamp, thought_level, sid, self.workspace_key, self.project_id, self.host_id))


def runtime():
    home = pathlib.Path.home()
    executable = shutil.which("zcode")
    if not executable:
        raise ValueError("zcode is not installed on this host")
    install = pathlib.Path(executable).resolve().parent
    cli = install / "resources/glm/zcode.cjs"
    if not cli.is_file():
        raise ValueError("missing zcode app-server: " + str(cli))
    env = os.environ.copy()
    data_home = pathlib.Path(env.get("ZCODE_DATA_BASE_DIR") or home).expanduser()
    node = shutil.which("node")
    if not node:
        node = str(install / "zcode")
        env["ELECTRON_RUN_AS_NODE"] = "1"
        env["ZCODE_NODE_FALLBACK_EXEC_PATH"] = node
        env["PATH"] = str(home / ".zcode/cli/node-fallback/v1") + os.pathsep + env.get("PATH", "")
    explicit_provider = any(env.get(key) for key in ("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE", "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE", "ZCODE_BASE_URL", "ZCODE_ENDPOINT_ORIGIN", "ZCODE_PRODUCTION_BASE_URL", "ZCODE_TEST_BASE_URL")) or env.get("ZCODE_ENV", "").strip().lower() == "test"
    if not explicit_provider and not (cli.parent / "provider/zcode-builtin.json").exists():
        files = list((data_home / ".zcode/v2/runtime/provider/linux-x86_64").glob("*/endpoint-*/zcode-builtin.json"))
        if len({p.parent.name for p in files}) == 1:
            env["ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"] = str(max(files, key=lambda p: p.stat().st_mtime))
    env.setdefault("ZCODE_PERSONAL_PROVIDER_CONFIG_FILE", str(data_home / ".zcode/v2/provider_config.json"))
    return [node, str(cli), "app-server"], env


class Client:
    WRITE_TIMEOUT = 30

    def __init__(self, command, env, on_event):
        self.proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        self.messages = queue.Queue(maxsize=256)
        self.serial = 0
        self.on_event = on_event
        self.read_error = None
        self.read_done = False
        self.reader = threading.Thread(target=self.read_lines, daemon=True)
        self.reader.start()

    def read_lines(self):
        try:
            while True:
                line = self.proc.stdout.readline(8 * 1024 * 1024 + 1)
                if not line:
                    break
                if len(line) > 8 * 1024 * 1024:
                    break
                try:
                    message = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if isinstance(message, dict):
                    self.messages.put(message, timeout=1)
        except queue.Full:
            self.read_error = RuntimeError("zcode app-server event queue overflow")
            # Break the stdout/stdin cycle even if the child ignores graceful termination.
            self.proc.kill()
        finally:
            self.read_done = True
            try:
                self.messages.put_nowait(None)
            except queue.Full:
                pass

    def send(self, message):
        if self.read_error:
            raise self.read_error
        encoded = (json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8")

        def expire():
            self.read_error = self.read_error or TimeoutError("zcode app-server write timeout")
            self.proc.kill()

        watchdog = threading.Timer(self.WRITE_TIMEOUT, expire)
        watchdog.daemon = True
        watchdog.start()
        try:
            self.proc.stdin.write(encoded)
            self.proc.stdin.flush()
        except OSError as error:
            if self.read_error:
                raise self.read_error from error
            raise
        finally:
            watchdog.cancel()
            watchdog.join()
        if self.read_error:
            raise self.read_error

    def receive(self, timeout=60):
        if self.read_error:
            raise self.read_error
        if self.read_done and self.messages.empty():
            raise RuntimeError("zcode app-server disconnected")
        message = self.messages.get(timeout=timeout)
        if message is None:
            raise RuntimeError("zcode app-server disconnected")
        if "id" in message and "method" in message:
            result = {"nativeSearchEnhancementsEnabled": False} if message["method"] == "session/requestRuntimePreferences" else {}
            self.send(dict(id=message["id"], result=result))
        elif "method" in message:
            self.on_event(message)
        return message

    def call(self, method, params):
        self.serial += 1
        request_id = self.serial
        deadline = time.monotonic() + 30
        self.send(dict(id=request_id, method=method, params=params))
        while True:
            message = self.receive(max(.01, deadline - time.monotonic()))
            if message.get("id") == request_id and "method" not in message:
                if message.get("error"):
                    error = message["error"]
                    raise RuntimeError(method + ": " + str(error.get("message", error) if isinstance(error, dict) else error))
                return message.get("result", {})
            if time.monotonic() >= deadline:
                raise TimeoutError(method)

    def close(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        self.reader.join(timeout=2)
        for pipe in [self.proc.stdin, *([] if self.reader.is_alive() else [self.proc.stdout])]:
            try:
                pipe.close()
            except OSError:
                pass


def emit(kind, **fields):
    print(json.dumps(dict(type=kind, **fields), ensure_ascii=False), flush=True)


def main():
    options = json.loads(sys.argv[1])
    model = options["model"]
    thought_level = model.get("reasoningLevel", "high")
    root = str(pathlib.Path(options["root"]).expanduser().resolve(strict=True))
    data_home = pathlib.Path(os.environ.get("ZCODE_DATA_BASE_DIR") or pathlib.Path.home()).expanduser()
    index = TaskIndex(data_home / ".zcode/v2/tasks-index.sqlite", pathlib.Path(root) / ".ctf-ops/index-backups", root, options.get("category", "ctf"))
    workspace = dict(workspacePath=root, workspaceKey=index.workspace_key)
    if index.workspace_identity:
        workspace['workspaceIdentity'] = index.workspace_identity
    sid = options.get("resume")
    if sid:
        index.verify_session(sid)
    prompt = sys.stdin.read()
    active = False
    admitted = False
    awaiting_start = bool(sid)
    done = False
    solved = options.get("solved") is True

    def event(message):
        nonlocal done, awaiting_start
        method = message.get("method")
        p = message.get("params")
        if (method not in ("session/event", "state.updated", "computer-use/operation-event")
                or not isinstance(p, dict) or p.get("sessionId") != sid or not active):
            return
        event_type = p.get("type") if isinstance(p.get("type"), str) else ""
        payload = p.get("payload") if isinstance(p.get("payload"), dict) else {}
        failed = ((method == "session/event" and event_type == "turn.failed")
                  or (method == "state.updated" and p.get("reason") == "prompt_failed")
                  or (method == "computer-use/operation-event" and p.get("kind") == "turn-failed"))
        ending = failed or ((method == "session/event" and event_type == "turn.completed")
                  or (method == "state.updated" and p.get("reason") == "prompt_completed")
                  or (method == "computer-use/operation-event" and p.get("kind") == "turn-completed"))
        if ending:
            if not awaiting_start or (failed and admitted):
                if failed:
                    error = payload.get("error") or p.get("error") or "zcode turn failed"
                    raise RuntimeError(str(error.get("message", error) if isinstance(error, dict) else error))
                done = True
            return
        if ((method == "session/event" and (event_type == "turn.started" or "tool" in event_type.lower()
                                            or (event_type == "model.streaming" and isinstance(payload.get("delta"), str))))
                or (method == "state.updated" and p.get("reason") == "prompt_started")
                or (method == "computer-use/operation-event" and p.get("kind"))):
            awaiting_start = False
        if method == "session/event" and event_type == "model.streaming":
            if payload.get("kind") == "text_delta" and isinstance(payload.get("delta"), str):
                emit("text", text=payload["delta"])

    command, env = runtime()
    client = Client(command, env, event)
    indexed = False
    status = "interrupted"
    try:
        if sid:
            client.call("session/resume", dict(sessionId=sid, workspace=workspace))
            indexed = True
        else:
            session = client.call("session/create", dict(workspace=workspace))["session"]
            sid = session["sessionId"]
        selection = dict(providerId=model["providerId"], modelId=model["modelId"])
        try:
            client.call("session/setModel", dict(sessionId=sid, model=dict(selection, options=dict(reasoningLevel=model.get("reasoningLevel", "high")))))
        except RuntimeError:
            client.call("session/setModel", dict(sessionId=sid, model=selection))
        client.call("session/setMode", dict(sessionId=sid, mode=options["mode"]))
        client.call("session/subscribe", dict(sessionId=sid, deliveryKind="desktop-continuous"))
        if not indexed:
            index.insert(sid, session.get("traceId"), options["title"], model["providerId"] + "/" + model["modelId"], options["mode"], thought_level)
            indexed = True
        else:
            index.update(sid, options["title"], "running", solved, thought_level)
        emit("session", session_id=sid)
        active = True
        client.call("session/send", dict(sessionId=sid, content=prompt))
        admitted = True
        while not done:
            try:
                client.receive()
            except queue.Empty:
                continue
        status = "completed"
        return 0
    except Exception:
        status = "error"
        raise
    finally:
        try:
            if indexed:
                index.update(sid, options["title"], status, solved, thought_level)
        finally:
            client.close()


if __name__ == "__main__":
    def interrupted(*_):
        raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        if sys.argv[1] == '--prepare':
            prepare_task(*sys.argv[2:])
        else:
            sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except Exception as error:
        print("zcode bridge: " + str(error), file=sys.stderr)
        sys.exit(1)
