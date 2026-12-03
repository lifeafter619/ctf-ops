// 验证:app-server 会话是否自动加载 workspace 根 AGENTS.md(CTF Agent 路由大脑)
// 判定依据: 回合结束后 session/messages 里的模型回复文本(流式增量仅作旁证)
// 用法: node probe/brain-load-test.cjs   (需桌面版已登录;真实调用一次小模型回合)
const { spawn } = require('child_process');

const WS = require('node:path').join(__dirname, '..');
const p = spawn('node', [(process.env.CTF_OPS_ZCODE_CLI || require('../data/config.json').zcodeCli), 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
let buf = '', sid = null, t0 = Date.now(), phase = 'create', text = '';
const ts = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5);
const send = o => p.stdin.write(JSON.stringify(o) + '\n');

const judge = replyText => {
  console.log('\n=== 模型回复全文 ===\n' + replyText.trim());
  const ok = /路由大脑/.test(replyText) && /FLAG:/.test(replyText);
  console.log('\n[' + ts() + '] 判定: ' + (ok ? 'PASS — AGENTS.md 已被会话自动加载' : 'FAIL — 回复未见路由大脑特征'));
  setTimeout(() => { send({ id: 9, method: 'session/close', params: { sessionId: sid } }); setTimeout(() => { p.kill(); process.exit(ok ? 0 : 2); }, 2000); }, 1500);
};

p.stdout.on('data', d => {
  buf += d; const lines = buf.split('\n'); buf = lines.pop();
  for (const l of lines) {
    if (!l.trim()) continue;
    let j; try { j = JSON.parse(l); } catch { continue; }
    if (j.id !== undefined && j.method) {
      const r = j.method === 'session/requestRuntimePreferences' ? { nativeSearchEnhancementsEnabled: false } : {};
      send({ id: j.id, result: r }); continue;
    }
    if (j.method === 'session/event' && j.params?.sessionId === sid) {
      // 生产形状(console.js zc.notifyHandler): params.type + params.payload
      if (j.params.type === 'model.streaming' && j.params.payload?.kind === 'text_delta') text += j.params.payload.delta || '';
      else if (j.params.type) console.log('[' + ts() + '] EVT session/event type=' + j.params.type);
      if (j.params.type === 'turn.completed' && (phase === 'running' || phase === 'sent')) {
        phase = 'pulling';
        console.log('[' + ts() + '] turn.completed(session/event), 流式累计 ' + text.length + ' 字符, 拉 session/messages…');
        send({ id: 7, method: 'session/messages', params: { sessionId: sid } });
      }
      continue;
    }
    if (j.id === 7) {
      if (j.error) { console.error('[' + ts() + '] session/messages 失败:', JSON.stringify(j.error).slice(0, 200)); judge(text || '(无流式文本)'); continue; }
      let reply = '';
      const walk = o => {
        if (!o || typeof o !== 'object') return;
        if (typeof o.text === 'string' && (o.role === 'assistant' || o.role === 'agent')) reply = o.text;
        for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v);
      };
      walk(j.result);
      if (!reply) { console.log('[' + ts() + '] messages 结构(截断):', JSON.stringify(j.result).slice(0, 800)); judge(text || '(无流式文本)'); }
      else judge(reply);
      continue;
    }
    if (j.method === 'computer-use/operation-event' && j.params?.kind === 'turn-completed' && j.params?.sessionId === sid && (phase === 'running' || phase === 'sent')) {
      phase = 'pulling';
      console.log('[' + ts() + '] turn.completed(operation-event), 流式累计 ' + text.length + ' 字符, 拉 session/messages…');
      send({ id: 7, method: 'session/messages', params: { sessionId: sid } });
      continue;
    }
    if (j.id === 1 && j.result?.session) {
      sid = j.result.session.sessionId;
      console.log('[' + ts() + '] 会话:', sid);
      send({ id: 2, method: 'session/setModel', params: { sessionId: sid, model: { providerId: 'zai-api', modelId: 'GLM-5.3', options: { reasoningLevel: 'low' } } } });
    } else if (j.id === 2) {
      if (j.error) { console.error('setModel 失败:', JSON.stringify(j.error)); p.kill(); process.exit(1); }
      send({ id: 5, method: 'session/subscribe', params: { sessionId: sid, deliveryKind: 'desktop-continuous' } });
    } else if (j.id === 5) {
      console.log('[' + ts() + '] subscribe 结果:', JSON.stringify(j).slice(0, 200));
      if (j.error) { console.error('subscribe 失败'); p.kill(); process.exit(1); }
      phase = 'sent';
      send({ id: 3, method: 'session/send', params: { sessionId: sid, content:
        '只凭你的系统上下文回答,禁止调用任何工具、禁止读文件:\n' +
        '1) 你的上下文里是否存在题为《CTF Agent 路由大脑》的规则文档?\n' +
        '2) 若存在,Flag 中断规则要求用什么行前缀输出 flag?\n' +
        '3) 它规定当前题临时工件放在哪个目录(相对路径)?\n逐条一行作答。' } });
      console.log('[' + ts() + '] 已发送探测问题');
    } else if (j.id === 3 && j.error) {
      console.error('send 失败:', JSON.stringify(j.error)); p.kill(); process.exit(1);
    }
  }
});
send({ id: 1, method: 'session/create', params: { workspace: { workspacePath: WS, workspaceKey: WS } } });
setTimeout(() => { console.error('超时 phase=' + phase + '\n已收流式文本:' + text.slice(0, 400)); p.kill(); process.exit(1); }, 150000);
