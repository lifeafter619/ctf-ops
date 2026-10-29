// 里程碑7:重启恢复测试 — 派发→运行中重启console.js→对账→续喂验证会话仍被跟踪
const http = require('http');
const fs = require('fs');
const { spawn } = require('child_process');
const TOKEN = JSON.parse(fs.readFileSync('data/config.json', 'utf8')).token;
const H = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };

function req(method, p, body) {
  return new Promise((res, rej) => {
    const r = http.request({ host: 'localhost', port: 7891, path: p, method, headers: H }, rs => {
      let d = ''; rs.on('data', c => d += c);
      rs.on('end', () => { let j = null; try { j = d ? JSON.parse(d) : null; } catch {} res({ code: rs.statusCode, body: j }); });
    });
    r.on('error', e => res({ code: 0, body: null, err: e.message }));
    r.end(body ? JSON.stringify(body) : '');
  });
}
const sleep = s => new Promise(r => setTimeout(r, s * 1000));
const getState = async () => (await req('GET', '/api/state')).body;

(async () => {
  let st = await getState();
  const c = st.challenges.find(x => x.title === 'ezsql');
  if (!c) { console.error('找不到 ezsql'); process.exit(1); }
  console.log('[1] ezsql status=', c.status);

  // 上传附件
  const up = await new Promise((res, rej) => {
    const r = http.request({ host: 'localhost', port: 7891, path: `/api/challenges/${c.id}/attachments`, method: 'PUT',
      headers: { ...H, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('ezsql.zip') } }, rs => {
      let d = ''; rs.on('data', x => d += x); rs.on('end', () => res(JSON.parse(d)));
    });
    r.end('PK fake zip for restart test');
  });
  console.log('[2] 附件上传:', JSON.stringify(up.attachments.map(a => a.origName)));

  // 派发
  const dp = await req('POST', `/api/challenges/${c.id}/dispatch`, {});
  console.log('[3] 派发:', dp.code, JSON.stringify(dp.body));
  await sleep(18);
  st = await getState();
  const running = st.challenges.find(x => x.id === c.id);
  console.log('[4] 18s后 status=', running.status, ' sessionId=', running.sessionId, ' logTail=', (running.logTail || '').length, '字符');

  // === 重启 console.js ===
  console.log('[5] >>> 重启 console.js <<<');
  const { execSync } = require('child_process');
  try { execSync('powershell -Command "Get-NetTCPConnection -LocalPort 7891 -State Listen | Select-Object -First 1 -ExpandProperty OwningProcess | ForEach-Object { Stop-Process -Id $_ -Force }"', { stdio: 'ignore' }); } catch {}
  await sleep(2);
  const child = spawn(process.execPath, ['console.js'], { cwd: process.cwd(), detached: true, stdio: 'ignore' });
  child.unref();
  console.log('[6] 新进程已拉起 pid=', child.pid, ' 等待对账...');
  await sleep(12);
  st = await getState();
  const rec = st.challenges.find(x => x.id === c.id);
  console.log('[7] 重启后 status=', rec.status, ' sessionId保持=', rec.sessionId === running.sessionId, ' logTail=', (rec.logTail || '').length, '字符');

  // 续喂验证会话仍被跟踪
  const fd = await req('POST', `/api/challenges/${c.id}/message`, { text: '链路自检:请立即单独输出一行 RECOVER-OK,仅此一行,不要使用任何工具。' });
  console.log('[8] 重启后续喂:', fd.code, JSON.stringify(fd.body).slice(0, 100));
  await sleep(30);
  st = await getState();
  const fin = st.challenges.find(x => x.id === c.id);
  console.log('[9] 续喂30s后 status=', fin.status, ' logTail尾部=', JSON.stringify((fin.logTail || '').slice(-120)));

  // 收尾
  const sp = await req('POST', `/api/challenges/${c.id}/stop`);
  console.log('[10] stop:', sp.code);
  await sleep(1);
  const dl = await req('DELETE', `/api/challenges/${c.id}`);
  console.log('[11] delete:', dl.code, '(同时应清理索引行)');
  const { DatabaseSync } = require('node:sqlite');
  const os = require('os');
  const db = new DatabaseSync(os.homedir() + '/.zcode/v2/tasks-index.sqlite', { readOnly: true });
  const row = db.prepare('SELECT task_id FROM tasks WHERE task_id=?').get(running.sessionId);
  db.close();
  console.log('[12] 索引行已清理?', row == null);
  console.log('=== 重启恢复测试完成 ===');
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
