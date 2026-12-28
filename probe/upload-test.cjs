'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
const harness = new Function('require', '__dirname', source.slice(0, source.indexOf("test('operator candidates")) + '\nreturn harness;')(require, __dirname);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const checksum = data => require('node:crypto').createHash('sha256').update(data).digest('hex');
const descriptor = (name, data) => ({ name, size: data.length, hashes: data.length ? [checksum(data)] : [] });
async function setup(t) {
  const app = harness(t), c = app.add('upload-fixture');
  c.executor = 'fixture';
  const cfg = { id: 'fixture', host: 'fixture.invalid', user: 'fixture', engines: ['zcode'], maxSlots: 4, remoteRoot: '/fixture' };
  app.store.config.executors = [cfg];
  const ex = new app.RemoteCliExecutor(cfg); app.remoteExecutors.set(cfg.id, ex);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + app.server.address().port;
  const request = async (method, suffix, body) => {
    const response = await fetch(url + '/api/challenges/' + c.id + suffix, { method, headers: { Authorization: 'Bearer ' + app.store.config.token }, body });
    return { status: response.status, body: await response.json() };
  };
  return { app, c, ex, request };
}

test('resumable protocol persists pending uploads, blocks routing and commits parallel files', async t => {
  const { app, c, request } = await setup(t); c.executor = 'local';
  const inputs = ['one', 'two'].map(value => Buffer.from(value));
  const sessions = await Promise.all(inputs.map((data, i) => request('POST', '/uploads', JSON.stringify(descriptor(i + '.bin', data)))));
  for (const result of sessions) assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal((await request('POST', '/dispatch', '{}')).status, 409);
  assert.equal((await request('PUT', '', JSON.stringify({ title: 'renamed' }))).status, 409);
  assert.equal((await request('PUT', '/attachments?name=raw.bin', 'raw')).status, 409);
  const ids = sessions.map(r => r.body.upload.id);
  await Promise.all(ids.map(async (id, i) => {
    assert.equal((await request('PUT', '/uploads/' + id + '?offset=0', inputs[i])).status, 200);
    assert.equal((await request('PUT', '/uploads/' + id + '?offset=0', inputs[i])).status, 200);
    assert.equal((await request('POST', '/uploads/' + id + '/complete', '{}')).status, 200);
  }));
  assert.equal(c.attachments.length, 2);
  for (const a of c.attachments) assert.equal(fs.readFileSync(path.resolve(app.root, a.diskPath), 'utf8'), inputs[+a.origName[0]].toString());
  assert.equal((await request('POST', '/uploads/' + ids[0] + '/complete', '{}')).status, 200, 'lost completion response is retryable');
});

test('resumable remote completion retries retained local bytes and only syncs selected file', async t => {
  const { c, ex, request } = await setup(t);
  const data = Buffer.from('bytes'), init = await request('POST', '/uploads', JSON.stringify(descriptor('input.bin', data)));
  assert.equal(init.status, 200, JSON.stringify(init.body));
  const id = init.body.upload.id;
  assert.equal((await request('PUT', '/uploads/' + id + '?offset=0', data)).status, 200);
  ex.prepareWorkspace = async (_card, names) => { assert.deepEqual(Array.from(names), ['input.bin']); throw new Error('fixture disconnected'); };
  assert.equal((await request('POST', '/uploads/' + id + '/complete', '{}')).status, 502);
  assert.equal((await request('GET', '/uploads/' + id)).body.upload.offset, data.length);
  ex.prepareWorkspace = async () => {};
  assert.equal((await request('POST', '/uploads/' + id + '/complete', '{}')).status, 200);
  assert.equal(c.attachmentSyncError, undefined);
});

test('resumable checksum failure and cancellation never expose replacement bytes', async t => {
  const { app, c, request } = await setup(t); c.executor = 'local';
  assert.equal((await request('PUT', '/attachments?name=input.bin', 'original')).status, 200);
  const init = await request('POST', '/uploads', JSON.stringify(descriptor('input.bin', Buffer.from('new'))));
  assert.equal(init.status, 200, JSON.stringify(init.body));
  const id = init.body.upload.id;
  assert.equal((await request('PUT', '/uploads/' + id + '?offset=0', 'bad')).status, 422);
  assert.equal((await request('POST', '/uploads/' + id + '/complete', '{}')).status, 409);
  assert.equal((await request('DELETE', '/uploads/' + id)).status, 200);
  assert.equal(fs.readFileSync(path.resolve(app.root, c.attachments[0].diskPath), 'utf8'), 'original');
});
test('active completion protects a finished receipt from same-name reinitialization', async t => {
  const { ex, request } = await setup(t), input = descriptor('input.bin', Buffer.from('one'));
  ex.prepareWorkspace = async () => {};
  const init = await request('POST', '/uploads', JSON.stringify(input)), id = init.body.upload.id;
  await request('PUT', '/uploads/' + id + '?offset=0', 'one');
  assert.equal((await request('POST', '/uploads/' + id + '/complete', '{}')).status, 200);
  let release;
  ex.prepareWorkspace = async () => new Promise(resolve => release = resolve);
  const completion = request('POST', '/uploads/' + id + '/complete', '{}');
  while (!release) await delay(5);
  try { assert.equal((await request('POST', '/uploads', JSON.stringify(descriptor('INPUT.bin', Buffer.from('two'))))).status, 409); }
  finally { release(); await completion; }
  assert.equal((await request('GET', '/uploads/' + id)).status, 200);
});
test('case-only replacement keeps the canonical remote attachment path', async t => {
  const { c, ex, request } = await setup(t), selected = [];
  ex.prepareWorkspace = async (_c, names) => selected.push(names[0]);
  assert.equal((await request('PUT', '/attachments?name=Original.bin', 'one')).status, 200);
  assert.equal((await request('PUT', '/attachments?name=ORIGINAL.bin', 'two')).status, 200);
  assert.deepEqual(selected, ['Original.bin', 'Original.bin']);
  const init = await request('POST', '/uploads', JSON.stringify(descriptor('original.bin', Buffer.from('new'))));
  assert.equal(init.status, 200); assert.equal(init.body.upload.name, 'Original.bin');
  const id = init.body.upload.id;
  await request('PUT', '/uploads/' + id + '?offset=0', 'new');
  assert.equal((await request('POST', '/uploads/' + id + '/complete', '{}')).status, 200);
  assert.equal(c.attachments.length, 1); assert.equal(c.attachments[0].origName, 'Original.bin');
});
test('deferred cancellations use a separate bounded backlog and deduplicate after restart', t => {
  const { UploadStore, CHUNK_SIZE } = require('../upload-store.cjs');
  const { root } = harness(t), receipts = path.join(root, 'receipts'), owner = 'c_test';
  const cleanup = { executor: 'fixture', route: 'offline', dir: 'task' };
  let store = new UploadStore(receipts);
  const start = (name, size = 0) => {
    const hashes = Array(Math.ceil(size / CHUNK_SIZE)).fill(checksum('chunk'));
    const session = store.init(owner, { name, size, hashes }, root, Number.MAX_SAFE_INTEGER);
    session.sha256 = checksum(name);
    return session;
  };
  store.deferCancel(start('large', 64 * 1024 ** 3), cleanup);
  for (let i = 1; i < 256; i++) store.deferCancel(start('part-' + i), cleanup);
  store = new UploadStore(receipts);
  assert.deepEqual(store.pending(owner), []);
  store.deferCancel(start('part-1'), cleanup);
  assert.equal(store.sessions.size, 256);
  const live = start('live', 1);
  assert.throws(() => store.deferCancel(live, cleanup), e => e.status === 503);
  assert.equal(store.get(owner, live.id), live, 'overflow preserves the retryable upload');
  assert.equal(store.pending(owner).length, 1);
  store.cancel(store.sessions.values().next().value);
  store.deferCancel(live, cleanup);
  assert.deepEqual(store.pending(owner), []);
});

test('offline remote cancellation releases the card and records deferred remote cleanup', async t => {
  const { app, c, ex, request } = await setup(t), input = descriptor('input.bin', Buffer.from('one'));
  ex.prepareWorkspace = async () => { throw new Error('offline'); };
  ex.cancelUpload = async () => { throw new Error('offline'); };
  const init = await request('POST', '/uploads', JSON.stringify(input)), id = init.body.upload.id;
  await request('PUT', '/uploads/' + id + '?offset=0', 'one');
  assert.equal((await request('POST', '/uploads/' + id + '/complete', '{}')).status, 502);
  const cancelled = await request('DELETE', '/uploads/' + id);
  assert.equal(cancelled.status, 200); assert.equal(cancelled.body.remoteCleanupPending, true);
  assert.equal((await request('PUT', '', JSON.stringify({ executor: 'local' }))).status, 200);
  assert.equal(c.executor, 'local');
  const again = await request('POST', '/uploads', JSON.stringify(input)); assert.equal(again.status, 200);
  let cleanups = 0; ex.down = false; ex.cancelUpload = async () => { cleanups++; };
  await app.cleanupCancelledUploads();
  assert.equal(cleanups, 0, 'cleanup must not erase a new same-content partial');
  await request('DELETE', '/uploads/' + again.body.upload.id);
  let release; ex.cancelUpload = async () => { cleanups++; await new Promise(resolve => release = resolve); };
  const cleaning = app.cleanupCancelledUploads();
  while (!release) await delay(5);
  try { assert.equal((await request('POST', '/uploads', JSON.stringify(input))).status, 409, 'new uploads must wait for in-flight cleanup'); }
  finally { release(); await cleaning; }
  assert.equal(cleanups, 1);
  assert.equal((await request('POST', '/uploads', JSON.stringify(input))).status, 200);
});
for (const operation of ['dispatch', 'feed']) test(`deferred cleanup waits when ${operation} synchronization started first`, async t => {
  const { app, c, ex, request } = await setup(t);
  ex.prepareWorkspace = async () => { throw new Error('offline'); };
  ex.cancelUpload = async () => { throw new Error('offline'); };
  const init = await request('POST', '/uploads', JSON.stringify(descriptor('input.bin', Buffer.from('one'))));
  const id = init.body.upload.id;
  await request('PUT', '/uploads/' + id + '?offset=0', 'one');
  await request('POST', '/uploads/' + id + '/complete', '{}');
  await request('DELETE', '/uploads/' + id);
  app.zc.desktop = {}; ex.down = false;
  if (operation === 'feed') {
    c.status = 'idle'; c.sessionId = 'sess_fixture';
    c.remoteSession = { id: c.sessionId, executor: ex.id, engine: 'zcode', native: true, dir: c.dir, root: ex.cfg.remoteRoot };
  }
  let release, cleaned = 0, ended = false;
  ex.cancelUpload = async () => { cleaned++; };
  ex.prepareWorkspace = async () => { await new Promise(resolve => release = resolve); throw new Error('fixture stops before model call'); };
  const running = (operation === 'dispatch' ? app.dispatchChallenge(c, true) : app.feedChallenge(c, 'fixture')).catch(() => {}).finally(() => ended = true);
  for (let i = 0; i < 100 && !release && !ended; i++) await delay(5);
  try {
    assert.ok(release, 'synchronization must be active');
    await app.cleanupCancelledUploads(); assert.equal(cleaned, 0);
  } finally { release?.(); await running; }
});

test('remote upload waits for remote bytes and blocks routing changes while synchronizing', async t => {
  const { app, c, ex, request } = await setup(t);
  let release, entered = false, finished = false;
  ex.prepareWorkspace = async card => {
    entered = true;
    assert.equal(fs.readFileSync(path.resolve(app.root, card.attachments[0].diskPath), 'utf8'), 'remote bytes');
    await new Promise(resolve => release = resolve);
  };
  const pending = request('PUT', '/attachments?name=input.bin', 'remote bytes').then(value => { finished = true; return value; });
  for (let i = 0; i < 100 && !entered && !finished; i++) await delay(5);
  try {
    assert.equal(entered, true, 'upload success must include remote synchronization');
    assert.equal(finished, false);
    assert.equal((await request('PUT', '', JSON.stringify({ executor: 'local' }))).status, 409);
    assert.equal((await request('POST', '/dispatch', '{}')).status, 409);
  } finally { release?.(); await pending; }
  assert.equal((await pending).status, 200);
  assert.equal((await pending).body.remote, true);
});

test('remote upload failure is visible and keeps local bytes for a safe retry', async t => {
  const { app, c, ex, request } = await setup(t);
  ex.prepareWorkspace = async () => { throw new Error('fixture SSH disconnected'); };
  const result = await request('PUT', '/attachments?name=input.bin', 'retained bytes');
  assert.equal(result.status, 502);
  assert.match(c.attachmentSyncError, /disconnected/);
  assert.equal(fs.readFileSync(path.resolve(app.root, c.attachments[0].diskPath), 'utf8'), 'retained bytes');
  ex.prepareWorkspace = async () => {};
  assert.equal((await request('PUT', '/attachments?name=input.bin', 'retry bytes')).status, 200);
  assert.equal(c.attachmentSyncError, undefined);
});

test('remote transfer admission limits concurrency and releases slots after failures', async t => {
  const { ex } = await setup(t);
  let active = 0, peak = 0;
  assert.equal(typeof ex.withTransferSlot, 'function');
  const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => ex.withTransferSlot(async () => {
    peak = Math.max(peak, ++active);
    try { await delay(10); if (i === 4) throw new Error('fixture transfer failure'); }
    finally { active--; }
  })));
  assert.equal(peak, 2); assert.equal(active, 0);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
});

test('main and child text with identical part ids stay separate and child completion keeps parent running', async t => {
  const { app, c } = await setup(t);
  c.executor = 'local'; c.sessionId = 'sess_parent'; c.status = 'running'; app.turnStarted(c);
  const agent = { id: 'search-1', name: 'search', sessionId: 'sess_child' }, events = [];
  app.sseClients.add({ writableLength: 0, write: value => events.push(JSON.parse(value.slice(6))) });
  const send = (delta, origin) => app.zc.notifyHandler({ method: 'session/event', params: {
    sessionId: c.sessionId, type: 'model.streaming', payload: { kind: 'text_delta', delta, partId: 'same-part' }, agent: origin,
  } });
  send('main', undefined); send('child', agent); send('main again', undefined);
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'agent.status', payload: { status: 'completed' }, agent } });
  const messages = events.filter(e => e.type === 'delta' && /main|child/.test(e.data)).map(e => e.message);
  assert.equal(new Set(messages.map(message => message.id)).size, 3);
  assert.equal(messages[1].agent.name, 'search'); assert.equal(messages[2].agent, undefined);
  assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
});

test('startup retries a remote project that becomes available after SSH', async t => {
  const { app, ex } = await setup(t); app.zc.desktop = {};
  let available = false, calls = 0;
  ex.exec = async () => '{"zcode":"ready"}';
  app.zc.req = async method => {
    assert.equal(method, 'workspace/check'); calls++;
    return available ? { result: { ok: true } } : { error: { code: 'REMOTE_PROJECT_NOT_READY', message: 'Remote project loading' } };
  };
  await ex.probeAlive();
  assert.equal(ex.readiness.pending, true, 'a loading project must not be reported as a terminal startup error');
  available = true;
  for (let i = 0; i < 80 && !ex.readiness.ok; i++) await delay(50);
  assert.equal(ex.readiness.ok, true); assert.ok(calls >= 2);
  ex.stop();
});

test('remote prompts reference only provisioned task rules and explicit Linux task paths', async t => {
  const { app, c, ex } = await setup(t);
  const prompt = app.renderPrompt(c, { dir: '/opt/remote-ctf/tasks/fixture', root: '/opt/remote-ctf',
    ruleFile: '/opt/remote-ctf/tasks/fixture/AGENTS.md', attachments: 'none' });
  assert.ok(prompt.includes('/opt/remote-ctf/tasks/fixture/AGENTS.md'));
  assert.ok(!prompt.includes('/brain/'), 'standalone remote rules must not require absent local modules');
  assert.ok(!prompt.includes('优先 native Windows'));
  assert.ok(prompt.includes('/opt/remote-ctf/tasks/fixture/artifacts/'));
  ex.exec = async (_command, _timeout, manifest) => '0'.repeat(JSON.parse(manifest).length);
  await ex.prepareWorkspace(c);
  const rules = fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'AGENTS.md'), 'utf8');
  assert.ok(!rules.includes('当前工作目录就是本题目录'));
  assert.ok(!rules.includes('./artifacts/'));
  assert.ok(rules.includes('本题实际目录以派发提示词给出的绝对路径为准'));
});

test('remote startup state stays pending while the desktop is still connecting', async t => {
  const { app, ex } = await setup(t);
  app.zc.down = true;
  const state = async () => (await fetch('http://127.0.0.1:' + app.server.address().port + '/api/state', {
    headers: { Authorization: 'Bearer ' + app.store.config.token },
  })).json();
  assert.equal((await state()).executors.find(e => e.id === ex.id).readiness.pending, true);
  ex.retryUntil = 0;
  assert.ok(!(await state()).executors.find(e => e.id === ex.id).readiness.pending, 'startup grace must expire');
});

test('late child output cannot acknowledge a new parent prompt or release its completion guard', async t => {
  const { app, c } = await setup(t);
  c.executor = 'local'; c.sessionId = 'sess_parent'; c.status = 'running'; app.turnStarted(c);
  app.appendDelta(c, 'prior main text', 'prior-part');
  const s = app.sessions.get(c.sessionId);
  s.turnGeneration++; s.awaitingTurnStart = s.turnGeneration;
  const count = s.eventCount;
  const agent = { id: 'old-child', name: 'search', sessionId: 'sess_child' };
  for (const [type, payload] of [['model.streaming', { kind: 'text_delta', delta: 'late child', partId: 'child-part' }],
    ['agent.status', { status: 'completed' }]]) {
    app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type, payload, agent } });
  }
  assert.equal(s.awaitingTurnStart, s.turnGeneration);
  assert.equal(s.eventCount, count, 'child events are not evidence of parent prompt delivery');
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'turn.completed' } });
  assert.equal(s.turnOpen, true); assert.equal(c.status, 'running');
});

test('upload admission rejects overlapping files and excess global work then recovers', async t => {
  const { app, c, ex, request } = await setup(t);
  let release, entered = 0;
  const hold = new Promise(resolve => release = resolve);
  ex.prepareWorkspace = async () => { entered++; await hold; };
  const cards = [c, ...Array.from({ length: 16 }, (_, i) => {
    const card = app.add('upload-admission-' + i); card.executor = ex.id; return card;
  })];
  const send = card => fetch('http://127.0.0.1:' + app.server.address().port + '/api/challenges/' + card.id + '/attachments?name=input.bin', {
    method: 'PUT', headers: { Authorization: 'Bearer ' + app.store.config.token }, body: 'fixture',
  });
  const pending = cards.slice(0, 16).map(send);
  try {
    for (let i = 0; i < 100 && entered < 16; i++) await delay(10);
    assert.equal(entered, 16);
    assert.equal((await request('PUT', '/attachments?name=overlap.bin', 'overlap')).status, 409);
    assert.equal((await send(cards[16])).status, 503);
    assert.equal(cards[16].attachments.length, 0);
  } finally { release(); await Promise.all(pending); }
  for (const response of await Promise.all(pending)) assert.equal(response.status, 200);
  assert.equal((await send(cards[16])).status, 200);
});

test('an overlapping startup check is repeated after an earlier stale failure', async t => {
  const { app, ex } = await setup(t); app.zc.desktop = {};
  let release, calls = 0;
  ex.exec = async () => '{"zcode":"ready"}';
  app.zc.req = async () => {
    if (++calls === 1) {
      await new Promise(resolve => release = resolve);
      return { error: { code: 'REMOTE_PROJECT_NOT_READY', message: 'loading' } };
    }
    return { result: { ok: true } };
  };
  const first = ex.probeAlive();
  for (let i = 0; i < 100 && !release; i++) await delay(5);
  assert.ok(release);
  const second = ex.probeAlive(); release(); await Promise.all([first, second]);
  for (let i = 0; i < 100 && !ex.readiness.ok; i++) await delay(5);
  assert.equal(ex.readiness.ok, true); assert.equal(calls, 2); ex.stop();
});

test('startup grace does not hide permanent failures or retry a missing project forever', async t => {
  const { app, ex } = await setup(t); app.zc.desktop = {};
  ex.exec = async () => '{"zcode":"ready"}';
  app.zc.req = async () => ({ error: { code: 'MODEL_DISABLED', message: 'Model is disabled' } });
  await ex.probeAlive();
  assert.ok(!ex.readiness.pending); assert.equal(ex.probeTimer, undefined);
  ex.retryUntil = 0;
  app.zc.req = async () => ({ error: { code: 'REMOTE_PROJECT_NOT_READY', message: 'Project is absent' } });
  await ex.probeAlive();
  assert.ok(!ex.readiness.pending); assert.equal(ex.probeTimer, undefined); ex.stop();
});

test('a persistent retryable failure rolls the grace forward until the five minute cap', async t => {
  const { app, ex } = await setup(t); app.zc.desktop = {};
  ex.exec = async () => '{"zcode":"ready"}';
  app.zc.req = async () => ({ error: { code: 'REMOTE_PROJECT_NOT_READY', message: 'Project is absent' } });
  await ex.probeAlive();
  assert.equal(ex.readiness.pending, true, 'a fresh startup failure is retried, not terminal');
  ex.retryUntil = Date.now() + 1000; ex.retryStreakStart = Date.now() - 4 * 60000; // 桌面还在恢复,已连续失败 4 分钟
  await ex.probeAlive();
  assert.equal(ex.readiness.pending, true, 'still inside the cap');
  assert.ok(ex.retryUntil > Date.now() + 50000, 'each retryable failure rolls the grace forward');
  ex.retryUntil = Date.now() + 1000; ex.retryStreakStart = Date.now() - 6 * 60000; // 连续失败超过 5 分钟
  await ex.probeAlive();
  assert.ok(!ex.readiness.pending, 'past the cap the failure becomes terminal and stops auto retrying');
  ex.stop();
});

for (const first of ['upload', 'pull']) test(`attachment upload and artifact pull serialize when ${first} starts first`, async t => {
  const { app, c, ex, request } = await setup(t);
  Object.assign(c, { sessionId: 'sess_pull_upload', nativeSession: true, status: 'running',
    remoteSession: { id: 'sess_pull_upload', native: true, engine: 'zcode', dir: c.dir, root: ex.cfg.remoteRoot } });
  app.turnStarted(c);
  const order = []; let release;
  const hold = new Promise(resolve => release = resolve);
  ex.prepareWorkspace = async () => { order.push('upload'); if (first === 'upload') await hold; };
  ex.pullArtifacts = async () => { order.push('pull'); if (first === 'pull') await hold; };
  const pull = () => app.turnCompleted(c);
  let uploading;
  if (first === 'pull') { pull(); await delay(5); uploading = request('PUT', '/attachments?name=input.bin', 'fixture'); }
  else {
    uploading = request('PUT', '/attachments?name=input.bin', 'fixture');
    for (let i = 0; i < 100 && !order.length; i++) await delay(5);
    pull();
  }
  try { await delay(30); assert.deepEqual(order, [first]); }
  finally { release(); await uploading; }
  for (let i = 0; i < 100 && order.length < 2; i++) await delay(5);
  assert.deepEqual(order, first === 'pull' ? ['pull', 'upload'] : ['upload', 'pull']);
  assert.equal((await uploading).status, 200);
});

test('aborting a partial HTTP upload preserves the prior file and releases its lock', async t => {
  const { app, c, request } = await setup(t); c.executor = 'local';
  assert.equal((await request('PUT', '/attachments?name=input.bin', 'original')).status, 200);
  const dir = path.join(app.root, 'tasks', c.dir);
  const upload = require('node:http').request({ hostname: '127.0.0.1', port: app.server.address().port,
    path: '/api/challenges/' + c.id + '/attachments?name=input.bin', method: 'PUT',
    headers: { Authorization: 'Bearer ' + app.store.config.token, 'Content-Length': 1024 * 1024 },
  });
  upload.on('error', () => {}); upload.write('partial');
  try {
    for (let i = 0; i < 100 && !fs.readdirSync(dir).some(name => name.startsWith('.upload-')); i++) await delay(5);
    assert.ok(fs.readdirSync(dir).some(name => name.startsWith('.upload-')));
  } finally { upload.destroy(); }
  for (let i = 0; i < 100 && fs.readdirSync(dir).some(name => name.startsWith('.upload-')); i++) await delay(5);
  assert.ok(!fs.readdirSync(dir).some(name => name.startsWith('.upload-')));
  assert.equal(fs.readFileSync(path.join(dir, 'input.bin'), 'utf8'), 'original');
  assert.equal((await request('PUT', '/attachments?name=input.bin', 'retry')).status, 200);
});

test('upload progress distinguishes transmission from remote verification and clears after completion', async t => {
  const { app, c, ex, request } = await setup(t);
  const events = []; let release;
  app.sseClients.add({ writableLength: 0, write: value => events.push(JSON.parse(value.slice(6))) });
  ex.exec = async (_command, _timeout, manifest) => manifest ? '0' + '1'.repeat(JSON.parse(manifest).length - 1) : '{"offset":0}';
  ex.transfer = async (_command, _args, _dest, _destArgs, progress) => {
    progress?.(1, false); progress?.(10000, true);
    await new Promise(resolve => release = resolve);
  };
  const pending = request('PUT', '/attachments?name=large.bin', 'fixture');
  const state = async () => (await (await fetch('http://127.0.0.1:' + app.server.address().port + '/api/state', {
    headers: { Authorization: 'Bearer ' + app.store.config.token },
  })).json()).challenges.find(card => card.id === c.id);
  try {
    for (let i = 0; i < 100 && !release; i++) await delay(5);
    assert.ok(release);
    assert.equal((await state()).uploadProgress?.stage, 'verifying');
    const stages = events.filter(e => e.type === 'upload').map(e => e.data?.stage);
    for (const stage of ['receiving', 'waiting', 'hashing', 'checking', 'sending', 'verifying']) assert.ok(stages.includes(stage), stage);
    assert.equal(JSON.parse(fs.readFileSync(path.join(app.root, 'data/challenges.json'), 'utf8'))[0].uploadProgress, undefined);
  } finally { release?.(); await pending; }
  assert.equal((await pending).status, 200);
  assert.equal((await state()).uploadProgress, null);
  assert.equal(events.filter(e => e.type === 'upload').at(-1).data, null);
});

test('an unavailable executor rejects a new upload up front and never blocks cancelling one', async t => {
  const { app, request } = await setup(t), data = Buffer.from('bytes');
  const started = await request('POST', '/uploads', JSON.stringify(descriptor('kept.bin', data)));
  assert.equal(started.status, 200, JSON.stringify(started.body));
  app.remoteExecutors.delete('fixture'); // saved in settings but not running
  const refused = await request('POST', '/uploads', JSON.stringify(descriptor('late.bin', data)));
  assert.equal(refused.status, 503, 'no upload state is created for an executor that cannot finish it');
  const cancelled = await request('DELETE', '/uploads/' + started.body.upload.id);
  assert.deepEqual([cancelled.status, cancelled.body.ok], [200, true], 'the pending upload can always be released');
});

test('a corrupt saved upload receipt does not break the state endpoint or new uploads', async t => {
  const { app, c, request } = await setup(t); c.executor = 'local';
  const uploads = path.join(app.root, 'data', 'uploads');
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, 'f'.repeat(64) + '.json'), '{"id": broken');
  const port = app.server.address().port;
  const state = await fetch('http://127.0.0.1:' + port + '/api/state', { headers: { Authorization: 'Bearer ' + app.store.config.token } });
  assert.equal(state.status, 200, 'one unreadable receipt must not fail the whole state snapshot');
  const snapshot = await state.json();
  assert.deepEqual(snapshot.challenges.find(item => item.id === c.id).pendingUploads, []);
  const data = Buffer.from('bytes'), init = await request('POST', '/uploads', JSON.stringify(descriptor('after-corrupt.bin', data)));
  assert.equal(init.status, 200, JSON.stringify(init.body));
  const id = init.body.upload.id;
  assert.equal((await request('PUT', '/uploads/' + id + '?offset=0', data)).status, 200);
  assert.equal((await request('POST', '/uploads/' + id + '/complete', '{}')).status, 200);
  assert.ok(fs.existsSync(path.join(uploads, 'f'.repeat(64) + '.json')), 'the corrupt receipt is left on disk for inspection');
});
