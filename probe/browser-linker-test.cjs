'use strict';
const assert = require('node:assert/strict'), { test } = require('node:test'), fs = require('node:fs'), path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
const { harness } = new Function('require', '__dirname', source.slice(0, source.indexOf("test('operator candidates")) + '\nreturn {harness};')(require, __dirname);
async function setup(t) {
  const app = harness(t); await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const endpoint = 'http://127.0.0.1:' + app.server.address().port;
  const api = async (method, route, body, token = app.store.config.token) => {
    const r = await fetch(endpoint + route, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  const pair = (await api('POST', '/api/browser/pair', { origin: 'https://ctf.example', contest: 'fixture' })).data;
  return { app, api, pair, endpoint };
}
const draft = { sourceId: 'web-42', url: 'https://ctf.example/challenge/42', boardId: 'web', title: 'Browser fixture', desc: 'Source text', target: '', preparation: { materials: 'none', target: { kind: 'dynamic', state: 'stopped' } } };
test('paired browser token owns drafts but cannot approve, dispatch, read global data or use another origin', async t => {
  const { app, api, pair } = await setup(t);
  const imported = await api('POST', '/api/browser/import', draft, pair.token); assert.equal(imported.status, 200, JSON.stringify(imported.data));
  const id = imported.data.challenge.id;
  for (const [method, route] of [['GET', '/api/state'], ['GET', '/api/config'], ['POST', `/api/challenges/${id}/approve`], ['POST', `/api/challenges/${id}/dispatch`], ['POST', '/api/browser/pair']]) assert.equal((await api(method, route, method === 'POST' ? {} : undefined, pair.token)).status, 401, route);
  assert.equal((await api('POST', '/api/browser/import', { ...draft, url: 'https://evil.example/42' }, pair.token)).status, 403);
  const other = app.add('another-card');
  assert.equal((await api('POST', `/api/challenges/${other.id}/uploads`, {}, pair.token)).status, 401);
  assert.equal(app.store.challenges.length, 2); assert.equal(app.sessions.size, 0);
  await api('DELETE', '/api/browser/links/' + pair.id);
  assert.equal((await api('GET', '/api/browser/status', undefined, pair.token)).status, 401);
});
test('source sync is idempotent, versioned and preserves manual description and target overrides', async t => {
  const { app, api, pair } = await setup(t);
  const c = (await api('POST', '/api/browser/import', draft, pair.token)).data.challenge;
  const unchanged = await api('POST', '/api/browser/import', { ...draft, revision: 0 }, pair.token);
  assert.equal(unchanged.data.unchanged, true); assert.equal(unchanged.data.revision, 1);
  await api('PUT', `/api/challenges/${c.id}`, { desc: 'Operator correction' });
  const next = { ...draft, desc: 'New source text', target: '127.0.0.1:1234', revision: 1, preparation: { materials: 'none', target: { kind: 'dynamic', state: 'running' } } };
  const updated = await api('POST', '/api/browser/import', next, pair.token); assert.equal(updated.status, 200);
  assert.deepEqual(updated.data.preservedManualFields, ['desc']);
  const stored = app.store.challenges[0]; assert.equal(stored.desc, 'Operator correction'); assert.equal(stored.extra.target, next.target);
  assert.equal((await api('POST', '/api/browser/import', { ...next, target: 'different', revision: 1 }, pair.token)).status, 409);
  await api('POST', '/api/browser/import', { ...draft, revision: 2 }, pair.token);
  assert.equal(stored.extra.target, ''); assert.equal(stored.preparation.target.kind, 'dynamic');
});
test('browser commands are bounded, origin-scoped, delivered once, and revoked by token rotation', async t => {
  const { api, pair } = await setup(t);
  assert.equal((await api('POST', `/api/browser/links/${pair.id}/commands`, { action: 'eval', url: draft.url })).status, 400);
  assert.equal((await api('POST', `/api/browser/links/${pair.id}/commands`, { action: 'open', url: 'https://evil.example/' })).status, 403);
  const command = (await api('POST', `/api/browser/links/${pair.id}/commands`, { action: 'read', url: draft.url })).data;
  assert.equal((await api('GET', '/api/browser/poll', undefined, pair.token)).data.command.id, command.id);
  assert.equal((await api('GET', '/api/browser/poll', undefined, pair.token)).data.command, null);
  assert.equal((await api('POST', '/api/browser/result', { id: command.id, result: 'fixture page' }, pair.token)).status, 200);
  assert.equal((await api('GET', `/api/browser/links/${pair.id}/commands/${command.id}`)).data.result, 'fixture page');
  await api('POST', '/api/config/reset-token', {});
  assert.equal((await api('GET', '/api/browser/status', undefined, pair.token)).status, 401);
});
test('approval binds same-size changed attachments and repeat approval cannot create another session', async t => {
  const { app, api, endpoint } = await setup(t);
  const c = app.add('approval-files');
  await api('PUT', `/api/challenges/${c.id}`, { preparation: { materials: 'ready', target: { kind: 'none' } } });
  let r = await fetch(endpoint + `/api/challenges/${c.id}/attachments?name=a.bin`, { method: 'PUT', headers: { Authorization: 'Bearer ' + app.store.config.token }, body: 'aaaa' }); assert.equal(r.status, 200); await r.json();
  assert.equal((await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'full' })).status, 200);
  const file = path.resolve(app.root, c.attachments[0].diskPath), stat = fs.statSync(file);
  fs.writeFileSync(file, 'bbbb'); fs.utimesSync(file, stat.atime, stat.mtime);
  assert.equal((await api('POST', `/api/challenges/${c.id}/dispatch`, { force: true })).status, 409);
  assert.equal(c.sessionId, null);
  assert.equal((await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'full', start: true })).status, 200);
  const sid = c.sessionId; app.turnCompleted(c);
  assert.equal((await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'full', start: true })).data.alreadyStarted, true);
  assert.equal(c.sessionId, sid); assert.equal((await api('POST', `/api/challenges/${c.id}/dispatch`, { force: true })).status, 409);
});
test('partial source preparation preserves omitted requirements and target fields', async t => {
  const { app, api, pair } = await setup(t);
  const c = (await api('POST', '/api/browser/import', { ...draft, target: '127.0.0.1:31337', preparation: { materials: 'none', target: { kind: 'dynamic', state: 'running' } } }, pair.token)).data.challenge;
  const stored = app.store.challenges[0];
  const expiresAt = Date.now() + 60000;
  assert.equal((await api('POST', `/api/challenges/${c.id}/sync`, { revision: 1, preparation: { target: { expiresAt } } })).status, 200);
  assert.equal(stored.preparation.materials, 'none');
  assert.deepEqual(JSON.parse(JSON.stringify(stored.preparation.target)), { kind: 'dynamic', state: 'running', expiresAt });
  assert.equal((await api('POST', `/api/challenges/${c.id}/sync`, { revision: 2, preparation: { materials: 'required' } })).status, 200);
  assert.equal(stored.preparation.materials, 'required'); assert.equal(stored.preparation.target.expiresAt, expiresAt);
});

test('source sync never adopts an omitted manual target expiry as source-owned', async t => {
  const { app, api, pair } = await setup(t);
  const target = { kind: 'dynamic', state: 'running' };
  const c = (await api('POST', '/api/browser/import', { ...draft, preparation: { materials: 'none', target } }, pair.token)).data.challenge;
  const expiresAt = Date.now() + 60000;
  await api('PUT', `/api/challenges/${c.id}`, { preparation: { materials: 'none', target: { ...target, expiresAt } } });
  const unchanged = await api('POST', `/api/challenges/${c.id}/sync`, { revision: 1, preparation: { target } });
  assert.equal(unchanged.status, 200);
  const next = await api('POST', `/api/challenges/${c.id}/sync`, { revision: unchanged.data.revision, preparation: { target: { ...target, expiresAt: expiresAt + 60000 } } });
  assert.equal(next.status, 200); assert.equal(app.store.challenges[0].preparation.target.expiresAt, expiresAt);
  assert.ok(next.data.preservedManualFields.includes('target.expiresAt'));
});

test('source instance replacement invalidates approval while manual identity remains protected', async t => {
  const { app, api, pair } = await setup(t);
  const target = { kind: 'dynamic', state: 'running', instanceId: 'first' };
  const c = (await api('POST', '/api/browser/import', { ...draft, target: 'http://fixture', preparation: { materials: 'none', target } }, pair.token)).data.challenge;
  assert.equal((await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'full' })).status, 200);
  const updated = await api('POST', `/api/challenges/${c.id}/sync`, { revision: 1, preparation: { target: { instanceId: 'second' } } });
  assert.equal(updated.status, 200); assert.equal(app.store.challenges[0].preparation.target.instanceId, 'second');
  assert.equal((await api('POST', `/api/challenges/${c.id}/dispatch`, {})).status, 409);
  await api('PUT', `/api/challenges/${c.id}`, { preparation: { materials: 'none', target: { ...target, instanceId: 'manual' } } });
  const next = await api('POST', `/api/challenges/${c.id}/sync`, { revision: updated.data.revision, preparation: { target: { instanceId: 'third' } } });
  assert.ok(next.data.preservedManualFields.includes('target.instanceId')); assert.equal(app.store.challenges[0].preparation.target.instanceId, 'manual');
});

test('managed running inputs cannot disable expiry and expiry does not stop writeups', async t => {
  const { app, api } = await setup(t), c = app.add('expiry');
  const preparation = { materials: 'none', target: { kind: 'dynamic', state: 'running', expiresAt: Date.now() + 500 } };
  await api('PUT', `/api/challenges/${c.id}`, { extra: { target: '127.0.0.1:31337' }, preparation });
  assert.equal((await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'full', start: true })).status, 200);
  assert.equal((await api('PUT', `/api/challenges/${c.id}`, { preparation: { ...preparation, allowPartial: true } })).status, 409);
  assert.equal((await api('PUT', `/api/challenges/${c.id}`, { alert: null })).status, 200);
  await new Promise(r => setTimeout(r, Math.max(0, preparation.target.expiresAt - Date.now() + 10)));
  const s = app.sessions.get(c.sessionId); s.turnPurpose = 'writeup';
  await app.stopExpiredTargets(); assert.equal(s.turnOpen, true);
  s.turnPurpose = 'solve'; await app.stopExpiredTargets(); assert.equal(s.turnOpen, false); assert.equal(c.status, 'failed');
});

test('failed follow-up persistence preserves consumed approval across reload', async t => {
  const { app, api } = await setup(t), c = app.add('consumed-approval');
  await api('PUT', `/api/challenges/${c.id}`, { preparation: { materials: 'none', target: { kind: 'none' } } });
  await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'full', start: true }); app.turnCompleted(c);
  const sentAt = c.approval.sentAt, sid = c.sessionId, save = app.store._save;
  app.store._save = function(file, data) { return file === 'challenges.json' ? false : save.call(this, file, data); };
  await assert.rejects(app.feedChallenge(c, 'follow-up fixture'), { status: 507 });
  app.store._save = save;
  assert.equal(c.approval.sentAt, sentAt);
  app.flushState();
  app.store.challenges = JSON.parse(fs.readFileSync(path.join(app.root, 'data/challenges.json')));
  assert.equal((await api('POST', `/api/challenges/${c.id}/dispatch`, { force: true })).status, 409);
  assert.equal(app.store.challenges[0].sessionId, sid);
});

module.exports = { setup };

test('failed revocation retains queued continuation and resumes the analysis session', async t => {
  const { app, api, endpoint } = await setup(t), c = app.add('queued-continuation');
  app.store.config.maxConcurrent = 1;
  await api('PUT', `/api/challenges/${c.id}`, { preparation: { materials: 'ready', target: { kind: 'dynamic', state: 'stopped' } } });
  const uploaded = await fetch(endpoint + `/api/challenges/${c.id}/attachments?name=source.bin`, { method: 'PUT', headers: { Authorization: 'Bearer ' + app.store.config.token }, body: 'source' }); assert.equal(uploaded.status, 200); await uploaded.json();
  assert.equal((await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'analysis', start: true })).status, 200);
  const sid = c.sessionId; app.turnCompleted(c);
  const blocker = app.add('pool-blocker'); await app.dispatchChallenge(blocker, true);
  await api('PUT', `/api/challenges/${c.id}`, { extra: { target: '127.0.0.1:31337' }, preparation: { materials: 'ready', target: { kind: 'dynamic', state: 'running' } } });
  assert.equal((await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'full', start: true })).status, 200);
  assert.equal(c.status, 'queued'); assert.equal(c.preparedContinue, true);
  const save = app.store._save;
  app.store._save = function(file, data) { return file === 'challenges.json' ? false : save.call(this, file, data); };
  assert.equal((await api('DELETE', `/api/challenges/${c.id}/approve`)).status, 507);
  app.store._save = save;
  assert.equal(c.preparedContinue, true); app.turnCompleted(blocker); app.pump();
  for (let n = 0; n < 100 && c.status !== 'running'; n++) await new Promise(r => setTimeout(r, 10));
  assert.equal(c.status, 'running'); assert.equal(c.sessionId, sid); assert.equal(c.approval.phase, 'full');
});

test('cloud links in attachment metadata require human material confirmation', async t => {
  const { app, api, pair } = await setup(t);
  const result = await api('POST', '/api/browser/import', { ...draft, attachments: [{ name: 'source', url: 'https://pan.quark.cn/s/fixture' }], preparation: { materials: 'none', target: { kind: 'none' } } }, pair.token);
  const c = app.store.challenges[0]; assert.equal(result.status, 200); assert.equal(c.preparation.materials, 'required'); assert.equal(c.cloudDrives.length, 1);
  assert.equal((await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'full', start: true })).status, 409); assert.equal(c.sessionId, null);
});

test('approval rechecks active turns after asynchronous file verification', async t => {
  const { app, api, endpoint } = await setup(t), c = app.add('approval-race');
  await api('PUT', `/api/challenges/${c.id}`, { preparation: { materials: 'ready', target: { kind: 'none' } } });
  const upload = await fetch(endpoint + `/api/challenges/${c.id}/attachments?name=source.bin`, { method: 'PUT', headers: { Authorization: 'Bearer ' + app.store.config.token }, body: 'initial' }); assert.equal(upload.status, 200); await upload.json();
  await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'full', start: true }); app.turnCompleted(c);
  const file = path.resolve(app.root, c.attachments[0].diskPath); fs.writeFileSync(file, 'changed source');
  let entered, release; const waiting = new Promise(r => entered = r), gate = new Promise(r => release = r);
  const open = fs.promises.open;
  fs.promises.open = async function(disk, ...args) {
    if (disk === file) { entered(); await gate; }
    return open.call(this, disk, ...args);
  };
  let response;
  try {
    const approving = api('POST', `/api/challenges/${c.id}/approve`, { phase: 'analysis' });
    await waiting; app.turnStarted(c); release(); response = await approving;
  } finally { release(); fs.promises.open = open; }
  assert.equal(response.status, 409); assert.equal(c.approval.phase, 'full'); assert.equal(c.status, 'running');
});

test('revoking browser pairing during upload verification prevents file installation', async t => {
  const { app, api, pair, endpoint } = await setup(t);
  const c = (await api('POST', '/api/browser/import', draft, pair.token)).data.challenge;
  const bytes = Buffer.from('upload fixture'), hash = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  const upload = (await api('POST', `/api/challenges/${c.id}/uploads`, { name: 'input.bin', size: bytes.length, hashes: [hash] }, pair.token)).data.upload;
  const r = await fetch(endpoint + `/api/challenges/${c.id}/uploads/${upload.id}?offset=0`, { method: 'PUT', headers: { Authorization: 'Bearer ' + pair.token }, body: bytes }); assert.equal(r.status, 200); await r.json();
  let entered, release; const waiting = new Promise(r => entered = r), gate = new Promise(r => release = r), read = fs.createReadStream;
  fs.createReadStream = function(file, ...args) {
    if (!String(file).endsWith('.upload-' + upload.id + '.part')) return read.call(this, file, ...args);
    return (async function* () { entered(); await gate; yield* read.call(fs, file, ...args); })();
  };
  let result;
  try {
    const completing = api('POST', `/api/challenges/${c.id}/uploads/${upload.id}/complete`, {}, pair.token);
    await waiting; await api('DELETE', '/api/browser/links/' + pair.id); release(); result = await completing;
  } finally { release(); fs.createReadStream = read; }
  assert.equal(result.status, 401); assert.equal(app.store.challenges[0].attachments.length, 0);
  assert.equal(fs.existsSync(path.join(app.root, 'tasks', app.store.challenges[0].dir, 'input.bin')), false);
  assert.equal((await api('POST', `/api/challenges/${c.id}/uploads/${upload.id}/complete`, {})).status, 200);
});

test('category routing selects local Misc, preserves manual choice and fails closed for an offline remote', async t => {
  const { app, api } = await setup(t);
  const remote = { id: 'remote', type: 'ssh', host: 'fixture.invalid', user: 'ctf', port: 22, engines: ['zcode'], maxSlots: 2, remoteRoot: '/srv/fixture' };
  assert.equal((await api('PUT', '/api/config', { executors: [remote], dispatchRouting: { default: 'remote', byBoard: { misc: 'local' } } })).status, 200);
  const create = async (boardId, extra = {}) => (await api('POST', '/api/challenges', { title: 'route-' + boardId, boardId, preparation: { materials: 'none', target: { kind: 'none' } }, ...extra })).data.challenge;
  const misc = await create('misc'), manual = await create('web', { executor: 'local' }), web = await create('web');
  for (const c of [misc, manual, web]) assert.equal((await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'full' })).status, 200);
  const stored = id => app.store.challenges.find(c => c.id === id);
  assert.equal(stored(misc.id).executor, 'local'); assert.equal(stored(manual.id).executor, 'local'); assert.equal(stored(web.id).executor, 'remote');
  assert.notEqual((await api('POST', `/api/challenges/${web.id}/dispatch`, { force: true })).status, 200); assert.equal(stored(web.id).sessionId, null);
  assert.equal((await api('PUT', '/api/config', { executors: [] })).status, 409);
});
