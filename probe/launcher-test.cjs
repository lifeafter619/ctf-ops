'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

test('edition launchers run local main separately and retain the feature checkout and data', { skip: process.platform !== 'win32' }, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-editions-'));
  t.after(() => { assert.equal(path.dirname(temp), os.tmpdir()); fs.rmSync(temp, { recursive: true, force: true }); });
  const root = path.join(temp, 'console 中文 with spaces'); fs.mkdirSync(root);
  const git = (...args) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  git('init', '-b', 'main'); git('config', 'user.name', 'Launcher Test'); git('config', 'user.email', 'launcher@example.invalid');
  fs.writeFileSync(path.join(root, '.gitignore'), '.launch/\ndata/\n');
  const mainScript = "param([string]$ZcodePath,[switch]$CheckOnly,[switch]$NoPrompt)\nWrite-Output ('MAIN_ONLY|' + $PSScriptRoot + '|' + $CheckOnly + '|' + $NoPrompt + '|' + $ZcodePath)\n"
    + "$hold = Join-Path $PSScriptRoot 'data/hold-launch'\nif (Test-Path -LiteralPath $hold) { Write-Output 'LOCK_HELD'; while (Test-Path -LiteralPath $hold) { Start-Sleep -Milliseconds 50 } }\nexit 0\n";
  fs.writeFileSync(path.join(root, 'start-console.ps1'), mainScript);
  git('add', '.'); git('commit', '-qm', 'base launcher'); const mainHead = git('rev-parse', 'HEAD');
  git('switch', '-c', 'feat/agent-plugins-and-ctf-linkers');
  fs.copyFileSync(path.join(__dirname, '../start-console.ps1'), path.join(root, 'start-console.ps1'));
  fs.copyFileSync(path.join(__dirname, '../启动控制台.cmd'), path.join(root, 'base.cmd'));
  assert.ok(fs.existsSync(path.join(__dirname, '../启动测试版.cmd')), 'a separate double-click test launcher exists');
  fs.copyFileSync(path.join(__dirname, '../启动测试版.cmd'), path.join(root, 'test.cmd'));
  fs.writeFileSync(path.join(root, 'console.js'), "console.log('FEATURE_ONLY|' + __dirname);");
  git('add', '.'); git('commit', '-qm', 'feature launcher');
  const installation = path.join(temp, 'desktop app'); fs.mkdirSync(path.join(installation, 'resources/glm'), { recursive: true });
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32/where.exe'), path.join(installation, 'ZCode.exe'));
  fs.writeFileSync(path.join(installation, 'resources/glm/zcode.cjs'), '');
  fs.mkdirSync(path.join(root, 'data'));
  const config = JSON.stringify({ zcodeCli: path.join(installation, 'resources/glm/zcode.cjs') });
  fs.writeFileSync(path.join(root, 'data/config.json'), config);
  const run = file => spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', '.\\' + file],
    { cwd: root, input: '\r\n', encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const base = run('base.cmd'); assert.equal(base.status, 0, base.stdout + base.stderr);
  const mainRoot = path.join(root, '.launch/main');
  assert.ok(base.stdout.includes('MAIN_ONLY|' + mainRoot)); assert.ok(!base.stdout.includes('FEATURE_ONLY'));
  assert.equal(git('-C', mainRoot, 'rev-parse', 'HEAD'), mainHead);
  assert.equal(git('branch', '--show-current'), 'feat/agent-plugins-and-ctf-linkers');
  assert.ok(!fs.existsSync(path.join(mainRoot, 'data/config.json')), 'base does not copy feature settings or sessions');
  const feature = run('test.cmd'); assert.equal(feature.status, 0, feature.stdout + feature.stderr);
  assert.ok(feature.stdout.includes('FEATURE_ONLY|' + root)); assert.ok(!feature.stdout.includes('MAIN_ONLY'));
  assert.equal(fs.readFileSync(path.join(root, 'data/config.json'), 'utf8'), config);
  const checked = spawnSync('powershell.exe', ['-NoProfile', '-File', path.join(root, 'start-console.ps1'), '-Edition', 'Main', '-CheckOnly', '-NoPrompt', '-ZcodePath', path.join(installation, 'ZCode.exe')],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(checked.status, 0, checked.stdout + checked.stderr); assert.match(checked.stdout, /\|True\|True\|/);
  fs.mkdirSync(path.join(mainRoot, 'data')); fs.writeFileSync(path.join(mainRoot, 'data/keep.txt'), 'keep');
  const hold = path.join(mainRoot, 'data/hold-launch'); fs.writeFileSync(hold, '');
  const running = spawn('powershell.exe', ['-NoProfile', '-File', path.join(root, 'start-console.ps1'), '-Edition', 'Main'], { windowsHide: true });
  let output = ''; const closed = new Promise(resolve => running.on('close', resolve));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('launcher did not acquire its lock: ' + output)), 15000);
      running.stdout.on('data', data => { output += data; if (output.includes('LOCK_HELD')) { clearTimeout(timer); resolve(); } });
      running.stderr.on('data', data => { output += data; });
      running.on('error', error => { clearTimeout(timer); reject(error); });
      running.on('close', code => { clearTimeout(timer); reject(new Error('launcher exited before lock check: ' + code + output)); });
    });
    const blocked = run('test.cmd'); assert.notEqual(blocked.status, 0); assert.ok(!blocked.stdout.includes('FEATURE_ONLY'));
  } finally { fs.unlinkSync(hold); await closed; }
  fs.writeFileSync(path.join(mainRoot, 'start-console.ps1'), mainScript.replace('MAIN_ONLY', 'MAIN_UPDATED'));
  git('-C', mainRoot, 'add', 'start-console.ps1'); git('-C', mainRoot, 'commit', '-qm', 'base update');
  git('update-ref', 'refs/heads/main', git('-C', mainRoot, 'rev-parse', 'HEAD'));
  git('-C', mainRoot, 'checkout', '--detach', mainHead);
  const refreshed = run('base.cmd'); assert.equal(refreshed.status, 0, refreshed.stdout + refreshed.stderr); assert.match(refreshed.stdout, /MAIN_UPDATED/);
  assert.equal(fs.readFileSync(path.join(mainRoot, 'data/keep.txt'), 'utf8'), 'keep');
  fs.appendFileSync(path.join(mainRoot, 'start-console.ps1'), '# local edit\n');
  const dirty = run('base.cmd'); assert.notEqual(dirty.status, 0); assert.ok(!dirty.stdout.includes('MAIN_UPDATED'));
  assert.ok(fs.readFileSync(path.join(mainRoot, 'start-console.ps1'), 'utf8').includes('# local edit'));
  git('switch', '--detach'); const wrong = run('test.cmd'); assert.notEqual(wrong.status, 0); assert.ok(!wrong.stdout.includes('FEATURE_ONLY'));
  for (const file of ['base.cmd', 'test.cmd']) assert.ok(!/(?<!\r)\n/.test(fs.readFileSync(path.join(root, file), 'utf8')));
});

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
