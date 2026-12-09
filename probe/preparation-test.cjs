'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const p = require('../challenge-preparation.cjs');

test('instance identity survives validation and changes the target key, renewal does not', () => {
  const c = { extra: { target: 'http://fixture.test' }, preparation: p.validate({ target: { kind: 'dynamic', instanceId: 'round-1' } }) };
  assert.equal(c.preparation.target.instanceId, 'round-1');
  const key = p.targetKey(c); c.preparation.target.expiresAt = 100;
  assert.equal(p.targetKey(c), key);
  c.preparation.target.instanceId = 'round-2'; assert.notEqual(p.targetKey(c), key);
  for (const instanceId of [7, null, 'x'.repeat(201), 'a\nb']) assert.throws(() => p.validate({ target: { kind: 'dynamic', instanceId } }));
});
test('drive URLs use exact hosts and bounded unique results', () => {
  assert.deepEqual(p.driveLinks('百度网盘 https://pan.baidu.com/s/a https://pan.baidu.com/s/a https://pan.quark.cn/s/b https://pan.baidu.com.evil.test/s/c'), ['https://pan.baidu.com/s/a', 'https://pan.quark.cn/s/b']);
  assert.equal(p.driveLinks('https://evil.test/?next=https://pan.baidu.com/s/a').length, 0);
  assert.equal(p.driveLinks('https://pan.baidu.com/s/a '.repeat(10000)).length, 1);
});
test('unknown, black-box, offline analysis, expiry and pure text are distinct', () => {
  const c = { desc: '', extra: {}, attachments: [], preparation: p.validate({}) };
  assert.deepEqual(p.readiness(c).phases, []);
  c.preparation = p.validate({ materials: 'none', target: { kind: 'dynamic', state: 'stopped' } });
  assert.deepEqual(p.readiness(c).phases, []);
  c.attachments = [{ name: 'source.zip', sha256: 'a' }];
  c.preparation.materials = 'ready';
  assert.deepEqual(p.readiness(c).phases, ['analysis']);
  c.preparation.target = { kind: 'dynamic', state: 'running', expiresAt: 200 };
  c.extra.target = 'http://target.test';
  assert.deepEqual(p.readiness(c, 100).phases, ['analysis', 'full']);
  assert.deepEqual(p.readiness(c, 201).phases, ['analysis']);
  c.preparation = p.validate({ materials: 'none', target: { kind: 'none' } }); c.attachments = [];
  assert.deepEqual(p.readiness(c).phases, ['full']);
});
test('partial materials require explicit analysis consent and invalid inputs fail', () => {
  const c = { preparation: p.validate({ materials: 'required', target: { kind: 'none' } }), attachments: [{ name: 'one.zip' }] };
  assert.deepEqual(p.readiness(c).phases, []);
  c.preparation.allowPartial = true;
  assert.deepEqual(p.readiness(c).phases, ['analysis']);
  for (const value of [null, [], { materials: 'done' }, { target: { kind: 'dynamic', expiresAt: -1 } }, { target: { kind: 'dynamic', expiresAt: Number.MAX_SAFE_INTEGER } }, { allowPartial: 'true' }]) assert.throws(() => p.validate(value));
});
test('approval fingerprint binds input content, attachment hashes, phase and resolved route', () => {
  const c = { title: 't', desc: 'd', boardId: 'web', extra: {}, attachments: [{ name: 'a', size: 1, sha256: 'a' }], preparation: p.validate({ materials: 'ready' }) };
  const base = p.fingerprint(c, 'analysis', { id: 'remote', host: 'a' });
  c.attachments[0].sha256 = 'b';
  assert.notEqual(base, p.fingerprint(c, 'analysis', { id: 'remote', host: 'a' }));
  c.attachments[0].sha256 = 'a';
  assert.notEqual(base, p.fingerprint(c, 'full', { id: 'remote', host: 'a' }));
  assert.notEqual(base, p.fingerprint(c, 'analysis', { id: 'remote', host: 'b' }));
});
test('routing prioritizes manual, contest category, global category and default', () => {
  const rules = p.validateRouting({ default: 'remote', byBoard: { misc: 'local' }, contests: { cup: { default: 'backup', byBoard: { pwn: 'pwnbox' } } } });
  assert.equal(p.route({ boardId: 'misc' }, rules), 'local');
  assert.equal(p.route({ boardId: 'pwn', contest: 'cup' }, rules), 'pwnbox');
  assert.equal(p.route({ boardId: 'web', contest: 'cup' }, rules), 'backup');
  assert.equal(p.route({ boardId: 'web' }, rules), 'remote');
  assert.throws(() => p.validateRouting({ byBoard: { web: '../bad' } }));
});
