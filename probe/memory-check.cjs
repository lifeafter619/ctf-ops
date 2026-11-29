'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

assert.equal(typeof global.gc, 'function', 'run with node --expose-gc probe/memory-check.cjs');
const source = require('../server/parts.cjs').source(path.join(__dirname, '..'));
const context = vm.createContext({ Buffer, require, clipText: require('../attachment-name.cjs').clipText, sseSend() {} });
const { RingBuf, makeFlagWindow } = vm.runInContext(
  source.slice(source.indexOf('const clipTail ='), source.indexOf('const log =')) // shared emoji/clipping declarations used by flag detection
  + source.slice(source.indexOf('const FLAG_SEEN_CAP'), source.indexOf('function trackSession'))
  + source.slice(source.indexOf('class RingBuf {'), source.indexOf('const LOG_PENDING_CAP'))
  + '\n({ RingBuf, makeFlagWindow })', context);

const measurements = [], failures = [];
function measure(name, create, fill, verify, limitMB = 2) {
  const retained = create();
  global.gc(); global.gc();
  const before = process.memoryUsage();
  fill(retained);
  global.gc(); global.gc();
  const after = process.memoryUsage();
  const heapGrowthMB = (after.heapUsed - before.heapUsed) / 1048576;
  const retainedGrowthMB = (after.heapUsed + after.external - before.heapUsed - before.external) / 1048576;
  verify(retained);
  measurements.push({ name, heapGrowthMB: +heapGrowthMB.toFixed(3), retainedGrowthMB: +retainedGrowthMB.toFixed(3) });
  if (retainedGrowthMB >= limitMB) failures.push(`${name} retained ${retainedGrowthMB.toFixed(2)} MB for a bounded tail`);
}

measure('ring-buffer', () => new RingBuf(4096), ring => ring.push('x'.repeat(16 * 1024 * 1024) + '\ud83d'), ring => {
  assert.equal(ring.tail(8192), 'x'.repeat(8191) + '\ud83d');
  assert.equal(ring.total, 16 * 1024 * 1024 + 1);
  ring.push('\ude42');
  assert.equal(ring.tail(2), '\ud83d\ude42');
});
measure('flag-window', () => makeFlagWindow('no-match'), win => win.feed('x'.repeat(16 * 1024 * 1024)), win => {
  assert.equal(win.feed('ordinary continuation').length, 0);
});
measure('flag-timeout', () => makeFlagWindow('(a+)+$'), win => win.feed('a'.repeat(32) + '!' + 'x'.repeat(16 * 1024 * 1024)), win => {
  assert.equal(win.feed('ordinary continuation').length, 0);
});
for (const prefix of ['CANDIDATE: ', 'FLAG: ', '']) {
  measure('flag-matches-' + (prefix.trim() || 'bare'), () => ({ win: makeFlagWindow('probe\\{[^}]+\\}'), hits: [] }), state => {
    state.hits = state.win.feed('x'.repeat(16 * 1024 * 1024) + '\n' + prefix + 'probe{memory}\n');
  }, state => {
    assert.equal(state.hits.length, 1);
    assert.equal(state.hits[0].value, 'probe{memory}');
    assert.equal(state.win.feed('\n' + prefix + 'probe{memory}\n').length, 0);
  });
}

let logMode, partialWritten;
Object.assign(context, {
  console: { error() {} }, checkedTaskWrite: () => '', markReleasable() {}, sseSend() {},
  fs: {
    openSync() { if (logMode === 'blocked') throw new Error('fixture write failure'); return 1; },
    writeSync(fd, bytes, offset, length) {
      if (logMode !== 'partial') return length;
      if (partialWritten) throw new Error('fixture partial failure');
      partialWritten = true; return length - 1024;
    }, closeSync() {},
  },
});
const logs = vm.runInContext(source.slice(source.indexOf('const LOG_PENDING_CAP'), source.indexOf('function appendDelta'))
  + source.slice(source.indexOf('function persistNativeCursor'), source.indexOf('function flushAllLogs'))
  + '\n({ bufferLog, flushLogBuf, sessions })', context);
const challenge = { id: 'c_memory', sessionId: 'sess_memory' };
function logState() {
  const state = { turnOpen: true };
  logs.sessions.set(challenge.sessionId, state);
  return state;
}
measure('failed-log-cap', logState, state => {
  logMode = 'blocked'; logs.bufferLog(challenge, state, 'x'.repeat(16 * 1024 * 1024));
}, state => assert.equal(state.logBuf.length, 4 * 1024 * 1024), 10);
measure('partial-log-retry', logState, state => {
  logMode = 'partial'; partialWritten = false;
  state.logBuf = 'x'.repeat(16 * 1024 * 1024); logs.flushLogBuf(challenge);
}, state => { assert.equal(state.logBuf.length, 1024); assert.equal(state.logWrittenBytes, 0); });
measure('pending-log-surrogate', logState, state => {
  logMode = 'ok';
  state.logBuf = 'x'.repeat(16 * 1024 * 1024) + '\ud83d'; logs.flushLogBuf(challenge);
}, state => assert.equal(state.logBuf, '\ud83d'));

Object.assign(context, {
  process: { execPath: process.execPath, env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: 'fixture' } },
  path, ROOT: '', DATA_DIR: '', store: { config: { zcodeCli: 'fixture' } },
  log() {}, pump() {}, reconcile: async () => {}, setTimeout: () => 0, clearTimeout() {},
  spawn() {
    const child = new EventEmitter();
    child.pid = 1;
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    return child;
  },
});
const ZcClient = vm.runInContext(source.slice(source.indexOf('const RPC_MAX_LINE_CHARS'), source.indexOf('const zc =')) + '\nZcClient', context);
measure('rpc-remainder', () => {
  const client = new ZcClient(); client.wantUp = true; client._spawnProc(); return client;
}, client => client.proc.stdout.emit('data', JSON.stringify({ ignored: 'x'.repeat(7 * 1024 * 1024) }) + '\n' + 'p'.repeat(64)),
client => assert.equal(client._buf, 'p'.repeat(64)));
console.log(JSON.stringify(measurements));
assert.deepEqual(failures, []);
