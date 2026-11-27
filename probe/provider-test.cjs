'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const mock = path.join(__dirname, '../providers/mock.cjs');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-provider-')), clients = [];
  t.after(async () => { for (const client of clients) await client.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const connect = async () => {
    const { ProviderClient } = require('../providers/client.cjs');
    const client = await ProviderClient.connect(process.execPath, [mock], { env: { ...process.env, PROVIDER_STATE_DIR: root }, timeoutMs: 5000 });
    clients.push(client); return client;
  };
  return { root, connect, start: { requestId: 'create-1', workspace: root, title: 'Fixture session', mode: 'cli' } };
}
const rejectsCode = (promise, code) => assert.rejects(promise, error => error.code === code);
async function drain(client, sessionId, cursor) {
  const events = [];
  for (let i = 0; i < 20; i++) {
    const page = await client.observe({ sessionId, ...(cursor ? { cursor } : {}), limit: 2, waitMs: 1000 });
    events.push(...page.events); cursor = page.nextCursor;
    if (!page.hasMore && page.session.status !== 'running') return { events, cursor, session: page.session };
  }
  assert.fail('Fixture did not settle');
}

test('Provider creates, streams literal Unicode, resumes and starts another turn over real stdio', async t => {
  const f = await fixture(t), client = await f.connect();
  assert.equal(client.capabilities.implementation, 'mock');
  assert.deepEqual(client.capabilities.modes, ['cli']);
  const session = await client.start(f.start);
  assert.equal(session.status, 'idle');
  const input = { sessionId: session.sessionId, requestId: 'input-1', text: 'hello\u2028中文\u2029😀 $(must not execute)' };
  const receipt = await client.input(input); assert.equal(receipt.status, 'running');
  const done = await drain(client, session.sessionId);
  assert.deepEqual(done.events.map(e => e.type), ['session.created', 'turn.started', 'output', 'turn.completed']);
  assert.equal(done.events[2].text, '[mock] ' + input.text);
  assert.equal((await client.resume(session.sessionId)).sessionId, session.sessionId);
  const second = await client.input({ ...input, requestId: 'input-2', text: 'second' });
  assert.notEqual(second.turnId, receipt.turnId);
  const next = await drain(client, session.sessionId, done.cursor);
  assert.deepEqual(next.events.map(e => e.type), ['turn.started', 'output', 'turn.completed']);
  const replay = await drain(client, session.sessionId, done.cursor);
  assert.deepEqual(replay.events, next.events, 'reads do not consume the event journal');
});

test('lost acknowledgements retry once, while conflicting IDs and concurrent inputs are rejected', async t => {
  const f = await fixture(t), client = await f.connect();
  const [a, b] = await Promise.all([client.start(f.start), client.start(f.start)]);
  assert.deepEqual(a, b);
  await rejectsCode(client.start({ ...f.start, title: 'changed' }), 'REQUEST_CONFLICT');
  const input = { sessionId: a.sessionId, requestId: 'input', text: 'once' };
  const [x, y] = await Promise.all([client.input(input), client.input(input)]); assert.deepEqual(x, y);
  await rejectsCode(client.input({ ...input, requestId: 'other' }), 'SESSION_BUSY');
  await rejectsCode(client.input({ ...input, text: 'different' }), 'REQUEST_CONFLICT');
  const done = await drain(client, a.sessionId);
  assert.equal(done.events.filter(e => e.type === 'output').length, 1);
  assert.deepEqual(await client.input(input), x, 'receipt stays the original acknowledgement after completion');
});

test('interrupt targets a specific turn and delayed retries cannot stop a newer turn', async t => {
  const f = await fixture(t), client = await f.connect(), session = await client.start(f.start);
  const first = await client.input({ sessionId: session.sessionId, requestId: 'first', text: 'hold' });
  const stop = { sessionId: session.sessionId, requestId: 'stop', turnId: first.turnId };
  assert.equal((await client.interrupt(stop)).status, 'interrupted');
  const second = await client.input({ sessionId: session.sessionId, requestId: 'second', text: 'new' });
  assert.equal((await client.interrupt(stop)).status, 'interrupted', 'repeated stop returns the old receipt');
  await rejectsCode(client.interrupt({ ...stop, requestId: 'late-stop' }), 'TURN_MISMATCH');
  assert.equal((await client.attach(session.sessionId)).turnId, second.turnId);
  const done = await drain(client, session.sessionId);
  assert.deepEqual(done.events.filter(e => e.type === 'output').map(e => e.text), ['[mock] new']);
});

test('crash recovery keeps provider identity, receipts and old cursors without replaying a running turn', async t => {
  const f = await fixture(t), first = await f.connect(), session = await first.start(f.start);
  const input = { sessionId: session.sessionId, requestId: 'lost-input', text: 'do not replay' };
  const receipt = await first.input(input), providerId = first.capabilities.providerId;
  first.transport.child.kill(); await first.transport.closed;
  const second = await f.connect();
  assert.equal(second.capabilities.providerId, providerId);
  assert.deepEqual(await second.start(f.start), session);
  assert.deepEqual(await second.input(input), receipt);
  const current = await second.resume(session.sessionId); assert.equal(current.status, 'interrupted');
  const page = await second.observe({ sessionId: session.sessionId, cursor: receipt.cursor });
  assert.deepEqual(page.events.map(e => [e.type, e.reason]), [['turn.interrupted', 'provider_restart']]);
  assert.equal(page.session.sessionId, session.sessionId);
  await rejectsCode(second.resume('missing'), 'SESSION_NOT_FOUND');
});

test('session-scoped cursors reject malformed, future, foreign-session and foreign-provider values', async t => {
  const f = await fixture(t), client = await f.connect();
  const a = await client.start(f.start), b = await client.start({ ...f.start, requestId: 'create-2' });
  await rejectsCode(client.observe({ sessionId: b.sessionId, cursor: a.cursor }), 'INVALID_CURSOR');
  for (const cursor of ['bad', '', null, Buffer.from(JSON.stringify([client.capabilities.providerId, a.sessionId, 9999])).toString('base64url')]) {
    await rejectsCode(client.observe({ sessionId: a.sessionId, cursor }), 'INVALID_CURSOR');
  }
  const other = await fixture(t), foreign = await other.connect();
  await rejectsCode(foreign.observe({ sessionId: a.sessionId, cursor: a.cursor }), 'SESSION_NOT_FOUND');
  for (const args of [{ limit: 0 }, { limit: 101 }, { waitMs: 1001 }, { waitMs: '1' }]) await rejectsCode(client.observe({ sessionId: a.sessionId, ...args }), 'INVALID_ARGUMENT');
});

test('one state directory has one owner and graceful close interrupts the active turn', async t => {
  const f = await fixture(t), first = await f.connect(), session = await first.start(f.start);
  await assert.rejects(f.connect(), /exited|stdin|start/);
  const input = await first.input({ sessionId: session.sessionId, requestId: 'running', text: 'stop on EOF' });
  await first.close();
  const next = await f.connect(), resumed = await next.resume(session.sessionId);
  assert.equal(resumed.status, 'interrupted');
  assert.equal((await next.observe({ sessionId: session.sessionId, cursor: input.cursor })).events[0].reason, 'provider_shutdown');
});

test('invalid mutations are rejected before creating sessions or reserving request IDs', async t => {
  const f = await fixture(t), client = await f.connect();
  for (const args of [{ ...f.start, workspace: 'relative' }, { ...f.start, mode: 'desktop_shared' }, { ...f.start, title: '' }, { ...f.start, requestId: 1 }]) {
    await rejectsCode(client.start(args), 'INVALID_ARGUMENT');
  }
  const session = await client.start(f.start);
  for (const text of ['', 'x'.repeat(16001), null]) await rejectsCode(client.input({ sessionId: session.sessionId, requestId: 'valid-later', text }), 'INVALID_ARGUMENT');
  assert.equal((await client.input({ sessionId: session.sessionId, requestId: 'valid-later', text: 'accepted' })).status, 'running');
});

test('server enforces bounded metadata and arguments even without client validation', async t => {
  const f = await fixture(t), client = await f.connect();
  for (const args of [{ ...f.start, requestId: 'r'.repeat(129) }, { ...f.start, requestId: 'spaces forbidden' },
    { ...f.start, title: 'x'.repeat(201) }, { ...f.start, workspace: path.join(f.root, 'x'.repeat(2048)) },
    { ...f.start, unexpected: true }]) {
    await assert.rejects(client.transport.call('start_session', args), error => {
      assert.equal(JSON.parse(error.toolResult.content[0].text).error.code, 'INVALID_ARGUMENT'); return true;
    });
  }
  const workspace = path.join(f.root, 'metadata-only');
  const session = await client.start({ ...f.start, workspace });
  const text = '\0'.repeat(16000);
  await client.input({ sessionId: session.sessionId, requestId: 'max-text', text });
  assert.equal((await drain(client, session.sessionId)).events.find(e => e.type === 'output').text, '[mock] ' + text);
  assert.equal(fs.existsSync(workspace), false, 'workspace paths are metadata only');
});

test('observation waits are bounded and wake when a new turn starts', async t => {
  const f = await fixture(t), client = await f.connect(), session = await client.start(f.start);
  const args = { sessionId: session.sessionId, cursor: session.cursor, waitMs: 1000 };
  const waiting = Array.from({ length: 64 }, () => client.observe(args));
  await rejectsCode(client.observe(args), 'LIMIT_REACHED');
  const receipt = await client.input({ sessionId: session.sessionId, requestId: 'wake', text: 'new turn' });
  for (const page of await Promise.all(waiting)) assert.equal(page.events[0].turnId, receipt.turnId);
});

async function storeFixture(t) {
  const { MockStore } = require('../providers/mock-store.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-provider-')), store = new MockStore(root);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, store, start: { requestId: 'create-1', workspace: root, title: 'Store fixture', mode: 'cli' } };
}

test('session and receipt limits reject new mutations while keeping successful retries', async t => {
  const f = await storeFixture(t), store = f.store;
  const original = store.mutate('start_session', f.start).receipt;
  for (let i = 1; i < 100; i++) store.mutate('start_session', { ...f.start, requestId: 'session-' + i });
  assert.throws(() => store.mutate('start_session', { ...f.start, requestId: 'over-session-limit' }), { code: 'LIMIT_REACHED' });
  assert.deepEqual(store.mutate('start_session', f.start).receipt, original);
  store.transaction(() => store.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<9900)
    INSERT INTO requests SELECT 'seed-' || i, 'hash', '{}' FROM n`));
  const args = { sessionId: original.sessionId, requestId: 'over-receipt-limit', text: 'bounded' };
  assert.throws(() => store.mutate('send_input', args), { code: 'LIMIT_REACHED' });
  assert.equal(store.attach(original.sessionId).status, 'idle');
  assert.deepEqual(store.mutate('start_session', f.start).receipt, original);
  store.db.exec("DELETE FROM requests WHERE id='seed-1'");
  assert.equal(store.mutate('send_input', args).receipt.status, 'running');
});

test('event capacity reserves completion and interruption instead of truncating old cursors', async t => {
  const f = await storeFixture(t), store = f.store, session = store.mutate('start_session', f.start).receipt;
  store.transaction(() => {
    const s = store.get(session.sessionId);
    for (let i = 0; i < 665; i++) {
      s.turnId = 'seed-' + i;
      store.event(s, 'turn.started', { turnId: s.turnId });
      store.event(s, 'output', { turnId: s.turnId, text: '[mock] seed' });
      store.event(s, 'turn.completed', { turnId: s.turnId });
    }
    store.save(s);
  });
  const input = { sessionId: session.sessionId, requestId: 'last-turn', text: 'reserved' };
  const receipt = store.mutate('send_input', input).receipt;
  store.mutate('interrupt_session', { sessionId: session.sessionId, requestId: 'stop', turnId: receipt.turnId });
  assert.throws(() => store.mutate('send_input', { ...input, requestId: 'no-space' }), { code: 'LIMIT_REACHED' });
  assert.equal(store.observe({ sessionId: session.sessionId, cursor: session.cursor, limit: 1 }).events[0].seq, 2);
  assert.equal(store.observe({ sessionId: session.sessionId, cursor: receipt.cursor }).events[0].type, 'turn.interrupted');
});

test('SQLite failures roll back events, state and receipts and redact storage diagnostics', async t => {
  const f = await storeFixture(t), store = f.store;
  store.db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON requests BEGIN SELECT RAISE(ABORT, 'secret fixture path'); END");
  assert.throws(() => store.mutate('start_session', f.start), error => error.code === 'STORE_FAILURE' && !error.message.includes('secret'));
  for (const table of ['sessions', 'requests', 'events']) assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
  store.db.exec('DROP TRIGGER fail_receipt');
  const session = store.mutate('start_session', f.start).receipt;
  const receipt = store.mutate('send_input', { sessionId: session.sessionId, requestId: 'input', text: 'once' }).receipt;
  store.db.exec("CREATE TRIGGER fail_completion BEFORE INSERT ON events WHEN json_extract(NEW.data, '$.type')='turn.completed' BEGIN SELECT RAISE(ABORT, 'secret prompt'); END");
  assert.throws(() => store.complete(session.sessionId, receipt.turnId, 'once'), { code: 'STORE_FAILURE' });
  assert.equal(store.attach(session.sessionId).status, 'running');
  assert.deepEqual(store.observe({ sessionId: session.sessionId, cursor: receipt.cursor }).events, []);
  store.db.exec('DROP TRIGGER fail_completion');
  store.complete(session.sessionId, receipt.turnId, 'once');
  assert.deepEqual(store.observe({ sessionId: session.sessionId, cursor: receipt.cursor }).events.map(e => e.type), ['output', 'turn.completed']);
});

for (const damage of ["DELETE FROM metadata WHERE key='providerId'", 'DROP TABLE requests', 'PRAGMA user_version=2', 'PRAGMA user_version=0']) {
  test(`existing Provider state fails closed without rewriting schema: ${damage}`, async t => {
    const f = await fixture(t), { MockStore } = require('../providers/mock-store.cjs');
    const store = new MockStore(f.root);
    store.mutate('start_session', f.start); store.db.exec(damage); store.close();
    const file = path.join(f.root, 'provider.sqlite'), before = fs.readFileSync(file);
    assert.throws(() => { const reopened = new MockStore(f.root); reopened.close(); }, { code: 'STORE_FAILURE' });
    assert.deepEqual(fs.readFileSync(file), before, 'startup cannot invent a new identity or missing history');
  });
}

for (const mode of ['wrong-contract', 'desktop', 'permissions', 'no-resume', 'missing-tool', 'wrong-schema', 'required-extra',
  'empty-session', 'wrong-session', 'bad-status', 'running-no-turn', 'running-created', 'foreign-cursor', 'event-gap', 'event-session', 'next-gap', 'false-more', 'empty-more', 'oversize-page', 'bad-output', 'bad-reason',
  'wrong-output-turn', 'wrong-final-turn', 'wrong-final-status', 'double-start', 'idle-output', 'output-after-creation', 'completed-at-start', 'unknown-error', 'known-error']) {
  test(`Provider client rejects ${mode} without exposing server text`, async t => {
    const { ProviderClient } = require('../providers/client.cjs'); let client;
    t.after(() => client?.close());
    await assert.rejects(async () => {
      client = await ProviderClient.connect(process.execPath, [path.join(__dirname, 'fixtures/provider-server.cjs')],
        { env: { ...process.env, FIXTURE_MODE: mode }, timeoutMs: 3000 });
      await client.attach('session');
      await client.observe({ sessionId: 'session', ...(mode === 'output-after-creation' ? { cursor: Buffer.from(JSON.stringify(['provider', 'session', 1])).toString('base64url') } : {}),
        limit: ['wrong-output-turn', 'wrong-final-turn', 'wrong-final-status', 'double-start', 'idle-output'].includes(mode) ? 4 : 2 });
    }, error => {
      assert.doesNotMatch(error.message, /secret/); assert.equal(error.toolResult, undefined);
      if (mode === 'known-error') assert.equal(error.code, 'SESSION_BUSY');
      return true;
    });
  });
}

test('isolated Provider demo runs without model or console configuration', async () => {
  const { execFile } = require('node:child_process');
  const { stdout } = await new Promise((resolve, reject) => execFile(process.execPath, [path.join(__dirname, '../providers/demo.cjs')],
    { windowsHide: true, timeout: 15000 }, (error, stdout, stderr) => error ? reject(new Error(stderr)) : resolve({ stdout })));
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true); assert.equal(report.implementation, 'mock');
  assert.deepEqual(report.outputs, ['[mock] Hello from the isolated demo']);
  assert.equal(report.interrupted, true); assert.equal(report.resumed, true);
});
