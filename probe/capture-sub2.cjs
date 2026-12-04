// 探测 session/subscribe deliveryKind 参数:订阅后文本增量是否实时推送
const { spawn } = require('child_process');
const fs = require('fs');

const KIND = process.argv[2] || 'desktop-continuous';
const WS = require('node:path').join(__dirname, '..');
const OUT = require('node:path').join(__dirname, 'capture-sub2.jsonl');
fs.writeFileSync(OUT, '');
const dump = o => fs.appendFileSync(OUT, JSON.stringify(o) + '\n');

const p = spawn('node', [(process.env.CTF_OPS_ZCODE_CLI || require('../data/config.json').zcodeCli), 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '', sid = null, t0 = Date.now(), phase = 'create';
const ts = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5);
const send = o => { dump({ dir: '>>>', at: ts(), ...o }); p.stdin.write(JSON.stringify(o) + '\n'); };

p.stdout.on('data', d => {
  buf += d; const lines = buf.split('\n'); buf = lines.pop();
  for (const l of lines) {
    if (!l.trim()) continue;
    let j; try { j = JSON.parse(l); } catch { continue; }
    // 遥测降噪:只记 kind,不落盘全文
    if (j.method === 'v4/telemetry/event') { console.log('[' + ts() + '] telem ' + j.params?.kind); continue; }
    if (j.method === 'process/mcpTelemetry' || j.method === 'startup/storageState') continue;
    dump({ dir: '<<<', at: ts(), msg: j });
    if (j.id !== undefined && j.method) {
      const r = j.method === 'session/requestRuntimePreferences' ? { nativeSearchEnhancementsEnabled: false } : {};
      send({ id: j.id, result: r }); continue;
    }
    if (j.method) console.log('[' + ts() + '] EVT ' + j.method + (j.params?.kind ? ' kind=' + j.params.kind : '') + (j.params?.type ? ' type=' + j.params.type : ''));
    if (j.id === 1 && j.result?.session) {
      sid = j.result.session.sessionId;
      console.log('[' + ts() + '] 会话:', sid);
      send({ id: 2, method: 'session/setModel', params: { sessionId: sid, model: { providerId: 'zai-api', modelId: 'GLM-5.3', options: { reasoningLevel: 'low' } } } });
    } else if (j.id === 2 && !j.error) {
      send({ id: 5, method: 'session/subscribe', params: { sessionId: sid, deliveryKind: KIND } });
    } else if (j.id === 5) {
      console.log('[' + ts() + '] subscribe(' + KIND + '):', JSON.stringify(j).slice(0, 200));
      send({ id: 3, method: 'session/send', params: { sessionId: sid, content: '请单独输出一行:Hello-subscribe。不要用工具。' } });
    } else if (j.id === 3 && !j.error) phase = 'running';
    const turnEnded = j.method === 'computer-use/operation-event' && j.params?.kind === 'turn-completed' && j.params?.sessionId === sid;
    if (turnEnded && phase === 'running') {
      phase = 'done';
      setTimeout(() => { send({ id: 9, method: 'session/close', params: { sessionId: sid } }); setTimeout(() => { p.kill(); console.log('完成 →', OUT); process.exit(0); }, 2000); }, 2500);
    }
  }
});
send({ id: 1, method: 'session/create', params: { workspace: { workspacePath: WS, workspaceKey: WS } } });
setTimeout(() => { console.error('超时 phase=' + phase); p.kill(); process.exit(1); }, 300000);
