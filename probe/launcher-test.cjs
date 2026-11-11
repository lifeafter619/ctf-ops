'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

test('double-click launcher handles spaces and Chinese paths without command parsing noise', { skip: process.platform !== 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-launcher-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  const folder = path.join(root, 'console 中文 with spaces'); fs.mkdirSync(folder);
  const file = path.join(folder, 'launch.cmd');
  fs.copyFileSync(path.join(__dirname, '../启动控制台.cmd'), file);
  fs.writeFileSync(path.join(folder, 'start-console.ps1'), "Write-Output 'LAUNCH_OK'\r\nexit 0\r\n");
  // An explicit ".\" keeps the lookup working where NoDefaultCurrentDirectoryInExePath stops cmd from searching its own folder.
  const run = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', '.\\launch.cmd'], { cwd: folder, input: '\r\n', encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(run.stderr, '', 'cmd must not interpret fragments of lines as commands');
  assert.match(run.stdout, /LAUNCH_OK/);
  assert.ok(!/(?<!\r)\n/.test(fs.readFileSync(file, 'utf8')), 'Windows batch files must retain CRLF');
  fs.writeFileSync(path.join(folder, 'start-console.ps1'), 'exit 7\r\n');
  const failed = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', '.\\launch.cmd'], { cwd: folder, input: '\r\n', encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(failed.status, 7, 'pausing on an error must preserve its exit code');
});

test('PowerShell launcher reports a missing desktop concisely and retains the diagnostic', { skip: process.platform !== 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-launcher-error-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  fs.copyFileSync(path.join(__dirname, '../start-console.ps1'), path.join(root, 'start-console.ps1'));
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'data/config.json'), JSON.stringify({ zcodeCli: path.join(root, 'missing/resources/glm/zcode.cjs') }));
  const run = spawnSync('powershell.exe', ['-NoProfile', '-File', path.join(root, 'start-console.ps1')], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /启动失败/); assert.match(run.stdout, /zcode/);
  assert.equal(run.stderr, '', 'handled startup failures must not dump a PowerShell exception');
  assert.ok(fs.readFileSync(path.join(root, 'data/console-errors.log'), 'utf8').includes('ZCode.exe'));
});
