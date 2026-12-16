'use strict';
// 导出 WP:把已确认 flag 的题目的 writeup 复制进一个文件夹(「<比赛名>-wp」),每题一个 <方向>-<题目录名>.md。
const fs = require('fs');
const path = require('path');

const WRITEUP = /^(writeup|wp)(?![a-z0-9]).*\.md$/i;
const plainFile = file => { const entry = fs.lstatSync(file, { throwIfNoEntry: false }); return !!entry && entry.isFile() && entry.nlink === 1; };
const plainDirectory = dir => { const entry = fs.lstatSync(dir, { throwIfNoEntry: false }); return !!entry && entry.isDirectory() && !entry.isSymbolicLink(); };
const list = dir => { try { return fs.readdirSync(dir); } catch { return []; } };

// 题目录根 → 远程执行器回收目录(artifacts/remote-*) → artifacts;同一层里 writeup.md 优先,其余取最近修改的
function findWriteup(dir) {
  const artifacts = path.join(dir, 'artifacts');
  const roots = [dir];
  if (plainDirectory(artifacts)) {
    roots.push(...list(artifacts).filter(name => name.startsWith('remote-') && plainDirectory(path.join(artifacts, name)))
      .sort().map(name => path.join(artifacts, name)), artifacts);
  }
  for (const root of roots) {
    const files = list(root).filter(name => WRITEUP.test(name)).map(name => path.join(root, name)).filter(plainFile);
    if (!files.length) continue;
    const exact = files.find(file => path.basename(file).toLowerCase() === 'writeup.md');
    return exact || files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  }
  return null;
}

// challenges: 已筛好的题目;dirOf(c) 返回校验过的题目录(失败则抛错);boardName(c) 返回方向名
function exportWriteups({ challenges, outDir, dirOf, boardName }) {
  const exported = [], missing = [];
  fs.mkdirSync(outDir, { recursive: true });
  for (const c of challenges) {
    const item = { id: c.id, title: c.title, board: boardName(c) };
    try {
      const source = findWriteup(dirOf(c));
      if (!source) { missing.push({ ...item, reason: '题目录里没有 writeup.md' }); continue; }
      const legacyFile = `${item.board.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')}-${c.dir}.md`;
      if (!/^c_[a-z0-9]+$/i.test(c.id)) throw new Error('题目 ID 无效');
      const file = legacyFile.slice(0, -3) + '--' + c.id + '.md', target = path.join(outDir, file);
      if (path.dirname(target) !== outDir) throw new Error('导出位置无效');
      if (fs.lstatSync(target, { throwIfNoEntry: false }) && !plainFile(target)) throw new Error('导出位置已有同名的目录或链接');
      fs.copyFileSync(source, target);
      exported.push({ ...item, file });
    } catch (error) { missing.push({ ...item, reason: String(error.message || error) }); }
  }
  return { exported, missing };
}

module.exports = { findWriteup, exportWriteups };
