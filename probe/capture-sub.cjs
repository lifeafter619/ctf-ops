// 探测 session/subscribe 与 session/messages 的形状:文本到底从哪来
const { spawn } = require('child_process');
const fs = require('fs');

const WS = 'C:\\Users\\lenovo\\Desktop\\ctf-web-zcode';
const OUT = 'C:\\Users\\lenovo\\Desktop\\ctf-web-zcode\\probe\\capture-sub.jsonl';
fs.writeFileSync(OUT, '');
const dump = o => fs.appendFileSync(OUT, JSON.stringify(o) + '\n');

const p = spawn('node', ['D:/Zcode/resources/glm/zcode.cjs', 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '', sid = null, t0 = Date.now(), phase = 'create';
const ts = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5);
const send = o => { dump({ dir: '>>>', at: ts(), ...o }); p.stdin.write(JSON.stringify(o) + '\n'); };

p.stdout.on('data', d => {
  buf += d; const lines = buf.split('\n'); buf = lines.pop();
  for (const l of lines) {
    if (!l.trim()) continue;
    let j; try { j = JSON.parse(l); } catch { continue; }
    const s = JSON.stringify(j);
    dump({ dir: '<<<', at: ts(), msg: j });
    if (j.id !== undefined && j.method) {
      const r = j.method === 'session/requestRuntimePreferences' ? { nativeSearchEnhancementsEnabled: false } : {};
      send({ id: j.id, result: r }); continue;
    }
    if (j.id === 1 && j.result?.session) {
      sid = j.result.session.sessionId;
      console.log('[' + ts() + '] 会话:', sid);
      send({ id: 2, method: 'session/setModel', params: { sessionId: sid, model: { providerId: 'zai-api', modelId: 'GLM-5.3', options: { reasoningLevel: 'low' } } } });
    } else if (j.id === 2 && !j.error) {
      send({ id: 5, method: 'session/subscribe', params: { sessionId: sid } });
    } else if (j.id === 5) {
      console.log('[' + ts() + '] subscribe 响应:', s.slice(0, 300));
      send({ id: 3, method: 'session/send', params: { sessionId: sid, content: '请单独输出一行:A。不要用工具。' } });
    } else if (j.id === 3 && !j.error) {
      phase = 'running';
    }
    // 记录所有非遥测事件
    if (j.method && j.method !== 'v4/telemetry/event' && j.method !== 'process/mcpTelemetry' && j.method !== 'startup/storageState') {
      console.log('[' + ts() + '] ' + j.method + (j.params?.kind ? ' kind=' + j.params.kind : ''));
    }
    const turnEnded = j.method === 'computer-use/operation-event' && j.params?.kind === 'turn-completed' && j.params?.sessionId === sid;
    if (turnEnded && phase === 'running') {
      phase = 'done';
      console.log('[' + ts() + '] 回合结束,拉取 messages/read/events');
      setTimeout(() => {
        send({ id: 6, method: 'session/messages', params: { sessionId: sid } });
        send({ id: 7, method: 'session/read', params: { sessionId: sid } });
        send({ id: 8, method: 'session/events', params: { sessionId: sid } });
        setTimeout(() => { send({ id: 9, method: 'session/close', params: { sessionId: sid } }); setTimeout(() => { p.kill(); console.log('完成 →', OUT); process.exit(0); }, 2000); }, 3000);
      }, 1500);
    }
  }
});
send({ id: 1, method: 'session/create', params: { workspace: { workspacePath: WS, workspaceKey: WS } } });
setTimeout(() => { console.error('超时 phase=' + phase); p.kill(); process.exit(1); }, 300000);
