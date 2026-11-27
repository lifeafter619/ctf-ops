#!/usr/bin/env node
'use strict';
const { MockStore } = require('./mock-store.cjs');
const { TOOLS, ERROR_CODES, object, fault, need, validateArgs } = require('./contract-v1.cjs');
const MAX_FRAME = 8 * 1024 * 1024;
let store;
try { store = new MockStore(process.env.PROVIDER_STATE_DIR); }
catch { console.error('Mock Provider could not open its exclusive state store'); process.exit(1); }
const timers = new Map(), waiters = new Set();
let initialized = false, ready = false, stopping = false, parts = [], bytes = 0;
function wake() { for (const waiter of [...waiters]) waiter(); }
function stop(failed = false) {
  if (stopping) return;
  stopping = true;
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear(); wake();
  try { store.recover('provider_shutdown'); store.close(); } catch { failed = true; }
  process.stdin.pause(); process.exitCode = failed ? 1 : 0;
}
function write(message) {
  if (stopping) return;
  const frame = JSON.stringify(message) + '\n';
  if (process.stdout.writableLength + Buffer.byteLength(frame) > MAX_FRAME) { stop(true); process.stdout.destroy(); return; }
  process.stdout.write(frame);
}
function wait(ms) {
  need(waiters.size < 64, 'LIMIT_REACHED');
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); waiters.delete(done); resolve(); };
    const timer = setTimeout(done, ms); waiters.add(done);
  });
}
async function call(name, args) {
  validateArgs(name, args);
  if (name === 'get_capabilities') return { providerContract: '1.0', providerId: store.providerId, implementation: 'mock', modes: ['cli'],
    capabilities: { resume: true, interrupt: true, permissions: false, desktopShared: false } };
  if (name === 'attach_session' || name === 'resume_session') return store.attach(args.sessionId);
  if (name === 'observe_session') {
    let page = store.observe(args);
    if (!page.events.length && args.waitMs > 0) {
      await wait(args.waitMs);
      if (stopping) throw fault('STORE_FAILURE');
      page = store.observe(args);
    }
    return page;
  }
  const { receipt, replayed } = store.mutate(name, args);
  if (!replayed) {
    if (name === 'send_input') {
      const timer = setTimeout(() => {
        timers.delete(receipt.turnId);
        try { store.complete(receipt.sessionId, receipt.turnId, args.text); wake(); }
        catch { stop(true); }
      }, 500);
      timers.set(receipt.turnId, timer);
    }
    if (name === 'interrupt_session') { clearTimeout(timers.get(receipt.turnId)); timers.delete(receipt.turnId); }
    wake();
  }
  return receipt;
}
async function message(m) {
  if (!object(m) || m.jsonrpc !== '2.0' || typeof m.method !== 'string') { stop(true); return; }
  if (m.id === undefined) {
    if (m.method === 'notifications/initialized' && initialized) ready = true;
    return;
  }
  if (!(typeof m.id === 'string' && m.id.length <= 128 || Number.isSafeInteger(m.id))) { stop(true); return; }
  const reply = value => write({ jsonrpc: '2.0', id: m.id, ...value });
  if (m.method === 'initialize') {
    if (initialized) { reply({ error: { code: -32600, message: 'Already initialized' } }); return; }
    initialized = true;
    reply({ result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'ctf-mock-provider', version: '1.0.0' } } });
  } else if (m.method === 'ping') reply({ result: {} });
  else if (!ready) reply({ error: { code: -32600, message: 'Initialize first' } });
  else if (m.method === 'tools/list') reply({ result: { tools: TOOLS } });
  else if (m.method === 'tools/call') {
    try {
      const value = await call(m.params?.name, m.params?.arguments ?? {});
      reply({ result: { content: [{ type: 'text', text: JSON.stringify(value) }] } });
    } catch (error) {
      reply({ result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: ERROR_CODES.has(error.code) ? error.code : 'STORE_FAILURE' } }) }] } });
    }
  } else reply({ error: { code: -32601, message: 'Unknown method' } });
}
process.stdin.on('data', chunk => {
  for (let start = 0; start < chunk.length && !stopping;) {
    const newline = chunk.indexOf(10, start), end = newline < 0 ? chunk.length : newline;
    const part = chunk.subarray(start, end); parts.push(part); bytes += part.length;
    if (bytes > 128 * 1024) { stop(true); return; }
    if (newline < 0) return;
    try {
      const line = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, bytes));
      parts = []; bytes = 0;
      if (line.trim()) message(JSON.parse(line)).catch(() => stop(true));
    } catch { stop(true); }
    start = end + 1;
  }
});
process.stdin.on('end', () => stop(bytes > 0));
process.stdin.on('error', () => stop(true));
process.stdout.on('error', () => stop(true));
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
