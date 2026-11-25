'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { findWriteup } = require('../wp-export.cjs');
const source = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
const harness = new Function('require', '__dirname', source.slice(0, source.indexOf("test('operator candidates")) + '\nreturn harness;')(require, __dirname);

function tarEntry(name, data = Buffer.alloc(0), type = '0') {
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  for (const [value, offset, length] of [[0o644, 100, 8], [0, 108, 8], [0, 116, 8], [data.length, 124, 12], [0, 136, 12]])
    header.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, 'ascii');
  header[156] = type.charCodeAt(0);
  header.write('ustar\0', 257, 'ascii'); header.write('00', 263, 'ascii'); header.fill(0x20, 148, 156);
  let checksum = 0; for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  const padding = Buffer.alloc((512 - data.length % 512) % 512);
  return Buffer.concat([header, data, padding]);
}

function paxRecord(key, value) {
  const body = Buffer.from(`${key}=${value}\n`);
  let length = body.length + 2;
  while (String(length).length + 1 + body.length !== length) length = String(length).length + 1 + body.length;
  return Buffer.from(`${length} ${body.toString()}`);
}

const archive = (...entries) => Buffer.concat([...entries, Buffer.alloc(1024)]);

test('writeup discovery ignores linked artifact directories', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-export-links-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outside = path.join(root, 'outside'), task = path.join(root, 'task'), nestedTask = path.join(root, 'nested-task');
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'writeup.md'), 'outside');
  fs.mkdirSync(task); fs.symlinkSync(outside, path.join(task, 'artifacts'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(findWriteup(task), null, 'artifacts links must not expose files outside the task');
  fs.mkdirSync(path.join(nestedTask, 'artifacts'), { recursive: true });
  fs.symlinkSync(outside, path.join(nestedTask, 'artifacts', 'remote-evil'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(findWriteup(nestedTask), null, 'remote artifact links must not expose files outside the task');
  fs.mkdirSync(path.join(nestedTask, 'artifacts', 'remote-valid'));
  fs.writeFileSync(path.join(nestedTask, 'artifacts', 'remote-valid', 'writeup.md'), 'inside');
  assert.equal(findWriteup(nestedTask), path.join(nestedTask, 'artifacts', 'remote-valid', 'writeup.md'));
});

test('remote artifact unpacker accepts UTF-8 filenames', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-unpack-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = Buffer.from('artifact');
  const unpacker = path.join(__dirname, '..', 'server', 'untar.cjs');
  const result = require('node:child_process').spawnSync(process.execPath, [unpacker, root], { input: archive(tarEntry('目录/flag 🚩.txt', data)), windowsHide: true });
  assert.equal(result.status, 0, result.stderr.toString());
  assert.equal(fs.readFileSync(path.join(root, '目录', 'flag 🚩.txt'), 'utf8'), 'artifact');
});

test('remote artifact unpacker consumes directory payloads and honors PAX path clearing', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-unpack-pax-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pax = paxRecord('path', 'global-name.txt');
  const input = archive(
    tarEntry('folder/', Buffer.from('dir payload'), '5'), tarEntry('pax', pax, 'g'), tarEntry('placeholder', Buffer.from('kept')),
    tarEntry('pax', paxRecord('path', ''), 'x'), tarEntry('local-name.txt', Buffer.from('local')), tarEntry('after-clear.txt', Buffer.from('after')),
  );
  const unpacker = path.join(__dirname, '..', 'server', 'untar.cjs');
  const result = require('node:child_process').spawnSync(process.execPath, [unpacker, root], { input, windowsHide: true });
  assert.equal(result.status, 0, result.stderr.toString());
  assert.equal(fs.readFileSync(path.join(root, 'global-name.txt'), 'utf8'), 'kept');
  assert.equal(fs.readFileSync(path.join(root, 'local-name.txt'), 'utf8'), 'local');
  assert.equal(fs.readFileSync(path.join(root, 'after-clear.txt'), 'utf8'), 'after');
});

test('remote artifact unpacker fails on disk errors instead of reporting skipped artifacts', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-unpack-enospc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hook = path.join(root, 'fail-mkdir.cjs');
  fs.writeFileSync(hook, `const fs = require('node:fs'); const mkdir = fs.mkdirSync; fs.mkdirSync = function (target, ...args) {
    if (String(target).endsWith('\\\\nested')) { const error = new Error('fixture disk full'); error.code = 'ENOSPC'; throw error; }
    return mkdir.call(this, target, ...args);
  };`);
  const unpacker = path.join(__dirname, '..', 'server', 'untar.cjs');
  const result = require('node:child_process').spawnSync(process.execPath, ['--require', hook, unpacker, root],
    { input: archive(tarEntry('nested/file.bin', Buffer.from('bytes'))), windowsHide: true });
  assert.notEqual(result.status, 0, 'disk-full errors must abort the artifact pull');
});

async function setup(t) {
  const app = harness(t);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const request = async (method, suffix, body) => {
    const response = await fetch('http://127.0.0.1:' + app.server.address().port + '/api/challenges' + suffix, {
      method, headers: { Authorization: 'Bearer ' + app.store.config.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return { app, request, archive: body => request('POST', '/archive', body) };
}

test('archive and restore retain the challenge, session, workflow, attachments and files across reload', async t => {
  const { app, archive } = await setup(t), c = app.add('retained');
  Object.assign(c, { contest: 'Winter CTF', status: 'idle', sessionId: 'sess_retained', nativeSession: true,
    desc: 'retained description', attachments: [{ origName: 'input.txt', diskPath: 'tasks/retained/input.txt', size: 5 }], solveMs: 1234 });
  fs.writeFileSync(path.join(app.root, 'tasks/retained/input.txt'), 'input');
  const expected = JSON.stringify(c);
  let response = await archive({ id: c.id, archived: true });
  assert.equal(response.status, 200, JSON.stringify(response.body)); assert.equal(response.body.changed, 1);
  assert.equal(c.archived, true); assert.equal(c.status, 'idle'); assert.equal(c.sessionId, 'sess_retained');
  assert.equal(fs.readFileSync(path.join(app.root, 'tasks/retained/input.txt'), 'utf8'), 'input');
  assert.equal(JSON.parse(fs.readFileSync(path.join(app.root, 'tasks/retained/meta.json'))).archived, true);
  const events = c.timeline.length;
  assert.equal((await archive({ id: c.id, archived: true })).body.changed, 0);
  assert.equal(c.timeline.length, events, 'retry is idempotent');
  app.store.load();
  const restored = app.store.challenges.find(x => x.id === c.id);
  assert.equal(restored.archived, true); assert.equal(restored.contest, 'Winter CTF');
  response = await archive({ id: c.id, archived: false });
  assert.equal(response.status, 200); assert.equal(restored.archived, false);
  const original = JSON.parse(expected);
  for (const key of ['id', 'dir', 'workspace', 'tasksRoot', 'status', 'sessionId', 'desc', 'attachments', 'solveMs'])
    assert.equal(JSON.stringify(restored[key]), JSON.stringify(original[key]), key);
});

test('competition assignment is trimmed, persisted, editable and optional for old challenges', async t => {
  const { app, request } = await setup(t);
  const result = await request('POST', '', { boardId: 'web', title: 'competition', contest: '  Spring CTF  ' });
  assert.equal(result.status, 200); assert.equal(result.body.challenge.contest, 'Spring CTF');
  assert.equal(result.body.challenge.archived, false);
  const id = result.body.challenge.id;
  assert.equal((await request('PUT', '/' + id, { contest: 'Final' })).status, 200);
  app.flushState(); app.store.load();
  assert.equal(app.store.challenges[0].contest, 'Final');
  assert.equal((await request('PUT', '/' + id, { contest: '   ' })).body.challenge.contest, '');
  delete app.store.challenges[0].contest; delete app.store.challenges[0].archived;
  app.flushState(); app.store.load();
  assert.equal(app.store.challenges[0].contest, ''); assert.equal(app.store.challenges[0].archived, false);
});

test('invalid competition fields fail before creating or renaming directories', async t => {
  const { app, request } = await setup(t), c = app.add('original');
  for (const contest of [null, 1, {}, [], 'x'.repeat(121), 'bad\nname', 'bad\u0000name']) {
    assert.equal((await request('POST', '', { boardId: 'web', title: 'new', contest })).status, 400);
    assert.equal((await request('PUT', '/' + c.id, { title: 'renamed', contest })).status, 400);
  }
  assert.equal(c.title, 'original'); assert.equal(app.store.challenges.length, 1);
  assert.ok(fs.existsSync(path.join(app.root, 'tasks/original')));
  assert.ok(!fs.existsSync(path.join(app.root, 'tasks/renamed')));
  assert.ok(!fs.existsSync(path.join(app.root, 'tasks/new')));
});

test('whole-competition archive and restore affect every matching category and preserve other groups', async t => {
  const { app, archive } = await setup(t), a = app.add('a'), b = app.add('b'), other = app.add('other');
  a.contest = b.contest = 'Winter'; b.boardId = 'crypto'; other.contest = 'Winter finals';
  assert.equal((await archive({ contest: 'Winter', archived: true })).body.changed, 2);
  assert.ok(a.archived && b.archived); assert.equal(other.archived, false);
  assert.equal((await archive({ contest: 'Winter', archived: false })).body.changed, 2);
  assert.equal(a.archived, false); assert.equal(b.archived, false);
});

test('busy member blocks an entire archive operation before any state changes', async t => {
  const { app, archive, request } = await setup(t), a = app.add('ready'), b = app.add('busy');
  a.contest = b.contest = 'Busy';
  for (const status of ['running', 'queued']) {
    b.status = status;
    assert.equal((await archive({ contest: 'Busy', archived: true })).status, 409);
    assert.equal(a.archived, false); assert.equal(b.archived, false);
  }
  b.status = 'draft';
  const receipt = await request('POST', '/' + b.id + '/uploads', { name: 'input.bin', size: 0, hashes: [] });
  assert.equal(receipt.status, 200);
  assert.equal((await archive({ contest: 'Busy', archived: true })).status, 409);
  assert.equal(a.archived, false); assert.equal(b.archived, false);
  b.archived = true;
  assert.equal((await archive({ contest: 'Busy', archived: false })).status, 200, 'pending upload does not prevent restoration');
  assert.equal(b.archived, false);
});

test('dispatch initialization blocks archive before the task appears running', async t => {
  const { app, archive } = await setup(t), c = app.add('initializing'), original = app.zc.req;
  let entered, release;
  const arrived = new Promise(resolve => entered = resolve), gate = new Promise(resolve => release = resolve);
  app.zc.req = async (method, params) => {
    if (method === 'provider/testModelConnectivity') { entered(); await gate; return { result: { success: true } }; }
    return original(method, params);
  };
  const dispatch = app.dispatchChallenge(c, false);
  await arrived;
  try {
    assert.equal(c.status, 'draft');
    assert.equal((await archive({ id: c.id, archived: true })).status, 409);
    assert.equal(c.archived, false);
  } finally { release(); await dispatch; }
});

test('archive validation rejects ambiguous or missing selectors and non-boolean state', async t => {
  const { app, archive } = await setup(t), c = app.add('validation');
  for (const body of [{}, { id: c.id, archived: 'true' }, { id: c.id, contest: 'X', archived: true },
    { archived: true }, { contest: '', archived: true }, { contest: 1, archived: true }, { id: [], archived: true }])
    assert.equal((await archive(body)).status, 400, JSON.stringify(body));
  assert.equal((await archive({ id: 'c_ffffffff', archived: true })).status, 404);
  assert.equal((await archive({ contest: 'missing', archived: true })).status, 404);
  assert.equal(c.archived, false);
});

test('failed persistence rolls back every archive state and timeline including restore', async t => {
  const { app, archive } = await setup(t), a = app.add('a'), b = app.add('b');
  a.contest = b.contest = 'Save';
  const save = app.store._save.bind(app.store);
  for (const archived of [true, false]) {
    a.archived = b.archived = !archived;
    const previous = JSON.stringify(app.store.challenges);
    app.store._save = name => name !== 'challenges.json';
    assert.equal((await archive({ contest: 'Save', archived })).status, 507);
    assert.equal(JSON.stringify(app.store.challenges), previous);
  }
  app.store._save = save;
});

test('archived tasks cannot dispatch, feed or run approved automatic continuations', async t => {
  const { app, archive } = await setup(t), c = app.add('paused');
  c.status = 'idle'; c.sessionId = 'sess_paused';
  c.pendingAction = { kind: 'correction', status: 'pending', sessionId: c.sessionId, revision: c.verdictRevision, value: 'fixture' };
  assert.equal((await archive({ id: c.id, archived: true })).status, 200);
  let sends = 0; app.zc.req = async () => { sends++; return {}; };
  await assert.rejects(app.dispatchChallenge(c, true), e => e.status === 409);
  await assert.rejects(app.feedChallenge(c, 'continue'), e => e.status === 409);
  app.autoWriteup(c); app.pump(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends, 0); assert.equal(c.pendingAction.status, 'pending');
  assert.equal((await archive({ id: c.id, archived: false })).status, 200);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(sends > 0, 'restore resumes existing approved continuation');
});

test('a competition can be created on its own, survives reload and rejects invalid names atomically', async t => {
  const { app } = await setup(t);
  const call = async (method, url, body) => {
    const response = await fetch('http://127.0.0.1:' + app.server.address().port + url, {
      method, headers: { Authorization: 'Bearer ' + app.store.config.token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  let response = await call('POST', '/api/contests', { name: '  Autumn CTF  ' });
  assert.equal(response.status, 200, JSON.stringify(response.body)); assert.equal(response.body.name, 'Autumn CTF');
  assert.equal((await call('POST', '/api/contests', { name: 'Autumn CTF' })).status, 200, 'creating an existing competition is idempotent');
  assert.deepEqual([...app.store.contests], ['Autumn CTF']);
  assert.deepEqual((await call('GET', '/api/state')).body.contests, ['Autumn CTF'], 'an empty competition is offered to the browser');
  for (const name of [undefined, '', '   ', 7, 'line\nbreak', 'x'.repeat(121)])
    assert.equal((await call('POST', '/api/contests', { name })).status, 400, JSON.stringify(name));
  app.store.load();
  assert.deepEqual([...app.store.contests], ['Autumn CTF'], 'the competition is persisted without any challenge');
  const save = app.store._save;
  app.store._save = name => name !== 'contests.json';
  assert.equal((await call('POST', '/api/contests', { name: 'Lost' })).status, 507);
  app.store._save = save;
  assert.deepEqual([...app.store.contests], ['Autumn CTF'], 'a failed save leaves no phantom competition');
});
