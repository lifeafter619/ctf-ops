// 调度器行为模拟:主工作区建会话 → 按"原生格式"补齐字段写 tasks-index
const { spawn } = require('child_process');

const WS = 'C:\\Users\\lenovo\\Desktop\\ctf-web-zcode';
const TITLE = process.argv[2] || 'demo2 - 完整字段测试';
const p = spawn('node', ['D:/Zcode/resources/glm/zcode.cjs', 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const send = o => p.stdin.write(JSON.stringify(o) + '\n');

function writeFullRow(sid, traceId) {
  const py = spawn('python', ['-c', `
import sqlite3, time, os, json
db = os.path.expanduser('~/.zcode/v2/tasks-index.sqlite')
con = sqlite3.connect(db)
cur = con.cursor()
sid = r'${sid}'
# 直接从库里拿本工作区的真实 workspace_key 和环境字段,避免转义问题
cur.execute("SELECT workspace_key, workspace_path, project_id, host_id, root_path FROM tasks WHERE workspace_key LIKE '%ctf-web-zcode' AND project_id IS NOT NULL AND task_id LIKE 'session_%' LIMIT 1")
wk, wp, pid, hid, rp = cur.fetchone()
now = int(time.time() * 1000)
meta = {
  "taskId": sid, "traceId": "${traceId}", "title": "${TITLE}",
  "workspacePath": wk,
  "createdAt": now, "updatedAt": now,
  "mode": "build", "model": "zai-api/GLM-5.3", "thoughtLevel": "high",
  "provider": "glm", "status": "running", "target": None, "titleOverridden": True,
}
cur.execute("""INSERT INTO tasks (workspace_key, workspace_path, task_id, title, task_status,
  provider, mode, model, created_at, updated_at, last_unread_at, pinned, archived, deleted,
  title_overridden, meta_json, host_id, root_path, project_id, cli_title, cli_title_source,
  cli_created_at, cli_updated_at, cli_last_outcome, cli_deleted, handoff_pending)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
(wk, wp, sid, "${TITLE}", "running",
  "glm", "build", "zai-api/GLM-5.3", now, now, 0, 0, 0, 0,
  1, json.dumps(meta, ensure_ascii=False), hid, rp, pid, "${TITLE}", "default",
  now, now, "running", 0, 0))
con.commit()
print('完整行已写入, project_id:', pid)
`]);
  py.stdout.on('data', d => { console.log(String(d).trim()); setTimeout(() => { p.kill(); process.exit(0); }, 2000); });
  py.stderr.on('data', d => console.error('PY-ERR:', String(d)));
}

p.stdout.on('data', d => {
  buf += d; const lines = buf.split('\n'); buf = lines.pop();
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      const j = JSON.parse(l);
      if (j.id !== undefined && j.method) {
        send({ id: j.id, result: { nativeSearchEnhancementsEnabled: false } });
      } else if (j.id === 1 && !j.method) {
        const sid = j.result?.session?.sessionId;
        const traceId = j.result?.session?.traceId || '';
        console.log('会话已建:', sid, 'trace:', traceId);
        send({ id: 3, method: 'session/send', params: { sessionId: sid, content: `这是 ${TITLE} 会话。请只回复:${TITLE} 就绪` } });
        setTimeout(() => writeFullRow(sid, traceId), 4000);
      }
    } catch {}
  }
});
send({ id: 1, method: 'session/create', params: { workspace: { workspacePath: WS, workspaceKey: WS } } });
setTimeout(() => { p.kill(); process.exit(0); }, 45000);
