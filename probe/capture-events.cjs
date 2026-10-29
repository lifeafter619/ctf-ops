// 事件形状捕获 v2:用真实回合边界信号驱动两轮 send,全量落盘
const { spawn } = require('child_process');
const fs = require('fs');

const WS = 'C:\\Users\\lenovo\\Desktop\\ctf-web-zcode';
const OUT = 'C:\\Users\\lenovo\\Desktop\\ctf-web-zcode\\probe\\capture-events.jsonl';
fs.writeFileSync(OUT, '');

const p = spawn('node', ['D:/Zcode/resources/glm/zcode.cjs', 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '', sid = null, phase = 'turn1', t0 = Date.now();
const ts = () => ((Date.now() - t0) / 1000).toFixed(2).padStart(6);
const send = o => { fs.appendFileSync(OUT, JSON.stringify({ dir: '>>>', at: ts(), ...o }) + '\n'); p.stdin.write(JSON.stringify(o) + '\n'); };

p.stdout.on('data', d => {
  buf += d; const lines = buf.split('\n'); buf = lines.pop();
  for (const l of lines) {
    if (!l.trim()) continue;
    let j; try { j = JSON.parse(l); } catch { fs.appendFileSync(OUT, JSON.stringify({ dir: '<UNPARSED>', at: ts(), raw: l.slice(0, 200) }) + '\n'); continue; }
    fs.appendFileSync(OUT, JSON.stringify({ dir: '<<<', at: ts(), msg: j }) + '\n');
    if (j.id !== undefined && j.method) {
      const r = j.method === 'session/requestRuntimePreferences' ? { nativeSearchEnhancementsEnabled: false } : {};
      send({ id: j.id, result: r }); continue;
    }
    if (j.id === 1 && j.result?.session) {
      sid = j.result.session.sessionId;
      console.log('[' + ts() + '] 会话已建:', sid);
      send({ id: 2, method: 'session/setModel', params: { sessionId: sid, model: { providerId: 'zai-api', modelId: 'GLM-5.3', options: { reasoningLevel: 'high' } } } });
    } else if (j.id === 2 && !j.error) {
      console.log('[' + ts() + '] setModel 完成,send#1');
      send({ id: 3, method: 'session/send', params: { sessionId: sid, content: '请依次单独输出三行短文本:A、B、C。不要输出任何其他内容,不要使用任何工具。' } });
    } else if (j.error && (j.id === 3 || j.id === 4)) {
      console.error('[' + ts() + '] send 失败:', JSON.stringify(j.error).slice(0, 200));
    }
    // 回合边界检测
    if (j.method === 'state.updated' && j.params?.sessionId === sid) {
      const st = j.params.patch?.status;
      if (st && st !== 'running') console.log('[' + ts() + '] state.updated status=' + st + ' reason=' + j.params.reason);
    }
    if (j.method === 'computer-use/operation-event' && j.params?.sessionId === sid) {
      console.log('[' + ts() + '] op-event kind=' + j.params.kind);
    }
    if (j.method === 'v4/telemetry/event' && j.params?.sessionId === sid) {
      const k = j.params.kind;
      if (k && !/telemetry|mcp/i.test(k)) console.log('[' + ts() + '] telem kind=' + k + (j.params.status ? ' status=' + j.params.status : ''));
    }
    // turn1 结束 → send#2;turn2 结束 → close
    const turnEnded = (j.method === 'state.updated' && j.params?.sessionId === sid && j.params.patch?.status && j.params.patch.status !== 'running')
      || (j.method === 'computer-use/operation-event' && j.params?.sessionId === sid && /turn.*(end|complete|finish)/i.test(j.params.kind || ''));
    if (turnEnded && phase === 'turn1') {
      phase = 'turn2';
      console.log('[' + ts() + '] 第一轮结束信号,3s后 send#2(续喂)');
      setTimeout(() => send({ id: 4, method: 'session/send', params: { sessionId: sid, content: '再单独输出一行:D。仅此一行。' } }), 3000);
    } else if (turnEnded && phase === 'turn2') {
      phase = 'done';
      console.log('[' + ts() + '] 第二轮结束,close');
      setTimeout(() => { send({ id: 9, method: 'session/close', params: { sessionId: sid } }); setTimeout(() => { p.kill(); console.log('捕获完成 →', OUT); process.exit(0); }, 2000); }, 1000);
    }
  }
});
p.stderr.on('data', d => console.error('STDERR:', String(d).slice(0, 200)));

send({ id: 1, method: 'session/create', params: { workspace: { workspacePath: WS, workspaceKey: WS } } });
setTimeout(() => { console.error('整体超时,phase=' + phase); p.kill(); process.exit(1); }, 420000);
