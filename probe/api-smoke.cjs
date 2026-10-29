// API 冒烟测试(UTF-8 安全,Node 原生 http)
const fs = require('fs');
const TOKEN = fs.readFileSync('data/config.json', 'utf8') ? JSON.parse(fs.readFileSync('data/config.json', 'utf8')).token : '';
const H = { Authorization: 'Bearer ' + TOKEN };

function req(method, p, body, file) {
  return new Promise((res, rej) => {
    const hdrs = { ...H, 'Content-Type': 'application/json' };
    let payload = '';
    if (file) { hdrs['X-File-Name'] = encodeURIComponent(file.name); hdrs['Content-Type'] = 'application/octet-stream'; payload = file.buf; }
    else if (body !== undefined && body !== null) payload = JSON.stringify(body);
    const r = require('http').request({ host: 'localhost', port: 7891, path: p, method, headers: hdrs }, rs => {
      let d = ''; rs.on('data', c => d += c);
      rs.on('end', () => { let j = null; try { j = d ? JSON.parse(d) : null; } catch {} res({ code: rs.statusCode, body: j, raw: d }); });
    });
    r.on('error', rej);
    r.end(payload);
  });
}

(async () => {
  let r = await req('POST', '/api/challenges', { boardId: 'web', title: '冒烟测试题', desc: '描述文本', url: 'http://1.2.3.4:8000/', extra: { target: 'http://1.2.3.4:9999' } });
  console.log('create:', r.code, JSON.stringify(r.body.challenge.title));
  const cid = r.body.challenge.id;

  r = await req('PUT', `/api/challenges/${cid}/attachments`, null, { name: '测试附件.zip', buf: Buffer.from('fake zip data') });
  console.log('upload:', r.code, JSON.stringify(r.body.attachments[0].origName), 'size=', r.body.attachments[0].size);
  console.log('落盘:', fs.readdirSync('tasks/冒烟测试题').map(s => JSON.stringify(s)).join(' '));

  r = await req('GET', '/api/state');
  const c = r.body.challenges.find(x => x.id === cid);
  console.log('state: title=', JSON.stringify(c.title), 'extra=', JSON.stringify(c.extra), 'att=', c.attachments.length);
  console.log('meta.json 前5行:', fs.readFileSync('tasks/冒烟测试题/meta.json', 'utf8').split('\n').slice(0, 6).join(' ').slice(0, 150));

  r = await req('PUT', `/api/challenges/${cid}`, { title: '改名后的题目' });
  console.log('rename:', r.code, 'dir=', JSON.stringify(r.body.challenge.dir));
  console.log('旧目录在?', fs.existsSync('tasks/冒烟测试题'), '新目录在?', fs.existsSync('tasks/改名后的题目'));
  console.log('附件路径已跟随:', JSON.stringify(r.body.challenge.attachments[0].diskPath));

  r = await req('PUT', `/api/challenges/${cid}`, { mode: 'plan', variantId: 'local-only' });
  console.log('mode/variant:', r.code, r.body.challenge.mode, r.body.challenge.variantId);

  r = await req('POST', `/api/challenges/${cid}/message`, { text: 'hello' });
  console.log('message(draft 应409):', r.code, JSON.stringify(r.body && r.body.error));

  r = await req('POST', `/api/challenges/${cid}/dispatch`, {});
  console.log('dispatch(真实派发!):', r.code, JSON.stringify(r.body).slice(0, 120));

  r = await req('DELETE', `/api/challenges/${cid}`);
  console.log('delete(running 应409):', r.code, JSON.stringify(r.body && r.body.error));

  // 清理:等派发落定后停止再删(若派发成功)
  await new Promise(rs => setTimeout(rs, 4000));
  r = await req('GET', '/api/state');
  const c2 = r.body.challenges.find(x => x.id === cid);
  console.log('4s后状态:', c2 && c2.status, 'sessionId=', c2 && c2.sessionId);
  if (c2 && c2.sessionId) {
    r = await req('POST', `/api/challenges/${cid}/stop`);
    console.log('stop:', r.code, '→ 状态', (await req('GET', '/api/state')).body.challenges.find(x => x.id === cid).status);
    r = await req('DELETE', `/api/challenges/${cid}`);
    console.log('delete:', r.code, '| tasks/:', fs.readdirSync('tasks').map(JSON.stringify).join(' '));
  }
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
