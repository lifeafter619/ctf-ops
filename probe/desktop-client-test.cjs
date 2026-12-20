'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { DesktopClient, installDesktopBridge } = require('../desktop-client.cjs');

async function bridgeFixture(sessionsById, timings = true, methods = {}, setup = {}) {
  const baseServices = { zcodeAgentService: { createSession: async () => ({ session: { sessionId: 'local' } }), ...methods }, ...setup.base };
  const context = vm.createContext({
    setTimeout: () => 0, clearTimeout() {},
    performance: { getEntriesByType: () => timings ? [{ name: 'file:///fixture/subagentsStore-fixture.js' }] : [] },
    document: { querySelectorAll: () => [{ href: 'file:///fixture/subagentsStore-fixture.js' }] },
    fixtureModule: { store: { getState: () => ({ baseServices, sessionsById, unregisterSession: id => { delete sessionsById[id]; } }) } }, ...setup,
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
  listener({ type: 'session.event', event: { ...envelope, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'hi', partId: 'part_1', assistantMessageId: 'msg_1' } } });
  listener({ type: 'session.event', event: { ...envelope, type: 'turn.completed', payload: { duration: 1200 } } });
  listener({ type: 'session.event', event: { ...envelope, type: 'session.updated', payload: { mode: 'plan', previousMode: 'yolo' } } });
  listener({ type: 'session.event', event: { ...envelope, type: 'session.updated', payload: { usage: { input: 1 } } } });
  assert.deepEqual(events.map(e => e.params), [
    { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'hi', partId: 'part_1', assistantMessageId: 'msg_1' }, sessionId: 'sess_fixture' },
    { type: 'turn.completed', payload: { duration: 1200 }, sessionId: 'sess_fixture' },
    { type: 'settings', sessionId: 'sess_fixture' },
  ]);
  await bridge.request({ ...request, params: { ...request.params, refresh: true } });
  assert.deepEqual([created, disposed], [2, 1], 'refresh recreates the listener after a runtime resume');
});

test('token deltas are joined per speech segment and never reordered around other events', async () => {
  let listener, clock = 1000;
  const events = [], timers = [];
  const bridge = await bridgeFixture({}, true, { onDynamicSessionEvent: () => callback => { listener = callback; return { dispose() {} }; }, stopSessionRuntime: async () => ({}) },
    { fixtureBinding: raw => events.push(JSON.parse(raw).params), Date: { now: () => clock }, setTimeout: fn => timers.push(fn) });
  await bridge.request({ method: 'session/subscribe', params: { sessionId: 'sess_batch' }, workspace: { workspacePath: 'C:/fixture' } });
  const delta = (text, id = 'msg_1') => listener({ type: 'session.event', event: { type: 'model.streaming', payload: { kind: 'text_delta', delta: text, assistantMessageId: id } } });
  const texts = () => events.filter(e => e.type === 'model.streaming').map(e => e.payload.delta);
  const leases = timers.length; // the bridge's own lease timers
  delta('a');
  assert.deepEqual(texts(), ['a'], 'the first token is not delayed');
  delta('b'); delta('c'); delta('d');
  assert.deepEqual(texts(), ['a'], 'tokens inside the window wait');
  assert.equal(timers.length - leases, 1, 'one trailing timer covers the window');
  clock += 100; delta('e');
  assert.deepEqual(texts(), ['a', 'bcde'], 'elapsed time flushes without relying on the timer');
  delta('f'); delta('g', 'msg_2');
  assert.deepEqual(texts(), ['a', 'bcde', 'f'], 'a new speech segment flushes the previous one');
  listener({ type: 'session.event', event: { type: 'turn.completed', payload: { duration: 5 } } });
  assert.deepEqual(events.map(e => e.type === 'model.streaming' ? e.payload.delta : e.type), ['a', 'bcde', 'f', 'g', 'turn.completed'], 'pending text precedes the turn boundary');
  assert.equal(events[3].payload.assistantMessageId, 'msg_2');
  delta('h');
  listener({ type: 'session.event', event: { type: 'model.streaming', payload: { kind: 'reasoning_delta', delta: 'private thought' } } });
  assert.deepEqual(events.slice(-2).map(e => e.type === 'model.streaming' ? e.payload.delta : e.type), ['h', 'activity'], 'a forwarded activity signal follows the text that came before it');
  assert.ok(!JSON.stringify(events).includes('private thought'));
  // A bookkeeping event that is not forwarded must not end a young batch (a runtime pairing one with every token would
  // otherwise defeat the batching), but it does release text that has already waited a full window.
  const usage = () => listener({ type: 'session.event', event: { type: 'session.updated', payload: { usage: { output: 1 } } } });
  const sentBefore = events.length;
  delta('i'); usage(); delta('j'); usage();
  assert.equal(events.length, sentBefore, 'tokens paired with unforwarded events still share one batch');
  clock += 100; usage();
  assert.deepEqual(texts().at(-1), 'ij', 'an unforwarded event releases text older than the window');
  delta('tail'); clock += 1; delta('!'); timers.at(-1)();
  assert.deepEqual(texts().slice(-2), ['ij', 'tail!'], 'the trailing timer delivers the remainder');
  delta('x'); delta(undefined);
  assert.deepEqual(texts().slice(-2), ['x', undefined], 'a delta that cannot be joined is passed through after the pending text');
  // A stop must not overtake text the renderer has already seen: the console writes its stop line when the stop is answered.
  delta('y'); delta('z');
  assert.notEqual(texts().at(-1), 'yz', 'the tail is still waiting on its timer');
  await bridge.request({ method: 'session/stop', params: { sessionId: 'sess_batch' }, workspace: { workspacePath: 'C:/fixture' } });
  assert.equal(texts().at(-1), 'yz', 'pending text is delivered before the stop is answered, without the timer');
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
  services: {
    projectService: { readProjects: async () => [{ id: 'project_' + id, hostId: identity?.slice(0, -workspacePath.length - 1),
      deleted: false, roots: [{ rootPath: workspacePath }] }] },
    zcodeAgentService: { createSession: async args => {
      if (!args.projectId) throw new Error('project.remote-project-required');
      assert.equal(args.projectId, 'project_' + id);
      return { session: { sessionId: id }, workspaceIdentity: args.workspaceIdentity };
    } },
  },
});

test('remote creation and readiness resolve a project on the connected host', async () => {
  const project = remoteFixture('remote:server:fixture:/srv/ctf', 'right');
  project.services.modelSelectionService = { getView: async () => ({ providers: [{ providerId: 'fixture', models: [
    { modelId: 'model', config: { optionSpecs: { reasoningLevel: { values: ['high'] } } } },
  ] }] }) };
  const workspace = { workspacePath: '/srv/ctf', workspaceIdentity: project.workspaceIdentity, remote: true };
  const bridge = await bridgeFixture({ project });
  const model = { providerId: 'fixture', modelId: 'model', options: { reasoningLevel: 'high' } };
  assert.equal((await bridge.request({ method: 'workspace/check', params: { model }, workspace })).result.ok, true);
  const created = await bridge.request({ method: 'session/create', params: { model, projectId: 'untrusted' }, workspace });
  assert.ok(!created.error, created.error?.message);
  assert.equal(created.result.session.sessionId, 'right');
  const valid = (await project.services.projectService.readProjects())[0];
  for (const projects of [[], [{ ...valid, deleted: true }], [{ ...valid, hostId: 'other-host' }],
    [{ ...valid, roots: [{ rootPath: '/srv' }] }], [valid, { ...valid, id: 'ambiguous' }]]) {
    project.services.projectService.readProjects = async () => projects;
    for (const method of ['workspace/check', 'session/create']) {
      const result = await bridge.request({ method, params: { model }, workspace });
      assert.match(result.error?.message || '', /远程项目/, method + ' must reject a missing or ambiguous project before creation');
    }
  }
});

test('native remote routing uses the live SSH target and its actual identity without a local project row', async () => {
  const project = remoteFixture('remote:server:fixture:/srv/ctf', 'right');
  project.target = { kind: 'ssh', host: 'example.test', username: 'ctf', port: 2222 };
  const other = remoteFixture('remote:server:other:/srv/ctf', 'wrong');
  other.target = { ...project.target, username: 'other' };
  const bridge = await bridgeFixture({ project, other });
  const workspace = { workspacePath: '/srv/ctf/', remote: true, remoteTarget: { host: 'EXAMPLE.test', username: 'ctf', port: 2222 } };
  const response = await bridge.request({ method: 'session/create', params: {}, workspace });
  assert.equal(response.result.session.sessionId, 'right');
  assert.equal(response.result.workspaceIdentity, project.workspaceIdentity);
  assert.match((await bridge.request({ method: 'session/create', params: {}, workspace: { ...workspace, workspaceIdentity: undefined, remoteTarget: { ...workspace.remoteTarget, port: 22 } } })).error.message, /远程项目/);
});

test('serialized native requests pin the resolved project identity for the session lifetime', async () => {
  let sends = 0;
  const original = 'ssh:original:/srv/ctf';
  const projects = { first: { workspaceIdentity: original, workspacePath: '/srv/ctf',
    target: { kind: 'ssh', host: 'fixture.test', username: 'ctf', port: 22 },
    services: { projectService: remoteFixture(original, 'original').services.projectService, zcodeAgentService: {
      createSession: async () => ({ session: { sessionId: 'sess_original', workspace: { workspacePath: '/srv/ctf', workspaceIdentity: original } } }),
      sendPrompt: async () => { sends++; return {}; },
    } },
  } };
  const bridge = await bridgeFixture(projects), client = new DesktopClient();
  client.evaluate = expression => vm.runInNewContext(expression, { __ctfOpsDesktopClients: new Map([[client.binding, bridge]]) });
  await client.request('session/create', {}, { workspacePath: '/srv/ctf/', remote: true, remoteTarget: { host: 'fixture.test', username: 'ctf', port: 22 } });
  assert.equal(client.workspaces.get('sess_original').workspaceIdentity, original);
  assert.equal(client.workspaces.get('sess_original').workspacePath, '/srv/ctf');
  await client.request('session/send', { sessionId: 'sess_original', content: 'fixture' });
  assert.equal(sends, 1);
  projects.first = { ...projects.first, workspaceIdentity: 'ssh:replacement:/srv/ctf' };
  assert.match((await client.request('session/send', { sessionId: 'sess_original', content: 'fixture' })).error.message, /远程项目/);
  assert.equal(sends, 1, 'the old session must never be sent through a replacement identity');
});

test('native remote disconnects preserve their transport code after prompt admission', async () => {
  let accepted = 0;
  const bridge = await bridgeFixture({}, true, { sendPrompt: async () => {
    accepted++;
    throw Object.assign(new Error('ZCODE_REMOTE_WORKSPACE_DISCONNECTED'), { code: 'ZCODE_REMOTE_WORKSPACE_DISCONNECTED' });
  } });
  const response = await bridge.request({ method: 'session/send', params: { sessionId: 'sess_fixture', content: 'fixture' }, workspace: { workspacePath: '/srv/ctf' } });
  assert.equal(accepted, 1);
  assert.equal(response.error.code, 'ZCODE_REMOTE_WORKSPACE_DISCONNECTED', 'a transport loss is not an admission refusal');
});

test('resumed legacy aliases retain the resolved native workspace', async () => {
  const identity = 'ssh:original:/srv/ctf';
  const project = remoteFixture(identity, 'sess_native'); project.target = { kind: 'ssh', host: 'fixture.test', username: 'ctf', port: 22 };
  project.services.zcodeAgentService.resumeSession = async () => ({ session: { sessionId: 'sess_native' } });
  const bridge = await bridgeFixture({ project }), client = new DesktopClient();
  client.evaluate = expression => vm.runInNewContext(expression, { __ctfOpsDesktopClients: new Map([[client.binding, bridge]]) });
  await client.request('session/resume', { sessionId: 'r_legacy' }, { workspacePath: '/srv/ctf', remote: true, nativeSessionId: 'sess_native', remoteTarget: project.target });
  assert.equal(client.workspaces.get('r_legacy').workspaceIdentity, identity);
  assert.equal(client.workspaces.get('sess_native').workspaceIdentity, identity);
});

test('native readiness rejects unavailable models and unsupported reasoning without creating a session', async () => {
  let creates = 0;
  const bridge = await bridgeFixture({}, true, { createSession: async () => { creates++; return {}; } }, {
    fixtureModule: { store: { getState: () => ({ sessionsById: {}, baseServices: {
      zcodeAgentService: {}, modelSelectionService: { getView: async () => ({ providers: [{ providerId: 'fixture', models: [
        { modelId: 'model', config: { optionSpecs: { reasoningLevel: { values: ['low', 'high'] } } } },
      ] }] }) },
    } }) } },
  });
  const check = model => bridge.request({ method: 'workspace/check', params: { model }, workspace: { workspacePath: 'C:/fixture' } });
  assert.equal((await check({ providerId: 'fixture', modelId: 'model', options: { reasoningLevel: 'high' } })).result.ok, true);
  assert.match((await check({ providerId: 'fixture', modelId: 'missing' })).error.message, /模型/);
  assert.match((await check({ providerId: 'fixture', modelId: 'model', options: { reasoningLevel: 'max' } })).error.message, /推理/);
  assert.equal(creates, 0);
});

test('desktop bridge finds its preloaded module after renderer resource timings are cleared', async () => {
  const bridge = await bridgeFixture({}, false);
  assert.equal((await bridge.request({ method: 'session/create', params: {}, workspace: { workspacePath: 'C:/fixture' } })).result.session.sessionId, 'local');
});

test('remote dispatch requires an identity and never chooses a local workspace with no identity', async () => {
  const bridge = await bridgeFixture({ local: remoteFixture(undefined, 'wrong-local', 'C:/local') });
  assert.match((await bridge.request({ method: 'session/create', params: {}, workspace: { workspacePath: '/srv/ctf', remote: true } })).error.message, /identity|身份/);
  assert.equal((await bridge.request({ method: 'session/create', params: {}, workspace: { workspacePath: 'C:/local' } })).result.session.sessionId, 'local');
});

test('remote dispatch matches the exact identity when different hosts share one path', async () => {
  const bridge = await bridgeFixture({ wrong: remoteFixture('ssh:wrong:/srv/ctf', 'wrong-host'), right: remoteFixture('ssh:right:/srv/ctf', 'right-host') });
  const workspace = { workspacePath: '/srv/ctf', workspaceIdentity: 'ssh:right:/srv/ctf', remote: true };
  const result = await bridge.request({ method: 'session/create', params: {}, workspace });
  assert.equal(result.result.session.sessionId, 'right-host');
  assert.equal(result.result.workspaceIdentity, workspace.workspaceIdentity);
  assert.match((await bridge.request({ method: 'session/create', params: {}, workspace: { ...workspace, workspaceIdentity: 'ssh:missing:/srv/ctf' } })).error.message, /项目|workspace/);
});

test('remote dispatch rejects an identity with a different root and ambiguous identities', async () => {
  const identity = 'ssh:right:/srv/ctf';
  const workspace = { workspacePath: '/srv/ctf', workspaceIdentity: identity, remote: true };
  const otherRoot = await bridgeFixture({ other: remoteFixture(identity, 'other-root', '/srv/other') });
  assert.match((await otherRoot.request({ method: 'session/create', params: {}, workspace })).error.message, /项目|workspace/);
  const ambiguous = await bridgeFixture({ one: remoteFixture(identity, 'one'), two: remoteFixture(identity, 'two') });
  assert.match((await ambiguous.request({ method: 'session/create', params: {}, workspace })).error.message, /多个|ambiguous/);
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

test('subagent streams keep their identity and cannot finish their parent turn', async () => {
  const listeners = new Map(), events = []; let disposed = 0, clock = 5000;
  const bridge = await bridgeFixture({}, true, { onDynamicSessionEvent: args => listener => {
    listeners.set(args.sessionId, listener); return { dispose() { disposed++; } };
  } }, { fixtureBinding: raw => events.push(JSON.parse(raw)), Date: { now: () => clock } });
  const request = { method: 'session/subscribe', params: { sessionId: 'sess_parent' }, workspace: { workspacePath: 'C:/fixture' } };
  await bridge.request(request);
  listeners.get('sess_parent')({ type: 'session.event', event: { type: 'tool.updated', payload: {
    source: 'subagent', agentId: 'search-1', agentType: 'search', childSessionId: 'sess_child', kind: 'started', toolName: 'web_search', input: 'private args',
  } } });
  assert.ok(listeners.has('sess_child'), 'actual child session must be subscribed');
  listeners.get('sess_child')({ type: 'session.event', event: { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'public research', partId: 'part_1', assistantMessageId: 'msg_child_1' } } });
  // A subagent working without text is still activity: the parent emits nothing meanwhile and the card would read as silent.
  const childTool = () => listeners.get('sess_child')({ type: 'session.event', event: { type: 'tool.updated', payload: { toolName: 'bash', input: 'private args' } } });
  childTool();
  assert.ok(!events.some(e => e.params.type === 'activity' && e.params.agent), 'the signal is limited to one a second across parent and children');
  clock += 1000; childTool();
  assert.deepEqual(events.at(-1).params, { type: 'activity', sessionId: 'sess_parent', agent: { id: 'search-1', name: 'search', sessionId: 'sess_child' } });
  listeners.get('sess_child')({ type: 'session.event', event: { type: 'turn.completed', payload: { response: 'private payload' } } });
  const output = events.find(e => e.params.payload?.delta === 'public research');
  assert.equal(output.params.sessionId, 'sess_parent');
  assert.deepEqual(output.params.agent, { id: 'search-1', name: 'search', sessionId: 'sess_child' });
  assert.equal(output.params.payload.assistantMessageId, 'msg_child_1', 'child speech segments must keep their message identity');
  assert.equal(events.filter(e => e.params.type === 'turn.completed').length, 0);
  assert.ok(!JSON.stringify(events).includes('private'));
  await bridge.request({ ...request, method: 'session/unsubscribe' });
  assert.equal(disposed, 2);
});

test('completed subagents dispose listeners so long sessions can exceed 32 sequential subagents', async () => {
  const listeners = new Map(), events = []; let disposed = 0;
  const bridge = await bridgeFixture({}, true, { onDynamicSessionEvent: args => listener => {
    listeners.set(args.sessionId, listener); return { dispose() { disposed++; listeners.delete(args.sessionId); } };
  } }, { fixtureBinding: raw => events.push(JSON.parse(raw)) });
  const request = { method: 'session/subscribe', params: { sessionId: 'sess_parent' }, workspace: { workspacePath: 'C:/fixture' } };
  await bridge.request(request);
  for (let i = 0; i < 40; i++) {
    const id = 'sess_child_' + i;
    listeners.get('sess_parent')({ type: 'session.event', event: { type: 'tool.updated', payload: {
      source: 'subagent', agentId: 'sub-' + i, agentType: 'search', childSessionId: id,
    } } });
    assert.ok(listeners.has(id), `subagent ${i} should be subscribed`);
    listeners.get(id)({ type: 'session.event', event: { type: i % 2 ? 'turn.failed' : 'turn.completed', payload: {} } });
    assert.ok(!listeners.has(id), `subagent ${i} listener should be disposed on completion`);
  }
  assert.equal(disposed, 40);
  await bridge.request({ ...request, method: 'session/unsubscribe' });
  assert.equal(disposed, 41);
});

test('public history includes identified subagent summaries', async () => {
  const bridge = await bridgeFixture({}, true, { conversationRowsRangeV4: async () => ({ rows: [
    { kind: 'subagent', entityId: 'search-1', childSessionId: 'sess_child', subagentType: 'search', status: 'success', summaryText: 'Research result' },
  ] }) });
  const response = await bridge.request({ method: 'session/messages', params: { sessionId: 'sess_parent' }, workspace: { workspacePath: 'C:/fixture' } });
  assert.equal(response.result.messages.length, 1);
  assert.equal(response.result.messages[0].info.agent.name, 'search');
  assert.equal(response.result.messages[0].parts[0].text, 'Research result');
});

test('remote workspace loading returns a retryable error through the actual bridge', async () => {
  const bridge = await bridgeFixture({});
  const response = await bridge.request({ method: 'workspace/check', params: {}, workspace: {
    workspacePath: '/fixture', remote: true, remoteTarget: { host: 'fixture.invalid', username: 'fixture', port: 22 },
  } });
  assert.equal(response.error.code, 'REMOTE_PROJECT_NOT_READY');
});

test('an online host whose project tab was never shown is opened on demand, once', async () => {
  const identity = 'remote:server:fixture:/srv/ctf', sessionsById = {}, calls = [];
  const project = remoteFixture(identity, 'opened');
  const target = { kind: 'ssh', host: 'example.test', username: 'ctf', port: 22, passwordCredentialKey: 'key' };
  const host = { id: 'remote:server:fixture', target };
  const base = {
    remoteProjectService: {
      readDirectory: async () => ({ hosts: [host, { id: 'remote:server:other', target: { ...target, username: 'other' } }], entries: [
        { hostId: host.id, projectId: 'project_opened', roots: [{ rootPath: '/srv/ctf' }] },
        { hostId: 'remote:server:other', projectId: 'project_other', roots: [{ rootPath: '/srv/ctf' }] }] }),
      connectHost: async id => { calls.push('host:' + id); return host; },
    },
    projectService: { prepareSession: async args => { calls.push('prepare:' + args.projectId); return { workspacePath: '/srv/ctf', workspaceIdentity: identity }; } },
  };
  const zcode = {
    connectRemote: async wanted => { calls.push('connect:' + wanted.username); sessionsById.s1 = { ...project, workspacePath: '/', workspaceIdentity: 'remote:server:fixture:/' }; return { success: true, sessionId: 's1' }; },
    bindRemoteWorkspaceSessionContext: async bound => { calls.push('bind:' + bound.workspaceIdentity); sessionsById.s1 = { ...project, target }; return { success: true }; },
    disposeRemoteSession: async id => { calls.push('dispose:' + id); }, // the host closes it; the store entry is the bridge's to remove
  };
  const bridge = await bridgeFixture(sessionsById, true, {}, { zcode, base });
  const workspace = () => ({ workspacePath: '/srv/ctf', remote: true, remoteTarget: { host: 'EXAMPLE.test', username: 'ctf', port: 22 } });
  const [first, second] = await Promise.all([workspace(), workspace()].map(ws => bridge.request({ method: 'session/create', params: {}, workspace: ws })));
  assert.equal(first.result?.session.sessionId, 'opened', first.error?.message);
  assert.equal(second.result?.workspaceIdentity, identity);
  assert.deepEqual(calls, ['host:remote:server:fixture', 'prepare:project_opened', 'connect:ctf', 'bind:' + identity], 'concurrent requests share one open');
  // A project the desktop does not know is a configuration fault, reported at once rather than retried as "connecting".
  for (const [ws, pattern] of [[{ ...workspace(), workspacePath: '/srv/absent' }, /没有远程项目 \/srv\/absent/],
    [{ ...workspace(), remoteTarget: { host: 'unknown.test', username: 'ctf', port: 22 } }, /没有 SSH 连接 ctf@unknown\.test:22/]]) {
    const missing = await bridge.request({ method: 'workspace/check', params: {}, workspace: ws });
    assert.equal(missing.error.code, 'REMOTE_PROJECT_MISSING'); assert.match(missing.error.message, pattern);
  }
  // A failed bind releases the half-open session and stays retryable.
  delete sessionsById.s1; calls.length = 0;
  zcode.bindRemoteWorkspaceSessionContext = async () => ({ success: false, error: 'bind refused' });
  const failed = await bridge.request({ method: 'workspace/check', params: {}, workspace: workspace() });
  assert.equal(failed.error.code, 'REMOTE_PROJECT_NOT_READY'); assert.match(failed.error.message, /bind refused/);
  assert.equal(calls.at(-1), 'dispose:s1'); assert.equal(sessionsById.s1, undefined);
});

test('a remote host that never finishes connecting does not hold up another host', async () => {
  const sessionsById = {}, hosts = ['stuck', 'fine'].map(name => ({ id: 'remote:server:' + name, target: { kind: 'ssh', host: name + '.test', username: 'ctf', port: 22 } }));
  const base = {
    remoteProjectService: {
      readDirectory: async () => ({ hosts, entries: hosts.map(h => ({ hostId: h.id, projectId: 'project_' + h.target.host, roots: [{ rootPath: '/srv/ctf' }] })) }),
      connectHost: id => id === hosts[0].id ? new Promise(() => {}) : Promise.resolve(hosts[1]),
    },
    projectService: { prepareSession: async args => ({ workspacePath: '/srv/ctf', workspaceIdentity: args.hostId + ':/srv/ctf' }) },
  };
  const zcode = {
    connectRemote: async target => { sessionsById.s2 = { ...remoteFixture(hosts[1].id + ':/srv/ctf', 'fine-session'), target }; return { success: true, sessionId: 's2' }; },
    bindRemoteWorkspaceSessionContext: async () => ({ success: true }), disposeRemoteSession: async () => {},
  };
  const bridge = await bridgeFixture(sessionsById, true, {}, { zcode, base });
  const request = host => bridge.request({ method: 'session/create', params: {}, workspace: { workspacePath: '/srv/ctf', remote: true, remoteTarget: { host, username: 'ctf', port: 22 } } });
  request('stuck.test'); // never settles: bridgeFixture's setTimeout stub means its "still connecting" timer never fires either
  const fine = await request('fine.test');
  assert.equal(fine.result?.session.sessionId, 'fine-session', fine.error?.message);
});
