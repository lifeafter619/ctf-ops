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
//     engine:claude(默认) | codex | both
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
if (!exId) { console.error('用法: node probe/remote-cli-probe.cjs <executorId> [claude|codex|both]'); process.exit(2); }

const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'config.json'), 'utf8'));
const ex = (cfg.executors || []).find(e => e.id === exId);
if (!ex) { console.error(`执行器 ${exId} 不在 data/config.json executors 里`); process.exit(2); }

const ssh = (cmd, input) => new Promise((resolve, reject) => {
  const p = spawn('ssh', ['-i', ex.keyPath, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
    '-o', 'StrictHostKeyChecking=accept-new', `${ex.user}@${ex.host}`, cmd],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = '', err = '';
  p.stdout.setEncoding('utf8'); p.stdout.on('data', d => { out += d; });
  p.stderr.setEncoding('utf8'); p.stderr.on('data', d => { err += d; });
  p.on('error', e => reject(new Error('ssh 启动失败: ' + e.message)));
  p.on('close', code => code === 0 ? resolve(out) : reject(new Error(`ssh 退出码 ${code}: ${err.trim().slice(-400)}`)));
  if (input != null) p.stdin.end(input); else try { p.stdin.end(); } catch {}
});

const summarize = (lines, label) => {
  const shapes = new Map();
  for (const line of lines) {
    let j; try { j = JSON.parse(line); } catch { shapes.set('(非JSON)', (shapes.get('(非JSON)') || 0) + 1); continue; }
    const key = j.type + (j.subtype ? '/' + j.subtype : '') + (j.item?.type ? '/item:' + j.item.type : '');
    if (!shapes.has(key)) shapes.set(key, { count: 0, sample: line.slice(0, 300) });
    shapes.get(key).count++;
  }
  console.log(`\n=== ${label}: ${lines.length} 行 ===`);
  for (const [shape, info] of shapes) console.log(`  ${shape} × ${info.count}\n    样本: ${info.sample}`);
  const sid = lines.map(l => { try { return JSON.parse(l); } catch { return null; } })
    .map(j => j && (j.session_id || j.sessionId)).find(Boolean);
  return sid || null;
};

(async () => {
  console.log(`[1] 探活 ${ex.user}@${ex.host} …`);
  await ssh('true');
  console.log('    OK');
  for (const eng of ex.engines) {
    try { console.log(`    ${eng}: ${(await ssh(`${eng} --version`)).trim()}`); }
    catch (e) { console.log(`    ${eng}: 版本检查失败 —— ${e.message}`); }
  }

  const engines = engineArg === 'both' ? ex.engines : [engineArg];
  for (const engine of engines) {
    console.log(`\n[2] ${engine} 最小回合(工作目录 ${ex.remoteRoot}/probe-${Date.now().toString(36)})`);
    await ssh(`mkdir -p '${ex.remoteRoot}/probe'`);
    const argv = engine === 'claude'
      ? `cd '${ex.remoteRoot}/probe' && claude --print - --output-format stream-json --verbose --permission-mode bypassPermissions`
      : `cd '${ex.remoteRoot}/probe' && codex exec --json -`;
    const out = await ssh(argv, '只回复两个字:就绪');
    const sid = summarize(out.split('\n').filter(l => l.trim()), `${engine} 首回合`);

    if (sid) {
      console.log(`\n[3] ${engine} resume 续一轮(session ${sid})`);
      const argv2 = engine === 'claude'
        ? `cd '${ex.remoteRoot}/probe' && claude --print - --output-format stream-json --verbose --permission-mode bypassPermissions --resume '${sid}'`
        : `cd '${ex.remoteRoot}/probe' && codex exec resume '${sid}' --json -`;
      try {
        const out2 = await ssh(argv2, '只回复:续喂成功');
        summarize(out2.split('\n').filter(l => l.trim()), `${engine} resume 回合`);
      } catch (e) { console.log(`    resume 失败: ${e.message}\n    → 若 ${engine} 不支持该 resume 形态,需调整 feedRemote`); }
    } else console.log(`\n[3] 未捕获到 session_id,resume 形态待确认`);
    console.log(`\n对照 console.js parseCliStreamLine(${engine} 分支)检查上述形状是否覆盖。`);
  }
})().catch(e => { console.error('[probe] 失败:', e.message); process.exit(1); });
