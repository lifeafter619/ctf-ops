'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');

// Run the real server code against temporary files and a local protocol stub.
function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-console-test-'));
  const timers = new Set();
  const source = fs.readFileSync(path.join(__dirname, '..', 'console.js'), 'utf8');
  const boundary = source.lastIndexOf('\nstore.load();');
  assert.ok(boundary > 0);
  const context = vm.createContext({
    __dirname: root, Buffer, URL, console: { log() {}, error() {} }, process,
    require: name => name === 'os' ? { ...os, homedir: () => root } : require(name),
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout, setInterval: () => 0, clearInterval,
  });
  const app = vm.runInContext(source.slice(0, boundary) + '\n({store, zc, sessions, queue, indexer, server, INDEX_REQUIRED_COLS, makeFlagWindow, newChallenge, mirrorMeta, dispatchChallenge, stopChallenge, feedChallenge, turnStarted, turnCompleted, appendDelta, reconcile, correctStaleRunning, sseClients, sseSend, maybeStartIntel, maybeInjectIntel, intelQueue})', context);
  app.store.load();
  app.indexer.ok = false;
  app.zc.down = false;
  let next = 0;
  app.zc.req = async method => ({ result: method === 'session/create' ? { session: { sessionId: 'sess_test_' + (++next) } } : {} });
  app.add = title => {
    const c = app.newChallenge('web', title);
    fs.mkdirSync(path.join(root, 'tasks', c.dir));
    app.store.challenges.push(c);
    app.mirrorMeta(c);
    return c;
  };
  app.root = root;
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    app.server.closeAllConnections();
    if (app.server.listening) await new Promise(resolve => app.server.close(resolve));
    assert.equal(path.dirname(root), os.tmpdir());
    assert.ok(path.basename(root).startsWith('ctf-console-test-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return app;
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

async function api(app, method, pathname, body, token = app.store.config.token) {
  if (!app.server.listening) await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers: { Authorization: 'Bearer ' + token } }, res => {
      const chunks = [];
      res.on('data', data => chunks.push(data));
      res.on('end', () => {
        const bytes = Buffer.concat(chunks), text = bytes.toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, bytes, body: res.headers['content-type']?.includes('application/json') && text ? JSON.parse(text) : text });
      });
      if (res.headers['content-type']?.startsWith('text/event-stream')) { resolve({ status: res.statusCode }); req.destroy(); }
    });
    req.on('error', reject);
    req.setTimeout(1500, () => req.destroy(new Error('request timed out')));
    req.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : body === undefined ? undefined : JSON.stringify(body));
  });
}

test('SSE rejects clients without the current token', async t => {
  const app = harness(t);
  assert.equal((await api(app, 'GET', '/api/stream', undefined, 'invalid')).status, 401);
});

test('malformed request paths return 400 and leave the server alive', async t => {
  const app = harness(t);
  assert.equal((await api(app, 'GET', '/%ZZ')).status, 400);
  assert.equal((await api(app, 'GET', '/api/state')).status, 200);
});

test('JSON API rejects null and arrays as bad requests', async t => {
  const app = harness(t);
  for (const body of ['null', '[]']) assert.equal((await api(app, 'PUT', '/api/config', body)).status, 400);
});

test('invalid updates leave configuration and task directories unchanged', async t => {
  const app = harness(t);
  const c = app.add('original');
  const concurrency = app.store.config.maxConcurrent;
  assert.equal((await api(app, 'PUT', '/api/config', { maxConcurrent: 1, defaultMode: 'invalid' })).status, 400);
  assert.equal(app.store.config.maxConcurrent, concurrency);
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'renamed', mode: 'invalid' })).status, 400);
  assert.equal(c.title, 'original');
  assert.ok(fs.existsSync(path.join(app.root, 'tasks', 'original')));
});

test('flag detection waits for a complete line and flushes at turn end', t => {
  const app = harness(t);
  const flags = app.makeFlagWindow('flag\\{[^}]+\\}');
  assert.equal(flags.feed('FLAG: flag{par').filter(hit => hit.kind === 'flag').length, 0);
  const hits = flags.feed('tial}\n');
  assert.equal(hits.filter(hit => hit.kind === 'flag').length, 1);
  assert.equal(hits.find(hit => hit.kind === 'flag').value, 'flag{partial}');
  const c = app.add('no-newline');
  c.sessionId = 'sess_flush'; c.status = 'running';
  app.sessions.set(c.sessionId, { rb: { push() {} }, flagwin: app.makeFlagWindow('flag\\{[^}]+\\}'), turnOpen: true });
  app.appendDelta(c, 'FLAG: flag{final}');
  app.turnCompleted(c);
  assert.equal(c.flag, 'flag{final}');
});

test('two short turns complete while duplicate end signals are ignored', async t => {
  const app = harness(t);
  const c = app.add('short-turns');
  await app.dispatchChallenge(c, true);
  app.turnStarted(c); app.turnCompleted(c); app.turnCompleted(c);
  assert.equal(c.timeline.filter(e => e.event === 'turn-completed').length, 1);
  c.status = 'running'; app.turnStarted(c); app.turnCompleted(c);
  assert.equal(c.status, 'idle');
  assert.equal(c.timeline.filter(e => e.event === 'turn-completed').length, 2);
});

test('pending session creation occupies one slot and queues the next task', async t => {
  const app = harness(t);
  app.store.config.maxConcurrent = 1;
  const gate = deferred();
  const original = app.zc.req;
  app.zc.req = async (method, ...args) => { if (method === 'session/create') await gate.promise; return original(method, ...args); };
  const first = app.add('first'), second = app.add('second');
  const dispatch = app.dispatchChallenge(first, true);
  const secondDispatch = app.dispatchChallenge(second, true);
  await Promise.resolve();
  gate.resolve(); await dispatch;
  const result = await secondDispatch;
  assert.equal(result.queued, true);
  assert.equal(second.status, 'queued');
});

test('initializing a new session preserves the last durable task state', async t => {
  const app = harness(t);
  const c = app.add('durable-dispatch');
  c.status = 'solved'; c.sessionId = 'sess_previous'; c.flag = 'flag{previous}';
  const gate = deferred(), original = app.zc.req;
  app.zc.req = async (method, ...args) => { if (method === 'session/create') await gate.promise; return original(method, ...args); };
  const dispatch = app.dispatchChallenge(c, true);
  app.store._save('challenges.json', app.store.challenges);
  const saved = JSON.parse(fs.readFileSync(path.join(app.root, 'data', 'challenges.json'), 'utf8'))[0];
  gate.resolve(); await dispatch;
  assert.equal(saved.status, 'solved');
  assert.equal(saved.sessionId, 'sess_previous');
  assert.equal(saved.flag, 'flag{previous}');
});

test('startup recovery frees a legacy running task without a session', async t => {
  const app = harness(t);
  const c = app.add('missing-session'); c.status = 'running';
  await app.reconcile();
  assert.equal(c.status, 'draft');
});

test('reconciliation keeps terminal statuses when sessions are dead', async t => {
  const app = harness(t);
  app.zc.subscribe = async () => { throw new Error('no such session'); };
  const solved = app.add('won-then-restart'); solved.sessionId = 'sess_won'; solved.status = 'solved'; solved.flag = 'flag{won}';
  const running = app.add('lost-mid-turn'); running.sessionId = 'sess_lost'; running.status = 'running';
  await app.reconcile();
  assert.equal(solved.status, 'solved');
  assert.equal(solved.flag, 'flag{won}');
  assert.ok(!solved.timeline.some(e => e.event === 'reconcile-dead'));
  assert.equal(running.status, 'interrupted');
});

test('duplicate dispatch is rejected during model precheck', async t => {
  const app = harness(t);
  const gate = deferred();
  const original = app.zc.req;
  app.zc.req = async (method, ...args) => { if (method === 'provider/testModelConnectivity') await gate.promise; return original(method, ...args); };
  const c = app.add('duplicate');
  const first = app.dispatchChallenge(c, false);
  const duplicate = app.dispatchChallenge(c, true);
  const result = await duplicate.then(() => 'accepted', e => e.status);
  gate.resolve(); await first;
  assert.equal(result, 409);
});

test('events preceding session/send response are retained', async t => {
  const app = harness(t);
  const c = app.add('early-events');
  const original = app.zc.req;
  app.zc.req = async (method, params, ...args) => {
    if (method === 'session/send') {
      app.zc.notifyHandler({ method: 'session/event', params: { sessionId: params.sessionId, type: 'turn.started' } });
      app.zc.notifyHandler({ method: 'session/event', params: { sessionId: params.sessionId, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'FLAG: flag{early}\n' } } });
      app.zc.notifyHandler({ method: 'session/event', params: { sessionId: params.sessionId, type: 'turn.completed' } });
    }
    return original(method, params, ...args);
  };
  await app.dispatchChallenge(c, true);
  assert.equal(c.status, 'solved'); assert.equal(c.flag, 'flag{early}');
});

test('a solved task still running holds its concurrency slot', async t => {
  const app = harness(t);
  app.store.config.maxConcurrent = 1;
  const first = app.add('solving'), second = app.add('waiting');
  await app.dispatchChallenge(first, true); app.turnStarted(first);
  app.appendDelta(first, 'FLAG: flag{running}\n');
  assert.equal((await app.dispatchChallenge(second, true)).queued, true);
});

test('flags survive large output chunks and produce one timeline entry', async t => {
  const app = harness(t);
  const c = app.add('large-output');
  await app.dispatchChallenge(c, true);
  app.appendDelta(c, 'FLAG: flag{large}\n' + 'output\n'.repeat(100));
  assert.equal(c.flag, 'flag{large}');
  assert.equal(c.timeline.filter(e => e.event === 'flag').length, 1);
});

test('an aborted replacement upload preserves the previous attachment', async t => {
  const app = harness(t);
  const c = app.add('aborted-upload');
  const pathname = '/api/challenges/' + c.id + '/attachments?name=source.txt';
  assert.equal((await api(app, 'PUT', pathname, 'original')).status, 200);
  await new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: app.server.address().port, method: 'PUT', path: pathname,
      headers: { Authorization: 'Bearer ' + app.store.config.token, 'Content-Length': 1000 } });
    req.on('error', resolve);
    req.write('partial');
    setTimeout(() => { req.destroy(); resolve(); }, 30);
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fs.readFileSync(path.join(app.root, c.attachments[0].diskPath), 'utf8'), 'original');
  assert.equal(fs.readdirSync(path.join(app.root, 'tasks', c.dir)).filter(name => name.startsWith('.upload-')).length, 0);
});

test('failed subscription aborts dispatch and preserves previous task state', async t => {
  const app = harness(t);
  const c = app.add('subscribe-error');
  c.flag = 'flag{previous}'; c.status = 'solved';
  const original = app.zc.req;
  app.zc.req = async (method, ...args) => method === 'session/subscribe' ? { error: { code: -1, message: 'no such session' } } : original(method, ...args);
  await assert.rejects(app.dispatchChallenge(c, true));
  assert.equal(c.status, 'solved'); assert.equal(c.flag, 'flag{previous}');
  assert.equal(app.sessions.size, 0);
});

test('redispatch clears the flag belonging to the previous session', async t => {
  const app = harness(t);
  const c = app.add('redispatch'); c.status = 'solved'; c.flag = 'flag{old}';
  await app.dispatchChallenge(c, true);
  assert.equal(c.flag, null);
});

test('a failed stop request keeps the running task in its slot', async t => {
  const app = harness(t);
  const c = app.add('stop-failure');
  await app.dispatchChallenge(c, true);
  app.zc.req = async () => ({ error: { message: 'stop rejected', code: -1 } });
  await assert.rejects(app.stopChallenge(c));
  assert.equal(c.status, 'running');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
});

test('failed continuation frees its slot and drains the waiting queue', async t => {
  const app = harness(t);
  app.store.config.maxConcurrent = 1;
  const first = app.add('feed-failure'), second = app.add('feed-waiting');
  await app.dispatchChallenge(first, true); app.turnCompleted(first);
  const entered = deferred(), release = deferred(), original = app.zc.req;
  app.zc.req = async (method, params, ...args) => {
    if (method === 'session/send' && params.sessionId === first.sessionId) {
      entered.resolve(); await release.promise; throw new Error('send unavailable');
    }
    return original(method, params, ...args);
  };
  const feed = app.feedChallenge(first, 'continue');
  await entered.promise;
  assert.equal((await app.dispatchChallenge(second, true)).queued, true);
  release.resolve(); await assert.rejects(feed);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.status, 'idle');
  assert.equal(second.status, 'running');
});

test('model precheck failures retain the force-dispatch hint', async t => {
  const app = harness(t);
  const c = app.add('precheck');
  app.zc.req = async () => ({ result: { ok: false } });
  const result = await api(app, 'POST', '/api/challenges/' + c.id + '/dispatch', {});
  assert.equal(result.status, 400); assert.equal(result.body.precheck, true);
});

test('renaming keeps sanitized attachment filenames', async t => {
  const app = harness(t);
  const c = app.add('attachment');
  const upload = await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=100%25.txt', 'payload');
  assert.equal(upload.status, 200); assert.equal(c.attachments[0].origName, '100%.txt');
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'renamed' })).status, 200);
  assert.ok(fs.existsSync(path.join(app.root, c.attachments[0].diskPath)));
});

test('attachments cannot overwrite console metadata or logs', async t => {
  const app = harness(t);
  const c = app.add('reserved-files');
  for (const name of ['meta.json', 'SESSION.LOG', 'CON.txt', 'NUL']) {
    assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=' + name, 'payload')).status, 400);
  }
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'meta.json'), 'utf8')));
});

test('uploads wait until dispatch initialization or queueing finishes', async t => {
  const app = harness(t);
  const c = app.add('dispatch-upload');
  const gate = deferred(), original = app.zc.req;
  app.zc.req = async (method, ...args) => { if (method === 'session/create') await gate.promise; return original(method, ...args); };
  const dispatch = app.dispatchChallenge(c, true);
  const pathname = '/api/challenges/' + c.id + '/attachments?name=payload.bin';
  const result = await api(app, 'PUT', pathname, 'payload');
  gate.resolve(); await dispatch;
  assert.equal(result.status, 409);
  c.status = 'queued';
  assert.equal((await api(app, 'PUT', pathname, 'payload')).status, 409);
});

test('corrupt persistence fails visibly instead of replacing saved tasks', t => {
  const app = harness(t);
  const file = path.join(app.root, 'data', 'challenges.json');
  fs.writeFileSync(file, '{corrupt');
  assert.throws(() => app.store.load());
  assert.equal(fs.readFileSync(file, 'utf8'), '{corrupt');
});

test('index backup contains committed WAL rows and fails closed', t => {
  const app = harness(t);
  const dbPath = path.join(app.root, '.zcode', 'v2', 'tasks-index.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE tasks (task_id TEXT); INSERT INTO tasks VALUES (\'session_native\')');
    app.indexer._backup();
    const backups = fs.readdirSync(path.join(app.root, 'data', 'index-backups'));
    const snapshot = new DatabaseSync(path.join(app.root, 'data', 'index-backups', backups[0]), { readOnly: true });
    try { assert.equal(snapshot.prepare('SELECT task_id FROM tasks').get().task_id, 'session_native'); } finally { snapshot.close(); }
    for (const backup of backups) fs.unlinkSync(path.join(app.root, 'data', 'index-backups', backup));
    fs.rmdirSync(path.join(app.root, 'data', 'index-backups'));
    assert.throws(() => app.indexer._backup());
  } finally { db.close(); }
});

test('index mutations preserve native rows and update only exact sess_ IDs', t => {
  const app = harness(t);
  const dbPath = path.join(app.root, '.zcode', 'v2', 'tasks-index.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE tasks (' + app.INDEX_REQUIRED_COLS.map(name => name + ' TEXT' + (name === 'task_id' ? ' PRIMARY KEY' : '')).join(',') + ')');
    db.prepare('INSERT INTO tasks (task_id,title,project_id,workspace_key,workspace_path) VALUES (?,?,?,?,?)').run('session_native', 'native', 'project', app.root, app.root);
    db.prepare('INSERT INTO tasks (task_id,title) VALUES (?,?)').run('sessXforeign', 'foreign');
    app.indexer.ok = null;
    const c = app.add('indexed');
    for (const id of ['session_native', 'sessXforeign']) {
      c.sessionId = id;
      app.indexer.insertTask(c, id, '', 'fixture/model');
      app.indexer.updateTask(c);
      app.indexer.deleteTask(c);
    }
    assert.equal(db.prepare('SELECT title FROM tasks WHERE task_id=?').get('session_native').title, 'native');
    assert.equal(db.prepare('SELECT title FROM tasks WHERE task_id=?').get('sessXforeign').title, 'foreign');
    c.sessionId = 'sess_owned'; c.status = 'running';
    app.indexer.insertTask(c, c.sessionId, '', 'fixture/model');
    assert.equal(db.prepare('SELECT title FROM tasks WHERE task_id=?').get(c.sessionId).title, 're-indexed-解题中');
    assert.equal(db.prepare('SELECT cli_title_source FROM tasks WHERE task_id=?').get(c.sessionId).cli_title_source, 'custom');
    c.status = 'solved'; c.flag = 'flag{owned}'; app.indexer.updateTask(c);
    assert.equal(db.prepare('SELECT cli_last_outcome FROM tasks WHERE task_id=?').get(c.sessionId).cli_last_outcome, 'completed');
    app.indexer.deleteTask(c);
    assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count, 2);
  } finally { db.close(); }
});

test('moving a task preserves files, fields and its previous session', async t => {
  const app = harness(t), c = app.add('transfer');
  c.extra = { target: 'local target', clue: 'keep me' }; c.sessionId = 'sess_previous'; c.flag = 'flag{keep}'; c.status = 'idle'; c.variantId = 'local-only';
  await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=source.zip', 'source');
  const before = { id: c.id, dir: c.dir, sessionId: c.sessionId, flag: c.flag, diskPath: c.attachments[0].diskPath };
  const r = await api(app, 'PUT', '/api/challenges/' + c.id, { boardId: 'misc' });
  assert.equal(r.status, 200); assert.equal(c.boardId, 'misc'); assert.equal(c.variantId, null);
  for (const key of ['id', 'dir', 'sessionId', 'flag']) assert.equal(c[key], before[key]);
  assert.equal(c.extra.clue, 'keep me'); assert.equal(c.extra.target, 'local target');
  assert.equal(c.attachments[0].diskPath, before.diskPath);
  assert.equal(JSON.parse(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'meta.json'), 'utf8')).board, 'Misc');
  assert.equal((await api(app, 'DELETE', '/api/boards/web')).status, 200);
});

test('editing destination fields preserves values from the original board', async t => {
  const app = harness(t), c = app.add('round-trip-transfer');
  c.extra = { target: 'original target', clue: 'original clue' };
  app.store.boards.find(b => b.id === 'misc').fields = [{ key: 'note', label: 'Note' }];
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { boardId: 'misc' })).status, 200);
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { extra: { note: 'new note' } })).status, 200);
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { boardId: 'web' })).status, 200);
  assert.equal(c.extra.target, 'original target'); assert.equal(c.extra.clue, 'original clue');
  assert.equal(c.extra.note, 'new note');
});

test('invalid task transfers validate before changing any task fields', async t => {
  const app = harness(t), c = app.add('invalid-transfer');
  app.store.boards.find(b => b.id === 'misc').fields.push({ key: 'required', label: 'Required', required: true });
  for (const body of [{ boardId: 'missing', title: 'changed' }, { boardId: 'misc', title: 'changed' }]) {
    assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, body)).status, 400);
    assert.equal(c.boardId, 'web'); assert.equal(c.title, 'invalid-transfer');
  }
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { boardId: 'misc', extra: { required: 'set' } })).status, 200);
});

test('active and queued tasks cannot move to another board', async t => {
  const app = harness(t), c = app.add('active-transfer');
  for (const status of ['running', 'queued']) {
    c.status = status;
    assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { boardId: 'misc' })).status, 409);
    assert.equal(c.boardId, 'web');
  }
});

test('board ordering validates first and persists a valid order', async t => {
  const app = harness(t);
  for (const order of [0, 7, 1.5, 'invalid']) {
    const r = await api(app, 'PUT', '/api/boards/web', { name: 'changed', order });
    assert.equal(r.status, 400); assert.equal(app.store.boards[0].name, 'Web');
  }
  assert.equal((await api(app, 'PUT', '/api/boards/misc', { order: 1 })).status, 200);
  assert.equal(app.store.boards[0].id, 'misc');
  assert.equal(app.store.boards[1].id, 'web');
});

test('state restores a bounded UTF-8 log tail before and after reconciliation', async t => {
  const app = harness(t), c = app.add('restored-log');
  const log = 'start\n' + '中文🙂'.repeat(12000) + '\nFLAG: flag{restored}\n';
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), log);
  c.sessionId = 'sess_restored'; c.status = 'idle';
  for (let i = 0; i < 2; i++) {
    const r = await api(app, 'GET', '/api/state');
    const tail = r.body.challenges.find(task => task.id === c.id).logTail;
    assert.equal(tail, log.slice(-8000)); assert.ok(!tail.includes('\ufffd'));
    await app.reconcile();
    assert.equal(c.status, 'idle'); assert.equal(c.flag, null);
    assert.equal(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'utf8'), log);
  }
});

test('authenticated downloads return exact log and binary attachment bytes', async t => {
  const app = harness(t), c = app.add('download');
  const log = 'Log 中文\nFLAG: flag{download}\n';
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), log);
  const binary = Buffer.from([0, 255, 195, 0, 10]);
  await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=' + encodeURIComponent('附件.zip'), binary);
  for (const [pathname, content, filename] of [
    ['/api/challenges/' + c.id + '/log', Buffer.from(log), 'download-session.log'],
    ['/api/challenges/' + c.id + '/attachments/0', binary, '附件.zip'],
  ]) {
    assert.equal((await api(app, 'GET', pathname, undefined, 'invalid')).status, 401);
    const r = await api(app, 'GET', pathname);
    assert.equal(r.status, 200); assert.deepEqual(r.bytes, content);
    assert.ok(r.headers['content-disposition'].includes(encodeURIComponent(filename)));
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal((await api(app, 'HEAD', pathname)).status, 200);
  }
});

test('long Unicode attachment names remain downloadable after truncation', async t => {
  const app = harness(t), c = app.add('unicode-download');
  const name = 'a' + '🙂'.repeat(60) + '.txt';
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=' + encodeURIComponent(name), 'content')).status, 200);
  assert.ok(c.attachments[0].origName.isWellFormed());
  const r = await api(app, 'GET', '/api/challenges/' + c.id + '/attachments/0');
  assert.equal(r.status, 200); assert.equal(r.body, 'content');
});

test('downloads reject missing files and attachment paths outside a task', async t => {
  const app = harness(t), c = app.add('download-boundary');
  assert.equal((await api(app, 'GET', '/api/challenges/' + c.id + '/log')).status, 404);
  assert.equal((await api(app, 'GET', '/api/challenges/' + c.id + '/attachments/0')).status, 404);
  fs.writeFileSync(path.join(app.root, 'private.txt'), 'private');
  c.attachments.push({ origName: 'private.txt', diskPath: 'private.txt' });
  assert.equal((await api(app, 'GET', '/api/challenges/' + c.id + '/attachments/0')).status, 403);
});

test('downloads reject Windows junctions leading outside the task directory', async t => {
  const app = harness(t), c = app.add('junction-download');
  const outside = path.join(app.root, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'private.bin'), 'private');
  const junction = path.join(app.root, 'tasks', c.dir, 'linked');
  fs.symlinkSync(outside, junction, 'junction');
  c.attachments.push({ origName: 'private.bin', diskPath: `tasks/${c.dir}/linked/private.bin` });
  assert.equal((await api(app, 'GET', '/api/challenges/' + c.id + '/attachments/0')).status, 403);
});

test('one unsafe log path cannot prevent other tasks from loading', async t => {
  const app = harness(t), c = app.add('unsafe-log'), good = app.add('safe-log');
  fs.writeFileSync(path.join(app.root, 'tasks', good.dir, 'session.log'), 'safe output');
  const outside = path.join(app.root, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'session.log'), 'private'); c.dir = '../outside';
  const r = await api(app, 'GET', '/api/state');
  assert.equal(r.status, 200);
  assert.equal(r.body.challenges.find(task => task.id === good.id).logTail, 'safe output');
  assert.equal(r.body.challenges.find(task => task.id === c.id).logTail, '');
  assert.ok(r.body.challenges.find(task => task.id === c.id).logError);
  assert.equal((await api(app, 'GET', '/api/challenges/' + c.id + '/log')).status, 403);
});

test('one unsafe log cannot block session reconciliation or queue recovery', async t => {
  const app = harness(t), bad = app.add('unsafe-recovery'), good = app.add('safe-recovery'), queued = app.add('queued-recovery');
  const outside = path.join(app.root, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'session.log'), 'private');
  bad.dir = '../outside'; bad.sessionId = 'sess_bad'; bad.status = 'idle';
  good.sessionId = 'sess_good'; good.status = 'idle'; queued.status = 'queued';
  await assert.doesNotReject(app.reconcile());
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(app.sessions.has(good.sessionId)); assert.equal(queued.status, 'running');
  const r = await api(app, 'GET', '/api/state');
  assert.ok(r.body.challenges.find(c => c.id === bad.id).logError);
  assert.equal(app.sessions.get(bad.sessionId).rb.tail(8000), '');
  bad.dir = 'unsafe-recovery';
  fs.writeFileSync(path.join(app.root, 'tasks', bad.dir, 'session.log'), 'repaired output');
  const recovered = (await api(app, 'GET', '/api/state')).body.challenges.find(c => c.id === bad.id);
  assert.ok(!recovered.logError); assert.equal(recovered.logTail, 'repaired output');
});

test('stopping a task while app-server is down lands the state locally', async t => {
  const app = harness(t), c = app.add('offline-stop');
  c.sessionId = 'sess_offline'; c.status = 'running';
  const original = app.zc.req;
  app.zc.req = async () => { throw { code: 'PROC_DOWN', message: 'app-server 未运行' }; };
  await app.stopChallenge(c);
  app.zc.req = original;
  assert.equal(c.status, 'failed');
  assert.ok(c.timeline.some(e => e.event === 'stopped'));
});

test('SSE drops clients once their write buffer exceeds the bound', t => {
  const app = harness(t);
  const dead = { socket: { writableLength: 5 * 1024 * 1024 }, write() {}, destroyed: false, destroy() { this.destroyed = true; } };
  const alive = { socket: { writableLength: 0 }, bytes: 0, write(d) { this.bytes += d.length; }, destroyed: false, destroy() { this.destroyed = true; } };
  app.sseClients.add(dead); app.sseClients.add(alive);
  app.sseSend({ type: 'refresh' });
  assert.equal(app.sseClients.has(dead), false);
  assert.equal(dead.destroyed, true);
  assert.equal(app.sseClients.has(alive), true);
  app.sseSend({ type: 'refresh' });
  assert.ok(alive.bytes > 0);
  alive.write = () => { throw new Error('socket gone'); };
  app.sseSend({ type: 'refresh' });
  assert.equal(app.sseClients.has(alive), false);
});

test('repeated index writes within the window reuse one backup snapshot', t => {
  const app = harness(t);
  const dbPath = path.join(app.root, '.zcode', 'v2', 'tasks-index.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  const dir = path.join(app.root, 'data', 'index-backups');
  try {
    db.exec('CREATE TABLE tasks (' + app.INDEX_REQUIRED_COLS.map(name => name + ' TEXT').join(',') + ')');
    app.indexer.ok = null;
    const c = app.add('backup-throttle');
    c.sessionId = 'sess_backup'; c.status = 'running';
    app.indexer.insertTask(c, c.sessionId, '', 'fixture/model');
    c.status = 'idle'; app.indexer.updateTask(c);
    c.status = 'solved'; c.flag = 'flag{throttled}'; app.indexer.updateTask(c);
    assert.equal(fs.readdirSync(dir).length, 1);
    app.indexer._lastBackupAt = 0; // 窗口过后恢复每次写前备份
    app.indexer.updateTask(c);
    assert.equal(fs.readdirSync(dir).length, 2);
  } finally { db.close(); }
});

test('feeding into an externally running turn adopts it instead of rolling back', async t => {
  const app = harness(t), c = app.add('external-feed');
  await app.dispatchChallenge(c, true);
  app.turnCompleted(c); // idle,本地无回合
  const original = app.zc.req;
  app.zc.req = async () => ({ error: { code: -32010, message: 'session already running a turn' } });
  await assert.rejects(app.feedChallenge(c, 'hello'), e => e.status === 409);
  app.zc.req = original;
  assert.equal(c.status, 'running');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
  assert.ok(c.timeline.some(e => e.event === 'external-turn'));
});

test('stale running cards are corrected even when no local turn is open', t => {
  const app = harness(t);
  const stale = (name, turnOpen) => {
    const c = app.add(name);
    c.sessionId = 'sess_stale_' + c.id; c.status = 'running';
    app.sessions.set(c.sessionId, { rb: { push() {} }, flagwin: app.makeFlagWindow('nope'), turnOpen, seenEventAt: Date.now() - 200000 });
    c._reconciledAt = Date.now() - 200000;
    return c;
  };
  const closed = stale('stale-closed', false), open = stale('stale-open', true);
  const fresh = stale('fresh-running', true);
  fresh._reconciledAt = Date.now();
  app.correctStaleRunning();
  assert.equal(closed.status, 'idle');
  assert.equal(open.status, 'idle');
  assert.ok(open.timeline.some(e => e.event === 'turn-completed'));
  assert.equal(fresh.status, 'running');
});

test('a full queue accepts tasks without a connectivity precheck', async t => {
  const app = harness(t);
  app.store.config.maxConcurrent = 1;
  const first = app.add('occupy'), second = app.add('queued-no-precheck');
  await app.dispatchChallenge(first, true); app.turnStarted(first);
  let prechecks = 0; const original = app.zc.req;
  app.zc.req = async (method, ...args) => { if (method === 'provider/testModelConnectivity') prechecks++; return original(method, ...args); };
  assert.equal((await app.dispatchChallenge(second, false)).queued, true);
  app.zc.req = original;
  assert.equal(second.status, 'queued');
  assert.equal(prechecks, 0);
});

test('the console page ships clickjacking and referrer hardening headers', async t => {
  const app = harness(t);
  const pageFile = path.join(app.root, 'console.html');
  fs.copyFileSync(path.join(__dirname, '..', 'console.html'), pageFile);
  const first = await api(app, 'GET', '/');
  assert.equal(first.status, 200);
  assert.equal(first.headers['x-frame-options'], 'DENY');
  assert.equal(first.headers['referrer-policy'], 'no-referrer');
  assert.ok(first.body.includes('<!DOCTYPE html>'));
  assert.equal((await api(app, 'GET', '/')).body, first.body); // mtime 未变走缓存
  fs.writeFileSync(pageFile, first.body.replace('<title>', '<title>改'));
  assert.ok((await api(app, 'GET', '/')).body.includes('<title>改')); // mtime 变更后重读
});

test('untracked log tails refresh when the file grows on disk', async t => {
  const app = harness(t), c = app.add('tail-cache');
  const logPath = path.join(app.root, 'tasks', c.dir, 'session.log');
  const read = async () => (await api(app, 'GET', '/api/state')).body.challenges.find(x => x.id === c.id).logTail;
  fs.writeFileSync(logPath, 'first\n');
  assert.equal(await read(), 'first\n');
  fs.appendFileSync(logPath, 'second\n');
  assert.equal(await read(), 'first\nsecond\n');
});

// --- 情报路(intel) ---

test('intel session flag output never marks the challenge solved', async t => {
  const app = harness(t), c = app.add('intel-flag');
  await app.dispatchChallenge(c, true);
  c.intelSessionId = 'sess_intel1';
  app.sessions.set('sess_intel1', { challengeId: c.id, rb: { push() {} }, flagwin: app.makeFlagWindow(app.store.config.flagRegex), turnOpen: true, intel: true, intelDone: false });
  // writeup 正文里的 FLAG 行绝不能触发 solved
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: 'sess_intel1', type: 'model.streaming', payload: { kind: 'text_delta', delta: 'writeup says FLAG: flag{leaked}\n' } } });
  assert.equal(c.flag, null);
  // intel 回合结束不驱动主状态机(主回合仍 open),只落 intel-ready 时间线
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: 'sess_intel1', type: 'turn.completed' } });
  assert.equal(c.status, 'running');
  assert.ok(c.timeline.some(e => e.event === 'intel-ready'));
  // 主会话通道不受影响:仍能正常识别真 flag
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'FLAG: flag{real}\n' } } });
  assert.equal(c.flag, 'flag{real}');
});

test('intel findings are auto-fed once the main turn goes idle', async t => {
  const app = harness(t), c = app.add('intel-inject');
  await app.dispatchChallenge(c, true);
  app.store.config.intelEnabled = true;
  c.intelSessionId = 'sess_intel2';
  app.sessions.set('sess_intel2', { challengeId: c.id, rb: { push() {} }, flagwin: app.makeFlagWindow('x'), turnOpen: false, intel: true, intelDone: true });
  const sends = []; const original = app.zc.req;
  app.zc.req = async (method, params) => { if (method === 'session/send') sends.push(params); return original(method, params); };
  app.turnCompleted(c); // 主回合结束进 idle → intel 已就绪 → 自动注入
  assert.equal(sends.length, 1);
  assert.ok(sends[0].content.includes('intel.md'), 'injected feed must point at intel.md');
  assert.equal(c.intelInjected, true);
  assert.equal(c.status, 'running');
  app.turnCompleted(c); // 注入回合结束,不得二次注入
  assert.equal(sends.length, 1);
});

test('enabling intel starts a parallel retrieval session on dispatch', async t => {
  const app = harness(t);
  app.store.config.intelEnabled = true;
  const sends = []; const original = app.zc.req;
  app.zc.req = async (method, params) => { if (method === 'session/send') sends.push(params.content); return original(method, params); };
  const c = app.add('intel-dispatch');
  await app.dispatchChallenge(c, true);
  await new Promise(r => setTimeout(r, 10)); // maybeStartIntel 是 fire-and-forget,等 create 微任务落地
  assert.ok(c.intelSessionId && c.intelSessionId.startsWith('sess_'), 'intel session must be created');
  assert.ok(sends.some(s => s.includes('原型题检索')), 'intel prompt must be sent');
  assert.ok(c.timeline.some(e => e.event === 'intel-started'));
  // 小闸(≤2):第三题的 intel 路排队等待
  const second = app.add('intel-queued-a');
  await app.dispatchChallenge(second, true);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(app.intelQueue.length, 0, 'two intel sessions run concurrently');
  const third = app.add('intel-queued-b');
  await app.dispatchChallenge(third, true);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(app.intelQueue.length, 1, 'third intel dispatch must queue while two are active');
});


