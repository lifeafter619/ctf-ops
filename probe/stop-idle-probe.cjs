// 探针:session/stop 对无回合的空闲会话返回什么(决定 stopChallenge 是否需要容错)
// 用法: node probe/stop-idle-probe.cjs  (独立 app-server 进程,与控制台无关)
'use strict';
const { spawn } = require('child_process');
const CLI = (process.env.CTF_OPS_ZCODE_CLI || require('../data/config.json').zcodeCli);
const ROOT = require('path').resolve(__dirname, '..');
const proc = spawn(process.execPath, [CLI, 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: ROOT });
let buf = '', nextId = 1;
const pending = new Map();
const timer = setTimeout(() => { console.log('TIMEOUT'); proc.kill(); process.exit(1); }, 30000);
proc.stdout.setEncoding('utf8');
proc.stdout.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (j.id !== undefined && !j.method && pending.has(j.id)) { pending.get(j.id)(j); pending.delete(j.id); }
    else if (j.id !== undefined && j.method) { try { proc.stdin.write(JSON.stringify({ id: j.id, result: { nativeSearchEnhancementsEnabled: false } }) + '\n'); } catch {} }
  }
});
proc.stderr.on('data', () => {});
const req = (method, params, ms = 15000) => new Promise((resolve, reject) => {
  const id = nextId++;
  const t = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timeout')); }, ms);
  pending.set(id, r => { clearTimeout(t); resolve(r); });
  proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
});
(async () => {
  const WS = ROOT;
  const create = await req('session/create', { workspace: { workspacePath: WS, workspaceKey: WS } });
  const sid = create.result?.session?.sessionId;
  console.log('create:', sid ? 'ok ' + sid : JSON.stringify(create).slice(0, 200));
  const stop1 = await req('session/stop', { sessionId: sid }).catch(e => ({ error: String(e) }));
  console.log('stop idle session =>', JSON.stringify(stop1).slice(0, 300));
  if (sid) {
    const del = await req('session/delete', { sessionId: sid }).catch(() => null);
    console.log('delete:', del ? JSON.stringify(del).slice(0, 150) : '(不可用)');
  }
  clearTimeout(timer);
  proc.kill(); process.exit(0);
})().catch(e => { console.log('FATAL', e.message); clearTimeout(timer); proc.kill(); process.exit(1); });
