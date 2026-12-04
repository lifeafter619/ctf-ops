'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { discoverSshHosts, validateLinux, selectLinuxHosts, linuxPrompt, probeLinuxHost } = require('../linux-hosts.cjs');
const manual = { id: 'webbox', name: 'Web box', enabled: true, source: 'manual', host: '192.0.2.10', user: 'ctf', port: 2222, os: 'Ubuntu 24.04' };
const alias = { id: 'pwnbox', name: 'Pwn box', enabled: true, source: 'ssh', alias: 'lab-pwn', os: 'Kali Linux' };
const config = () => ({ hosts: [manual, alias], defaults: ['webbox'], byBoard: { pwn: ['pwnbox'] } });

test('imports explicit aliases, quoted names and Includes without reading keys or running Match exec', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-ssh-config-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ssh = path.join(home, '.ssh'); fs.mkdirSync(path.join(ssh, 'parts'), { recursive: true });
  fs.writeFileSync(path.join(ssh, 'config'), 'Host web "lab-pwn" *.invalid !excluded\n IdentityFile secret.key\nInclude parts/*.conf\nMatch exec "must-not-run"\n HostName private.invalid\nHost web\n');
  fs.writeFileSync(path.join(ssh, 'parts/a.conf'), 'Host extra\nInclude config\n');
  fs.writeFileSync(path.join(ssh, 'secret.key'), 'SECRET MUST NEVER LEAVE');
  const result = discoverSshHosts(home);
  assert.deepEqual(result.hosts.map(h => h.alias), ['web', 'lab-pwn', 'extra']);
  assert.ok(result.warnings.length);
  assert.ok(!JSON.stringify(result).includes('SECRET'));
  assert.deepEqual(discoverSshHosts(path.join(home, 'missing')).hosts, []);
});

test('validates trust boundaries, rejects unknown host assignments and retains health only for unchanged connections', () => {
  const previous = validateLinux(config());
  previous.hosts[0].health = { sshOk: true, checkedAt: 1, os: 'Ubuntu', systemOk: true };
  assert.equal(validateLinux(config(), previous).hosts[0].health.checkedAt, 1);
  assert.equal(validateLinux({ ...config(), hosts: [{ ...manual, host: '192.0.2.11' }, alias] }, previous).hosts[0]?.health, undefined);
  for (const bad of ['-oProxyCommand=x', 'host;whoami', 'host\ncommand', '$(id)']) {
    assert.throws(() => validateLinux({ hosts: [{ ...manual, host: bad }], defaults: [], byBoard: {} }));
  }
  assert.throws(() => validateLinux({ ...config(), defaults: ['missing'] }));
  assert.throws(() => validateLinux({ ...config(), hosts: [manual, manual] }));
  assert.throws(() => validateLinux({ hosts: [{ ...manual, port: 0 }] }));
  const forged = validateLinux({ hosts: [{ ...manual, health: { sshOk: true } }], defaults: [] });
  assert.equal(forged.hosts[0].health, undefined);
});

test('challenge, board and global assignments distinguish inheritance from explicit empty lists', () => {
  const cfg = validateLinux(config());
  assert.deepEqual(selectLinuxHosts(cfg, { boardId: 'web' }).map(h => h.id), ['webbox']);
  assert.deepEqual(selectLinuxHosts(cfg, { boardId: 'pwn', linuxHostIds: null }).map(h => h.id), ['pwnbox']);
  assert.deepEqual(selectLinuxHosts(cfg, { boardId: 'pwn', linuxHostIds: [] }), []);
  assert.deepEqual(selectLinuxHosts(cfg, { boardId: 'pwn', linuxHostIds: ['webbox', 'pwnbox'] }).map(h => h.id), ['webbox', 'pwnbox']);
  assert.throws(() => selectLinuxHosts(cfg, { linuxHostIds: ['deleted'] }));
  cfg.hosts[0].enabled = false;
  assert.deepEqual(selectLinuxHosts(cfg, { boardId: 'web' }), []);
});

test('prompt includes all assigned hosts, safe commands, provenance and isolated remote work directory', () => {
  const text = linuxPrompt(validateLinux(config()), { id: 'c_abc123', boardId: 'pwn', linuxHostIds: ['webbox', 'pwnbox'] });
  assert.match(text, /ssh -p 2222 -l ctf -- 192\.0\.2\.10/);
  assert.match(text, /ssh -- lab-pwn/);
  assert.match(text, /不同于运行会话的 zcode 原生远程项目/);
  assert.match(text, /临时文件、缓存和虚拟环境/);
  assert.match(text, /不提供操作系统级强制隔离/);
  assert.match(text, /Ubuntu 24\.04/);
  assert.match(text, /Kali Linux/);
  assert.match(text, /c_abc123/);
  assert.match(text, /未.*验证|未.*检测/);
  assert.equal(linuxPrompt(validateLinux(config()), { linuxHostIds: [] }), '');
});

test('probe uses batch SSH without a shell, parses OS text without sourcing it and bounds failures', async () => {
  let invocation;
  const spawn = (file, args, options) => {
    invocation = { file, args, options };
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    process.nextTick(() => { child.stdout.end('CTF_OS_BEGIN\nLinux\nx86_64\n6.8.0\nPRETTY_NAME="Ubuntu 24.04 LTS"\nCTF_OS_END\n'); child.emit('close', 0); });
    return child;
  };
  const result = await probeLinuxHost(manual, { spawn });
  assert.equal(result.sshOk, true); assert.equal(result.systemOk, true); assert.equal(result.os, 'Ubuntu 24.04 LTS');
  assert.equal(result.arch, 'x86_64'); assert.ok(result.checkedAt);
  assert.equal(invocation.options.shell, false);
  assert.ok(invocation.args.includes('BatchMode=yes'));
  assert.ok(invocation.args.includes('StrictHostKeyChecking=yes'));
  assert.ok(!invocation.args.at(-1).includes('. /etc/os-release'));
  const failed = await probeLinuxHost(alias, { spawn: () => { throw new Error('ssh not found'); } });
  assert.equal(failed.sshOk, false); assert.match(failed.error, /ssh not found/);
});

test('probe stops hung or noisy SSH processes and distinguishes login from Linux detection', async () => {
  for (const stream of [null, 'stdout', 'stderr']) {
    let killed = false;
    const spawn = () => {
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => { killed = true; child.emit('close', null); };
      if (stream) process.nextTick(() => child[stream].write('x'.repeat(32769)));
      return child;
    };
    const result = await probeLinuxHost(alias, { spawn, timeout: 20 });
    assert.equal(result.sshOk, false); assert.equal(result.systemOk, false); assert.ok(killed);
    assert.match(result.error, stream ? /输出过大/ : /超时/);
  }
  const result = await probeLinuxHost(alias, { spawn: () => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    process.nextTick(() => { child.stdout.end('restricted shell\n'); child.emit('close', 0); });
    return child;
  } });
  assert.equal(result.sshOk, true); assert.equal(result.systemOk, false);
  assert.match(result.error, /未识别/);
});
