// 以桌面端同款方式(--surface desktop)恢复会话 —— 路径必须走文件,内联转义会吃反斜杠
const { spawn } = require('child_process');
const sid = process.argv[2] || 'sess_299b3f1c-45aa-4bf4-a6fe-786a317ed18b';
const WS = require('node:path').join(__dirname, '..');
const p = spawn('node', [(process.env.CTF_OPS_ZCODE_CLI || require('../data/config.json').zcodeCli), 'app-server', '--surface', 'desktop'], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const send = o => p.stdin.write(JSON.stringify(o) + '\n');
p.stdout.on('data', d => {
  buf += d; const lines = buf.split('\n'); buf = lines.pop();
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      const j = JSON.parse(l);
      if (j.id !== undefined && j.method) { send({ id: j.id, result: { nativeSearchEnhancementsEnabled: false } }); continue; }
      if (j.id === 1 && !j.method) {
        console.log(`RESUME --surface desktop (${sid.slice(0, 14)}):`, j.error ? 'ERR ' + (j.error.message || '').slice(0, 150) : 'OK ✓ 可接手');
        setTimeout(() => { p.kill(); process.exit(0); }, 1500);
      }
    } catch {}
  }
});
send({ id: 1, method: 'session/resume', params: { sessionId: sid, workspace: { workspacePath: WS, workspaceKey: WS } } });
setTimeout(() => { p.kill(); process.exit(0); }, 30000);
