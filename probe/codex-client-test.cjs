'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DesktopClient } = require('../codex-client.cjs');

// Write a small mock JSON-RPC stdio server simulating `codex app-server --listen stdio://`.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-client-test-'));
const mockServer = path.join(tmpDir, 'mock-codex.js');
fs.writeFileSync(mockServer, `'use strict';
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let activeTurn = null;
const turns = [];
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock/0.180.0' } });
  if (msg.method === 'initialized') return;
  if (msg.method === 'model/list') return send({ jsonrpc: '2.0', id: msg.id, result: { data: [
    { id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', displayName: 'gpt-6.3-astra', hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }, { reasoningEffort: 'xhigh' }] },
    { id: 'hidden-model', hidden: true }
  ] } });
  if (msg.method === 'thread/start') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-123' } } });
  }
  if (msg.method === 'thread/name/set') return send({ jsonrpc: '2.0', id: msg.id, result: {} });
  if (msg.method === 'thread/resume') return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } });
  if (msg.method === 'turn/start') {
    activeTurn = 'turn-1';
    const turn = { id: activeTurn, status: 'inProgress', items: [
      { id: 'u1', type: 'userMessage', content: msg.params.input }
    ] };
    turns.push(turn);
    send({ jsonrpc: '2.0', id: msg.id, result: { turn } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: activeTurn } } });
    send({ jsonrpc: '2.0', id: 9001, method: 'item/commandExecution/requestApproval', params: { threadId: msg.params.threadId, command: 'ls' } });
    return;
  }
  if (msg.id === 9001) {
    const decision = msg.result?.decision;
    const t = turns.at(-1);
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'thr-123', turnId: activeTurn, itemId: 'a1', delta: 'decision=' + decision } });
    t.items.push({ id: 'a1', type: 'agentMessage', text: 'decision=' + decision });
    t.status = 'completed';
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-123', turn: { id: activeTurn, status: 'completed' } } });
    activeTurn = null;
    return;
  }
  if (msg.method === 'turn/interrupt') {
    activeTurn = null;
    return send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
  if (msg.method === 'thread/read') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId, turns } } });
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown ' + msg.method } });
});
`);

(async () => {
  const events = [];
  const client = new DesktopClient({ cliPath: mockServer, onNotification: e => events.push(e) });
  try {
    await client.connect();
    const workspace = { workspacePath: tmpDir };

    // models()
    const mod = await client.models(workspace);
    assert.equal(mod.result.providers[0].providerId, 'codex');
    const modelIds = mod.result.providers[0].models.map(m => m.modelId);
    assert.deepEqual(modelIds, ['default', 'gpt-6.3-astra']);

    // workspace/check
    const chk = await client.request('workspace/check', { model: { providerId: 'codex', modelId: 'gpt-6.3-astra' } }, workspace);
    assert.equal(chk.result.ok, true);

    // session/create + subscribe
    const created = await client.request('session/create', { workspace, mode: 'yolo', title: 'demo', model: { providerId: 'codex', modelId: 'gpt-6.3-astra', options: { reasoningLevel: 'xhigh' } } }, workspace);
    const sid = created.result.session.sessionId;
    assert.equal(sid, 'cx:thr-123');
    const sub = await client.request('session/subscribe', { sessionId: sid }, workspace);
    assert.equal(sub.result.sessionId, sid);

    // session/send -> auto-approval -> streaming delta -> turn.completed
    const sent = await client.request('session/send', { sessionId: sid, content: 'hello codex' }, workspace);
    assert.equal(sent.result.accepted, true);
    await new Promise(r => setTimeout(r, 150));

    assert.ok(events.some(e => e.params.type === 'turn.started'));
    assert.ok(events.some(e => e.params.type === 'model.streaming' && e.params.payload.delta === 'decision=accept'));
    assert.ok(events.some(e => e.params.type === 'turn.completed'));

    // session/read
    const read = await client.request('session/read', { sessionId: sid }, workspace);
    assert.equal(read.result.session.status, 'idle');

    // session/messages
    const msgs = await client.request('session/messages', { sessionId: sid, limit: 10 }, workspace);
    assert.equal(msgs.result.messages.length, 2);
    assert.equal(msgs.result.messages[0].info.role, 'user');
    assert.equal(msgs.result.messages[1].info.role, 'assistant');
    assert.equal(msgs.result.messages[1].parts[0].text, 'decision=accept');

    console.log('codex-client-test: PASSED');
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exit(1); });
