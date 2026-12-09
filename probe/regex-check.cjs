'use strict';
// Keep a regressing catastrophic pattern out of the test runner's event loop.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (!process.argv.includes('--child')) {
  const result = spawnSync(process.execPath, [__filename, '--child'], { encoding: 'utf8', timeout: 6000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  process.stdout.write(result.stdout);
} else {
  check().catch(error => { console.error(error); process.exitCode = 1; });
}

async function check() {
  const source = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
  const prefix = source.slice(0, source.indexOf("test('operator candidates"));
  const apiSource = source.slice(source.indexOf('async function api('), source.indexOf('function delayedBody('));
  const { harness, api } = new Function('require', '__dirname', prefix + apiSource + '\nreturn { harness, api };')(require, __dirname);
  const cleanup = [], app = harness({ after: fn => cleanup.push(fn) });
  const timings = {};
  try {
    const bad = '(a+)+$', input = 'a'.repeat(32) + '!';
    assert.equal((await api(app, 'PUT', '/api/config', { flagRegex: bad, flagFormats: ['ticket-[0-9]{4}'] })).status, 200);
    const start = performance.now();
    const hits = app.makeFlagWindow(bad, ['ticket-[0-9]{4}']).feed('ticket-1234\n' + input);
    timings.firstTimeoutMs = performance.now() - start;
    assert.ok(timings.firstTimeoutMs < 500, 'pathological matching must terminate promptly');
    assert.ok(hits.some(hit => hit.value === 'ticket-1234'), 'other rules must still run in the same feed');
    const state = (await api(app, 'GET', '/api/state')).body;
    assert.equal(state.flagRegexWarnings.length, 1, 'a disabled rule must be visible to the operator');
    const repeat = performance.now();
    for (let i = 0; i < 64; i++) app.makeFlagWindow(bad).feed(input);
    timings.disabled64Ms = performance.now() - repeat;
    assert.ok(timings.disabled64Ms < 150, 'new sessions must not repeatedly execute a timed-out rule');
    assert.equal((await api(app, 'PUT', '/api/config', { ringBufferKB: 128 })).status, 200);
    assert.equal((await api(app, 'GET', '/api/state')).body.flagRegexWarnings.length, 1, 'unrelated settings must not re-enable the rule');
    assert.equal((await api(app, 'PUT', '/api/config', { flagRegex: '(?<=ticket-)[0-9]{4}' })).status, 200);
    assert.equal((await api(app, 'GET', '/api/state')).body.flagRegexWarnings.length, 0);
    const window = app.makeFlagWindow('(?<=ticket-)[0-9]{4}', ['CTF{...}']);
    assert.equal(window.feed('ticket-12').length, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(window.feed('34 CTF{fixture}'))).map(hit => hit.value), ['1234', 'CTF{fixture}']);
    assert.equal(window.feed('\n').length, 0, 'deduplication must survive the execution boundary');
    const custom = app.makeFlagWindow('', ['[a-z]+\\{[a-z_]+\\}']);
    const token = 'custom{third_value_ok}';
    assert.equal(custom.feed('x.' + token + '.'.repeat(1025 - token.length)).map(hit => hit.value).join(), token);
    assert.equal(custom.feed('.').length, 0, 'a trimmed custom match must not report the suffix of an earlier token');
    custom.reset();
    assert.equal(custom.feed('other{next_value}').map(hit => hit.value).join(), 'other{next_value}', 'reset must clear the custom-rule trim boundary');
    const formats = app.makeFlagWindow('', [bad, 'SAFE{...}']);
    assert.ok(formats.feed(input + '\nSAFE{fixture}').some(hit => hit.value === 'SAFE{fixture}'));
    assert.equal((await api(app, 'GET', '/api/state')).body.flagRegexWarnings.length, 1, 'regex-form formats need the same containment');
    const explicit = app.makeFlagWindow(bad).feed('FLAG: result{fixture}\n');
    assert.equal(explicit[0].kind, 'flag', 'disabled regexes must not affect the explicit channel');
    assert.equal(app.makeFlagWindow('(?:)').feed('ordinary text').length, 0, 'zero-length matches must terminate');
    assert.ok(app.makeFlagWindow('(?<pair>x)\\k<pair>').feed('xx').some(hit => hit.value === 'xx'), 'named backreferences must remain supported');
    const many = Array.from({ length: 257 }, (_, i) => 'ticket-' + String(i).padStart(4, '0'));
    const batch = app.makeFlagWindow('ticket-[0-9]{4}').feed(many.join('\n'));
    assert.equal(batch.length, many.length, 'a large delta must not silently lose matches beyond the deduplication capacity');
    assert.equal(batch.at(-1).value, many.at(-1));
    console.log(JSON.stringify({ ok: true, ...timings }));
  } finally { for (const fn of cleanup.reverse()) await fn(); }
}
