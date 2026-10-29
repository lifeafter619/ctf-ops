// 深链实验:建会话(app-server) → 写 tasks-index → 深链唤起桌面版
const { spawn, exec } = require('child_process');
const path = require('path');

const WS = 'C:\\Users\\lenovo\\Desktop\\ctf-web-zcode\\tasks\\demo1';
const p = spawn('node', ['D:/Zcode/resources/glm/zcode.cjs', 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const send = o => p.stdin.write(JSON.stringify(o) + '\n');

function writeIndexAndDeeplink(sid) {
  const py = spawn('python', ['-c', `
import sqlite3, time, os
db = os.path.expanduser('~/.zcode/v2/tasks-index.sqlite')
con = sqlite3.connect(db)
cur = con.cursor()
cur.execute("SELECT DISTINCT host_id, root_path FROM tasks WHERE host_id IS NOT NULL LIMIT 1")
hid, rp = cur.fetchone()
now = int(time.time() * 1000)
wk = r'${WS.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'
cur.execute("""INSERT INTO tasks (workspace_key, workspace_path, task_id, title, task_status, provider, mode, model, created_at, updated_at, pinned, archived, deleted, host_id, root_path, cli_title)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)""",
(wk, wk, '${sid}', 'demo1 - CTF 搜索路', 'running', 'zai-api', 'build', 'zai-api/GLM-5.3', now, now, hid, rp, 'demo1 - CTF 搜索路'))
con.commit()
print('索引已写')
`]);
  py.stdout.on('data', d => {
    console.log(String(d).trim());
    // 索引写完 → 深链唤起桌面版切到 demo1 工作区
    const url = 'zcode://workspace/open?path=' + encodeURIComponent(WS);
    exec(`start "" "${url}"`, () => {
      console.log('深链已唤起:', url);
      setTimeout(() => { p.kill(); process.exit(0); }, 3000);
    });
  });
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
        console.log('会话已建:', sid);
        send({ id: 3, method: 'session/send', params: { sessionId: sid, content: '这是 demo1 任务的会话。请只回复:demo1 会话就绪' } });
        setTimeout(() => writeIndexAndDeeplink(sid), 4000);
      } else if (j.id === 3 && !j.method) {
        console.log('消息已发');
      }
    } catch {}
  }
});
send({ id: 1, method: 'session/create', params: { workspace: { workspacePath: WS, workspaceKey: WS } } });
setTimeout(() => { p.kill(); process.exit(0); }, 45000);
