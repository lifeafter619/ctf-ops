'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const root = path.resolve(__dirname, '..');
const file = path.join(__dirname, 'remote-cli-probe.cjs');

test('upload load probe requires an explicit configured remote executor', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'upload-load-check.cjs'), 'utf8');
  const run = source.slice(source.indexOf('async function run()'), source.lastIndexOf('\nrun().catch'));
  const executors = ['first', 'second'].map(id => ({ id, host: id + '.invalid', remoteRoot: '/fixture/' + id }));
  for (const id of [undefined, '--max-size', 'missing', 'first', 'second']) {
    let selected;
    const expected = executors.find(ex => ex.id === id)?.id;
    const app = { store: { config: {}, challenges: [] }, RemoteCliExecutor: class {
      constructor(cfg) { selected = cfg.id; throw new Error('selection verified'); }
    } };
    await assert.rejects(vm.runInNewContext(run + '\nrun()', {
      remote: true, process: { argv: ['node', 'upload-load-check.cjs', '--remote', ...(id ? [id] : [])] },
      fs: { readFileSync: () => JSON.stringify({ executors }) }, path, root, assert, app,
      lag: { disable() {} }, cleanup: [], owned: [], browser: null, ex: null, timer: null, clearInterval,
    }), expected ? /selection verified/ : /--remote <executorId>|executor not found/);
    assert.equal(selected, expected);
  }
});

for (const mode of ['claude', 'codex', 'both', 'check']) test(`remote diagnostic checks the requested engines: ${mode}`, async () => {
  const engines = ['claude', 'codex', 'zcode'], commands = [], errors = [];
  const config = { executors: [{ id: 'fixture', user: 'fixture', host: 'fixture.invalid', engines, remoteRoot: '~/fixture' }] };
  let exitCode = 0;
  await vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    __dirname, setTimeout, clearTimeout,
    process: { argv: ['node', file, 'fixture', mode], exit(code) { exitCode = code; } },
    console: { log() {}, error(...args) { errors.push(args.join(' ')); } },
    require(name) {
      if (name === 'fs') return { ...fs, readFileSync(target, ...args) {
        return path.resolve(target) === path.join(root, 'data/config.json') ? JSON.stringify(config) : fs.readFileSync(target, ...args);
      } };
      if (name === 'child_process') return { spawn(binary, args) {
        assert.equal(binary, 'ssh'); commands.push(args.at(-1));
        const child = new EventEmitter();
        child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
        const first = commands.length === 1;
        queueMicrotask(() => {
          child.stdout.write(first ? JSON.stringify(Object.fromEntries(engines.map(engine => [engine, 'ready'])))
            : JSON.stringify({ type: 'result', session_id: 'fixture-session' }));
          child.emit('close', 0);
        });
        return child;
      } };
      return require(name);
    },
  }, { filename: file });
  assert.equal(exitCode, 0, errors.join('\n'));
  const expected = mode === 'check' ? engines : mode === 'both' ? ['claude', 'codex'] : [mode];
  assert.ok(commands[0].trimEnd().endsWith(expected.map(engine => `'${engine}'`).join(' ')), 'health.py needs explicit engine arguments');
  if (mode === 'check') assert.equal(commands.length, 1, 'check must never invoke a model');
});
