// 端到端联调:录入→派发→SSE实时流→flag检测→solved→续喂→索引标题→清理
const http = require('http');
const fs = require('fs');
const TOKEN = JSON.parse(fs.readFileSync('data/config.json', 'utf8')).token;
const H = { Authorization: 'Bearer ' + TOKEN };

function req(method, p, body) {
  return new Promise((res, rej) => {
    const r = http.request({ host: 'localhost', port: 7891, path: p, method, headers: { ...H, 'Content-Type': 'application/json' } }, rs => {
      let d = ''; rs.on('data', c => d += c);
      rs.on('end', () => { let j = null; try { j = d ? JSON.parse(d) : null; } catch {} res({ code: rs.statusCode, body: j }); });
    });
    r.on('error', rej); r.end(body ? JSON.stringify(body) : '');
  });
}
// SSE 收集器
function collectSSE(seconds, onEvent) {
  return new Promise(res => {
    const r = http.request({ host: 'localhost', port: 7891, path: '/api/stream?token=' + encodeURIComponent(TOKEN), method: 'GET', headers: { Accept: 'text/event-stream' } }, rs => {
      let buf = '';
      rs.on('data', c => {
        buf += c; let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = chunk.split('\n').find(l => l.startsWith('data: '));
          if (line) { try { onEvent(JSON.parse(line.slice(6))); } catch {} }
        }
      });
      rs.on('end', res); rs.on('error', res);
    });
    r.on('error', res); r.end();
    setTimeout(() => { try { r.destroy(); } catch {} res(); }, seconds * 1000);
  });
}
const sleep = s => new Promise(r => setTimeout(r, s * 1000));

(async () => {
  const events = [];
  const collecting = collectSSE(150, e => {
    events.push(e);
    const tag = e.type === 'delta' ? 'delta(' + String(e.data).replace(/\n/g, '\\n').slice(0, 60) + ')'
      : e.type === 'status' ? 'status→' + e.data : e.type + ':' + String(e.data).slice(0, 50);
    console.log('[SSE]', tag);
  });

  // 清理上次运行残留(题目删除不删目录是设计行为,测试需自清理)
  fs.rmSync('tasks/e2e联调题', { recursive: true, force: true });
  let r = await req('POST', '/api/challenges', { boardId: 'web', title: 'e2e联调题', desc: '这是一次调度链路自检。请立即单独输出一行：FLAG: flag{e2e_ok_2026} ，然后再输出一行"自检完成"，并结束本轮。不要使用任何工具，不要联网。', url: '', extra: { target: '' } });
  const cid = r.body.challenge.id;
  console.log('== 已录入', cid);
  r = await req('PUT', `/api/challenges/${cid}/attachments`, null, {});
  console.log('== 跳过附件(r.body=' + r.code + ')');
  console.log('== 派发...');
  r = await req('POST', `/api/challenges/${cid}/dispatch`, {});
  console.log('dispatch:', r.code, JSON.stringify(r.body));

  await sleep(75); // 等模型跑完第一轮

  let st = (await req('GET', '/api/state')).body.challenges.find(x => x.id === cid);
  console.log('== 75s后: status=', st.status, 'flag=', st.flag, 'logTail长度=', (st.logTail || '').length);
  console.log('== session.log 大小:', (fs.existsSync('tasks/e2e联调题/session.log') ? fs.statSync('tasks/e2e联调题/session.log').size : '不存在'));

  // 查索引行
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(require('os').homedir() + '/.zcode/v2/tasks-index.sqlite', { readOnly: true });
  const row = db.prepare('SELECT title, task_status, cli_last_outcome FROM tasks WHERE task_id = ?').get(st.sessionId);
  db.close();
  console.log('== 索引行:', JSON.stringify(row));

  // 续喂(solved/idle → running)
  console.log('== 续喂测试...');
  r = await req('POST', `/api/challenges/${cid}/message`, { text: '再输出一行:联动OK。仅此一行,不要用工具。' });
  console.log('message:', r.code, JSON.stringify(r.body).slice(0, 120));
  await sleep(35);
  st = (await req('GET', '/api/state')).body.challenges.find(x => x.id === cid);
  console.log('== 续喂后: status=', st.status, 'flag保留=', st.flag);

  // 收尾
  r = await req('POST', `/api/challenges/${cid}/stop`); console.log('stop:', r.code);
  await sleep(1);
  r = await req('DELETE', `/api/challenges/${cid}`); console.log('delete:', r.code);
  const deltaCount = events.filter(e => e.type === 'delta').length;
  console.log(`\n=== 统计: SSE事件 ${events.length} 条, delta ${deltaCount} 条 ===`);
  console.log('=== 事件类型分布:', JSON.stringify(events.reduce((a, e) => (a[e.type] = (a[e.type] || 0) + 1, a), {})));
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
