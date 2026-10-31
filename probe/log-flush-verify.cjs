// 验证日志批量落盘:真实派发 → session.log 应在派发后 ~1s 内出现内容(200ms 批量 flush 生效)
const http = require('http');
const fs = require('fs');
const TOKEN = JSON.parse(fs.readFileSync('data/config.json', 'utf8')).token;
const H = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };

function req(method, p, body) {
  return new Promise((res, rej) => {
    const r = http.request({ host: 'localhost', port: 7891, path: p, method, headers: H }, rs => {
      let d = ''; rs.on('data', c => d += c);
      rs.on('end', () => { let j = null; try { j = d ? JSON.parse(d) : null; } catch {} res({ code: rs.statusCode, body: j }); });
    });
    r.on('error', rej); r.end(body ? JSON.stringify(body) : '');
  });
}

(async () => {
  const TITLE = '日志flush验证';
  let r = await req('POST', '/api/challenges', { boardId: 'misc', title: TITLE, desc: '只回复:ok' });
  if (r.code === 409) { // DELETE 保留题目录(设计如此),重跑时先清掉旧目录再建
    fs.rmSync(`tasks/${TITLE}`, { recursive: true, force: true });
    r = await req('POST', '/api/challenges', { boardId: 'misc', title: TITLE, desc: '只回复:ok' });
  }
  const cid = r.body.challenge.id;
  try {
    r = await req('POST', `/api/challenges/${cid}/dispatch`, {});
    console.log('dispatch:', r.code, JSON.stringify(r.body));
    if (r.code !== 200) return;
    const t0 = Date.now();
    let log = '', waited = 0;
    while (Date.now() - t0 < 25000) {
      try { log = fs.readFileSync(`tasks/${TITLE}/session.log`, 'utf8'); } catch {}
      if (log.trim()) break;
      await new Promise(res => setTimeout(res, 250));
      waited = Date.now() - t0;
    }
    console.log(`session.log 首次非空: ${waited}ms 内, ${log.length} 字节`);
    console.log('尾部:', JSON.stringify(log.slice(-120)));
    r = await req('POST', `/api/challenges/${cid}/stop`, {});
    console.log('stop:', r.code);
    await new Promise(res => setTimeout(res, 1200)); // 等 200ms flush + 停止横幅落盘
    log = fs.readFileSync(`tasks/${TITLE}/session.log`, 'utf8');
    console.log('停止后尾部:', JSON.stringify(log.slice(-80)));
    if (!log.includes('已手动停止')) console.log('⚠ 停止横幅未落盘(停止行应立即 flush)');
    else console.log('✓ 停止横幅已立即落盘');
  } finally {
    await new Promise(res => setTimeout(res, 2500));
    r = await req('DELETE', `/api/challenges/${cid}`);
    console.log('cleanup delete:', r.code);
  }
})();
