// 探测 v2:subscribe + setModel 后抓 model.available
const { spawn } = require('child_process');
const WS = require('node:path').join(__dirname, '..');
const p = spawn('node', [(process.env.CTF_OPS_ZCODE_CLI || require('../data/config.json').zcodeCli), 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const send = o => p.stdin.write(JSON.stringify(o) + '\n');
let sid = null, step = 0, found = false;
p.stdout.on('data', d => {
  buf += d; const lines = buf.split('\n'); buf = lines.pop();
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      const j = JSON.parse(l);
      if (j.id !== undefined && j.method) { send({ id: j.id, result: { nativeSearchEnhancementsEnabled: false } }); continue; }
      if (j.id === 1 && !j.method) {
        sid = j.result && j.result.session && j.result.session.sessionId;
        console.log('SID:', sid);
        send({ id: 2, method: 'session/setModel', params: { sessionId: sid, model: { providerId: 'zai-api', modelId: 'GLM-5.3' } } });
      } else if (j.id === 2 && !j.method) {
        console.log('SETMODEL(bigmodel/GLM-5.3-Flash):', j.error ? 'ERR ' + JSON.stringify(j.error).slice(0, 200) : 'OK');
        send({ id: 3, method: 'session/subscribe', params: { sessionId: sid, deliveryKind: 'desktop-continuous' } });
      } else if (j.id === 3 && !j.method) {
        console.log('SUBSCRIBE:', j.error ? 'ERR ' + JSON.stringify(j.error).slice(0, 150) : 'OK');
      }
      if (j.method === 'state.updated' && j.params && j.params.patch && j.params.patch.model) {
        const m = j.params.patch.model;
        if (Array.isArray(m.available) && !found) {
          found = true;
          console.log('=== 可用模型', m.available.length, '个 ===');
          for (const x of m.available) console.log(`${x.ref.providerId} | ${x.ref.modelId} | label=${x.label} | reasoning=${x.reasoning ? JSON.stringify(x.reasoning.levels || x.reasoning).slice(0, 120) : '无'}`);
        }
        if (m.current) console.log('CURRENT:', JSON.stringify(m.current).slice(0, 200));
      }
    } catch {}
  }
});
send({ id: 1, method: 'session/create', params: { workspace: { workspacePath: WS, workspaceKey: WS } } });
setTimeout(() => { if (!found) console.log('(未捕获到 model.available)'); p.kill(); process.exit(0); }, 30000);
