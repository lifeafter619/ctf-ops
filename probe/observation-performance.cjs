'use strict';
const assert = require('node:assert/strict');
const { Monitor } = require('../task-monitor.cjs');
const { report, validateStored, ProgressLines } = require('../task-graph.cjs');
assert.equal(typeof global.gc, 'function', 'run with node --expose-gc probe/observation-performance.cjs');
const measure = fn => { const start = performance.now(); fn(); return +(performance.now() - start).toFixed(2); };
global.gc(); const before = process.memoryUsage().heapUsed;
const monitors = Array.from({ length: 16 }, () => new Monitor(1));
for (const m of monitors) for (let i = 0; i < 64; i++) m.tool({ id: String(i), name: 'shell', phase: 'start' }, 1);
const monitorMs = measure(() => { for (let i = 0; i < 10000; i++) for (const m of monitors) m.check(700000); });
let graph = null;
for (let i = 0; i < 128; i++) graph = report(graph, { id: 'n' + i, kind: 'intent', summary: 'Check input', parents: i ? ['n' + (i - 1)] : [] },
  { targetKey: 'a'.repeat(24), source: 'operator', at: 100 });
const graphBytes = Buffer.byteLength(JSON.stringify(graph)), graphReadMs = measure(() => { for (let i = 0; i < 1000; i++) validateStored(graph); });
const parser = new ProgressLines();
const parseMs = measure(() => {
  for (let i = 0; i < 64; i++) parser.feed('x'.repeat(1024 * 1024) + '\n' + 't'.repeat(100), () => assert.fail('not a report'), () => {});
});
global.gc(); global.gc(); const retainedMiB = +(Math.max(0, process.memoryUsage().heapUsed - before) / 1048576).toFixed(3);
assert.ok(parser.pending.length <= 4096); assert.equal(graph.nodes.length, 128);
assert.ok(retainedMiB < 2, 'monitor/parser/graph retain bounded data, not the original streams');
assert.ok(monitorMs < 5000, '16-session monitoring has ample headroom at a 30-second cadence');
console.log(JSON.stringify({ monitor160kChecksMs: monitorMs, graph128NodesBytes: graphBytes, graph1000ValidatedReadsMs: graphReadMs, parse64MiBMs: parseMs, retainedMiB }));
