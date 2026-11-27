#!/usr/bin/env node
'use strict';
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { ProviderClient } = require('./client.cjs');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-provider-demo-'));
  let client;
  const connect = () => ProviderClient.connect(process.execPath, [path.join(__dirname, 'mock.cjs')],
    { env: { ...process.env, PROVIDER_STATE_DIR: root }, timeoutMs: 5000 });
  try {
    client = await connect();
    const session = await client.start({ requestId: 'create', workspace: root, title: 'Isolated demo', mode: 'cli' });
    await client.input({ sessionId: session.sessionId, requestId: 'hello', text: 'Hello from the isolated demo' });
    let cursor, done = false; const outputs = [];
    for (let i = 0; i < 10; i++) {
      const page = await client.observe({ sessionId: session.sessionId, ...(cursor ? { cursor } : {}), waitMs: 1000 });
      cursor = page.nextCursor; outputs.push(...page.events.filter(e => e.type === 'output').map(e => e.text));
      if (!page.hasMore && page.session.status === 'idle') { done = true; break; }
    }
    assert.ok(done); assert.deepEqual(outputs, ['[mock] Hello from the isolated demo']);
    const running = await client.input({ sessionId: session.sessionId, requestId: 'second', text: 'Interrupted before output' });
    const stopped = await client.interrupt({ sessionId: session.sessionId, requestId: 'stop', turnId: running.turnId });
    assert.equal(stopped.status, 'interrupted');
    await client.close(); client = await connect();
    const resumed = await client.resume(session.sessionId);
    assert.equal(resumed.sessionId, session.sessionId); assert.equal(resumed.status, 'interrupted');
    console.log(JSON.stringify({ ok: true, implementation: 'mock', outputs, interrupted: true, resumed: true,
      unchecked: ['console-dispatch', 'real-agent-cli', 'desktop-sharing', 'permissions'] }, null, 2));
  } finally {
    await client?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch(() => { console.error('Isolated Mock Provider demo failed'); process.exitCode = 1; });
