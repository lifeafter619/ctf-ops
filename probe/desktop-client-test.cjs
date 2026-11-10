'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { DesktopClient, installDesktopBridge } = require('../desktop-client.cjs');

async function bridgeFixture(sessionsById, timings = true, methods = {}, setup = {}) {
  const baseServices = { zcodeAgentService: { createSession: async () => ({ session: { sessionId: 'local' } }), ...methods } };
  const context = vm.createContext({
    setTimeout: () => 0, clearTimeout() {},
    performance: { getEntriesByType: () => timings ? [{ name: 'file:///fixture/subagentsStore-fixture.js' }] : [] },
    document: { querySelectorAll: () => [{ href: 'file:///fixture/subagentsStore-fixture.js' }] },
    fixtureModule: { store: { getState: () => ({ baseServices, sessionsById }) } }, ...setup,
  });
  // Replace only the installed renderer module import; exercise the actual bridge routing.
  const source = installDesktopBridge.toString().replace('const module = await import(resource);', 'const module = fixtureModule;');
  await vm.runInContext(`(${source})('fixtureBinding')`, context);
  return context.__ctfOpsDesktopClients.get('fixtureBinding');
}

test('native setters and resume do not serialize unused conversation history', async () => {
  const snapshot = { session: { sessionId: 'sess_large', traceId: 'trace' }, settings: { mode: { current: 'yolo' } },
    messages: [{ content: 'x'.repeat(2 * 1024 * 1024) }] };
  const bridge = await bridgeFixture({}, true, { createSession: async () => snapshot, resumeSession: async () => snapshot,
    setModel: async () => snapshot, setMode: async () => snapshot, readSession: async () => snapshot });
  for (const method of ['session/create', 'session/resume', 'session/setModel', 'session/setMode', 'session/read']) {
    const response = await bridge.request({ method, params: { sessionId: 'sess_large', contentProfile: 'index' }, workspace: { workspacePath: 'C:/fixture' } });
    assert.ok(JSON.stringify(response).length < 2048, method + ' must not transfer history');
    if (method === 'session/create') assert.equal(response.result.session.sessionId, 'sess_large');
    if (['session/read', 'session/resume'].includes(method)) assert.equal(response.result.settings.mode.current, 'yolo');
  }
});

test('repeated native subscriptions retain the listener and omit private activity payloads', async () => {
  let subscribeCount = 0, disposeCount = 0, listener;
  const events = [];
  const bridge = await bridgeFixture({}, true, { onDynamicSessionEvent: () => callback => {
    subscribeCount++; listener = callback; return { dispose() { disposeCount++; } };
  } }, { fixtureBinding: raw => events.push(JSON.parse(raw)) });
  const request = { method: 'session/subscribe', params: { sessionId: 'sess_fixture' }, workspace: { workspacePath: 'C:/fixture' } };
  await bridge.request(request); await bridge.request(request);
  assert.equal(subscribeCount, 1); assert.equal(disposeCount, 0);
  listener({ type: 'session.event', event: { type: 'tool.completed', payload: { output: 'private tool result' } } });
  assert.equal(events.length, 1);
  assert.equal(events[0].params.type, 'activity');
  assert.ok(!JSON.stringify(events).includes('private tool result'));
  await bridge.request({ ...request, method: 'session/unsubscribe' });
  assert.equal(disposeCount, 1);
  bridge.dispose(); assert.equal(disposeCount, 1);
});

test('public stream events forward only the fields the console reads', async () => {
  let listener, created = 0, disposed = 0;
  const events = [];
  const bridge = await bridgeFixture({}, true, { onDynamicSessionEvent: () => callback => { created++; listener = callback; return { dispose() { disposed++; } }; } },
    { fixtureBinding: raw => events.push(JSON.parse(raw)) });
  const request = { method: 'session/subscribe', params: { sessionId: 'sess_fixture' }, workspace: { workspacePath: 'C:/fixture' } };
  await bridge.request(request);
  const envelope = { id: 'evt_1', seq: 7, traceId: 'trace_'.repeat(20), timestamp: '2026-11-10T00:00:00Z', turnId: 'turn_1' };
  listener({ type: 'session.event', event: { ...envelope, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'hi', partId: 'part_1' } } });
  listener({ type: 'session.event', event: { ...envelope, type: 'turn.completed', payload: { duration: 1200 } } });
  listener({ type: 'session.event', event: { ...envelope, type: 'session.updated', payload: { mode: 'plan', previousMode: 'yolo' } } });
  listener({ type: 'session.event', event: { ...envelope, type: 'session.updated', payload: { usage: { input: 1 } } } });
  assert.deepEqual(events.map(e => e.params), [
    { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'hi' }, sessionId: 'sess_fixture' },
    { type: 'turn.completed', payload: { duration: 1200 }, sessionId: 'sess_fixture' },
    { type: 'settings', sessionId: 'sess_fixture' },
  ]);
  await bridge.request({ ...request, params: { ...request.params, refresh: true } });
  assert.deepEqual([created, disposed], [2, 1], 'refresh recreates the listener after a runtime resume');
});

test('heartbeat loss closes the desktop connection only after sustained silence', async () => {
  const client = new DesktopClient(), realSetInterval = global.setInterval;
  let closed = 0, heartbeat;
  global.setInterval = fn => { heartbeat = fn; return { unref() {} }; };
  try {
    client.socket = { close() { closed++; } };
    client.evaluate = () => Promise.reject(Object.assign(new Error('slow'), { code: 'TIMEOUT' }));
    client.startHeartbeat();
    const beat = async () => { heartbeat(); await new Promise(setImmediate); };
    await beat(); await beat();
    client.receive('{}'); await beat();
    assert.equal(closed, 0, 'traffic between failed heartbeats keeps the connection');
    await beat(); await beat();
    assert.equal(closed, 1, 'three silent failed intervals close it');
  } finally { global.setInterval = realSetInterval; }
});

test('two desktop bridge clients keep independent subscriptions and cleanup', async () => {
  let disposed = 0;
  const context = vm.createContext({ setTimeout: () => 0, clearTimeout() {}, performance: { getEntriesByType: () => [{ name: 'file:///fixture/subagentsStore-fixture.js' }] },
    document: { querySelectorAll: () => [] }, fixtureModule: { store: { getState: () => ({ sessionsById: {},
      baseServices: { zcodeAgentService: { onDynamicSessionEvent: () => () => ({ dispose() { disposed++; } }) } } }) } } });
  const source = installDesktopBridge.toString().replace('const module = await import(resource);', 'const module = fixtureModule;');
  await vm.runInContext(`(${source})('first')`, context);
  const first = context.__ctfOpsDesktopClients.get('first');
  await first.request({ method: 'session/subscribe', params: { sessionId: 'sess_fixture' }, workspace: { workspacePath: 'C:/fixture' } });
  await vm.runInContext(`(${source})('second')`, context);
  assert.equal(disposed, 0, 'connecting another client must not silence the first');
  first.dispose(); assert.equal(disposed, 1);
});

test('renderer reload immediately reconnects instead of keeping a missing bridge alive', () => {
  const client = new DesktopClient(); let closed = 0;
  client.socket = { close() { closed++; } };
  client.subscribed.add('sess_fixture');
  client.receive(JSON.stringify({ method: 'Runtime.executionContextsCleared', params: {} }));
  assert.equal(closed, 1, 'a reload destroys the bridge even while CDP remains connected');
  assert.equal(client.subscribed.size, 0, 'old subscriptions must not qualify for warm sends');
});

test('a missing bridge lease reconnects even when CDP keeps responding', async () => {
  const client = new DesktopClient(), realSetInterval = global.setInterval;
  let closed = 0, heartbeat;
  global.setInterval = fn => { heartbeat = fn; return { unref() {} }; };
  try {
    client.socket = { close() { closed++; } };
    client.evaluate = async expression => vm.runInNewContext(expression);
    client.startHeartbeat();
    heartbeat(); await new Promise(setImmediate);
    assert.equal(closed, 1, 'an absent renderer registry is a dead bridge, not a slow heartbeat');
  } finally { global.setInterval = realSetInterval; }
});

test('an abandoned bridge lease disposes subscriptions without stopping the native turn', async () => {
  let expire, disposed = 0;
  const bridge = await bridgeFixture({}, true, {
    onDynamicSessionEvent: () => () => ({ dispose() { disposed++; } }),
    stopSessionRuntime() { assert.fail('lease cleanup must never stop native work'); },
  }, { setTimeout: fn => { expire = fn; return 1; } });
  await bridge.request({ method: 'session/subscribe', params: { sessionId: 'sess_fixture' }, workspace: { workspacePath: 'C:/fixture' } });
  expire(); assert.equal(disposed, 1);
});

test('admitted native requests renew the lease when heartbeat admission is busy', async () => {
  let leases = 0, cleared = 0;
  const bridge = await bridgeFixture({}, true, { readSession: async () => ({}) }, {
    setTimeout() { leases++; return leases; }, clearTimeout() { cleared++; },
  });
  const installed = leases;
  await bridge.request({ method: 'session/read', params: { sessionId: 'sess_active' }, workspace: { workspacePath: 'C:/fixture' } });
  assert.equal(leases, installed + 1); assert.ok(cleared >= 2);
});

test('unsubscribe still disposes a listener after its remote project closes', async () => {
  let disposed = 0;
  const identity = 'ssh:right:/srv/ctf', workspace = { workspacePath: '/srv/ctf', workspaceIdentity: identity, remote: true };
  const project = remoteFixture(identity, 'sess_fixture');
  project.services.zcodeAgentService.onDynamicSessionEvent = () => () => ({ dispose() { disposed++; } });
  const projects = { right: project }, bridge = await bridgeFixture(projects);
  await bridge.request({ method: 'session/subscribe', params: { sessionId: 'sess_fixture' }, workspace });
  delete projects.right;
  const response = await bridge.request({ method: 'session/unsubscribe', params: { sessionId: 'sess_fixture' }, workspace });
  assert.ok(!response.error); assert.equal(disposed, 1);
});

test('forget releases both native aliases and workspace tracking even after a transport loss', async () => {
  const client = new DesktopClient();
  const workspace = { workspacePath: '/srv/fixture', nativeSessionId: 'sess_native' };
  client.workspaces.set('r_fixture', workspace); client.workspaces.set('sess_native', workspace);
  client.aliases.set('sess_native', 'r_fixture'); client.subscribed.add('sess_native');
  await client.forget('r_fixture');
  assert.equal(client.workspaces.size, 0); assert.equal(client.aliases.size, 0); assert.equal(client.subscribed.size, 0);
});

test('close releases this client even when renderer disposal fails', async () => {
  for (const failed of [false, true]) {
    const client = new DesktopClient(), calls = [];
    let closed = false;
    client.socket = { readyState: WebSocket.OPEN, close() { closed = true; } };
    client.workspaces.set('sess_fixture', { workspacePath: 'C:/fixture' });
    client.subscribed.add('sess_fixture'); client.aliases.set('sess_fixture', 'r_fixture');
    client.evaluate = async expression => {
      assert.ok(expression.includes(client.binding)); assert.match(expression, /dispose/);
      if (failed) throw new Error('Renderer unavailable');
    };
    client.call = async (method, params) => calls.push([method, params.name]);
    await client.close();
    assert.equal(closed, true);
    assert.equal(client.workspaces.size + client.subscribed.size + client.aliases.size, 0);
    assert.deepEqual(calls, failed ? [] : [['Runtime.removeBinding', client.binding]]);
  }
});

const remoteFixture = (identity, id, workspacePath = '/srv/ctf') => ({
  workspaceIdentity: identity, workspacePath,
  services: { zcodeAgentService: { createSession: async args => ({ session: { sessionId: id }, workspaceIdentity: args.workspaceIdentity }) } },
});

test('desktop bridge finds its preloaded module after renderer resource timings are cleared', async () => {
  const bridge = await bridgeFixture({}, false);
  assert.equal((await bridge.request({ method: 'session/create', params: {}, workspace: { workspacePath: 'C:/fixture' } })).result.session.sessionId, 'local');
});

test('remote dispatch requires an identity and never chooses a local workspace with no identity', async () => {
  const bridge = await bridgeFixture({ local: remoteFixture(undefined, 'wrong-local', 'C:/local') });
  await assert.rejects(bridge.request({ method: 'session/create', params: {}, workspace: { workspacePath: '/srv/ctf', remote: true } }), /identity|身份/);
  assert.equal((await bridge.request({ method: 'session/create', params: {}, workspace: { workspacePath: 'C:/local' } })).result.session.sessionId, 'local');
});

test('remote dispatch matches the exact identity when different hosts share one path', async () => {
  const bridge = await bridgeFixture({ wrong: remoteFixture('ssh:wrong:/srv/ctf', 'wrong-host'), right: remoteFixture('ssh:right:/srv/ctf', 'right-host') });
  const workspace = { workspacePath: '/srv/ctf', workspaceIdentity: 'ssh:right:/srv/ctf', remote: true };
  const result = await bridge.request({ method: 'session/create', params: {}, workspace });
  assert.equal(result.result.session.sessionId, 'right-host');
  assert.equal(result.result.workspaceIdentity, workspace.workspaceIdentity);
  await assert.rejects(bridge.request({ method: 'session/create', params: {}, workspace: { ...workspace, workspaceIdentity: 'ssh:missing:/srv/ctf' } }), /项目|workspace/);
});

test('remote dispatch rejects an identity with a different root and ambiguous identities', async () => {
  const identity = 'ssh:right:/srv/ctf';
  const workspace = { workspacePath: '/srv/ctf', workspaceIdentity: identity, remote: true };
  const otherRoot = await bridgeFixture({ other: remoteFixture(identity, 'other-root', '/srv/other') });
  await assert.rejects(otherRoot.request({ method: 'session/create', params: {}, workspace }), /项目|workspace/);
  const ambiguous = await bridgeFixture({ one: remoteFixture(identity, 'one'), two: remoteFixture(identity, 'two') });
  await assert.rejects(ambiguous.request({ method: 'session/create', params: {}, workspace }), /多个|ambiguous/);
});

test('desktop requests require a local transport and workspace', async () => {
  assert.throws(() => new DesktopClient({ port: 80 }));
  const client = new DesktopClient();
  await assert.rejects(client.request('session/create'), /workspace/);
  await assert.rejects(client.call('Runtime.evaluate'), /not connected/);
});

test('native session responses preserve workspace and forward only owned notifications', async () => {
  const events = [], client = new DesktopClient({ onNotification: event => events.push(event) });
  const workspace = { workspacePath: 'C:/fixture' };
  client.evaluate = async expression => {
    assert.match(expression, /session\/create/);
    return { result: { session: { sessionId: 'sess_fixture' } } };
  };
  await client.request('session/create', { workspace });
  assert.equal(client.workspaces.get('sess_fixture'), workspace);
  for (const sid of ['sess_foreign', 'sess_fixture']) client.receive(JSON.stringify({ method: 'Runtime.bindingCalled',
    params: { name: client.binding, payload: JSON.stringify({ method: 'session/event', params: { sessionId: sid, type: 'turn.completed' } }) } }));
  assert.equal(events.length, 1);
  assert.equal(events[0].params.sessionId, 'sess_fixture');
});

test('CDP exceptions and pending timeout are surfaced', async () => {
  const client = new DesktopClient();
  client.call = async () => ({ exceptionDetails: { exception: { description: 'native failure' } } });
  await assert.rejects(client.evaluate('1'), /native failure/);
  const timeoutClient = new DesktopClient();
  timeoutClient.socket = { readyState: WebSocket.OPEN, send() {} };
  await assert.rejects(timeoutClient.call('Runtime.evaluate', {}, 5), /timed out/);
  assert.equal(timeoutClient.pending.size, 0);
});

test('a disconnected desktop transport reports uncertain delivery through PROC_DOWN', async () => {
  const client = new DesktopClient();
  await assert.rejects(client.call('Runtime.evaluate'), error => error.code === 'PROC_DOWN');
});

test('CDP context loss preserves a transport error after evaluation has started', async () => {
  const client = new DesktopClient();
  client.socket = { readyState: WebSocket.OPEN, send() {} };
  const pending = client.evaluate('nativeRequest()');
  client.receive(JSON.stringify({ id: client.serial, error: { code: -32000, message: 'Execution context was destroyed.' } }));
  await assert.rejects(pending, error => error.code === 'CDP_ERROR' && error.cdpCode === -32000);
  assert.equal(client.pending.size, 0);
});

test('desktop overload rejects before sending and recovers when pending calls drain', async () => {
  const client = new DesktopClient(); let sent = 0;
  client.socket = { readyState: WebSocket.OPEN, bufferedAmount: 0, send() { sent++; } };
  const pending = Array.from({ length: 128 }, () => client.call('Runtime.evaluate', {}, 1000));
  try {
    await assert.rejects(client.call('Runtime.evaluate'), error => error.code === 'BUSY' && error.status === 503);
    assert.equal(sent, 128); assert.equal(client.pending.size, 128);
  } finally {
    for (const id of client.pending.keys()) client.receive(JSON.stringify({ id, result: {} }));
    await Promise.all(pending);
  }
  client.socket.bufferedAmount = 4 * 1024 * 1024 + 1;
  await assert.rejects(client.call('Runtime.evaluate'), error => error.code === 'BUSY');
  assert.equal(sent, 128); assert.equal(client.pending.size, 0);
  client.socket.bufferedAmount = 0;
  const recovered = client.call('Runtime.evaluate');
  client.receive(JSON.stringify({ id: client.serial, result: {} }));
  await recovered; assert.equal(sent, 129);
});

test('a busy desktop heartbeat does not disconnect live native work', async () => {
  let heartbeat, closed = false;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    addEventListener(name, callback) { if (name === 'open') queueMicrotask(callback); }
    close() { closed = true; }
  }
  const module = { exports: {} };
  new Function('require', 'module', 'fetch', 'WebSocket', 'setInterval', fs.readFileSync(require.resolve('../desktop-client.cjs'), 'utf8'))(
    require, module, async () => ({ ok: true, json: async () => [{ type: 'page', url: 'file:///Zcode/renderer/index.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9231/fixture' }] }), Socket, fn => { heartbeat = fn; return { unref() {} }; });
  const client = new module.exports.DesktopClient();
  client.call = async () => ({}); client.evaluate = async () => ({});
  await client.connect();
  client.evaluate = async () => { throw Object.assign(new Error('busy'), { code: 'BUSY' }); };
  heartbeat(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false, 'local admission pressure is not a dead connection');
  client.evaluate = async () => { throw Object.assign(new Error('lost'), { code: 'TIMEOUT' }); };
  heartbeat(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false, 'one slow interval is tolerated');
  heartbeat(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, true, 'an actually unresponsive connection must recover');
});

test('native history uses desktop V4 rows and preserves user receipts and tool results', async () => {
  const bridge = await bridgeFixture({}, true, { conversationRowsRangeV4: async args => {
    assert.equal(args.sessionId, 'sess_fixture');
    assert.equal(args.limit, 200);
    return { hasMore: true, rows: [
      { kind: 'userInput', entityId: 'input-1', text: 'exact receipt\n[action:1]' },
      { kind: 'reasoning', text: 'private reasoning' },
      { kind: 'toolCall', entityId: 'call-1', toolName: 'terminal', output: 'TOOL_OK' },
      { kind: 'assistantText', entityId: 'reply-1', text: 'REPLY_OK' },
    ] };
  } });
  const response = await bridge.request({ method: 'session/messages', params: { sessionId: 'sess_fixture', limit: 200 }, workspace: { workspacePath: 'C:/fixture' } });
  assert.ok(!response.error, response.error?.message);
  const messages = response.result.messages;
  assert.equal(messages.length, 3);
  assert.equal(messages[0].info.role, 'user');
  assert.equal(messages[0].info.id, 'input-1');
  assert.equal(messages[0].parts[0].text, 'exact receipt\n[action:1]');
  assert.equal(messages[1].parts[0].type, 'tool');
  assert.equal(messages[1].parts[0].output, 'TOOL_OK');
  assert.equal(messages[2].info.role, 'assistant');
  assert.equal(response.result.hasMore, true);
});

test('native history errors remain errors rather than empty receipts', async () => {
  const bridge = await bridgeFixture({}, true, { conversationRowsRangeV4: async () => { throw new Error('History unavailable'); } });
  const response = await bridge.request({ method: 'session/messages', params: { sessionId: 'sess_fixture' }, workspace: { workspacePath: 'C:/fixture' } });
  assert.match(response.error.message, /History unavailable/);
});
