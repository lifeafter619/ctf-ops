'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const WRITEUP = /^(writeup|wp)(?![a-z0-9]).*\.md$/i;
const plainFile = file => { const entry = fs.lstatSync(file, { throwIfNoEntry: false }); return !!entry && entry.isFile() && entry.nlink === 1; };
const plainDirectory = dir => { const entry = fs.lstatSync(dir, { throwIfNoEntry: false }); return !!entry && entry.isDirectory() && !entry.isSymbolicLink(); };
const list = dir => { try { return fs.readdirSync(dir); } catch { return []; } };

// 跨目录比较稿件时间,同一时间优先标准文件名,再按根目录、远端回收、artifacts 的顺序。
function findWriteup(dir) {
  const artifacts = path.join(dir, 'artifacts');
  const roots = [dir];
  if (plainDirectory(artifacts)) {
    roots.push(...list(artifacts).filter(name => name.startsWith('remote-') && plainDirectory(path.join(artifacts, name)))
      .sort().map(name => path.join(artifacts, name)), artifacts);
  }
  const files = [];
  for (const root of roots) for (const name of list(root)) {
    if (!WRITEUP.test(name)) continue;
    const file = path.join(root, name);
    if (plainFile(file)) files.push({ file, time: fs.statSync(file).mtimeMs, exact: name.toLowerCase() === 'writeup.md' });
  }
  return files.sort((a, b) => b.time - a.time || b.exact - a.exact)[0]?.file || null;
}

function digest(file) {
  const hash = crypto.createHash('sha256'), buf = Buffer.allocUnsafe(65536), fd = fs.openSync(file, 'r');
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null))) hash.update(buf.subarray(0, n));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function outputDirectory(root, batch) {
  for (const dir of [path.dirname(root), root]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!plainDirectory(dir)) throw new Error('导出位置不是普通目录');
  }
  if (!batch) return root;
  const now = new Date(), stamp = new Date(+now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', '_').replaceAll(':', '');
  const number = list(root).reduce((max, name) => Math.max(max, Number(/^第(\d{1,9})批_/.exec(name)?.[1] || 0)), 0) + 1;
  const dir = path.join(root, `第${String(number).padStart(3, '0')}批_${stamp}`);
  fs.mkdirSync(dir);
  return dir;
}

// 预览不创建目录。历史按比赛和稳定题目 ID 记录,文件移走或改名不影响判定。
function exportWriteups({ challenges, outDir, dirOf, boardName, history = {}, batch = false, preview = false, expected }) {
  const exported = [], missing = [], items = [];
  let dir;
  for (const c of challenges) {
    const key = JSON.stringify([c.contest || '', c.id]), previous = history[key];
    const item = { id: c.id, title: c.title, board: boardName(c), boardId: c.boardId, archived: !!c.archived,
      count: previous?.count || 0, lastAt: previous?.at, lastPath: previous?.path };
    try {
      const source = findWriteup(dirOf(c));
      if (!source) throw new Error('题目录里没有 writeup.md');
      const legacyFile = `${item.board.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')}-${c.dir}.md`;
      if (!/^c_[a-z0-9]+$/i.test(c.id)) throw new Error('题目 ID 无效');
      const file = legacyFile.slice(0, -3) + '--' + c.id + '.md';
      const hash = digest(source);
      // 旧版无回执,只把原合并目录中同名且字节一致的普通文件认作旧版已导出。
      if (!previous) {
        const legacy = path.join(outDir, legacyFile);
        try {
          if (path.dirname(legacy) === outDir && plainDirectory(path.dirname(outDir)) && plainDirectory(outDir)
            && plainFile(legacy) && digest(legacy) === hash) {
            item.legacy = true; item.count = 1; item.lastPath = legacy; item.lastAt = fs.statSync(legacy).mtimeMs;
          }
        } catch { /* 无法确认旧稿时仍允许导出 */ }
      }
      const state = item.legacy || previous?.hash === hash ? 'exported' : previous ? 'updated' : 'new';
      if (preview) { items.push({ ...item, state, hash }); continue; }
      const seen = expected?.[c.id];
      if (expected && (seen?.hash !== hash || seen.archived !== item.archived || seen.count !== item.count))
        throw new Error('稿件、归档或导出状态已变化，请刷新列表');
      dir ||= outputDirectory(outDir, batch);
      const target = path.join(dir, file);
      if (path.dirname(target) !== dir || (fs.lstatSync(target, { throwIfNoEntry: false }) && !plainFile(target)))
        throw new Error('导出位置无效或已有同名的目录或链接');
      const tmp = path.join(dir, '.wp-' + crypto.randomUUID());
      fs.copyFileSync(source, tmp, fs.constants.COPYFILE_EXCL);
      try {
        if (digest(tmp) !== hash) throw new Error('复制过程中稿件已变化，请重试');
        fs.renameSync(tmp, target);
      } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
      history[key] = { count: item.count + 1, at: Date.now(), path: target, batch: batch ? path.basename(dir) : null, hash };
      exported.push({ ...item, file });
    } catch (error) {
      const failed = { ...item, state: 'missing', reason: String(error.message || error) };
      (preview ? items : missing).push(failed);
    }
  }
  return preview ? { items } : { exported, missing, dir: dir || outDir };
}

module.exports = { findWriteup, exportWriteups };
