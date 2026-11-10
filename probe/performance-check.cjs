'use strict';
// Offline comparison: real console/bridge code, synthetic native history and fixed RPC delay; no model or user data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const baseline = process.argv[2] || 'da99a78';
const readVersion = (version, file) => version === 'working'
  ? fs.readFileSync(path.join(root, file), 'utf8')
  : execFileSync('git', ['show', `${version}:${file}`], { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
const harnessSource = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
const harnessCode = harnessSource.slice(0, harnessSource.indexOf("test('operator candidates"));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const percentile = (samples, p) => [...samples].sort((a, b) => a - b)[Math.min(samples.length - 1, Math.floor(samples.length * p))];

async function measure(version, concurrency) {
  const serverSource = readVersion(version, 'console.js');
  const localRequire = createRequire(path.join(root, 'desktop-client.cjs'));
  const clientModule = { exports: {} };
  new Function('require', 'module', readVersion(version, 'desktop-client.cjs'))(localRequire, clientModule);
  const { DesktopClient, installDesktopBridge } = clientModule.exports;
  const fixtureFs = { ...fs, readFileSync(file, ...args) {
    return typeof file === 'string' && path.resolve(file) === path.join(root, 'console.js') ? serverSource : fs.readFileSync(file, ...args);
  } };
  const harness = new Function('require', '__dirname', harnessCode + '\nreturn harness;')(
    name => name === 'node:fs' ? fixtureFs : require(name), __dirname);
  const cleanup = [], app = harness({ after: fn => cleanup.push(fn) });
  app.store.config.maxConcurrent = concurrency;
  const selection = { ...app.store.config.defaultModel, options: { reasoningLevel: 'high' } };
  const counters = { nativeCalls: 0, cdpCalls: 0, bytes: 0, subscriptions: 0 };
  const sendStarts = new Map(), admission = [];
  const snapshot = sid => ({ session: { sessionId: sid, status: 'idle' }, runtime: {}, projection: {},
    settings: { model: { current: selection }, mode: { current: 'yolo' } }, messages: [{ content: 'x'.repeat(2 * 1024 * 1024) }] });
  const response = async args => { counters.nativeCalls++; await delay(5); return snapshot(args.sessionId); };
  const agent = { resumeSession: response, readSession: response, setModel: response, setMode: response,
    sendPrompt: async args => { admission.push(performance.now() - sendStarts.get(args.sessionId)); counters.nativeCalls++; await delay(5); return {}; },
    onDynamicSessionEvent: () => () => { counters.subscriptions++; return { dispose() {} }; } };
  const context = vm.createContext({ setTimeout: () => 0, clearTimeout() {},
    performance: { getEntriesByType: () => [{ name: 'file:///fixture/subagentsStore-perf.js' }] },
    document: { querySelectorAll: () => [] },
    fixtureModule: { store: { getState: () => ({ sessionsById: {}, baseServices: {
      zcodeAgentService: agent, zcodeTaskService: { renameTask: async () => ({}) },
    } }) } } });
  const client = new DesktopClient();
  await vm.runInContext(`(${installDesktopBridge.toString().replace('const module = await import(resource);', 'const module = fixtureModule;')})(${JSON.stringify(client.binding)})`, context);
  client.evaluate = async expression => {
    counters.cdpCalls++;
    const result = await vm.runInContext(expression, context);
    const encoded = JSON.stringify(result); counters.bytes += Buffer.byteLength(encoded);
    return JSON.parse(encoded); // CDP returnByValue serialization and transport parsing.
  };
  app.zc.desktop = client; app.zc.req = app.ZcClient.prototype.req.bind(app.zc);
  const cards = [];
  try {
    for (let i = 0; i < concurrency; i++) {
      const c = app.add('performance-' + i); c.sessionId = 'sess_perf_' + i; c.sessionDir = c.dir;
      client.workspaces.set(c.sessionId, { workspacePath: app.root });
      await client.request('session/subscribe', { sessionId: c.sessionId });
      app.turnStarted(c); app.turnCompleted(c); cards.push(c);
    }
    await delay(10);
    for (const key of Object.keys(counters)) counters[key] = 0;
    const elapsed = []; let last = performance.now(), maxLoopGap = 0;
    const heartbeat = setInterval(() => { const stamp = performance.now(); maxLoopGap = Math.max(maxLoopGap, stamp - last); last = stamp; }, 1);
    const start = performance.now();
    try {
      for (let round = 0; round < 21; round++) {
        await Promise.all(cards.map(async c => {
          const began = performance.now(); sendStarts.set(c.sessionId, began); await app.feedChallenge(c, 'Performance fixture');
          elapsed.push(performance.now() - began);
          app.turnStarted(c); app.turnCompleted(c);
        }));
      }
      await delay(5);
    } finally { clearInterval(heartbeat); }
    const measured = { version, concurrency, sends: elapsed.length, wallMs: +(performance.now() - start).toFixed(2),
      p50Ms: +percentile(elapsed, .5).toFixed(2), p95Ms: +percentile(elapsed, .95).toFixed(2),
      warmAdmissionP50Ms: +percentile(admission.slice(cards.length), .5).toFixed(2),
      warmAdmissionP95Ms: +percentile(admission.slice(cards.length), .95).toFixed(2), maxLoopGapMs: +maxLoopGap.toFixed(2), ...counters };
    if (version === 'working') {
      assert.equal(counters.nativeCalls, elapsed.length + cards.length, 'only the first send per session reads settings; warm sends go straight to the runtime');
      assert.equal(counters.subscriptions, 0, 'warm send does not replay subscriptions');
      assert.equal(admission.length, elapsed.length, 'every send must reach native admission exactly once');
      assert.ok(admission.every(Number.isFinite), 'admission samples must start at the corresponding console send');
      assert.ok(counters.bytes < elapsed.length * 4096, 'history must not cross CDP');
    }
    return measured;
  } finally { for (const fn of cleanup.reverse()) await fn(); }
}

(async () => {
  const measurements = [];
  for (const concurrency of [1, 4, 16]) for (const version of [baseline, 'working']) measurements.push(await measure(version, concurrency));
  console.log(JSON.stringify({ kind: 'offline synthetic native service', rpcDelayMs: 5, historyBytes: 2 * 1024 * 1024,
    rounds: 21, warmRounds: 20, admissionScope: 'console entry to synthetic native sendPrompt; excludes real CDP/IPC, network and generation', measurements }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
