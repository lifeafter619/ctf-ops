'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

test('fresh Windows launcher discovers a custom desktop and checks requirements without launching', { skip: process.platform !== 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-fresh-launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installation = path.join(root, '应用 with spaces');
  fs.mkdirSync(path.join(installation, 'resources/glm'), { recursive: true });
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32/where.exe'), path.join(installation, 'ZCode.exe'));
  fs.writeFileSync(path.join(installation, 'resources/glm/zcode.cjs'), '');
  fs.copyFileSync(path.join(__dirname, '../start-console.ps1'), path.join(root, 'start-console.ps1'));
  fs.writeFileSync(path.join(root, 'console.js'), "require('fs').writeFileSync(require('path').join(__dirname, 'unexpected-start'), 'bad');");
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'start-console.ps1'), '-ZcodePath', path.join(installation, 'ZCode.exe'), '-CheckOnly'];
  // Hosted Windows runners may spend over ten seconds on the first PowerShell launch.
  const result = spawnSync('powershell.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(result.status, 0, String(result.error || '') + result.stdout + result.stderr);
  assert.ok(result.stdout.includes('Node.js: ' + process.versions.node));
  const reported = /^zcode: (.+)$/m.exec(result.stdout)?.[1].trim();
  assert.ok(reported, result.stdout);
  assert.equal(fs.realpathSync.native(reported), fs.realpathSync.native(path.join(installation, 'ZCode.exe')));
  assert.ok(!fs.existsSync(path.join(root, 'unexpected-start')));
  assert.ok(!fs.existsSync(path.join(root, 'data/config.json')), 'check mode must not write user config');
  const run = spawnSync('powershell.exe', args.slice(0, -1), { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(run.status, 0, String(run.error || '') + run.stdout + run.stderr);
  assert.ok(fs.existsSync(path.join(root, 'unexpected-start')));
});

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

test('PowerShell launcher restarts the console after a crash, not after a startup failure', { skip: process.platform !== 'win32' }, async t => {
  const make = (name, body) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-launcher-' + name + '-'));
    t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
    fs.copyFileSync(path.join(__dirname, '../start-console.ps1'), path.join(root, 'start-console.ps1'));
    // Stand-in desktop: a small program that exits by itself when started with the debugging arguments.
    const desktop = path.join(root, 'app');
    fs.mkdirSync(path.join(desktop, 'resources', 'glm'), { recursive: true });
    fs.writeFileSync(path.join(desktop, 'resources/glm/zcode.cjs'), '');
    fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'where.exe'), path.join(desktop, 'ZCode.exe'));
    fs.mkdirSync(path.join(root, 'data'));
    fs.writeFileSync(path.join(root, 'data/config.json'), JSON.stringify({ zcodeCli: path.join(desktop, 'resources/glm/zcode.cjs') }));
    // Stand-in console: counts its own runs, then behaves as the case requires.
    fs.writeFileSync(path.join(root, 'console.js'), "const fs = require('fs'), file = require('path').join(__dirname, 'runs.txt');\n"
      + "fs.appendFileSync(file, 'x'); const runs = fs.readFileSync(file, 'utf8').length;\n" + body);
    return root;
  };
  const launch = root => new Promise(resolve => {
    const child = spawn('powershell.exe', ['-NoProfile', '-File', path.join(root, 'start-console.ps1')], { windowsHide: true });
    let output = '';
    child.stdout.on('data', data => output += data); child.stderr.on('data', data => output += data);
    const timer = setTimeout(() => child.kill(), 45000);
    child.on('close', code => { clearTimeout(timer); resolve({ code, output, runs: fs.readFileSync(path.join(root, 'runs.txt'), 'utf8').length }); });
  });
  // The first run dies after the startup window; the second exits cleanly, as an operator's Ctrl+C would.
  const crashed = make('crash', 'if (runs === 1) setTimeout(() => process.exit(1), 6000); else process.exit(0);');
  const broken = make('broken', 'process.exit(1);');
  // Ctrl+C on Windows reports 0xC000013A: an intentional stop, so the launcher must not restart it.
  const interrupted = make('interrupt', 'if (runs === 1) setTimeout(() => process.exit(0xC000013A), 6000); else process.exit(0);');
  const [restart, startup, interrupt] = await Promise.all([launch(crashed), launch(broken), launch(interrupted)]);
  assert.deepEqual([restart.runs, restart.code], [2, 0], restart.output);
  assert.match(restart.output, /自动重启/);
  assert.deepEqual([startup.runs, startup.code], [1, 1], 'a failure during startup is reported once, not retried: ' + startup.output);
  assert.deepEqual([interrupt.runs], [1], 'an operator interrupt must not be retried: ' + interrupt.output);
  assert.ok([3221225786, -1073741510].includes(interrupt.code), 'interrupt exit code was ' + interrupt.code + ': ' + interrupt.output);
  assert.doesNotMatch(interrupt.output, /自动重启/);
});
