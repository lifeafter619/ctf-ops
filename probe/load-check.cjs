'use strict';
// Isolated load checks with real server/files/HTTP, synthetic native work and slow consumers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const root = path.resolve(__dirname, '..');
const baseline = process.argv[2]; // Optional git ref or directory containing console.js.
const sourceFor = version => version === 'working' ? fs.readFileSync(path.join(root, 'console.js'), 'utf8')
  : fs.existsSync(path.join(version, 'console.js')) ? fs.readFileSync(path.join(version, 'console.js'), 'utf8')
  : execFileSync('git', ['show', `${version}:console.js`], { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
const harnessSource = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
const harnessCode = harnessSource.slice(0, harnessSource.indexOf("test('operator candidates"));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const tick = () => new Promise(resolve => setImmediate(resolve));
const round = value => +value.toFixed(2);
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];

async function fixture(version, run, options) {
  const source = sourceFor(version), cleanup = [];
  const fixtureFs = { ...fs, readFileSync(file, ...args) {
    return typeof file === 'string' && path.resolve(file) === path.join(root, 'console.js') ? source : fs.readFileSync(file, ...args);
  } };
  const harness = new Function('require', '__dirname', harnessCode + '\nreturn harness;')(
    name => name === 'node:fs' ? fixtureFs : require(name), __dirname);
  const app = harness({ after: fn => cleanup.push(fn) }, options);
  try { return await run(app); }
  finally { for (const clean of cleanup.reverse()) await clean(); }
}

async function queueLoad(version, cards) {
  return fixture(version, async app => {
    let identities = 0;
    for (let i = 0; i < cards; i++) {
      const id = 'c_queue_' + i;
      app.store.challenges.push({ get id() { identities++; return id; }, status: i ? 'queued' : 'running', executor: 'local' });
      if (i) app.queue.push(id);
    }
    app.store.config.maxConcurrent = 1;
    app.zc.req = async () => assert.fail('full queue must not dispatch');
    const samples = [];
    for (let i = 0; i < 3; i++) { const start = performance.now(); app.pump(); samples.push(performance.now() - start); }
    assert.equal(app.queue.length, cards - 1);
    if (version === 'working') assert.ok(identities <= cards * 12, 'queue work must scale linearly');
    return { kind: 'saturated queue', version, cards, rounds: 3, medianMs: round(percentile(samples, .5)), identitiesPerPump: identities / 3 };
  });
}

async function recoveryLoad(version) {
  return fixture(version, async app => {
    const count = 512, checked = new Set(); let pending = 0, peak = 0, rejected = 0;
    app.store._reconciledAt = Date.now();
    for (let i = 0; i < count; i++) {
      const sessionId = 'sess_recovery_' + i;
      app.store.challenges.push({ id: 'c_recovery_' + i, sessionId, status: 'running', executor: 'local' });
      app.sessions.set(sessionId, { turnOpen: true, seenEventAt: Date.now() - 200000 });
    }
    app.zc.req = async (method, params) => {
      assert.equal(method, 'session/read');
      if (pending >= 128) { rejected++; throw new Error('synthetic transport full'); }
      peak = Math.max(peak, ++pending); checked.add(params.sessionId);
      try { await delay(1); return { result: { session: { status: 'running' } } }; }
      finally { pending--; }
    };
    const began = performance.now();
    await Promise.all([app.correctStaleRunning(), app.correctStaleRunning()]);
    if (version === 'working') { assert.equal(checked.size, count); assert.equal(rejected, 0); assert.ok(peak <= 4); }
    return { kind: 'stale recovery', version, sessions: count, checked: checked.size, peak, rejected, elapsedMs: round(performance.now() - began) };
  });
}

async function streamingLoad(version) {
  let diskFailed = false;
  return fixture(version, async app => {
    const streams = 64, perStream = 1000, cards = [], expected = new Map(), offsets = new Map();
    for (let i = 0; i < streams; i++) {
      const c = app.add('stream-' + i); c.sessionId = 'sess_stream_' + i; c.status = 'running';
      app.turnStarted(c); cards.push(c); expected.set(c.id, ''); offsets.set(c.id, 0);
    }
    let received = 0, healthyWrites = 0;
    const healthy = { writableLength: 0, write(raw) {
      healthyWrites++;
      const event = JSON.parse(raw.slice(6));
      if (event.type !== 'delta') return;
      assert.equal(event.offset, offsets.get(event.challengeId));
      offsets.set(event.challengeId, event.offset + event.data.length); received++;
    }, destroy() { assert.fail('healthy stream dropped'); } };
    const slow = { writableLength: 0, write(raw) { this.writableLength += Buffer.byteLength(raw); return false; }, destroy() { this.destroyed = true; } };
    app.sseClients.add(healthy); app.sseClients.add(slow);
    const start = performance.now(); let maximumPending = 0, flushMs = 0;
    for (let i = 0; i < perStream; i++) {
      const text = i % 2 ? '\ude42 ' + 'x'.repeat(124) + '\n' : 'packet-' + i + ' ' + 'x'.repeat(124) + '\ud83d';
      for (const c of cards) { app.appendDelta(c, text); expected.set(c.id, expected.get(c.id) + text); }
      if (i % 50 === 49) {
        diskFailed = i >= 200 && i < 400;
        maximumPending = Math.max(maximumPending, [...app.sessions.values()].reduce((n, s) => n + (s.logBuf?.length || 0), 0));
        const flush = performance.now(); app.flushAllLogs(); flushMs += performance.now() - flush;
        await tick();
      }
    }
    diskFailed = false; app.flushAllLogs(true);
    assert.equal(received, streams * perStream); assert.ok(slow.destroyed); assert.equal(app.sseClients.size, 1);
    for (const c of cards) {
      assert.equal(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'utf8'), expected.get(c.id));
      assert.equal(offsets.get(c.id), expected.get(c.id).length);
      assert.equal(app.sessions.get(c.sessionId).logBuf, '');
    }
    return { kind: 'streaming and temporary disk failure', version, streams, deltas: received, healthyWrites,
      slowClientDropped: true, logsExact: true, maximumPendingChars: maximumPending, flushMs: round(flushMs), elapsedMs: round(performance.now() - start) };
  }, { fs: { ...fs, writeSync(...args) { if (diskFailed) throw new Error('synthetic disk full'); return fs.writeSync(...args); } } });
}

async function httpLoad(version) {
  return fixture(version, async app => {
    const count = 1000, readers = 16, rounds = 3, log = 'history line\n'.repeat(1000);
    for (let i = 0; i < count; i++) {
      const c = app.add('http-' + i); c.status = 'idle'; c.sessionId = 'sess_http_' + i; c.sessionDir = c.dir;
      fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), log);
    }
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    // Client JSON parsing runs off the server thread so event-loop gaps measure server work only.
    const worker = new Worker(`(${httpReaders.toString()})()`, { eval: true, workerData: {
      port: app.server.address().port, token: app.store.config.token, count, readers, rounds, log,
      postState: sourceFor(version).includes("route('POST', /^\\/api\\/state$/,"),
    } });
    const measurements = []; let maxLoopGap = 0, last = performance.now();
    const timer = setInterval(() => { const at = performance.now(); maxLoopGap = Math.max(maxLoopGap, at - last); last = at; }, 5);
    try {
      await new Promise((resolve, reject) => {
        worker.on('message', message => {
          if (message.start) { maxLoopGap = 0; last = performance.now(); return; }
          measurements.push({ kind: 'HTTP ' + message.phase + ' state with disk logs', version, cards: count, readers,
            ...message, maxLoopGapMs: round(maxLoopGap) });
        });
        worker.on('error', reject); worker.on('exit', code => code ? reject(new Error('HTTP worker exit ' + code)) : resolve());
      });
    } finally { clearInterval(timer); await worker.terminate(); }
    return measurements;
  });
}

async function httpReaders() {
  const { workerData: data, parentPort } = require('node:worker_threads');
  const http = require('node:http'), assert = require('node:assert/strict');
  const known = Array.from({ length: data.readers }, () => '');
  const percentile = (values, p) => +[...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))].toFixed(2);
  for (const phase of ['cold', 'warm']) {
    parentPort.postMessage({ start: phase });
    const samples = [], controls = []; let bytes = 0, tails = 0;
    const control = () => new Promise((resolve, reject) => {
      const start = performance.now();
      const req = http.get({ host: '127.0.0.1', port: data.port, path: '/favicon.ico' }, res => {
        res.resume(); res.on('end', () => { assert.equal(res.statusCode, 204); controls.push(performance.now() - start); resolve(); });
      });
      req.on('error', reject); req.setTimeout(30000, () => req.destroy(new Error('control timeout')));
    });
    const read = index => new Promise((resolve, reject) => {
      const start = performance.now(), warm = phase === 'warm';
      const post = warm && data.postState;
      const headers = { Authorization: 'Bearer ' + data.token };
      if (warm && !post) headers['X-Have'] = known[index];
      const req = http.request({ host: '127.0.0.1', port: data.port, path: '/api/state', method: post ? 'POST' : 'GET', headers }, res => {
        const chunks = [];
        res.on('error', reject); res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          try {
            assert.equal(res.statusCode, 200);
            const body = Buffer.concat(chunks); bytes += body.length;
            const state = JSON.parse(body); assert.equal(state.challenges.length, data.count);
            const expected = warm && data.postState ? '' : data.log.slice(-8000);
            assert.ok(state.challenges.every(c => c.logTail === expected));
            tails += state.challenges.filter(c => c.logTail).length;
            if (!warm) known[index] = state.challenges.slice(0, data.postState ? 10000 : 200)
              .map(c => `${c.id}~${c.streamId || ''}~${c.logOffset || 0}`).join(',');
            samples.push(performance.now() - start); resolve();
          } catch (error) { reject(error); }
        });
      });
      req.on('error', reject); req.setTimeout(30000, () => req.destroy(new Error('load request timeout')));
      req.end(post ? JSON.stringify({ have: known[index] }) : undefined);
    });
    for (let i = 0; i < data.rounds; i++) {
      let done = false;
      const reads = Promise.all(Array.from({ length: data.readers }, (_, index) => read(index))).finally(() => { done = true; });
      const checks = (async () => {
        do { await new Promise(resolve => setTimeout(resolve, 10)); await control(); } while (!done);
      })();
      await Promise.all([reads, checks]);
    }
    parentPort.postMessage({ phase, requests: samples.length, bytes, logTails: tails,
      p50Ms: percentile(samples, .5), p95Ms: percentile(samples, .95), controlP95Ms: percentile(controls, .95), controlRequests: controls.length });
  }
}

(async () => {
  const measurements = [];
  for (const version of baseline ? [baseline, 'working'] : ['working']) {
    for (const count of [1000, 5000]) measurements.push(await queueLoad(version, count));
    measurements.push(await recoveryLoad(version), await streamingLoad(version), ...await httpLoad(version));
  }
  console.log(JSON.stringify({ node: process.version, scope: 'isolated synthetic load; real local HTTP/files; no desktop or model', measurements }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
