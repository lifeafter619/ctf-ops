'use strict';
// indexer:桌面任务标题同步与旧 headless 索引直写
// ---------------------------------------------------------------------------
// indexer:tasks-index.sqlite 直写器(node:sqlite,即用即关)
// 红线(docs/zcode-integration.md §3.3):写前备份/只碰 sess_ 行/启动校验 schema/快进快出
// ⚠ SQLite LIKE 中 '_' 是单字符通配符:LIKE 'sess_%' 会连 session_ 原生行一起命中!
//   一切前缀过滤必须用 substr(task_id,1,N)='xxx_' 精确比较(2026-10-29 事故教训)
// ---------------------------------------------------------------------------
const INDEX_REQUIRED_COLS = ['workspace_key', 'workspace_path', 'task_id', 'title', 'task_status', 'provider', 'mode', 'model', 'last_unread_at',
  'created_at', 'updated_at', 'pinned', 'archived', 'deleted', 'title_overridden', 'searchable_text', 'meta_json',
  'host_id', 'root_path', 'project_id', 'cli_title', 'cli_title_source', 'cli_created_at', 'cli_updated_at',
  'cli_last_outcome', 'cli_deleted', 'handoff_pending'];

// 桌面端任务列表的格式化标题状态词(re-{题名}-{状态})
const INDEX_STATUS_LABEL = { draft: '未派发', queued: '排队中', running: '解题中', idle: '待续喂', review: '待确认', solved: '已解出', failed: '失败', interrupted: '中断' };
// 控制台状态 → 桌面端 tasks 表 [task_status, cli_last_outcome](合法值实测自桌面端迁移 SQL:
// task_status ∈ completed/running/interrupted/error;cli_last_outcome ∈ completed/error/interrupted/running)
const INDEX_STATUS_MAP = {
  draft: ['interrupted', 'interrupted'],   // 有旧行但回到草稿 = 会话已死
  queued: ['running', 'running'],
  running: ['running', 'running'],
  idle: ['completed', 'completed'],        // 回合结束待续喂,按完成态显示
  review: ['completed', 'completed'],
  solved: ['completed', 'completed'],
  failed: ['error', 'error'],
  interrupted: ['interrupted', 'interrupted'],
};

const indexer = {
  ok: null, // null=未校验 true=可用 false=禁用
  _lastBackupAt: 0,
  _updates: new Map(),
  _validateOnce() {
    if (this.ok !== null) return this.ok;
    try {
      const db = new DatabaseSync(INDEX_DB, { readOnly: true });
      let cols;
      try { cols = db.prepare('PRAGMA table_info(tasks)').all().map(c => c.name); }
      finally { db.close(); }
      const missing = INDEX_REQUIRED_COLS.filter(c => !cols.includes(c));
      if (missing.length) { console.error('[idx] schema 校验失败,缺字段:', missing.join(',')); this.ok = false; }
      else { this.ok = true; log('[idx] tasks-index schema 校验通过'); }
    } catch (e) {
      if (e.errcode === 5 || e.errcode === 6) throw e;
      console.error('[idx] 索引库不可读:', e.message); this.ok = false;
    }
    return this.ok;
  },
  _backup() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + rid(6);
    const db = new DatabaseSync(INDEX_DB, { readOnly: true });
    try {
      // Copy through SQLite so committed WAL data is included in the snapshot.
      db.prepare('VACUUM INTO ?').run(path.join(BACKUP_DIR, `tasks-index.sqlite.bak-${stamp}`));
      const files = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.bak') || f.includes('.bak-')).sort();
      // 桌面索引实测 ~13MB/份,快照只为本控制台误写兜底(行数据可由 challenges.json 重建):
      // 留 4 份足够回溯一次事故窗口,10 份在磁盘上白占 ~90MB
      while (files.length > 4) fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
    } finally { db.close(); }
  },
  _backupIfNeeded() {
    // 30s 内连续写入复用同一快照:快照只为本控制台的自伤兜底,行数据可由 challenges.json 重建,
    // 不必每次状态变更都全量 VACUUM(桌面索引可能几十 MB,高并发回合切换时会反复阻塞事件循环)
    if (this._lastBackupAt && now() - this._lastBackupAt < 30000) return;
    this._backup();
    this._lastBackupAt = now();
  },
  _envRow(workspaceKey) {
    const db = new DatabaseSync(INDEX_DB, { readOnly: true });
    try {
      // Empty projects have no native task row; the project registry is authoritative.
      if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='project_roots'").get()) {
        const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
        const projects = db.prepare(`SELECT p.project_id, p.host_id, r.root_path FROM projects p
          JOIN project_roots r ON r.project_id=p.project_id
          WHERE p.host_id='local' AND p.deleted=0`).all()
          .filter(row => typeof row.root_path === 'string' && normalize(row.root_path) === normalize(workspaceKey));
        if (new Set(projects.map(row => row.project_id)).size > 1) throw new Error('同一路径对应多个 zcode 项目，停止写入索引');
        const project = projects[0];
        if (project) return { ...project, workspace_key: project.root_path, workspace_path: project.root_path };
      }
      const row = db.prepare(`SELECT workspace_key, workspace_path, project_id, host_id, root_path FROM tasks
        WHERE workspace_key = ? AND project_id IS NOT NULL AND substr(task_id,1,8)='session_' LIMIT 1`).get(workspaceKey) || null;
      return row;
    } finally { db.close(); }
  },
  async _retry(fn, what) {
    for (let i = 1; i <= 3; i++) {
      try { return await fn(); }
      catch (e) {
        console.error(`[idx] ${what} 第${i}次失败:`, e.message);
        if (i < 3) await new Promise(r => setTimeout(r, 200)); // 撞桌面端持锁时三连击无意义,小退避再试
      }
    }
    return undefined; // 设计§10:索引失败不影响会话本身
  },
  insertTask(c, sessionId, traceId, modelLabel, model = c.model || store.config.defaultModel) {
    if (c.executor && c.executor !== 'local' && isLocalExecutor(c)) return;
    if (!zc.desktop && (c.nativeSession || c.remoteSession?.native)) return;
    if (zc.desktop && (executorIdOf(c) === 'local' || c.remoteSession?.native)) { this.updateTask(c); return; }
    if (!sessionId || !sessionId.startsWith('sess_')) return;
    const wsKey = c.workspace || store.config.workspace;
    this._retry(() => {
      if (challengeById(c.id) !== c || c.sessionId !== sessionId || !this._validateOnce()) return;
      const env = this._envRow(wsKey) || { workspace_key: wsKey, workspace_path: wsKey, project_id: null, host_id: 'local', root_path: wsKey };
      this._backupIfNeeded();
      const db = new DatabaseSync(INDEX_DB);
      try {
        const t = now();
        const title = this._title(c);
        const [status, outcome] = INDEX_STATUS_MAP[c.status] || ['completed', 'completed'];
        // title_overridden=1 + cli_title_source='custom' 双保险:桌面端同步时只认 'custom' 为
        // "用户自定义标题"并永不覆盖(实测 SQL:WHEN cli_title_source='custom' ... THEN cli_title),
        // 填 'default' 会被视为无正式标题,用户一打开会话就被模型输出重新生成(2026-10-31 demo6 实测)
        // traceId 禁止空串:桌面端 meta schema 要求 ≥1 字符,空串会让 meta 整体被拒,
        // 进而在桌面端接手(resume)时因参数回退撞上 "Gen UI output root ... must be absolute" 初始化失败(2026-10-31 实测)
        const meta = JSON.stringify({ taskId: sessionId, traceId: traceId || sessionId, title: c.title,
          workspacePath: env.workspace_path, createdAt: t, updatedAt: t, mode: c.mode || 'yolo',
          model: modelLabel, thoughtLevel: model?.reasoningLevel || store.config.defaultModel.reasoningLevel,
          provider: 'glm', status: status === 'interrupted' ? 'error' : status,
          target: (c.extra && c.extra.target) || null, titleOverridden: true });
        db.prepare(`INSERT INTO tasks (workspace_key, workspace_path, task_id, title, task_status,
          provider, mode, model, created_at, updated_at, last_unread_at, pinned, archived, deleted,
          title_overridden, searchable_text, meta_json, host_id, root_path, project_id, cli_title, cli_title_source,
          cli_created_at, cli_updated_at, cli_last_outcome, cli_deleted, handoff_pending)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(env.workspace_key, env.workspace_path, sessionId, title, status,
            'glm', c.mode || 'yolo', modelLabel, t, t, 0, 0, 0, 0, 1,
            `${c.title}\n${c.desc || ''}`.slice(0, 4000), meta,
            env.host_id, env.root_path, env.project_id, title, 'custom', t, t, outcome, 0, 0);
      } finally { db.close(); }
      log('[idx] 行已写入:', sessionId);
    }, 'INSERT');
  },
  updateTask(c) {
    const sid = c.sessionId;
    if (c.executor && c.executor !== 'local' && isLocalExecutor(c)) {
      if (sid && desktopClientFor(c).desktop && !desktopClientFor(c).down && !sessions.get(sid)?.unpersisted) {
        const client = desktopClientFor(c), desktop = client.desktop, title = this._title(c);
        let update = this._updates.get(sid);
        if (update?.desktop !== desktop) { update = { desktop }; this._updates.set(sid, update); }
        update.title = title;
        if (update.pending || update.sent === title) return;
        update.pending = true;
        Promise.resolve().then(async () => {
          try {
            while (this._updates.get(sid) === update && client.desktop === desktop && challengeById(c.id) === c && c.sessionId === sid) {
              const next = update.title;
              const response = await client.req('session/rename', { sessionId: sid, title: next });
              if (response.error) throw new Error(response.error.message);
              update.sent = next;
              if (update.title === next) break;
            }
          } catch (error) {
            if (this._updates.get(sid) === update) this._updates.delete(sid);
            console.error(`[idx] ${client.kind} 标题同步失败:`, error.message);
          } finally { update.pending = false; }
        });
      }
      return;
    }
    if (!zc.desktop && (c.nativeSession || c.remoteSession?.native)) return;
    if (zc.desktop && (executorIdOf(c) === 'local' || c.remoteSession?.native) && sid) {
      c.nativeSession = true;
      // zcode writes the session row when its first turn starts; a rename sent earlier fails with
      // "Session not found after write". touchSession syncs the title on the first event instead.
      if (sessions.get(sid)?.unpersisted) return;
      const desktop = zc.desktop, title = this._title(c);
      let update = this._updates.get(sid);
      if (update?.desktop !== desktop) { update = { desktop }; this._updates.set(sid, update); }
      update.title = title;
      if (update.pending || update.sent === title) return;
      update.pending = true;
      // Let prompts enter the desktop first; serialize and coalesce title changes while a rename is pending.
      Promise.resolve().then(async () => {
        try {
          while (this._updates.get(sid) === update && zc.desktop === desktop && challengeById(c.id) === c && c.sessionId === sid) {
            const next = update.title;
            const response = await zc.req('session/rename', { sessionId: sid, title: next });
            if (response.error) throw new Error(response.error.message);
            update.sent = next;
            if (update.title === next) break;
          }
        } catch (error) {
          if (this._updates.get(sid) === update) this._updates.delete(sid);
          console.error('[idx] 原生标题同步失败:', error.message);
        } finally { update.pending = false; }
      });
      return;
    }
    if (!sid || !sid.startsWith('sess_')) return;
    const update = { title: this._title(c), state: INDEX_STATUS_MAP[c.status] || ['completed', 'completed'] };
    this._updates.set(sid, update);
    this._retry(() => {
      if (this._updates.get(sid) !== update || !this._validateOnce()) return;
      this._backupIfNeeded();
      const db = new DatabaseSync(INDEX_DB);
      try {
        const t = now();
        const [status, outcome] = update.state;
        db.prepare(`UPDATE tasks SET title=?, cli_title=?, task_status=?, cli_last_outcome=?, updated_at=?, cli_updated_at=?,
          meta_json=CASE WHEN json_valid(meta_json) THEN json_set(meta_json,'$.title',?,'$.status',?,'$.updatedAt',?) ELSE meta_json END
          WHERE task_id = ? AND substr(task_id,1,5)='sess_'`)
          .run(update.title, update.title, status, outcome, t, t, update.title, status === 'interrupted' ? 'error' : status, t, sid);
      } finally { db.close(); }
    }, 'UPDATE').finally(() => { if (this._updates.get(sid) === update) this._updates.delete(sid); });
  },
  forgetNativeTitle(sid) { if (this._updates.get(sid)?.desktop) this._updates.delete(sid); },
  deleteTask(c) {
    const sid = c.sessionId;
    if (c.executor && c.executor !== 'local' && isLocalExecutor(c)) { this._updates.delete(sid); return; }
    if (c.nativeSession || c.remoteSession?.native) { this._updates.delete(sid); return; }
    if (zc.desktop && (executorIdOf(c) === 'local' || c.remoteSession?.native)) { this._updates.delete(sid); return; }
    if (!sid || !sid.startsWith('sess_')) return;
    this._updates.delete(sid);
    this._retry(() => {
      if (!this._validateOnce()) return;
      this._backupIfNeeded();
      const db = new DatabaseSync(INDEX_DB);
      try { db.prepare(`DELETE FROM tasks WHERE task_id = ? AND substr(task_id,1,5)='sess_'`).run(sid); }
      finally { db.close(); }
    }, 'DELETE');
  },
  _title(c) {
    const s = INDEX_STATUS_LABEL[c.status] || c.status || '准备中';
    return `${String(c.boardId || 'ctf').toLowerCase()}-${c.title}-${s}`;
  },
};
