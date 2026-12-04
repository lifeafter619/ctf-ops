'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { report, view, ProgressLines, validateStored } = require('../task-graph.cjs');
const ctx = { targetKey: 'target-a', sessionId: 'session-a', source: 'agent', at: 100 };
const node = (id, fields = {}) => ({ id, kind: 'intent', summary: 'Inspect the entry point', status: 'open', ...fields });
test('graph retains bounded evidence, immutable lineage and ownership with stale target labels', () => {
  let g = report(null, node('a'), ctx);
  assert.equal(g.revision, 1); assert.equal(report(g, node('a'), ctx), g);
  assert.throws(() => report(g, node('b', { parents: ['missing'] }), ctx));
  assert.throws(() => report(g, node('a', { parents: ['a'] }), ctx));
  g = report(g, node('b', { kind: 'finding', parents: ['a'], evidence: ['artifacts/result.txt'] }), ctx);
  assert.equal(view(g, 'target-b').nodes[0].stale, true);
  assert.throws(() => report(g, node('a'), { ...ctx, sessionId: 'session-b' }), /owner/);
  assert.throws(() => report(g, node('a', { status: 'done' }), ctx), /outcome/);
  assert.throws(() => report(g, node('c', { kind: 'finding' }), ctx), /evidence/);
  for (const evidence of ['../secret', '/etc/passwd', 'C:/private', 'artifacts/../a', 'artifacts/a:stream', 'artifacts/x\\..\\y'])
    assert.throws(() => report(g, node('c', { evidence: [evidence] }), ctx));
  for (let i = 2; i < 128; i++) g = report(g, node('n' + i), ctx);
  assert.throws(() => report(g, node('full'), ctx), /capacity/);
});
test('progress parser bounds memory and accepts only complete explicit lines', () => {
  const p = new ProgressLines(), found = [], errors = [];
  p.feed('untrusted narrative\nCTF_PRO', x => found.push(x), e => errors.push(e));
  p.feed('GRESS: {"targetKey":"a","node":{"id":"n"}}\n', x => found.push(x), e => errors.push(e));
  assert.equal(found.length, 1);
  p.feed('CTF_PROGRESS: ' + 'x'.repeat(1000000), x => found.push(x), e => errors.push(e));
  assert.ok(p.pending.length <= 4096);
  p.feed('\nCTF_PROGRESS: invalid\nCTF_PROGRESS: {}\n', x => found.push(x), e => errors.push(e));
  assert.equal(found.length, 2); assert.equal(errors.length, 2);
});

test('persisted graph validation enforces bounds and rejects forged extra fields', () => {
  const g = report(null, node('a'), { ...ctx, targetKey: 'a'.repeat(24) });
  assert.deepEqual(validateStored(g), g);
  assert.throws(() => validateStored({ ...g, nodes: [{ ...g.nodes[0], summary: 'x'.repeat(501) }] }));
  assert.throws(() => validateStored({ ...g, nodes: [g.nodes[0], g.nodes[0]] }));
  assert.throws(() => validateStored({ ...g, nodes: [{ ...g.nodes[0], evidence: Array(9).fill('a') }] }));
  const restored = validateStored({ ...g, nodes: [{ ...g.nodes[0], arbitrary: 'ignored' }] });
  assert.equal(restored.nodes[0].arbitrary, undefined);
});
