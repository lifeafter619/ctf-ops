#!/usr/bin/env node
// ---------------------------------------------------------------------------
// remote-cli-probe.cjs —— 远程执行器协议探针(需真实 SSH,不属于自动回归)
//
// 用途:在真实服务器上校准 claude(-p --output-format stream-json)与
//      codex(exec --json)的事件形状,验证 parseCliStreamLine 的解析假设。
//      类比 capture-sub2.cjs 之于 zcode app-server 的地位。
//
// 用法:
//   node probe/remote-cli-probe.cjs <executorId> [engine]
//     executorId:data/config.json executors[].id(密钥/host 从配置读,不进命令行历史)
//     engine:claude(默认) | codex | both | check(不调用模型)
//
// 检查项:
//   1. ssh 探活 + 引擎版本
//   2. 最小回合(echo 任务)捕获全部 stdout JSON 行 → 事件形状统计
//   3. claude: 捕获 session_id → --resume 续一轮;codex: exec resume
//   4. 输出形状摘要,与 console.js parseCliStreamLine 的分支对照
// ---------------------------------------------------------------------------
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const exId = args[0];
const engineArg = args[1] || 'claude';
if (!exId || !['claude', 'codex', 'both', 'check'].includes(engineArg)) { console.error('用法: node probe/remote-cli-probe.cjs <executorId> [claude|codex|both|check]'); process.exit(2); }

const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'config.json'), 'utf8'));
const ex = (cfg.executors || []).find(e => e.id === exId);
if (!ex) { console.error(`执行器 ${exId} 不在 data/config.json executors 里`); process.exit(2); }

const quote = value => "'" + String(value).replace(/'/g, "'\\''") + "'";
const remoteEnv = fs.readFileSync(path.join(ROOT, 'remote', 'env.sh'), 'utf8').replace(/\r/g, '');
const runner = fs.readFileSync(path.join(ROOT, 'remote', 'run.py'), 'utf8');
const ssh = (cmd, input) => new Promise((resolve, reject) => {
  const p = spawn('ssh', ['-T', '-p', String(ex.port ?? 22), ...(ex.keyPath ? ['-i', ex.keyPath] : []), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
    '-o', 'StrictHostKeyChecking=accept-new', `${ex.user}@${ex.host}`, remoteEnv + '\n' + cmd],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = '', err = '';
  const fail = error => { clearTimeout(timer); try { p.kill(); } catch {} reject(error); };
  const timer = setTimeout(() => fail(new Error('远端探针超时')), input == null ? 30000 : 120000);
  p.stdout.setEncoding('utf8'); p.stdout.on('data', d => { out = (out + d).slice(-1024 * 1024); });
  p.stderr.setEncoding('utf8'); p.stderr.on('data', d => { err = (err + d).slice(-4000); });
  for (const stream of [p.stdin, p.stdout, p.stderr]) stream.on('error', fail);
  p.on('error', e => fail(new Error('ssh 启动失败: ' + e.message)));
  p.on('close', code => { clearTimeout(timer); code === 0 ? resolve(out) : reject(new Error(`ssh 退出码 ${code}: ${err.trim().slice(-400)}`)); });
  if (input != null) p.stdin.write(JSON.stringify(input) + '\n'); else p.stdin.end();
});

const summarize = (lines, label) => {
  const shapes = new Map();
  for (const line of lines) {
    let j, key; try { j = JSON.parse(line); } catch { key = '(非JSON)'; }
    key ||= j && typeof j === 'object' && typeof j.type === 'string'
      ? j.type + (j.subtype ? '/' + j.subtype : '') + (j.item?.type ? '/item:' + j.item.type : '') : '(非事件JSON)';
    if (!shapes.has(key)) shapes.set(key, { count: 0, sample: line.slice(0, 300) });
    shapes.get(key).count++;
  }
  console.log(`\n=== ${label}: ${lines.length} 行 ===`);
  for (const [shape, info] of shapes) console.log(`  ${shape} × ${info.count}\n    样本: ${info.sample}`);
  const sid = lines.map(l => { try { return JSON.parse(l); } catch { return null; } })
    .map(j => j && (j.thread_id || j.session_id || j.sessionId)).find(value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value));
  return sid || null;
};

(async () => {
  const engines = engineArg === 'check' ? ex.engines : engineArg === 'both'
    ? ex.engines.filter(engine => ['claude', 'codex'].includes(engine)) : [engineArg];
  if (!engines.length || engines.some(engine => !['claude', 'codex', ...(engineArg === 'check' ? ['zcode'] : [])].includes(engine)))
    throw new Error('no supported engines selected');
  console.log(`[1] 检查 ${exId} …`);
  const health = JSON.parse((await ssh('python3 -c ' + quote(fs.readFileSync(path.join(ROOT, 'remote', 'health.py'), 'utf8'))
    + ' ' + engines.map(quote).join(' '))).trim().split(/\r?\n/).at(-1));
  console.log('    SSH OK; 认证配置: ' + JSON.stringify(health));
  console.log('    此检查不验证 API 凭据有效性。');
  if (engineArg === 'check') return;
  for (const eng of engines) {
    try { console.log(`    ${eng}: ${(await ssh(`${eng} --version`)).trim()}`); }
    catch (e) { console.log(`    ${eng}: 版本检查失败 —— ${e.message}`); }
  }

  if (!/^~?[A-Za-z0-9._/-]{0,120}$/.test(ex.remoteRoot) || ex.remoteRoot.includes('..')) throw new Error('invalid remoteRoot');
  const dir = ex.remoteRoot.startsWith('~/') ? `"$HOME"/'${ex.remoteRoot.slice(2)}/probe'` : `'${ex.remoteRoot}/probe'`;
  for (const engine of engines) {
    if (health[engine] !== 'ready') throw new Error(`${engine} 认证配置未就绪，请在远端配置后重试`);
    console.log(`\n[2] ${engine} 最小回合(工作目录 ${ex.remoteRoot}/probe)`);
    await ssh(`mkdir -p -- ${dir}`);
    const argv = engine === 'claude'
      ? `cd ${dir} && exec python3 -I -u -c ${quote(runner)} claude --print - --output-format stream-json --verbose --permission-mode bypassPermissions`
      : `cd ${dir} && exec python3 -I -u -c ${quote(runner)} codex exec --json --skip-git-repo-check --sandbox workspace-write -`;
    const out = await ssh(argv, '只回复两个字:就绪');
    const sid = summarize(out.split('\n').filter(l => l.trim()), `${engine} 首回合`);

    if (sid) {
      console.log(`\n[3] ${engine} resume 续一轮(session ${sid})`);
      const argv2 = engine === 'claude'
        ? `cd ${dir} && exec python3 -I -u -c ${quote(runner)} claude --print - --output-format stream-json --verbose --permission-mode bypassPermissions --resume ${quote(sid)}`
        : `cd ${dir} && exec python3 -I -u -c ${quote(runner)} codex exec --json --skip-git-repo-check --sandbox workspace-write resume ${quote(sid)} -`;
      const out2 = await ssh(argv2, '只回复:续喂成功');
      summarize(out2.split('\n').filter(l => l.trim()), `${engine} resume 回合`);
    } else throw new Error('未捕获到 session_id，无法验证 resume');
    console.log(`\n对照 console.js parseCliStreamLine(${engine} 分支)检查上述形状是否覆盖。`);
  }
})().catch(e => { console.error('[probe] 失败:', e.message); process.exit(1); });
