'use strict';
// Manual integration check: requires the desktop debugger and uses one real model turn in an isolated workspace.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DesktopClient } = require('../desktop-client.cjs');

async function main() {
  const fixture = path.resolve(__dirname, '../output/native-check-' + Date.now());
  fs.mkdirSync(fixture, { recursive: true });
  fs.writeFileSync(path.join(fixture, 'AGENTS.md'), '# Integration fixture\nOnly use this directory. Do not read other workspaces, credentials, configuration or user tasks. Do not search or delegate.\n');
  const workspace = { workspacePath: fixture, workspaceKey: fixture };
  let text = '', sid, failure, timer, completed = false, sentAt;
  const timings = {}, began = performance.now();
  let finish;
  const ended = new Promise(resolve => finish = resolve);
  const client = new DesktopClient({ onNotification: event => {
    const e = event.params;
    if (e.sessionId !== sid) return;
    if (sentAt !== undefined && ['activity', 'turn.started', 'model.streaming'].includes(e.type))
      timings.firstActivityMs ??= +(performance.now() - sentAt).toFixed(2);
    if (e.type === 'model.streaming' && e.payload?.kind === 'text_delta') {
      if (e.payload.delta) timings.firstTextMs ??= +(performance.now() - sentAt).toFixed(2);
      text += e.payload.delta;
    }
    if (e.type === 'turn.failed') { failure = e.payload?.message || e.payload?.error?.message || 'Native turn failed'; finish(); }
    if (e.type === 'turn.completed') { timings.turnMs = +(performance.now() - sentAt).toFixed(2); finish(); }
  } });
  const request = async (method, params = {}) => {
    const response = await client.request(method, params, workspace);
    if (response.error) throw new Error(method + ': ' + response.error.message);
    return response.result;
  };
  try {
    await client.connect();
    const models = await request('provider/models');
    const providerId = process.argv[2] || 'account:bigmodel-start-plan';
    const provider = models.providers.find(p => p.providerId === providerId);
    assert.ok(provider, 'Requested provider must be available');
    const modelId = process.argv[3] || provider.models[0].modelId;
    const created = await request('session/create', { workspace });
    sid = created.session?.sessionId;
    assert.ok(sid, 'Native create must return a session ID');
    await request('session/subscribe', { sessionId: sid });
    await request('session/setModel', { sessionId: sid, model: { providerId, modelId, options: { reasoningLevel: 'high' } } });
    await request('session/setMode', { sessionId: sid, mode: 'yolo' });
    timer = setTimeout(() => { failure = 'Native turn timed out after 120 seconds'; finish(); }, 120000);
    const prompt = 'Maintenance integration check. Use the terminal tool exactly once to print CTF_NATIVE_TOOL_OK (PowerShell Write-Output is sufficient). Do not read files, search, or delegate. After the tool returns, answer exactly CTF_NATIVE_REPLY_OK.';
    sentAt = performance.now();
    timings.preparationMs = +(sentAt - began).toFixed(2);
    await request('session/send', { sessionId: sid, content: prompt });
    timings.sendAckMs = +(performance.now() - sentAt).toFixed(2);
    await ended;
    if (failure) throw new Error(failure);
    completed = true;
    await request('session/rename', { sessionId: sid, title: 'CTF OPS isolated integration check' });
    assert.match(text, /CTF_NATIVE_REPLY_OK/, 'Assistant output must stream through the desktop bridge');
    const before = await request('session/messages', { sessionId: sid, limit: 100 });
    const messages = before.messages;
    assert.ok(Array.isArray(messages) && messages.length >= 2, 'Native conversation must contain user and assistant messages');
    const toolParts = messages.flatMap(m => m.parts || []).filter(p => /tool/.test(p.type));
    assert.ok(toolParts.length, 'Native conversation must retain tool history');
    assert.ok(toolParts.some(part => JSON.stringify(part.output).includes('CTF_NATIVE_TOOL_OK')), 'Native tool history must include the actual terminal result');
    assert.ok(messages.some(m => m.info.role === 'user' && m.parts.some(p => p.text === prompt)), 'Native history must preserve the exact user receipt');
    assert.ok(Number.isFinite(timings.firstTextMs), 'A live run must capture the first public text timing');
    await client.close();
    const recovered = new DesktopClient();
    try {
      await recovered.connect();
      const resume = await recovered.request('session/resume', { sessionId: sid, workspace }, workspace);
      assert.ok(!resume.error, resume.error?.message);
      const ready = await recovered.request('session/lifecycle/ensureReady', { sessionId: sid }, workspace);
      assert.ok(!ready.error, ready.error?.message);
      const response = await recovered.request('session/messages', { sessionId: sid, limit: 100 }, workspace);
      assert.ok(!response.error, response.error?.message);
      assert.deepEqual(response.result.messages, messages, 'A fresh desktop connection must recover identical input, assistant text and tool results');
      const report = { providerId, modelId, sessionId: sid, workspace: fixture, streamedReply: true,
        nativeMessages: messages.length, toolParts: toolParts.length, terminalResultVerified: true, freshConnectionRecovered: true,
        timingScope: 'direct native bridge; excludes console HTTP/UI and is not a desktop UI comparison', timings };
      fs.writeFileSync(path.join(fixture, 'report.json'), JSON.stringify(report, null, 2));
      console.log(JSON.stringify(report));
    } finally { await recovered.close(); }
  } finally {
    clearTimeout(timer);
    if (!completed && sid) await request('session/stop', { sessionId: sid }).catch(() => {});
    await client.close();
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
