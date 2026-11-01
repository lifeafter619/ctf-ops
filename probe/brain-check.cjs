'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.join(__dirname, '..');

test('flag extraction cannot announce an unverified candidate as solved', () => {
  const command = (...args) => spawnSync('python', [path.join(root, 'brain/tools/flag_extract.py'), ...args], {
    input: 'result{fixture_value}\n', encoding: 'utf8', windowsHide: true,
  });
  const ordinary = command('--first');
  assert.equal(ordinary.status, 0); assert.equal(ordinary.stdout.trim(), 'result{fixture_value}');
  const unverified = command('--flag-line');
  assert.notEqual(unverified.status, 0); assert.equal(unverified.stdout.includes('FLAG:'), false);
  const verified = command('--flag-line', '--verified');
  assert.equal(verified.status, 0); assert.equal(verified.stdout.trim(), 'FLAG: result{fixture_value}');
});

test('native Windows environment check is read-only and returns structured output', () => {
  const script = path.join(root, 'brain/tools/env-check.ps1');
  assert.ok(fs.existsSync(script));
  const result = spawnSync('powershell', ['-NoProfile', '-File', script, '-Json'], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.platform, 'Windows');
  assert.ok(report.commands.some(tool => tool.name === 'node' && tool.available));
  assert.ok(report.commands.some(tool => tool.name === 'python' && tool.available));
  assert.ok(Array.isArray(report.pythonPackages));
});

test('brain routing references resolve inside the project', () => {
  const files = [path.join(root, 'AGENTS.md')];
  for (const directory of ['root', 'categories']) {
    const folder = path.join(root, 'brain/prompt-modules', directory);
    files.push(...fs.readdirSync(folder).filter(file => file.endsWith('.md')).map(file => path.join(folder, file)));
  }
  let checked = 0;
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/brain\/(?:prompt-modules|tools)\/[A-Za-z0-9_./-]+\.(?:md|py|ps1|sh)/g)) {
      assert.ok(fs.existsSync(path.join(root, match[0])), `${path.relative(root, file)} references missing ${match[0]}`);
      checked++;
    }
  }
  assert.ok(checked >= 30);
  const post = fs.readFileSync(path.join(root, 'brain/prompt-modules/root/04-flag-postprocess.md'), 'utf8');
  assert.ok(post.includes('CANDIDATE:'));
  assert.equal(post.includes('未达 `Verified` 的候选照常输出 `FLAG:'), false);
});
