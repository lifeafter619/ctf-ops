'use strict';
// Offline browser comparison: real SSE handlers and DOM, synthetic cards/events; no model or user data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const baseline = process.argv[2] || 'da99a78';
let playwright;
for (const target of [process.env.PLAYWRIGHT_MODULE, 'playwright', require('node:path').join(require('node:os').homedir(), 'Tools/playwright-mcp/node_modules/playwright')].filter(Boolean)) {
  try { playwright = require(target); break; } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
}
if (!playwright) throw new Error('Playwright is unavailable; set PLAYWRIGHT_MODULE to an installed module.');
const readVersion = version => version === 'working' ? require('../web/page.cjs').renderPage(root)
  : fs.existsSync(path.join(version, 'console.html')) ? fs.readFileSync(path.join(version, 'console.html'), 'utf8')
  : execFileSync('git', ['show', `${version}:console.html`], { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
const median = values => +[...values].sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(2);

async function measurePage(browser, version, cards) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const html = readVersion(version), errors = [];
  const state = {
    boards: [{ id: 'web', name: 'Web', fields: [], order: 1 }], variants: { web: [] },
    config: { workspace: 'fixture', defaultModel: null, defaultMode: 'yolo', executors: [] }, serverOk: true,
    challenges: Array.from({ length: cards }, (_, i) => ({
      id: 'c_' + (i + 1).toString(16).padStart(6, '0'), title: 'Performance fixture ' + i, boardId: 'web',
      dir: 'fixture-' + i, desc: '', url: '', extra: {}, attachments: [], timeline: [], status: 'idle', turnActive: false,
      mode: 'yolo', model: null, sessionId: 'sess_fixture_' + i, alert: null, stall: null, candidates: [], logTail: '',
    })),
  };
  await context.route('**/*', route => {
    const pathname = new URL(route.request().url()).pathname;
    return route.fulfill({ contentType: pathname === '/' ? 'text/html' : 'application/json',
      body: pathname === '/' ? html : JSON.stringify(pathname === '/api/state' ? state : { providers: [], ok: true }) });
  });
  try {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await page.goto('http://performance.fixture/');
    await page.waitForFunction(count => ST?.challenges.length === count && modelsVersion > 0, cards);
    await page.evaluate(() => { fetchStateSoon = () => {}; });
    if (version === 'working') {
      const challengeVisits = await page.evaluate(() => {
        const challenges = ST.challenges;
        let sourceVisits = 0, derivedVisits = 0;
        const proxy = new Proxy(challenges, { get(target, key, receiver) {
          if (typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key)) sourceVisits++;
          return Reflect.get(target, key, receiver);
        } });
        const filter = Array.prototype.filter;
        ST.challenges = proxy;
        Array.prototype.filter = function(callback, thisArg) {
          const derived = this !== proxy;
          return filter.call(this, function(...args) {
            if (derived) derivedVisits++;
            return callback.apply(thisArg, args);
          });
        };
        try { updateStats(); return sourceVisits + derivedVisits; }
        finally { Array.prototype.filter = filter; ST.challenges = challenges; }
      });
      assert.equal(challengeVisits, cards, 'stats should visit each challenge once');
    }
    const measurements = [];
    const refreshSamples = await page.evaluate(async () => {
      const snapshot = JSON.stringify(ST), originalApi = api, samples = [];
      const originalCards = new Map(els);
      api = async () => JSON.parse(snapshot);
      try {
        for (let round = 0; round < 6; round++) {
          await new Promise(requestAnimationFrame);
          const start = performance.now();
          await loadState(liveRevision);
          const workMs = performance.now() - start;
          await new Promise(requestAnimationFrame);
          const frameMs = performance.now() - start;
          if (round) samples.push({ workMs, frameMs, cards: ST.challenges.length,
            running: Number($('#st-run').textContent), retainedCards: [...els].filter(([id, el]) => originalCards.get(id) === el).length });
        }
      } finally { api = originalApi; }
      return { snapshotBytes: new TextEncoder().encode(snapshot).length, samples };
    });
    for (const sample of refreshSamples.samples) {
      assert.equal(sample.cards, cards, 'full refresh must retain every challenge');
      assert.equal(sample.retainedCards, cards, 'unchanged full refresh must reuse the card DOM');
      assert.equal(sample.running, 0, 'full refresh must keep correct counters');
    }
    measurements.push({ version, cards, kind: 'state', events: 1, streams: 0, openTerminals: 0,
      snapshotBytes: refreshSamples.snapshotBytes, medianWorkMs: median(refreshSamples.samples.map(sample => sample.workMs)),
      maxWorkMs: +Math.max(...refreshSamples.samples.map(sample => sample.workMs)).toFixed(2),
      medianFrameMs: median(refreshSamples.samples.map(sample => sample.frameMs)), samples: refreshSamples.samples });
    for (const [kind, events] of [['status', 64], ['status', 256], ['delta', 2000], ['delta', 10000]]) {
      const samples = [];
      for (let round = 0; round < 6; round++) {
        const sample = await page.evaluate(async ({ kind, events }) => {
          const streams = 16, payload = 'fixture text delta 0123456789\n';
          for (const c of ST.challenges) {
            Object.assign(c, { status: 'idle', turnActive: false, alert: null, stall: null, logTail: '', logOffset: 0, streamId: 'stream_' + c.id });
            refreshCardShell(c);
          }
          terms.clear();
          if (kind === 'delta') {
            for (const c of ST.challenges.slice(0, streams)) {
              c.status = 'running'; c.turnActive = true; ensureTerm(c); refreshCardShell(c);
            }
            toggleTerm(ST.challenges[0]);
          }
          updateStats(); applyTaskFilters();
          await new Promise(requestAnimationFrame);
          const messages = Array.from({ length: events }, (_, i) => {
            const c = ST.challenges[i % streams];
            return JSON.stringify(kind === 'delta'
              ? { type: 'delta', challengeId: c.id, sessionId: c.sessionId, streamId: c.streamId,
                offset: Math.floor(i / streams) * payload.length, data: payload }
              : { type: 'status', challengeId: c.id, sessionId: c.sessionId,
                data: Math.floor(i / streams) % 2 ? 'idle' : 'running', active: Math.floor(i / streams) % 2 === 0, alert: null });
          });
          const original = { updateStats, applyTaskFilters, renderTermInc, requestAnimationFrame };
          const calls = { stats: 0, filters: 0, terminal: 0 }, spent = { stats: 0, filters: 0, terminal: 0 };
          let inBurst = true, deferredMs = 0;
          const timed = (name, fn) => (...args) => {
            const start = performance.now(); calls[name]++;
            const result = fn(...args), elapsed = performance.now() - start;
            spent[name] += elapsed;
            return result;
          };
          updateStats = timed('stats', updateStats); applyTaskFilters = timed('filters', applyTaskFilters);
          renderTermInc = timed('terminal', renderTermInc);
          // Count all deferred DOM work, including closed previews, without double-counting nested renderers.
          window.requestAnimationFrame = callback => original.requestAnimationFrame.call(window, stamp => {
            const start = performance.now();
            try { return callback(stamp); } finally { if (!inBurst) deferredMs += performance.now() - start; }
          });
          try {
            const start = performance.now();
            for (const data of messages) sse.onmessage({ data });
            const handlerMs = performance.now() - start; inBurst = false;
            await new Promise(requestAnimationFrame);
            const frameMs = performance.now() - start;
            return { handlerMs, workMs: handlerMs + deferredMs, frameMs, calls, spent,
              running: Number($('#st-run').textContent), textOffset: [...terms.values()].reduce((sum, t) => sum + t.offset, 0),
              expectedOffset: kind === 'delta' ? events * payload.length : 0 };
          } finally { ({ updateStats, applyTaskFilters, renderTermInc } = original); window.requestAnimationFrame = original.requestAnimationFrame; }
        }, { kind, events });
        assert.equal(sample.running, kind === 'delta' ? 16 : 0, 'final counters must match received events');
        assert.equal(sample.textOffset, sample.expectedOffset, 'every delta must be retained at the correct stream offset');
        assert.equal(sample.calls.terminal, kind === 'delta' ? 1 : 0, 'open terminal rendering must coalesce within the frame');
        assert.ok(kind === 'status' ? sample.calls.filters === 1 || (version !== 'working' && sample.calls.filters === events)
          : sample.calls.filters === 0, 'working filters must coalesce; a supplied baseline may already include that optimization');
        if (round) samples.push(sample); // The first burst warms this scenario's code and DOM.
      }
      measurements.push({ version, cards, kind, events, streams: 16, openTerminals: kind === 'delta' ? 1 : 0,
        medianHandlerMs: median(samples.map(sample => sample.handlerMs)), medianWorkMs: median(samples.map(sample => sample.workMs)),
        maxWorkMs: +Math.max(...samples.map(sample => sample.workMs)).toFixed(2), medianFrameMs: median(samples.map(sample => sample.frameMs)),
        callsPerBurst: samples[0].calls, samples });
    }
    assert.deepEqual(errors, [], 'benchmark pages must have no browser errors');
    return measurements;
  } finally { await context.close(); }
}

(async () => {
  const browser = await playwright.chromium.launch();
  try {
    const measurements = [];
    for (const cards of [80, 500, 1000]) for (const version of [baseline, 'working'])
      measurements.push(...await measurePage(browser, version, cards));
    console.log(JSON.stringify({ kind: 'offline synthetic browser state and SSE', baseline, browser: browser.version(), node: process.version,
      rounds: 5, viewport: [1440, 900], scope: 'JSON parsing, unchanged full state refresh, UI handlers and deferred DOM work; excludes network, native transport and model latency',
      measurements }, null, 2));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
