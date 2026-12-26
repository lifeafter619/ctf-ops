'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('a clean source copy starts with a new Windows profile and serves config, UI and prompts', { timeout: 20000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-fresh-install-'));
  const root = path.join(directory, '新电脑 with spaces'), home = path.join(directory, 'new-user');
  fs.mkdirSync(root); fs.mkdirSync(home);
  const source = path.join(__dirname, '..');
  for (const name of fs.readdirSync(source)) {
    if (fs.statSync(path.join(source, name)).isFile() && /\.(?:cjs|js|html|md|ps1|cmd)$/.test(name)) fs.copyFileSync(path.join(source, name), path.join(root, name));
  }
  for (const name of ['server', 'web', 'remote']) fs.cpSync(path.join(source, name), path.join(root, name), { recursive: true, filter: name => !name.includes('__pycache__') });
  // Keep the real startup code but prevent any connection to the operator's desktop.
  const preload = path.join(directory, 'offline.cjs');
  fs.writeFileSync(preload, "const Module = require('module'); const original = Module._load; Module._load = function(name, ...args) { if (/(?:desktop|antigravity|codex)-client\\.cjs$/.test(name)) return { DesktopClient: class { async connect() { throw new Error('fixture offline desktop'); } close() {} } }; return original.call(this, name, ...args); };\n");
  const reservation = net.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'data/config.json'), JSON.stringify({ port }));
  const cli = path.join(directory, 'custom app/resources/glm/zcode.cjs');
  fs.mkdirSync(path.dirname(cli), { recursive: true }); fs.writeFileSync(cli, '');
  const child = spawn(process.execPath, ['--require', preload, path.join(root, 'console.js')], { cwd: root, windowsHide: true,
    env: { ...process.env, USERPROFILE: home, HOME: home, ZCODE_DATA_BASE_DIR: home, CTF_OPS_ZCODE_CLI: cli } });
  let output = ''; child.stdout.on('data', data => output += data); child.stderr.on('data', data => output += data);
  const closed = new Promise(resolve => child.on('close', resolve));
  t.after(async () => { child.kill(); await closed; assert.equal(path.dirname(directory), os.tmpdir()); fs.rmSync(directory, { recursive: true, force: true }); });
  let token;
  for (let tries = 0; tries < 150; tries++) {
    token = /\?token=([\w-]+)/.exec(output)?.[1];
    if (token) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(token, 'clean server must start: ' + output);
  const api = async (url, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    assert.equal(response.status, 200); return response.json();
  };
  const config = await api('/api/config');
  assert.equal(config.workspace, root); assert.equal(config.zcodeCli, cli);
  assert.deepEqual(config.linux, { hosts: [], defaults: [], byBoard: {} });
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'data/config.json'), 'utf8')).zcodeCli, cli);
  const page = await fetch(`http://127.0.0.1:${port}/`).then(response => response.text());
  assert.ok(page.includes('renderLinuxSettings')); assert.ok(!page.includes('src="web/'));
  const { challenge } = await api('/api/challenges', 'POST', { boardId: 'web', title: 'fresh fixture' });
  const prompt = await api(`/api/challenges/${challenge.id}/prompt`);
  assert.ok(JSON.stringify(prompt).includes('fresh fixture'));
  assert.ok(fs.existsSync(path.join(root, 'tasks', challenge.dir)));
});
