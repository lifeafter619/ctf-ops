'use strict';
// 题目录与文件路径:清洗、唯一目录名、越界与链接校验、日志尾读取
// ---------------------------------------------------------------------------
// 磁盘路径工具
// ---------------------------------------------------------------------------
function sanitizeTitle(t) {
  // 全角引号在 Windows 合法,但会进题目录名并被远程同步拒绝(2026-11 实战:「Am-…-“扫描幽灵”」卡上传),
  // 建题时直接剥掉,已存在的目录不受影响(改名才重算)
  let s = String(t || '').replace(/[“”„‟«»「」『』]/g, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  s = s.replace(/^[. ]+|[. ]+$/g, '').slice(0, 80).trim().replace(/[. ]+$/g, '').toWellFormed();
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)) s = '_' + s;
  return s || 'untitled';
}
function sanitizeFileName(n) {
  let s = path.basename(String(n || 'file')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  s = s.replace(/^[. ]+|[. ]+$/g, '').slice(0, 120).replace(/[. ]+$/g, '').toWellFormed();
  return s || 'file';
}
// 题目录全局唯一:重名(其他比赛的同名题、删除时保留下来的现场)自动加 (2)、(3)…,不让操作员停下来改名
function uniqueDir(base, root, self) {
  for (let n = 1; ; n++) {
    const suffix = n > 1 ? ` (${n})` : '', dir = base.slice(0, 80 - suffix.length).replace(/[. ]+$/, '') + suffix, key = dir.toLowerCase();
    if (self && self.dir.toLowerCase() === key) return self.dir;
    if (!store.challenges.some(x => x !== self && x.dir.toLowerCase() === key) && !fs.existsSync(path.join(root, dir))) return dir;
  }
}
const taskRoot = c => c.tasksRoot || TASKS_DIR;
const challengeDir = c => path.join(taskRoot(c), c.dir);
const sessionLogPath = c => path.join(challengeDir(c), 'session.log');

function checkedTaskDir(c, create = false) {
  const original = path.resolve(challengeDir(c));
  if (path.dirname(original) !== path.resolve(taskRoot(c))) throw httpError(403, '题目目录非法');
  if (create) fs.mkdirSync(original, { recursive: true });
  const dir = fs.realpathSync(original), relative = path.relative(fs.realpathSync(taskRoot(c)), dir);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw httpError(403, '题目目录不在 tasks 内');
  // 同层 junction(tasks/A 指向 tasks/B)realpath 仍落在 tasks/ 内,必须比对目录名才能拦住跨题重定向
  const sameName = process.platform === 'win32'
    ? relative.toLowerCase() === String(c.dir).toLowerCase() : relative === String(c.dir);
  if (!sameName) throw httpError(403, '题目目录被重定向到其他目录');
  return dir;
}

function checkedTaskWrite(c, name) {
  const disk = path.join(checkedTaskDir(c), name);
  const entry = fs.lstatSync(disk, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink > 1)) throw httpError(403, '写入目标必须为无链接的普通文件');
  return disk;
}

function checkedTaskFile(c, file) {
  try {
    const dir = checkedTaskDir(c), disk = fs.realpathSync(file);
    for (const [parent, child] of [
      [path.resolve(challengeDir(c)), path.resolve(file)], [dir, disk],
    ]) {
      const relative = path.relative(parent, child);
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw httpError(403, '文件不在题目目录内');
    }
    if (!fs.statSync(disk).isFile()) throw httpError(404, '文件不存在');
    return disk;
  } catch (e) {
    if (e.code === 'ENOENT') throw httpError(404, '文件不存在');
    throw e;
  }
}

function diskLogTail(c) {
  let fd;
  try {
    fd = fs.openSync(checkedTaskFile(c, sessionLogPath(c)), 'r');
    const size = fs.fstatSync(fd).size, tailBytes = 8000 * 3 + 3, offset = Math.max(0, size - tailBytes);
    const bytes = Buffer.alloc(Math.min(size, tailBytes));
    const read = fs.readSync(fd, bytes, 0, bytes.length, offset);
    let start = 0;
    if (offset) while (start < read && (bytes[start] & 0xc0) === 0x80) start++;
    return bytes.subarray(start, read).toString('utf8').slice(-8000).replace(/^[\uDC00-\uDFFF]/, '');
  } catch (e) {
    if (e.status === 404) return '';
    throw e;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// /api/state 每次刷新都会为未跟踪卡片(终态/重启后)读约 24KB 日志尾,
// 路径、文件身份与元数据未变时复用尾部,不重复读取和传输已同步日志
const logTailCache = new Map(); // challengeId → {revision, tail, streamId, logOffset?}
function diskLogTailCached(c) {
  try {
    const file = sessionLogPath(c), st = fs.statSync(file);
    const revision = JSON.stringify([file, st.dev, st.ino, st.ctimeMs, st.mtimeMs, st.size]);
    const hit = logTailCache.get(c.id);
    if (hit?.revision === revision) return hit;
    const tail = diskLogTail(c);
    const entry = { revision, tail, streamId: 'disk-' + rid(16) };
    logTailCache.set(c.id, entry);
    return entry;
  } catch (e) {
    if (e.code === 'ENOENT') { logTailCache.delete(c.id); return { tail: '', streamId: 'disk-missing' }; }
    throw e;
  }
}

function releaseSession(sid, c) {
  const s = sessions.get(sid);
  if (s && c?.sessionId === sid) {
    try {
      const disk = diskLogTailCached(c);
      // Releasing memory must not reset the browser's existing scrollback.
      if (disk.tail === s.rb.tail(8000).replace(/^[\uDC00-\uDFFF]/, '')) { disk.streamId = s.streamId; disk.logOffset = s.rb.total; }
    } catch { logTailCache.delete(c.id); }
  }
  sessions.delete(sid);
}

function mirrorMeta(c) {
  try {
    const board = boardById(c.boardId);
    const meta = {
      title: c.title, board: board ? board.name : c.boardId, desc: c.desc || '',
      contest: c.contest || '', archived: !!c.archived,
      url: c.url || '', extra: c.extra || {}, attachments: c.attachments,
      mode: c.mode, model: c.model, status: c.status, dispatchedAt: c.dispatchedAt || null,
    };
    fs.writeFileSync(checkedTaskWrite(c, 'meta.json'), JSON.stringify(meta, null, 1));
  } catch (e) { console.error('meta.json 写入失败:', e.message); }
}
