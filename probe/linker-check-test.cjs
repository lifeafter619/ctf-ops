'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFile } = require('node:child_process');
const checker = path.join(__dirname, '../linkers/check.cjs');
const server = path.join(__dirname, 'fixtures/linker-server.cjs');
async function run(t, mode = 'valid', options = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'linker-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const log = path.join(root, 'calls.jsonl'), file = path.join(root, 'fixture.bin');
  if (mode === 'attachment') fs.writeFileSync(file, 'fixture');
  if (mode === 'attachment-directory') fs.mkdirSync(file);
  const result = await new Promise(resolve => execFile(process.execPath,
    [checker, '--timeout-ms', mode === 'silent' ? '200' : '3000', ...options, '--', process.execPath, server],
    { windowsHide: true, timeout: 12000, env: { ...process.env, FIXTURE_MODE: mode, FIXTURE_LOG: log, FIXTURE_FILE: file, FIXTURE_STAGING: root } },
    (error, stdout, stderr) => resolve({ code: error?.code || 0, stdout, stderr })));
  return { ...result, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [] };
}

test('checker completes the read profile, follows tool and challenge pages, and prints a bounded report', async t => {
  const result = await run(t);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true); assert.equal(report.profile, 'linker-v1-read');
  assert.equal(report.challenges, 2); assert.equal(report.pages, 2);
  assert.ok(report.unchecked.includes('submission-behavior'));
  assert.ok(report.unchecked.includes('details'));
  assert.ok(result.calls.some(c => c.method === 'notifications/initialized'));
  assert.equal(result.calls.filter(c => c.method === 'tools/list').length, 2);
  assert.ok(!result.calls.some(c => ['submit_flag', 'get_submission', 'get_challenge'].includes(c.name)));
  assert.doesNotMatch(result.stdout + result.stderr, /secret |fixture\.bin/);
});

for (const mode of ['structured', 'unicode', 'split-utf8', 'empty', 'no-optionals', 'read-only', 'attachment', 'stuck']) test(`checker accepts ${mode} with explicit coverage limits`, async t => {
  const result = await run(t, mode, ['--details']);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  if (['empty', 'no-optionals'].includes(mode)) assert.ok(report.unchecked.includes('details'));
  else assert.ok(report.checks.includes('first-challenge-detail'));
  assert.ok(!result.calls.some(c => ['submit_flag', 'get_submission'].includes(c.name)));
});

for (const [mode, stage] of [
  ['wrong-version', 'initialize'], ['missing-tool', 'submit_flag'], ['wrong-schema', 'flag'], ['required-extra', 'required'],
  ['required-null', 'required'], ['required-false', 'required'],
  ['tool-pages-loop', 'cursor'], ['duplicate-tools', 'duplicate'], ['not-configured', 'configured'], ['wrong-contract', 'linkerContract'],
  ['bad-capability', 'paginatedChallenges'], ['duplicate-id', 'duplicate'], ['duplicate-platform-id', 'duplicate'], ['bad-platform-id', 'platformId'],
  ['instance-array', 'instance'], ['ping-flood', 'output buffer'],
  ['too-many-challenges', '10000'], ['empty-successor', 'count'],
  ['page-loop', 'cursor'], ['page-duplicate', 'identity'], ['bad-total', 'total'], ['page-missing', 'count'], ['page-oversize', 'limit'],
  ['identity-drift', 'identity'], ['detail-mismatch', 'identity'], ['detail-error', 'attachmentErrors'],
  ['attachment-missing', 'attachment'], ['attachment-directory', 'attachment'], ['tool-error', 'get_capabilities'], ['rpc-error', 'RPC'],
  ['malformed', 'frame'], ['large', 'frame'], ['exit', 'exited'], ['silent', 'timed out'], ['structured-mismatch', 'structuredContent'],
  ['trailing-garbage', 'frame'], ['truncated-frame', 'frame'], ['exit-nonzero', 'exited'],
]) test(`checker rejects ${mode} without exposing server diagnostics`, async t => {
  const result = await run(t, mode, ['--details']);
  assert.equal(result.code, 1, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false); assert.match(report.error, new RegExp(stage, 'i'));
  assert.doesNotMatch(result.stdout + result.stderr, /secret /);
  assert.ok(!result.calls.some(c => ['submit_flag', 'get_submission'].includes(c.name)));
});

test('CLI rejects usage errors and handles an executable that cannot start', async () => {
  const invoke = args => new Promise(resolve => execFile(process.execPath, [checker, ...args], { windowsHide: true, timeout: 5000 },
    (error, stdout, stderr) => resolve({ code: error?.code || 0, stdout, stderr })));
  for (const args of [[], ['--details'], ['--unknown', '--', 'node'], ['--timeout-ms', '0', '--', 'node']]) {
    const result = await invoke(args); assert.equal(result.code, 2); assert.match(result.stderr, /Usage:/);
  }
  const missing = await invoke(['--', path.join(os.tmpdir(), 'ctf-linker-nonexistent-executable')]);
  assert.equal(missing.code, 1); assert.match(JSON.parse(missing.stdout).error, /start MCP server process/);
});

test('versioned examples validate all submission shapes but reject ambiguous values', () => {
  const { validateSubmission } = require('../linkers/contract-v1.cjs');
  const fixture = require('../linkers/fixtures/v1.json');
  for (const result of fixture.submissions) assert.doesNotThrow(() => validateSubmission(result, true));
  for (const result of [{ status: 'accepted' }, { status: 'pending' }, { status: 'correct', cached: 'true' },
    { status: 'rate_limited', retryAfter: -1 }, { status: 'unknown', submissionId: '' }, { status: 'error', message: {} }]) {
    assert.throws(() => validateSubmission(result, true));
  }
  assert.doesNotThrow(() => validateSubmission({ status: 'pending' }, false));
});
