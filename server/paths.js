'use strict';
// 题目录与文件路径:清洗、唯一目录名、越界与链接校验、日志尾读取
// ---------------------------------------------------------------------------
// 磁盘路径工具
// ---------------------------------------------------------------------------
// 题目录名不留表情和不可见字符,题名照常显示。留着的后果:Windows 自带的 tar 按本地代码页取参数,进不了带表情的目录(实测 could not chdir);
// 远程执行器的名字白名单不接受表情,派发前就被拒绝;零宽字符和变体选择符看不见,照着路径敲不出来。
// 孤立的代理项(\p{Cs})和它在入口被换成的 U+FFFD 一并去掉;各种 Unicode 空白(全角空格、不换行空格、行分隔符)统一成一个普通空格
const DIR_UNSAFE = new RegExp(`[${EMOJI_CHARS}\\p{Cs}\\uFFFD]`, 'gu');
function sanitizeTitle(t) {
  // 全角引号在 Windows 合法,但会进题目录名并被远程同步拒绝(2026-11 实战:「Am-…-“扫描幽灵”」卡上传),
  // 建题时直接剥掉,已存在的目录不受影响(改名才重算)
  let s = String(t || '').replace(DIR_UNSAFE, '').replace(/[“”„‟«»「」『』]/g, '').replace(/\p{Z}+/gu, ' ').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  s = clipText(s.replace(/^[. ]+|[. ]+$/g, ''), 80).trim().replace(/[. ]+$/g, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)) s = '_' + s;
  return s || 'untitled';
}
// 题目录全局唯一:重名(其他比赛的同名题、删除时保留下来的现场)自动加 (2)、(3)…,不让操作员停下来改名
function uniqueDir(base, root, self) {
  for (let n = 1; ; n++) {
    const suffix = n > 1 ? ` (${n})` : '', dir = clipText(base, 80 - suffix.length).replace(/[. ]+$/, '') + suffix, key = dir.toLowerCase();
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

// Keep recent tail text bounded; revision metadata lets synced clients avoid rereading evicted tails.
const LOG_TAIL_CACHE_CHAR_LIMIT = 256 * 1024, LOG_TAIL_CACHE_ENTRY_LIMIT = 128, LOG_TAIL_CACHE_META_LIMIT = 2048;
const logTailCache = new Map(); // challengeId → {revision, tail?, streamId, logOffset?}
const logTailTextCache = new Map(); // LRU containing only entries whose tail is retained
let logTailCacheChars = 0;
function dropCachedLogTail(id, entry = logTailCache.get(id)) {
  if (entry?.tail !== undefined) { logTailCacheChars -= entry.tail.length; entry.tail = undefined; }
  logTailTextCache.delete(id);
}
function deleteLogTailCache(id) {
  dropCachedLogTail(id);
  logTailCache.delete(id);
}
function trimLogTailCache() {
  while (logTailCacheChars > LOG_TAIL_CACHE_CHAR_LIMIT || logTailTextCache.size > LOG_TAIL_CACHE_ENTRY_LIMIT) {
    const oldest = logTailTextCache.entries().next().value;
    if (!oldest) break;
    dropCachedLogTail(oldest[0], oldest[1]);
  }
  while (logTailCache.size > LOG_TAIL_CACHE_META_LIMIT) {
    const oldest = logTailCache.keys().next().value;
    if (oldest === undefined) break;
    deleteLogTailCache(oldest);
  }
}
function diskLogTailCached(c, known) {
  try {
    const raw = sessionLogPath(c), st = fs.statSync(raw), file = checkedTaskFile(c, raw);
    const revision = JSON.stringify([file, st.dev, st.ino, st.ctimeMs, st.mtimeMs, st.size]);
    let entry = logTailCache.get(c.id);
    if (entry?.revision !== revision) {
      deleteLogTailCache(c.id);
      entry = { revision, tail: undefined, streamId: 'disk-' + rid(16) };
    } else {
      logTailCache.delete(c.id); // Refresh metadata LRU position.
    }
    logTailCache.set(c.id, entry);
    if (known?.streamId === entry.streamId && entry.logOffset !== undefined && known.offset >= entry.logOffset) {
      dropCachedLogTail(c.id, entry);
      trimLogTailCache();
      return entry;
    }
    if (entry.tail === undefined) {
      entry.tail = diskLogTail(c);
      entry.logOffset ??= entry.tail.length;
      logTailCacheChars += entry.tail.length;
    }
    logTailTextCache.delete(c.id);
    logTailTextCache.set(c.id, entry);
    trimLogTailCache();
    return entry;
  } catch (e) {
    if (e.code === 'ENOENT' || e.status === 404) { deleteLogTailCache(c.id); return { tail: '', streamId: 'disk-missing', logOffset: 0 }; }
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
    } catch { deleteLogTailCache(c.id); }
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
