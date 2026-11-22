"""Exercise the remote bridge against temporary databases only."""
import importlib.util
import json
import pathlib
import runpy
import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import closing
from unittest.mock import patch
import io

spec = importlib.util.spec_from_file_location("bridge", pathlib.Path(__file__).parents[1] / "remote/zcode.py")
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class IndexTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="ctf-zcode-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.file = self.root / "index.sqlite"
        self.db = sqlite3.connect(self.file)
        self.addCleanup(self.db.close)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("CREATE TABLE tasks (" + ",".join(name + " TEXT" + (" PRIMARY KEY" if name == "task_id" else "") for name in bridge.INDEX_COLS) + ")")
        self.db.executescript("CREATE TABLE projects (project_id TEXT, host_id TEXT, deleted INTEGER); CREATE TABLE project_roots (project_id TEXT, root_path TEXT);")
        self.db.execute("INSERT INTO projects VALUES ('project','remote:host',0)")
        self.db.execute("INSERT INTO project_roots VALUES ('project','/opt/remote-ctf')")
        self.db.execute("INSERT INTO tasks (task_id,title) VALUES ('session_native','keep')")
        self.db.commit()
        self.index = bridge.TaskIndex(self.file, self.root / "backups", "/opt/remote-ctf")

    def test_empty_project_insert_backup_resume_and_update(self):
        self.index.insert("sess_owned", "trace", "task", "provider/model", "yolo")
        row = self.db.execute("SELECT workspace_key,project_id,host_id,meta_json FROM tasks WHERE task_id='sess_owned'").fetchone()
        self.assertEqual(row[:3], ("remote:host:/opt/remote-ctf", "project", "remote:host"))
        self.assertEqual(json.loads(row[3])["workspacePath"], "/opt/remote-ctf")
        backup = next((self.root / "backups").glob("*.sqlite"))
        with closing(sqlite3.connect(backup)) as db:
            self.assertEqual(db.execute("SELECT title FROM tasks").fetchall(), [("keep",)])
        self.index.verify_session("sess_owned")
        self.index.update("sess_owned", "task", "completed")
        self.assertEqual(self.db.execute("SELECT task_status FROM tasks WHERE task_id='sess_owned'").fetchone()[0], "completed")
        self.assertEqual(self.db.execute("SELECT title FROM tasks WHERE task_id='session_native'").fetchone()[0], "keep")

    def test_insert_preserves_the_selected_reasoning_level(self):
        self.index.insert("sess_reasoning", "trace", "task", "provider/model", "yolo", "low")
        meta = self.db.execute("SELECT meta_json FROM tasks WHERE task_id='sess_reasoning'").fetchone()[0]
        self.assertEqual(json.loads(meta)["thoughtLevel"], "low")

    def test_update_repairs_the_selected_reasoning_level_on_existing_rows(self):
        self.index.insert("sess_reasoning", "trace", "task", "provider/model", "yolo")
        self.index.update("sess_reasoning", "task", "running", thought_level="low")
        meta = self.db.execute("SELECT meta_json FROM tasks WHERE task_id='sess_reasoning'").fetchone()[0]
        self.assertEqual(json.loads(meta)["thoughtLevel"], "low")

    def test_native_and_foreign_project_sessions_cannot_be_updated(self):
        self.db.execute("INSERT INTO tasks (task_id,workspace_key,project_id,host_id) VALUES ('sess_foreign','other','other','remote:host')")
        self.db.commit()
        for sid in ("session_native", "sessXforeign", "sess_foreign"):
            with self.assertRaises(ValueError):
                self.index.verify_session(sid)
            with self.assertRaises(ValueError):
                self.index.update(sid, "changed", "completed")
        self.assertEqual(self.db.execute("SELECT title FROM tasks WHERE task_id='session_native'").fetchone()[0], "keep")

    def test_remote_identity_reaches_index_metadata_and_cli(self):
        columns = {row[1] for row in self.db.execute('PRAGMA table_info(tasks)')}
        if 'workspace_identity' not in columns:
            self.db.execute('ALTER TABLE tasks ADD COLUMN workspace_identity TEXT')
        self.index.insert('sess_identity', 'trace', 'task', 'provider/model', 'yolo')
        identity, meta = self.db.execute("SELECT workspace_identity,meta_json FROM tasks WHERE task_id='sess_identity'").fetchone()
        self.assertEqual(identity, self.index.workspace_key)
        self.assertEqual(json.loads(meta)['workspaceIdentity'], identity)
        self.run_resumed_turn(expected_workspace_identity=self.index.workspace_key)
        self.run_resumed_turn(expected_workspace_identity=self.index.workspace_key, resume=False)

    def test_local_project_keeps_its_filesystem_identity(self):
        self.db.execute("UPDATE projects SET host_id='local'")
        self.db.commit()
        index = bridge.TaskIndex(self.file, self.root / 'backups', '/opt/remote-ctf')
        index.insert('sess_local', 'trace', 'task', 'provider/model', 'yolo')
        key, identity, meta = self.db.execute("SELECT workspace_key,workspace_identity,meta_json FROM tasks WHERE task_id='sess_local'").fetchone()
        self.assertEqual(key, '/opt/remote-ctf')
        self.assertIsNone(identity)
        self.assertNotIn('workspaceIdentity', json.loads(meta))

    def test_completed_index_metadata_matches_visible_status(self):
        self.index.insert('sess_status', 'trace', 'task', 'provider/model', 'yolo')
        self.index.update('sess_status', 'task', 'completed')
        row = self.db.execute("SELECT title,cli_title,task_status,meta_json FROM tasks WHERE task_id='sess_status'").fetchone()
        self.assertEqual(row[:3], ('ctf-task-待续喂', 'ctf-task-待续喂', 'completed'))
        self.assertEqual(json.loads(row[3])['status'], 'completed')
        self.index.update('sess_status', 'task', 'interrupted')
        status, meta = self.db.execute("SELECT task_status,meta_json FROM tasks WHERE task_id='sess_status'").fetchone()
        self.assertEqual(status, 'interrupted')
        self.assertEqual(json.loads(meta)['status'], 'error', 'desktop TaskMeta does not accept interrupted')

    def test_failed_backup_blocks_insert(self):
        self.index.backup_dir.write_text("not a directory", encoding="utf-8")
        with self.assertRaises(OSError):
            self.index.insert("sess_blocked", "trace", "task", "model", "yolo")
        self.assertEqual(self.db.execute("SELECT count(*) FROM tasks").fetchone()[0], 1)

    def test_concurrent_backup_pruning_does_not_block_a_new_session(self):
        self.index.backup_dir.mkdir()
        old = [self.index.backup_dir / ("tasks-index-0" + str(i) + ".sqlite") for i in range(4)]
        for file in old:
            file.touch()
        unlink = pathlib.Path.unlink

        def pruned_by_another_turn(file, *args, **kwargs):
            if file == old[0] and file.exists():
                unlink(file)
            return unlink(file, *args, **kwargs)

        with patch.object(pathlib.Path, 'unlink', pruned_by_another_turn):
            self.index.insert('sess_parallel', 'trace', 'task', 'model', 'yolo')
        self.index.verify_session('sess_parallel')

    def test_missing_or_ambiguous_project_fails_closed(self):
        with self.assertRaises(ValueError):
            bridge.TaskIndex(self.file, self.root / "other", "/opt/missing")
        self.db.execute("INSERT INTO projects VALUES ('duplicate','other-host',0)")
        self.db.execute("INSERT INTO project_roots VALUES ('duplicate','/opt/remote-ctf')")
        self.db.commit()
        with self.assertRaises(ValueError):
            bridge.TaskIndex(self.file, self.root / "other", "/opt/remote-ctf")

    def test_remote_directory_requires_the_same_challenge_owner(self):
        bridge.prepare_task(str(self.root), 'owned', 'c_first')
        bridge.prepare_task(str(self.root), 'owned', 'c_first')
        with self.assertRaises(ValueError):
            bridge.prepare_task(str(self.root), 'owned', 'c_second')
        other = self.root / 'tasks' / 'existing'
        other.mkdir(); (other / 'evidence.txt').write_text('keep', encoding='utf-8')
        with self.assertRaises(ValueError):
            bridge.prepare_task(str(self.root), 'existing', 'c_first')
        self.assertEqual((other / 'evidence.txt').read_text(encoding='utf-8'), 'keep')
        with self.assertRaises(ValueError):
            bridge.prepare_task(str(self.root), '../outside', 'c_first')

    def test_solved_resume_preserves_result_without_repeating_protocol(self):
        self.assertEqual(self.run_resumed_turn(solved=True), [('running', True), ('completed', True)])

    def test_model_flag_does_not_mark_the_remote_task_solved(self):
        updates = self.run_resumed_turn(text='FLAG: fixture_result\n' + 'following explanation ' * 200)
        self.assertEqual(updates[-1], ('completed', False))

    def test_new_remote_session_passes_its_reasoning_level_to_the_index(self):
        self.run_resumed_turn(resume=False, reasoning_level='low', expected_reasoning_level='low')

    def test_resumed_remote_session_repairs_its_index_reasoning_level(self):
        self.run_resumed_turn(resume=True, reasoning_level='low', expected_reasoning_level='low')

    def test_array_null_and_unrelated_notifications_do_not_abort_the_turn(self):
        events = []
        for value in ([], ['entry'], None, 'text', 1):
            events.append(dict(method='process/mcpTelemetry', params=value))
            events.append(dict(method='session/event', params=value))
            events.append(dict(method='session/event', params=dict(sessionId='sess_owned', type='model.streaming', payload=value)))
            events.append(dict(method='session/event', params=dict(sessionId='sess_owned', type=value)))
        self.assertEqual(self.run_resumed_turn(text='answer', events=events)[-1], ('completed', False))

    def test_only_assistant_text_is_forwarded(self):
        events = [dict(method='session/event', params=dict(sessionId='sess_owned', type='model.streaming', payload=dict(kind=kind, delta='private reasoning')))
                  for kind in ('thought_delta', 'reasoning_delta', 'tool_delta')]
        emitted = []
        self.run_resumed_turn(text='assistant answer', events=events, emitted=emitted)
        self.assertEqual([e for e in emitted if e[0] == 'text'], [('text', {'text': 'assistant answer'})])

    def test_failed_turn_signals_return_an_error_and_mark_the_index_failed(self):
        endings = [dict(method='session/event', params=dict(sessionId='sess_owned', type='turn.failed', payload=dict(error=dict(message='model unavailable')))),
                   dict(method='state.updated', params=dict(sessionId='sess_owned', reason='prompt_failed')),
                   dict(method='computer-use/operation-event', params=dict(sessionId='sess_owned', kind='turn-failed'))]
        for ending in endings:
            with self.subTest(method=ending['method']):
                for start_event in (None, False):
                    updates = self.run_resumed_turn(ending=ending, start_event=start_event, expected_error=RuntimeError)
                    self.assertEqual(updates[-1], ('error', False))

    def test_old_failure_is_ignored_until_resumed_turn_activity(self):
        self.assertEqual(self.run_resumed_turn(late_end=dict(method='session/event', params=dict(sessionId='sess_owned', type='turn.failed', payload=dict(error=dict(message='old failure')))))[-1], ('completed', False))

    def test_rpc_error_arrays_keep_the_original_error_instead_of_crashing_parser(self):
        client = bridge.Client.__new__(bridge.Client)
        client.serial = 0
        client.send = lambda message: None
        client.receive = lambda timeout: {'id': 1, 'error': ['model unavailable']}
        with self.assertRaisesRegex(RuntimeError, 'model unavailable'):
            client.call('session/setModel', {})

    def test_resumed_turn_ignores_old_completion_before_current_activity(self):
        for method, fields in [('session/event', dict(type='turn.completed')),
                               ('state.updated', dict(reason='prompt_completed')),
                               ('computer-use/operation-event', dict(kind='turn-completed'))]:
            with self.subTest(method=method):
                self.run_resumed_turn(text='current answer', late_end=dict(method=method, params=dict(sessionId='sess_owned', **fields)))

    def test_started_turn_can_finish_without_text_output(self):
        for method, fields in [('session/event', dict(type='turn.started')),
                               ('state.updated', dict(reason='prompt_started')),
                               ('computer-use/operation-event', dict(kind='turn-started'))]:
            with self.subTest(method=method):
                updates = self.run_resumed_turn(start_event=dict(method=method, params=dict(sessionId='sess_owned', **fields)))
                self.assertEqual(updates[-1], ('completed', False))

    def test_resumed_turn_can_use_stream_or_tool_activity_as_start_evidence(self):
        for event in [dict(method='session/event', params=dict(sessionId='sess_owned', type='tool.started')),
                      dict(method='session/event', params=dict(sessionId='sess_owned', type='model.streaming', payload=dict(kind='thought_delta', delta='thinking'))),
                      dict(method='computer-use/operation-event', params=dict(sessionId='sess_owned', kind='tool-started'))]:
            with self.subTest(event=event):
                self.assertEqual(self.run_resumed_turn(start_event=event)[-1], ('completed', False))
        self.assertEqual(self.run_resumed_turn(start_event=False, text='current answer')[-1], ('completed', False))

    def test_new_session_still_accepts_a_completion_without_start_or_text(self):
        self.assertEqual(self.run_resumed_turn(resume=False, start_event=False)[-1], ('completed', False))

    def test_custom_data_directory_owns_runtime_credentials_and_index(self):
        profile = self.root / 'profile'
        with patch.dict(bridge.os.environ, {'ZCODE_DATA_BASE_DIR': str(profile)}, clear=True), patch.object(bridge.pathlib.Path, 'home', return_value=self.root):
            self.run_resumed_turn(expected_index_file=profile / '.zcode/v2/tasks-index.sqlite')
            _, env = self.fake_runtime()
            config = profile / '.zcode/v2/provider_config.json'
            config.parent.mkdir(parents=True)
            config.write_text('{}', encoding='utf-8')
            health = runpy.run_path(str(pathlib.Path(__file__).parents[1] / 'remote/health.py'))
            with patch.object(bridge.shutil, 'which', return_value=str(self.root / 'install/zcode')):
                self.assertEqual(health['check']('zcode'), 'ready')
                with patch.dict(bridge.os.environ, {'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE': str(profile / 'missing.json')}):
                    self.assertEqual(health['check']('zcode'), 'unknown')
        self.assertEqual(env['ZCODE_PERSONAL_PROVIDER_CONFIG_FILE'], str(profile / '.zcode/v2/provider_config.json'))

    def test_explicit_provider_settings_do_not_inherit_another_cached_endpoint(self):
        cache = self.root / '.zcode/v2/runtime/provider/linux-x86_64/version/endpoint-fixture/zcode-builtin.json'
        cache.parent.mkdir(parents=True)
        cache.write_text('{}', encoding='utf-8')
        for key, value in [('ZCODE_BASE_URL', 'https://fixture.invalid'), ('ZCODE_PERSONAL_PROVIDER_CONFIG_FILE', 'custom.json'), ('ZCODE_ENV', 'test')]:
            with self.subTest(key=key), patch.dict(bridge.os.environ, {key: value}, clear=True):
                _, env = self.fake_runtime()
                self.assertNotIn('ZCODE_BUILTIN_PROVIDER_CONFIG_FILE', env)
                self.assertEqual(env[key], value)

    def fake_runtime(self):
        install = self.root / 'install'
        cli = install / 'resources/glm/zcode.cjs'
        cli.parent.mkdir(parents=True, exist_ok=True)
        cli.touch()
        with patch.object(bridge.pathlib.Path, 'home', return_value=self.root), patch.object(bridge.shutil, 'which', side_effect=lambda name: str(install / name)):
            return bridge.runtime()

    def run_resumed_turn(self, solved=False, text='', expected_index_file=None, expected_workspace_identity=None, resume=True, late_end=None, start_event=None, events=(), ending=None, expected_error=None, emitted=None, reasoning_level='high', expected_reasoning_level=None):
        updates, received = [], []

        class FakeIndex:
            workspace_key = expected_workspace_identity or '/opt/remote-ctf'
            workspace_identity = expected_workspace_identity
            def __init__(self, file, *_):
                if expected_index_file is not None:
                    assert file == expected_index_file, (file, expected_index_file)
            def verify_session(self, sid): pass
            def insert(self, *args):
                if expected_reasoning_level is not None:
                    assert args[-1] == expected_reasoning_level, args
            def update(self, sid, title, status, solved=False, thought_level=None):
                if expected_reasoning_level is not None:
                    assert thought_level == expected_reasoning_level, thought_level
                updates.append((status, solved))

        class FakeClient:
            def __init__(self, command, env, event): self.event = event
            def call(self, method, params):
                if method in ('session/create', 'session/resume') and expected_workspace_identity:
                    assert params['workspace'].get('workspaceIdentity') == expected_workspace_identity, params['workspace']
                if method == 'session/create':
                    return dict(session=dict(sessionId='sess_owned', traceId='trace'))
                if method == 'session/send' and late_end:
                    self.event(late_end)
                return {}
            def receive(self):
                assert not received, 'bridge did not finish the current turn'
                received.append(True)
                for event in events:
                    self.event(event)
                if start_event is not False:
                    self.event(start_event or dict(method='session/event', params=dict(sessionId='sess_owned', type='turn.started')))
                if text:
                    self.event(dict(method='session/event', params=dict(sessionId='sess_owned', type='model.streaming', payload=dict(kind='text_delta', delta=text))))
                self.event(ending or dict(method='session/event', params=dict(sessionId='sess_owned', type='turn.completed')))
            def close(self): pass

        options = dict(root=str(self.root), resume='sess_owned' if resume else None, title='task', model=dict(providerId='fixture', modelId='model', reasoningLevel=reasoning_level), mode='yolo', solved=solved)
        with patch.object(bridge, 'TaskIndex', FakeIndex), patch.object(bridge, 'Client', FakeClient), patch.object(bridge, 'runtime', return_value=([], {})), patch.object(bridge.sys, 'argv', ['bridge', json.dumps(options)]), patch.object(bridge.sys, 'stdin', io.StringIO('write notes')), patch.object(bridge, 'emit', side_effect=lambda kind, **fields: emitted.append((kind, fields)) if emitted is not None else None):
            if expected_error:
                with self.assertRaises(expected_error):
                    bridge.main()
            else:
                self.assertEqual(bridge.main(), 0)
        self.assertTrue(received, 'bridge must process the current turn before closing')
        return updates


class ClientTests(unittest.TestCase):
    def run_call(self, source, content):
        events, results, errors = [], [], []
        client = bridge.Client([bridge.sys.executable, '-I', '-u', '-c', source], None, events.append)

        def call():
            try:
                results.append(client.call('session/send', dict(content=content)))
            except Exception as error:
                errors.append(error)

        worker = threading.Thread(target=call, daemon=True)
        worker.start()
        try:
            worker.join(timeout=5)
            self.assertFalse(worker.is_alive(), 'backpressure must not leave the RPC blocked writing stdin')
            return events, results, errors
        finally:
            if client.proc.poll() is None:
                client.proc.kill()
                client.proc.wait(timeout=5)
            worker.join(timeout=5)
            client.close()

    def test_backpressure_unblocks_a_large_request_with_an_explicit_error(self):
        source = """
import json,sys
for i in range(300):
    print(json.dumps({'method':'event','params':{'index':i,'text':'x'*16384}}),flush=True)
request=json.loads(sys.stdin.readline())
print(json.dumps({'id':request['id'],'result':{'accepted':True}}),flush=True)
"""
        _, results, errors = self.run_call(source, 'p' * (4 * 1024 * 1024))
        self.assertEqual(results, [])
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], RuntimeError)
        self.assertIn('event queue overflow', str(errors[0]))

    def test_an_ordinary_burst_is_drained_without_losing_events(self):
        source = """
import json,sys
for i in range(300):
    print(json.dumps({'method':'event','params':{'index':i,'text':'x'*16384}}),flush=True)
request=json.loads(sys.stdin.readline())
print(json.dumps({'id':request['id'],'result':{'accepted':True}}),flush=True)
"""
        events, results, errors = self.run_call(source, 'small prompt')
        self.assertEqual(errors, [])
        self.assertEqual(results, [dict(accepted=True)])
        self.assertEqual([event['params']['index'] for event in events], list(range(300)))

    def test_unresponsive_child_cannot_block_stdin_forever(self):
        with patch.object(bridge.Client, 'WRITE_TIMEOUT', .2, create=True):
            _, results, errors = self.run_call('import time; time.sleep(10)', 'p' * (4 * 1024 * 1024))
        self.assertEqual(results, [])
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], TimeoutError)
        self.assertIn('write timeout', str(errors[0]))

    def test_disconnect_preserves_the_messages_in_a_full_queue(self):
        source = "import json\nfor i in range(256): print(json.dumps({'method':'event','params':{'index':i}}),flush=True)"
        events = []
        client = bridge.Client([bridge.sys.executable, '-I', '-u', '-c', source], None, events.append)
        try:
            client.proc.wait(timeout=5)
            deadline = time.monotonic() + 5
            while client.messages.qsize() < 256 and time.monotonic() < deadline:
                time.sleep(.01)
            self.assertEqual(client.messages.qsize(), 256)
            for _ in range(256):
                client.receive(timeout=.5)
            with self.assertRaisesRegex(RuntimeError, 'disconnected'):
                client.receive(timeout=.5)
            self.assertEqual([event['params']['index'] for event in events], list(range(256)))
        finally:
            client.close()


if __name__ == "__main__":
    unittest.main()
