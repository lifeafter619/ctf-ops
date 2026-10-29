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
  const app = vm.runInContext(source.slice(0, boundary) + '\n({store, zc, sessions, queue, indexer, server, INDEX_REQUIRED_COLS, makeFlagWindow, newChallenge, mirrorMeta, dispatchChallenge, stopChallenge, feedChallenge, turnStarted, turnCompleted, appendDelta, reconcile})', context);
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
      let text = '';
      res.setEncoding('utf8');
      res.on('data', data => { text += data; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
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
    assert.equal(db.prepare('SELECT title FROM tasks WHERE task_id=?').get(c.sessionId).title, 'indexed');
    c.status = 'solved'; c.flag = 'flag{owned}'; app.indexer.updateTask(c);
    assert.equal(db.prepare('SELECT cli_last_outcome FROM tasks WHERE task_id=?').get(c.sessionId).cli_last_outcome, 'completed');
    app.indexer.deleteTask(c);
    assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count, 2);
  } finally { db.close(); }
});
