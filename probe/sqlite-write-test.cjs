// 里程碑0: 验证 node:sqlite 能直写 tasks-index.sqlite（备份保护下插入 sess_ 测试行再删除）
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const os = require('os');

const dbPath = path.join(os.homedir(), '.zcode', 'v2', 'tasks-index.sqlite');
const backupDir = path.join(__dirname, 'data', 'index-backups');
fs.mkdirSync(backupDir, { recursive: true });
const ts = new Date().toISOString().replace(/[:.]/g, '-');
const backupPath = path.join(backupDir, `tasks-index.sqlite.bak-${ts}`);
fs.copyFileSync(dbPath, backupPath);
console.log('[1] 备份完成:', backupPath, fs.statSync(backupPath).size, 'bytes');

const db = new DatabaseSync(dbPath);
// WAL 快进快出
db.exec('PRAGMA journal_mode=WAL');
// schema 校验
const cols = db.prepare('PRAGMA table_info(tasks)').all().map(c => c.name);
console.log('[2] tasks 表字段数:', cols.length);
const need = ['workspace_key','workspace_path','task_id','title','task_status','provider','mode','model',
  'created_at','updated_at','pinned','archived','deleted','title_overridden','meta_json',
  'host_id','root_path','project_id','cli_title','cli_title_source','cli_created_at','cli_updated_at',
  'cli_last_outcome','cli_deleted','handoff_pending'];
const missing = need.filter(c => !cols.includes(c));
if (missing.length) { console.error('[X] 缺字段:', missing); process.exit(1); }
console.log('[3] schema 校验通过');

// 抄同工作区原生行的环境字段
const row = db.prepare(`SELECT workspace_key, workspace_path, project_id, host_id, root_path
  FROM tasks WHERE workspace_key LIKE '%ctf-web-zcode' AND project_id IS NOT NULL AND task_id LIKE 'session_%' LIMIT 1`).get();
if (!row) { console.error('[X] 找不到本工作区原生行'); process.exit(1); }
console.log('[4] 原生行环境字段:', JSON.stringify(row));

const TEST_ID = 'sess_nodetest0000000000000000';
const now = Date.now();
const meta = JSON.stringify({ taskId: TEST_ID, title: 'node-sqlite写库测试', workspacePath: row.workspace_path,
  createdAt: now, updatedAt: now, mode: 'build', model: 'zai-api/GLM-5.3', thoughtLevel: 'high',
  provider: 'glm', status: 'running', target: null, titleOverridden: false });

db.prepare(`INSERT INTO tasks (workspace_key, workspace_path, task_id, title, task_status,
  provider, mode, model, created_at, updated_at, last_unread_at, pinned, archived, deleted,
  title_overridden, meta_json, host_id, root_path, project_id, cli_title, cli_title_source,
  cli_created_at, cli_updated_at, cli_last_outcome, cli_deleted, handoff_pending)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  .run(row.workspace_key, row.workspace_path, TEST_ID, '[测试] node:sqlite 直写', 'running',
    'glm', 'build', 'zai-api/GLM-5.3', now, now, 0, 0, 0, 0, 0, meta,
    row.host_id, row.root_path, row.project_id, '[测试] node:sqlite 直写', 'default', now, now, 'running', 0, 0);
console.log('[5] INSERT 成功');

const got = db.prepare('SELECT task_id, title FROM tasks WHERE task_id = ?').get(TEST_ID);
console.log('[6] 回读:', JSON.stringify(got));

db.prepare('UPDATE tasks SET title=?, cli_last_outcome=? WHERE task_id=?').run('[测试] UPDATE 标题', 'completed', TEST_ID);
const got2 = db.prepare('SELECT title FROM tasks WHERE task_id = ?').get(TEST_ID);
console.log('[7] UPDATE 成功:', JSON.stringify(got2));

db.prepare('DELETE FROM tasks WHERE task_id = ?').run(TEST_ID);
const cnt = db.prepare('SELECT COUNT(*) n FROM tasks WHERE task_id = ?').get(TEST_ID).n;
console.log('[8] DELETE 成功, 残留:', cnt);

db.close();
console.log('=== 里程碑0 结论: node:sqlite 直写可用，无需 python 回退 ===');
