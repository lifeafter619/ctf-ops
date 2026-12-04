'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const p = require('../challenge-preparation.cjs');
assert.equal(typeof global.gc, 'function', 'run with node --expose-gc probe/preparation-performance.cjs');
const source = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
const harness = new Function('require', '__dirname', source.slice(0, source.indexOf("test('operator candidates")) + '\nreturn harness;')(require, __dirname);
const measure = operation => { const start = performance.now(); operation(); return performance.now() - start; };
(async () => {
  const cleanup = []; let reads = 0;
  const app = harness({ after: fn => cleanup.push(fn) }, { fs: { ...fs, promises: { ...fs.promises, open(...args) { reads++; return fs.promises.open(...args); } } } });
  try {
    const c = app.add('performance-fixture');
    c.desc = 'Synthetic challenge text. '.repeat(80);
    c.preparation = p.validate({ materials: 'ready', target: { kind: 'none' } });
    const disk = path.join(app.root, 'tasks', c.dir, 'input.bin'), block = Buffer.alloc(1048576, 42);
    const fd = fs.openSync(disk, 'wx'); try { for (let i = 0; i < 64; i++) fs.writeSync(fd, block); } finally { fs.closeSync(fd); }
    c.attachments.push({ origName: 'input.bin', diskPath: path.relative(app.root, disk), size: 64 * 1048576 });
    global.gc(); const before = process.memoryUsage(); let peakBuffers = before.arrayBuffers;
    const sample = setInterval(() => { peakBuffers = Math.max(peakBuffers, process.memoryUsage().arrayBuffers); }, 5);
    let coldMs, warmMs;
    try {
      let start = performance.now(); await app.verifyPreparationFiles(c); coldMs = performance.now() - start;
      start = performance.now(); await app.verifyPreparationFiles(c); warmMs = performance.now() - start;
    } finally { clearInterval(sample); }
    assert.equal(reads, 1, 'unchanged files reuse their verified digest');
    assert.ok(peakBuffers - before.arrayBuffers < 4 * 1048576, 'file verification reuses a bounded buffer');
    assert.equal(c.attachments[0].sha256.length, 64);
    const route = { id: 'local' }, times = [];
    for (let round = 0; round < 30; round++) times.push(measure(() => {
      for (let i = 0; i < 2000; i++) { assert.equal(p.readiness(c).phases.length, 2); p.fingerprint(c, 'full', route); }
    }));
    global.gc(); global.gc(); const after = process.memoryUsage(), retainedMiB = (after.heapUsed + after.arrayBuffers - before.heapUsed - before.arrayBuffers) / 1048576;
    assert.ok(retainedMiB < 8, 'repeated preparation checks must not retain histories or file bodies');
    times.sort((a, b) => a - b);
    console.log(JSON.stringify({ node: process.version, scope: 'isolated 64 MiB file and 2 KiB description; no models or user files',
      fileMiB: 64, coldHashMs: +coldMs.toFixed(2), warmHashMs: +warmMs.toFixed(2), diskReadPasses: reads,
      peakFileBufferGrowthMiB: +((peakBuffers - before.arrayBuffers) / 1048576).toFixed(2), retainedMiB: +retainedMiB.toFixed(2),
      readinessAndFingerprint2000MedianMs: +times[15].toFixed(2), readinessAndFingerprint2000P95Ms: +times[28].toFixed(2) }, null, 2));
  } finally { for (const fn of cleanup.reverse()) await fn(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
