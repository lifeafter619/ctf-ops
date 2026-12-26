'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { installAntigravityBridge, DesktopClient } = require('../antigravity-client.cjs');

async function fixture(t) {
  const calls = [], events = [], summaries = {}, trajectories = {};
  const context = vm.createContext({ URL, AbortSignal, crypto: require('node:crypto').webcrypto,
    location: { protocol: 'https:', hostname: '127.0.0.1', origin: 'https://127.0.0.1:5154' },
    document: { cookie: '' }, localStorage: { getItem: () => 'fixture-token' },
    __APP_CONFIG__: {}, setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    binding: event => events.push(JSON.parse(event)),
    fetch: async (url, options) => {
      const method = url.split('/').at(-1), body = JSON.parse(options.body);
      calls.push({ method, body, headers: options.headers });
      let result = {};
      if (method === 'GetCascadeModelConfigData') result = { clientModelConfigs: [
        { modelId: 'model-a', label: 'Model A', modelOrAlias: { model: 'MODEL_A' } },
        { modelId: 'alias', label: 'Unresolved', modelOrAlias: { alias: 'latest' } }], defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_A' } } };
      if (method === 'StartCascade') {
        result = { cascadeId: body.cascadeId };
        summaries[body.cascadeId] = { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0,
          workspaces: body.workspaceUris.map(workspaceFolderAbsoluteUri => ({ workspaceFolderAbsoluteUri })) };
        trajectories[body.cascadeId] = [];
      }
      if (method === 'GetAllCascadeTrajectories') result = { trajectorySummaries: summaries };
      if (method === 'GetCascadeTrajectorySteps') result = { steps: (trajectories[body.cascadeId] || []).slice(body.stepOffset || 0) };
      if (method === 'SendUserCascadeMessage') {
        trajectories[body.cascadeId].push({ status: 3, userInput: { items: body.items, clientMessageId: body.clientMessageId } });
        summaries[body.cascadeId] = { ...summaries[body.cascadeId], status: 2, stepCount: trajectories[body.cascadeId].length };
      }
      if (method === 'CancelCascadeInvocation') summaries[body.cascadeId].status = 1;
      return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(result)) };
    },
  });
  await vm.runInContext(`(${installAntigravityBridge.toString()})('binding')`, context);
  const client = context.__ctfOpsDesktopClients.get('binding');
  t.after(() => client.dispose());
  const request = async (method, params = {}) => client.request({ method, params, workspace: { workspacePath: 'C:/fixture', workspaceUri: 'file:///C:/fixture' } });
  return { calls, events, summaries, trajectories, client, request, context };
}

test('native create/send uses runtime model enum and keeps authentication inside renderer', async t => {
  const f = await fixture(t);
  const models = await f.request('provider/models');
  assert.deepEqual(JSON.parse(JSON.stringify(models.result.providers[0].models)).map(m => m.modelId), ['default', 'model-a']);
  const created = await f.request('session/create', { model: { providerId: 'antigravity', modelId: 'model-a' }, mode: 'desktop' });
  const sid = created.result.session.sessionId;
  assert.match(sid, /^ag:/);
  await f.request('session/subscribe', { sessionId: sid });
  await f.request('session/send', { sessionId: sid, content: 'hello', inputId: 'input-1' });
  const start = f.calls.find(c => c.method === 'StartCascade');
  assert.equal(start.body.source, 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT');
  assert.equal(start.body.requestedModel, 'MODEL_A');
  assert.deepEqual(start.body.workspaceUris, ['file:///C:/fixture']);
  const send = f.calls.find(c => c.method === 'SendUserCascadeMessage');
  assert.deepEqual(send.body.items, [{ text: 'hello' }]);
  assert.equal(send.body.cascadeConfig.plannerConfig.planModel, 'MODEL_A');
  assert.equal(send.body.clientMessageId, 'input-1');
  assert.equal(send.headers['x-codeium-csrf-token'], 'fixture-token');
  assert.ok(!JSON.stringify([models, created, f.events]).includes('fixture-token'));
  assert.equal((await f.request('session/setMode', { sessionId: sid, mode: 'plan' })).error.code, -32602);
});

test('polling forwards public text once, observes idle barriers and persists a restart cursor', async t => {
  const f = await fixture(t);
  const created = await f.request('session/create', { mode: 'desktop' });
  const sid = created.result.session.sessionId, id = sid.slice(3);
  await f.request('session/subscribe', { sessionId: sid });
  await f.request('session/send', { sessionId: sid, content: 'hello' });
  f.trajectories[id].push({ status: 2, plannerResponse: { response: 'Public', thinking: 'PRIVATE', rawThinking: 'PRIVATE' } });
  f.summaries[id].stepCount = 2;
  await f.client.poll(); await f.client.poll();
  const deltas = () => f.events.filter(e => e.params.type === 'model.streaming').map(e => e.params.payload.delta).join('');
  assert.equal(deltas(), 'Public');
  f.trajectories[id][1].plannerResponse.response += ' reply';
  f.trajectories[id][1].status = 3;
  f.summaries[id].status = 1; f.summaries[id].hasRunningSubagents = true;
  await f.client.poll();
  assert.equal(deltas(), 'Public reply');
  assert.ok(!f.events.some(e => e.params.type === 'turn.completed'));
  f.summaries[id].hasRunningSubagents = false;
  await f.client.poll();
  assert.ok(f.events.some(e => e.params.type === 'turn.completed'));
  assert.ok(!JSON.stringify(f.events).includes('PRIVATE'));
  const cursor = f.events.filter(e => e.params.type === 'checkpoint').at(-1).params.payload;
  await f.request('session/unsubscribe', { sessionId: sid });
  await f.request('session/subscribe', { sessionId: sid, cursor });
  await f.client.poll();
  assert.equal(deltas(), 'Public reply');
});

test('Antigravity discovery accepts only its local authenticated page and rejects remote workspaces', async () => {
  const client = new DesktopClient({ port: 9232 });
  assert.equal(client.port, 9232);
  assert.equal(client.targetMatches({ type: 'page', url: 'https://127.0.0.1:5154/' }), true);
  assert.equal(client.targetMatches({ type: 'page', url: 'http://127.0.0.1:18291/c/5cdbca69-0dae-4b93-8d20-633a2f026541' }), true);
  assert.equal(client.targetMatches({ type: 'page', url: 'https://127.0.0.1:5154/c/5cdbca69-0dae-4b93-8d20-633a2f026541' }), true);
  assert.equal(client.targetMatches({ type: 'page', url: 'https://example.com/' }), false);
  await assert.rejects(client.request('session/create', {}, { workspacePath: '/remote', remote: true }), /local workspace/i);
});

test('concurrent sends admit once and timeout receipts are retained without automatic resubmission', async t => {
  const f = await fixture(t);
  const sid = (await f.request('session/create', { mode: 'desktop' })).result.session.sessionId;
  await f.request('session/subscribe', { sessionId: sid });
  const results = await Promise.all([f.request('session/send', { sessionId: sid, content: 'one' }), f.request('session/send', { sessionId: sid, content: 'two' })]);
  assert.equal(f.calls.filter(c => c.method === 'SendUserCascadeMessage').length, 1);
  assert.equal(results.filter(r => r.error?.code === -32010).length, 1);
  await f.client.poll();
  f.summaries[sid.slice(3)].status = 1; await f.client.poll();
  const original = f.context.fetch;
  f.context.fetch = async (url, options) => {
    if (url.endsWith('/SendUserCascadeMessage')) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    return original(url, options);
  };
  assert.equal((await f.request('session/send', { sessionId: sid, content: 'uncertain' })).error.code, 'TIMEOUT');
  assert.equal((await f.request('session/send', { sessionId: sid, content: 'uncertain' })).error.code, -32010);
  assert.ok(f.events.filter(e => e.params.type === 'checkpoint').at(-1).params.payload.awaiting);
});

test('paged native history cannot skip output or complete before the final page', async t => {
  const f = await fixture(t);
  const sid = (await f.request('session/create', { mode: 'desktop' })).result.session.sessionId, id = sid.slice(3);
  await f.request('session/subscribe', { sessionId: sid });
  await f.request('session/send', { sessionId: sid, content: 'pages' });
  f.trajectories[id].push(...['A', 'B', 'C'].map(response => ({ status: 3, plannerResponse: { response } })));
  f.summaries[id] = { ...f.summaries[id], status: 1, stepCount: 4 };
  const original = f.context.fetch;
  f.context.fetch = async (url, options) => {
    const result = await original(url, options);
    if (url.endsWith('/GetCascadeTrajectorySteps')) { const body = await result.json(); return { ...result, json: async () => ({ steps: body.steps.slice(0, 1) }) }; }
    return result;
  };
  await f.client.poll();
  assert.ok(!f.events.some(e => e.params.type === 'turn.completed'));
  await f.client.poll(); await f.client.poll(); await f.client.poll();
  assert.equal(f.events.filter(e => e.params.type === 'model.streaming').map(e => e.params.payload.delta).join(''), 'ABC');
  assert.equal(f.events.filter(e => e.params.type === 'turn.completed').length, 1);
  const history = await f.request('session/messages', { sessionId: sid });
  assert.equal(history.result.messages.map(m => m.parts[0].text).join(''), 'pagesABC');
});

test('reconnect resolves an idle input receipt and native errors produce failure boundaries', async t => {
  const f = await fixture(t);
  const sid = (await f.request('session/create', { mode: 'desktop' })).result.session.sessionId, id = sid.slice(3);
  await f.request('session/subscribe', { sessionId: sid });
  await f.request('session/send', { sessionId: sid, content: 'hello' });
  const cursor = f.events.filter(e => e.params.type === 'checkpoint').at(-1).params.payload;
  await f.request('session/unsubscribe', { sessionId: sid });
  f.trajectories[id].push({ status: 7, errorMessage: { error: { userErrorMessage: 'Visible error', shouldShowUser: true, fullError: 'PRIVATE' } } });
  f.summaries[id] = { ...f.summaries[id], status: 1, stepCount: 2 };
  await f.request('session/subscribe', { sessionId: sid, cursor });
  await f.client.poll();
  assert.equal(f.events.filter(e => e.params.type === 'turn.failed').length, 1);
  assert.equal(f.events.filter(e => e.params.type === 'turn.completed').length, 0);
  assert.ok(!JSON.stringify(f.events).includes('PRIVATE'));
  assert.equal((await f.request('session/read', { sessionId: sid })).result.session.status, 'idle');
});

test('a lost create acknowledgement reuses the reserved native identity', async t => {
  const f = await fixture(t), intendedSessionId = 'ag:' + require('node:crypto').randomUUID();
  const original = f.context.fetch;
  f.context.fetch = async (url, options) => {
    const response = await original(url, options);
    if (url.endsWith('/StartCascade')) throw Object.assign(new Error('Lost acknowledgement'), { name: 'TimeoutError' });
    return response;
  };
  assert.equal((await f.request('session/create', { intendedSessionId })).error.code, 'TIMEOUT');
  const result = await f.request('session/create', { intendedSessionId });
  assert.equal(result.result.session.sessionId, intendedSessionId);
  assert.equal(f.calls.filter(c => c.method === 'StartCascade').length, 1);
});

test('a recovered tool error does not fail a successful turn but native termination errors do', async t => {
  const f = await fixture(t);
  const sid = (await f.request('session/create')).result.session.sessionId, id = sid.slice(3);
  await f.request('session/subscribe', { sessionId: sid });
  await f.request('session/send', { sessionId: sid, content: 'recover' });
  f.trajectories[id].push({ status: 7, errorMessage: { shouldShowUser: true, error: { userErrorMessage: 'Tool failed' } } },
    { status: 3, finish: { outputString: 'Recovered' } });
  f.summaries[id] = { ...f.summaries[id], status: 1, stepCount: 3 };
  await f.client.poll();
  assert.equal(f.events.filter(e => e.params.type === 'turn.completed').length, 1);
  assert.equal(f.events.filter(e => e.params.type === 'turn.failed').length, 0);
  await f.request('session/send', { sessionId: sid, content: 'fail' });
  f.summaries[id].status = 1;
  f.summaries[id].latestExecutorTerminationReason = 'EXECUTOR_TERMINATION_REASON_ERROR';
  await f.client.poll();
  assert.equal(f.events.filter(e => e.params.type === 'turn.failed').length, 1);
});

test('a turn completed during disconnection drains saved output before reporting idle', async t => {
  const f = await fixture(t);
  const sid = (await f.request('session/create')).result.session.sessionId, id = sid.slice(3);
  await f.request('session/subscribe', { sessionId: sid });
  await f.request('session/send', { sessionId: sid, content: 'disconnect' });
  await f.client.poll();
  const cursor = f.events.filter(e => e.params.type === 'checkpoint').at(-1).params.payload;
  assert.equal(cursor.awaiting, null);
  await f.request('session/unsubscribe', { sessionId: sid });
  f.trajectories[id].push({ status: 3, finish: { outputString: 'Offline result' } });
  f.summaries[id] = { ...f.summaries[id], status: 1, stepCount: 2 };
  await f.request('session/subscribe', { sessionId: sid, cursor });
  assert.equal((await f.request('session/read', { sessionId: sid })).result.session.status, 'running');
  await f.client.poll();
  assert.equal(f.events.filter(e => e.params.type === 'turn.completed').length, 1);
  assert.equal(f.events.filter(e => e.params.type === 'model.streaming').at(-1).params.payload.delta, 'Offline result');
  assert.equal((await f.request('session/read', { sessionId: sid })).result.session.status, 'idle');
});

test('stop drains final native output before acknowledging idle', async t => {
  const f = await fixture(t);
  const sid = (await f.request('session/create')).result.session.sessionId, id = sid.slice(3);
  await f.request('session/subscribe', { sessionId: sid });
  await f.request('session/send', { sessionId: sid, content: 'stop' });
  const original = f.context.fetch; let stopping = false, polls = 0;
  f.context.fetch = async (url, options) => {
    if (url.endsWith('/CancelCascadeInvocation')) { stopping = true; return { ok: true, json: async () => ({}) }; }
    if (stopping && url.endsWith('/GetAllCascadeTrajectories') && ++polls === 2) {
      f.trajectories[id].push({ status: 3, finish: { outputString: 'Final output' } });
      f.summaries[id] = { ...f.summaries[id], status: 1, stepCount: 2 };
    }
    return original(url, options);
  };
  assert.ok(!(await f.request('session/stop', { sessionId: sid })).error);
  assert.equal(f.events.filter(e => e.params.type === 'model.streaming').map(e => e.params.payload.delta).join(''), 'Final output');
});

test('a reserved native conversation in another workspace cannot be reused', async t => {
  const f = await fixture(t), intendedSessionId = 'ag:' + require('node:crypto').randomUUID();
  await f.request('session/create', { intendedSessionId });
  f.summaries[intendedSessionId.slice(3)].workspaces = [{ workspaceFolderAbsoluteUri: 'file:///C:/other' }];
  assert.match((await f.request('session/create', { intendedSessionId })).error?.message || '', /workspace/i);
  assert.match((await f.request('session/resume', { sessionId: intendedSessionId })).error?.message || '', /workspace/i);
});

test('default selection resolves the advertised native default and DONE error steps fail', async t => {
  const f = await fixture(t);
  const sid = (await f.request('session/create')).result.session.sessionId, id = sid.slice(3);
  assert.equal(f.calls.find(c => c.method === 'StartCascade').body.requestedModel, 'MODEL_A');
  await f.request('session/subscribe', { sessionId: sid });
  await f.request('session/send', { sessionId: sid, content: 'default' });
  assert.equal(f.calls.find(c => c.method === 'SendUserCascadeMessage').body.cascadeConfig.plannerConfig.planModel, 'MODEL_A');
  f.trajectories[id].push({ status: 'CORTEX_STEP_STATUS_DONE', type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', errorMessage: { error: { userErrorMessage: 'Failed' } } });
  f.summaries[id] = { ...f.summaries[id], status: 1, stepCount: 2, latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_TERMINAL_STEP_TYPE' };
  await f.client.poll();
  assert.equal(f.events.filter(e => e.params.type === 'turn.failed').length, 1);
});
