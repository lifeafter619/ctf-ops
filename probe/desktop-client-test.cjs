'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { DesktopClient, installDesktopBridge } = require('../desktop-client.cjs');

async function bridgeFixture(sessionsById, timings = true, methods = {}) {
  const baseServices = { zcodeAgentService: { createSession: async () => ({ session: { sessionId: 'local' } }), ...methods } };
  const context = vm.createContext({
    performance: { getEntriesByType: () => timings ? [{ name: 'file:///fixture/subagentsStore-fixture.js' }] : [] },
    document: { querySelectorAll: () => [{ href: 'file:///fixture/subagentsStore-fixture.js' }] },
    fixtureModule: { store: { getState: () => ({ baseServices, sessionsById }) } },
  });
  // Replace only the installed renderer module import; exercise the actual bridge routing.
  const source = installDesktopBridge.toString().replace('const module = await import(resource);', 'const module = fixtureModule;');
  await vm.runInContext(`(${source})('fixtureBinding')`, context);
  return context.__ctfOpsDesktop;
}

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
