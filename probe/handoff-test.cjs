// demo6:正确路径建会话 → GLM-5.3-Flash 对话 → 写索引 → 验证桌面端可接手
// 教训:路径必须走脚本文件,内联 bash/JSON 双层转义会吃掉反斜杠(demo5 事故根因)
const { spawn } = require('child_process');
const path = require('path');

const WS = 'C:\\Users\\lenovo\\Desktop\\ctf-web-zcode'; // ← 文件形式,反斜杠完好
const TITLE = 'demo6 - 桌面端接手验证';
const p = spawn('node', ['D:/Zcode/resources/glm/zcode.cjs', 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const send = o => p.stdin.write(JSON.stringify(o) + '\n');
let sid = null, traceId = '', replied = false;

p.stdout.on('data', d => {
  buf += d; const lines = buf.split('\n'); buf = lines.pop();
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      const j = JSON.parse(l);
      if (j.id !== undefined && j.method) { send({ id: j.id, result: { nativeSearchEnhancementsEnabled: false } }); continue; }
      if (j.id === 1 && !j.method) {
        sid = j.result.session.sessionId;
        traceId = j.result.session.traceId || sid;
        console.log('会话已建:', sid);
        console.log('存储路径核对:', JSON.stringify(j.result.session.workspace));
        send({ id: 2, method: 'session/setModel', params: { sessionId: sid, model: { providerId: 'zai-api', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'high' } } } });
      } else if (j.id === 2 && !j.method) {
        console.log('SETMODEL:', j.error ? 'ERR' : 'OK');
        send({ id: 3, method: 'session/setMode', params: { sessionId: sid, mode: 'yolo' } });
      } else if (j.id === 3 && !j.method) {
        send({ id: 4, method: 'session/subscribe', params: { sessionId: sid, deliveryKind: 'desktop-continuous' } });
        setTimeout(() => send({ id: 5, method: 'session/send', params: { sessionId: sid, content: '只输出六个字:接手验证通过' } }), 1500);
      } else if (j.id === 5 && !j.method) {
        console.log('SEND:', j.error ? 'ERR ' + (j.error.message || '').slice(0, 120) : 'OK');
      } else if (j.method === 'session/event' && j.params && j.params.type === 'model.streaming') {
        const pl = j.params.payload || {};
        if (pl.kind === 'text_delta' && pl.delta) { process.stdout.write(pl.delta); replied = true; }
      }
    } catch {}
  }
});
send({ id: 1, method: 'session/create', params: { workspace: { workspacePath: WS, workspaceKey: WS } } });

setTimeout(() => {
  console.log('\n模型回复完整, replied:', replied);
  p.kill();
  if (!sid) process.exit(1);
  // 写索引(抄 console.js 的配方:traceId 非空 + title_overridden=1 + provider='glm')
  const { DatabaseSync } = require('node:sqlite');
  const os = require('os');
  const db = new DatabaseSync(path.join(os.homedir(), '.zcode', 'v2', 'tasks-index.sqlite'));
  const env = db.prepare(`SELECT workspace_key, workspace_path, project_id, host_id, root_path FROM tasks
    WHERE workspace_key=? AND project_id IS NOT NULL AND substr(task_id,1,8)='session_' LIMIT 1`).get(WS);
  const t = Date.now();
  const meta = JSON.stringify({ taskId: sid, traceId, title: TITLE, workspacePath: env.workspace_path,
    createdAt: t, updatedAt: t, mode: 'yolo', model: 'zai-api/GLM-5.3-Flash', thoughtLevel: 'high',
    provider: 'glm', status: 'completed', target: null, titleOverridden: true });
  db.prepare(`INSERT INTO tasks (workspace_key, workspace_path, task_id, title, task_status, provider, mode, model,
    created_at, updated_at, last_unread_at, pinned, archived, deleted, title_overridden, meta_json, host_id, root_path,
    project_id, cli_title, cli_title_source, cli_created_at, cli_updated_at, cli_last_outcome, cli_deleted, handoff_pending)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(env.workspace_key, env.workspace_path, sid, TITLE, 'completed', 'glm', 'yolo', 'zai-api/GLM-5.3-Flash',
      t, t, 0, 0, 0, 0, 1, meta, env.host_id, env.root_path, env.project_id, TITLE, 'default', t, t, 'completed', 0, 0);
  db.close();
  console.log('索引行已写入(标题锁定)');
  process.exit(0);
}, 30000);
