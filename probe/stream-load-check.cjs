'use strict';
// Streaming-load check for the two places where many simultaneous token streams used to cost the most.
//  1. Bridge: the real DesktopClient talks to a real Chromium over a real debugger connection. A file: page stands in
//     for the zcode renderer (a store module of the same shape) and emits synthetic token streams. Every session must
//     receive exactly the emitted text, in order, with its turn boundaries, and the deltas must really be joined.
//  2. Page: the real console page against the real server code (isolated temporary data), with many cards streaming
//     and the CPU throttled. Every delta must reach the page, and collapsed previews must not relayout the task list per frame.
// No zcode, no model, no user data. Usage: node probe/stream-load-check.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { performance } = require('node:perf_hooks');
const { DesktopClient } = require('../desktop-client.cjs');
let playwright;
for (const target of [process.env.PLAYWRIGHT_MODULE, 'playwright', require('node:path').join(require('node:os').homedir(), 'Tools/playwright-mcp/node_modules/playwright')].filter(Boolean)) {
  try { playwright = require(target); break; } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
}
if (!playwright) throw new Error('Playwright is unavailable; set PLAYWRIGHT_MODULE to an installed module.');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const metricsOf = async cdp => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
const freePort = () => new Promise(resolve => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

// Runs inside the fixture page. Each tick emits one token per session, with the private events a real turn carries.
const RENDERER_MODULE = `
const listeners = new Map();
const agent = { onDynamicSessionEvent: args => callback => { listeners.set(args.sessionId, callback); return { dispose() { listeners.delete(args.sessionId); } }; } };
export const store = { getState: () => ({ baseServices: { zcodeAgentService: agent }, sessionsById: {} }) };
window.__stream = (sessions, tokens, intervalMs) => new Promise(resolve => {
  let i = 0;
  const timer = setInterval(() => {
    for (const sid of sessions) {
      const emit = listeners.get(sid); if (!emit) continue;
      const event = (type, payload) => emit({ type: 'session.event', event: { id: 'evt_' + i, seq: i, traceId: 'trace_'.repeat(8), timestamp: new Date().toISOString(), turnId: 'turn_1', type, payload } });
      if (i === 0) event('turn.started', {});
      event('session.updated', { usage: { output: i } });                                  // bookkeeping with every token
      if (i % 50 === 25) event('model.streaming', { kind: 'reasoning_delta', delta: 'private reasoning ' + i });
      if (i % 200 === 100) event('tool.updated', { toolName: 'bash', input: 'private tool input' });
      event('model.streaming', { kind: 'text_delta', delta: 'tok' + i + ' ', partId: 'part', assistantMessageId: 'msg_' + Math.floor(i / 200) });
      if (i === tokens - 1) event('turn.completed', { duration: 1 });
    }
    if (++i >= tokens) { clearInterval(timer); resolve(); }
  }, intervalMs);
});
`;

async function bridgeLoad({ sessions = 12, tokens = 400, intervalMs = 12 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-bridge-load-'));
  // DesktopClient only attaches to a file: page whose path looks like the zcode renderer.
  const dir = path.join(root, 'Zcode-fixture', 'renderer');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'subagentsStore-fixture.js'), RENDERER_MODULE);
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><title>fixture</title><script type="module" src="./subagentsStore-fixture.js"></script>');
  const port = await freePort();
  const browser = await playwright.chromium.launch({ args: ['--remote-debugging-port=' + port, '--allow-file-access-from-files'] });
  try {
    const page = await browser.newPage();
    await page.goto('file:///' + path.join(dir, 'index.html').replaceAll('\\', '/'));
    await page.waitForFunction(() => typeof window.__stream === 'function');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const received = new Map();
    let messages = 0, bytes = 0;
    const client = new DesktopClient({ port, onNotification: event => {
      const list = received.get(event.params.sessionId) || []; list.push(event.params); received.set(event.params.sessionId, list);
    } });
    const receive = client.receive.bind(client);
    client.receive = raw => { if (typeof raw === 'string' && raw.includes('Runtime.bindingCalled')) { messages++; bytes += raw.length; } return receive(raw); };
    await client.connect();
    const ids = Array.from({ length: sessions }, (_, i) => 'sess_load_' + i);
    for (const sessionId of ids) {
      const response = await client.request('session/subscribe', { sessionId }, { workspacePath: 'C:/fixture' });
      assert.ok(!response.error, response.error?.message);
    }
    const before = await metricsOf(cdp), started = performance.now();
    await page.evaluate(([list, count, interval]) => window.__stream(list, count, interval), [ids, tokens, intervalMs]);
    await delay(400); // the trailing batch timer and the socket
    const after = await metricsOf(cdp), seconds = (performance.now() - started) / 1000;
    const expected = Array.from({ length: tokens }, (_, i) => 'tok' + i + ' ').join('');
    let batches = 0;
    for (const sessionId of ids) {
      const list = received.get(sessionId) || [], texts = list.filter(event => event.type === 'model.streaming');
      batches += texts.length;
      assert.equal(texts.map(event => event.payload.delta).join(''), expected, sessionId + ' must receive exactly the emitted text, in order');
      for (const event of texts) {
        const segments = new Set([...event.payload.delta.matchAll(/tok(\d+) /g)].map(match => 'msg_' + Math.floor(match[1] / 200)));
        assert.deepEqual([...segments], [event.payload.assistantMessageId], sessionId + ': a batch must not mix speech segments');
      }
      assert.deepEqual([list[0]?.type, list.at(-1)?.type], ['turn.started', 'turn.completed'], sessionId + ': turn boundaries stay first and last');
      assert.ok(list.some(event => event.type === 'activity'), sessionId + ': tool/reasoning activity is still signalled');
      assert.ok(!JSON.stringify(list).includes('private'), sessionId + ': private payloads are never forwarded');
    }
    await client.close();
    const total = sessions * tokens;
    assert.ok(messages <= total * 0.25, `text deltas must be joined: ${messages} bridge messages for ${total} tokens`);
    return { part: 'bridge', sessions, tokens: total, tokensPerSecond: Math.round(total / seconds), textBatches: batches, bridgeMessages: messages,
      bridgeMessagesPerSecond: Math.round(messages / seconds), bridgeBytes: bytes, rendererTaskMs: Math.round((after.TaskDuration - before.TaskDuration) * 1000),
      verified: 'exact text, order, turn boundaries, segment identity, no private payloads' };
  } finally { await browser.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); }
}

async function pageLoad({ cards = 40, streams = 12, seconds = 6, open = false, throttle = 4 } = {}) {
  // The same harness the regression tests use: real server parts, temporary root, no desktop.
  const harnessSource = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
  const harness = new Function('require', '__dirname', harnessSource.slice(0, harnessSource.indexOf("test('operator candidates")) + '\nreturn harness;')(require, __dirname);
  const cleanup = [], app = harness({ after: fn => cleanup.push(fn) });
  let browser, context;
  try {
    app.store.config.maxConcurrent = 64;
    const list = [];
    for (let i = 0; i < cards; i++) {
      const c = app.add('load-' + i);
      Object.assign(c, { desc: '题目描述：分析附件中的流量与固件，找出 flag。\n'.repeat(8), contest: 'load', sessionId: 'sess_page_' + i, sessionDir: c.dir, dispatchedAt: Date.now(),
        attachments: [{ origName: 'Challenge.zip', size: 7825000, diskPath: 'tasks/' + c.dir + '/Challenge.zip' }] });
      if (i < streams) { c.status = 'running'; app.turnStarted(c); } else c.status = 'idle';
      list.push(c);
    }
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    // The system picks the port, and Chromium refuses some (1720, 2049, 6000 ...) with ERR_UNSAFE_PORT: allow the one we got.
    browser = await playwright.chromium.launch({ args: ['--explicitly-allowed-ports=' + app.server.address().port] });
    context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(token => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', token); }, app.store.config.token);
    await page.goto('http://127.0.0.1:' + app.server.address().port + '/');
    await page.waitForFunction(count => typeof ST !== 'undefined' && ST?.challenges?.length === count && streamConnected, cards);
    if (open) await page.evaluate(() => toggleTerm(ST.challenges[0]));
    await delay(400);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
    const before = await metricsOf(cdp), loop = performance.eventLoopUtilization();
    // What the bridge delivers at about 80 tokens a second per session: one joined batch every 100 ms, one line each.
    let batch = 0;
    const pump = setInterval(() => {
      batch++;
      for (let i = 0; i < streams; i++) app.appendDelta(list[i], '分析 header 0x401175 解码 Modbus 校验 payload ' + batch + '\n', 'msg_' + i + '_' + Math.floor(batch / 40));
      if (batch % 2 === 0) app.flushAllLogs(); // production writes session.log every 200 ms
    }, 100);
    await delay(seconds * 1000);
    clearInterval(pump);
    const after = await metricsOf(cdp), server = performance.eventLoopUtilization(loop);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    // Every delta must have reached the page; a gap is repaired by the next state refresh.
    const totals = Object.fromEntries(list.slice(0, streams).map(c => [c.id, app.sessions.get(c.sessionId).rb.total]));
    await page.waitForFunction(expected => Object.entries(expected).every(([id, total]) => terms.get(id)?.offset === total), totals, { timeout: 5000 });
    await page.waitForFunction(() => !previewTimer, null, { timeout: 5000 }); // the pending preview batch has been written
    const previews = await page.evaluate(ids => ids.map(id => els.get(id).querySelector('.term-h .live').textContent), Object.keys(totals));
    const wanted = list.slice(0, streams).map(c => app.sessions.get(c.sessionId).rb.tail(400).trimEnd().split('\n').pop().slice(-90));
    assert.deepEqual(previews, wanted, 'collapsed previews must show the latest line of every stream');
    assert.deepEqual(errors, [], 'the page must not throw under load');
    const layoutsPerSecond = +((after.LayoutCount - before.LayoutCount) / seconds).toFixed(1);
    if (!open) assert.ok(layoutsPerSecond <= 15, `collapsed previews must not relayout per frame: ${layoutsPerSecond} layouts a second`);
    return { part: 'page', cards, streams, terminal: open ? 'open' : 'collapsed', cpuThrottle: throttle, deltasPerSecond: streams * 10,
      mainThreadBusyPct: +(100 * (after.TaskDuration - before.TaskDuration) / seconds).toFixed(1), layoutsPerSecond,
      serverEventLoopPct: +(100 * server.utilization).toFixed(1), verified: 'every delta reached the page; previews show the latest line' };
  } finally {
    await browser?.close().catch(() => {});
    for (const clean of cleanup.reverse()) await clean();
  }
}

(async () => {
  const measurements = [await bridgeLoad()];
  for (const open of [false, true]) measurements.push(await pageLoad({ open }));
  console.log(JSON.stringify({ node: process.version, scope: 'synthetic streams; real bridge, debugger connection, server code and page; no zcode desktop or model', measurements }, null, 2));
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
