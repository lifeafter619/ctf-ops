'use strict';
// Manual check: creates an isolated native conversation and invokes real models. Never part of the offline runner.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DesktopClient } = require('../antigravity-client.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const fixture = path.resolve(__dirname, '../output/audit/ag-native-' + Date.now());
  fs.mkdirSync(fixture, { recursive: true });
  fs.writeFileSync(path.join(fixture, 'AGENTS.md'), '# Integration fixture\nOnly use this directory. Never read other workspaces, credentials, configuration or user tasks. Do not search or delegate.\n');
  const workspace = { workspacePath: fixture }, marker = randomUUID();
  fs.writeFileSync(path.join(fixture, 'fixture.txt'), marker);
  let client, sid, cursor, stopped = false;
  const events = [], report = { fixture, timings: {} };
  const connect = async () => {
    client = new DesktopClient({ onNotification: e => {
      if (e.params.sessionId !== sid) return;
      events.push(e.params);
      if (e.params.type === 'checkpoint') cursor = e.params.payload;
    } });
    await client.connect();
  };
  const request = async (method, params = {}) => {
    const response = await client.request(method, { ...(sid ? { sessionId: sid } : {}), ...params }, workspace);
    if (response.error) throw new Error(method + ': ' + response.error.message);
    return response.result;
  };
  const turn = async (content, expected, name) => {
    const start = events.length, began = performance.now();
    await request('session/send', { content });
    report.timings[name + 'AckMs'] = Math.round(performance.now() - began);
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const boundary = events.slice(start).find(e => ['turn.failed', 'turn.completed', 'connection.lost'].includes(e.type));
      if (boundary) {
        assert.equal(boundary.type, 'turn.completed', boundary.payload?.message);
        const text = events.slice(start).filter(e => e.type === 'model.streaming').map(e => e.payload.delta).join('');
        assert.ok(text.includes(expected), 'Expected fixture reply missing');
        report.timings[name + 'Ms'] = Math.round(performance.now() - began);
        console.log(name + ': passed');
        return;
      }
      await delay(250);
    }
    throw new Error(name + ' timed out after 120 seconds');
  };
  try {
    await connect();
    const models = (await request('provider/models')).providers[0].models;
    const modelId = process.argv[2] || models.find(m => /flash.*low/.test(m.modelId))?.modelId || 'default';
    assert.ok(models.some(m => m.modelId === modelId), 'Requested model must be available');
    report.modelId = modelId;
    const created = await request('session/create', { intendedSessionId: 'ag:' + randomUUID(), model: { providerId: 'antigravity', modelId } });
    sid = created.session.sessionId; report.sessionId = sid;
    fs.writeFileSync(path.join(fixture, 'report.json'), JSON.stringify(report, null, 2));
    console.log('created: ' + sid);
    await request('session/subscribe');
    await turn('Maintenance integration check. Read only the file fixture.txt in your assigned workspace. Do not use another directory, search, delegate, or edit files. Reply with only the exact file contents.', marker, 'workspaceRead');
    report.workspaceVerified = true;
    await request('session/rename', { title: 'CTF OPS isolated Antigravity check' });
    await turn('Without tools, reply with exactly CTF_AG_FOLLOWUP_OK.', 'CTF_AG_FOLLOWUP_OK', 'followup');
    const before = (await request('session/messages')).messages;
    assert.ok(before.some(m => m.info.role === 'user' && m.parts.some(p => p.text.includes('fixture.txt'))));
    assert.ok(before.some(m => m.info.role === 'assistant' && m.parts.some(p => p.text.includes(marker))));
    await client.close();
    await connect();
    await request('session/resume');
    await request('session/subscribe', { cursor });
    assert.deepEqual((await request('session/messages')).messages, before);
    const count = events.filter(e => e.type === 'model.streaming').length;
    await client.evaluate(`globalThis.__ctfOpsDesktopClients.get(${JSON.stringify(client.binding)}).poll()`);
    assert.equal(events.filter(e => e.type === 'model.streaming').length, count, 'Reconnect must not replay saved output');
    report.reconnectVerified = true;
    await turn('Without tools, reply with exactly CTF_AG_RECONNECTED_OK.', 'CTF_AG_RECONNECTED_OK', 'reconnected');
    await request('session/send', { content: 'Without tools or files, write a long numbered list from 1 to 1000, one short sentence per number.' });
    assert.equal((await request('session/read')).session.status, 'running');
    await request('session/stop');
    assert.equal((await request('session/read')).session.status, 'idle');
    stopped = true; report.stopVerified = true;
    fs.writeFileSync(path.join(fixture, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  } finally {
    if (sid && !stopped) await request('session/stop').catch(() => {});
    await client?.close();
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
