'use strict';
// 情报路真实链路冒烟:开 intelEnabled → 建题 → 派发 → 等待 → 验证主/情报双会话同起 → stop → 清理
// (按 docs/zcode-integration.md §3.2 教训,携带中文/路径的协议测试一律走脚本文件,禁止 bash 内联)
const fs = require('fs');
const path = require('path');
const DATA = path.join(__dirname, '..', 'data');
const cfg = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8'));
const H = { 'Authorization': 'Bearer ' + cfg.token, 'Content-Type': 'application/json' };
const api = async (method, p, body) => {
  const r = await fetch('http://127.0.0.1:7891' + p, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${JSON.stringify(j)}`);
  return j;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  await api('PUT', '/api/config', { intelEnabled: true });
  // 清掉上次 bash 内联造成的乱码残题
  const state0 = await api('GET', '/api/state');
  for (const c of state0.challenges.filter(c => /[Ã°]/.test(c.title) || c.title.startsWith('intel'))) {
    try { await api('DELETE', '/api/challenges/' + c.id); console.log('cleaned stale:', c.title); } catch {}
  }
  const { challenge } = await api('POST', '/api/challenges', { boardId: 'web', title: 'intel冒烟', desc: '验证派发后主会话与情报名会话并行建立' });
  console.log('challenge:', challenge.id, challenge.dir);
  const dr = await api('POST', `/api/challenges/${challenge.id}/dispatch`, {});
  console.log('dispatch:', JSON.stringify(dr));
  await sleep(25000); // create+setModel/setMode+send(主) 与 create+setMode+send(intel) 并行建立
  const st = await api('GET', '/api/state');
  const c = st.challenges.find(x => x.id === challenge.id);
  console.log('status:', c.status, '| main sid:', c.sessionId, '| intel sid:', c.intelSessionId);
  const okMain = c.sessionId && c.sessionId.startsWith('sess_');
  const okIntel = c.intelSessionId && c.intelSessionId.startsWith('sess_');
  const intelFile = fs.existsSync(path.join(__dirname, '..', 'tasks', challenge.dir));
  console.log('main session:', okMain ? 'OK' : 'MISS', '| intel session:', okIntel ? 'OK' : 'MISS', '| task dir:', intelFile ? 'OK' : 'MISS');
  await api('POST', `/api/challenges/${challenge.id}/stop`, {});
  console.log('stopped (intel co-stopped:', !(await api('GET', '/api/state')).challenges.find(x => x.id === challenge.id).intelSessionId, ')');
  await api('DELETE', '/api/challenges/' + challenge.id);
  await api('PUT', '/api/config', { intelEnabled: false });
  console.log(okMain && okIntel ? 'INTEL SMOKE PASS' : 'INTEL SMOKE FAIL');
})().catch(e => { console.error('SMOKE ERROR:', e.message); process.exit(1); });
