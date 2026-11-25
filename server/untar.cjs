#!/usr/bin/env node
'use strict';
/**
 * 把 stdin 里的 tar 流解到一个目录里：node untar.cjs <目录>。控制台回收远程产物时把它作为子进程运行。
 *
 * 不用系统 tar 的原因（Windows 自带的 bsdtar 3.8，代码页 936 上实测）：流里的 UTF-8 文件名被当成本地代码页，
 * 中文名解出来是乱码；代码页之外的名字（表情、韩文）解不出来，整次回收以失败退出。Git 带的 GNU tar 没有这些问题，
 * 但 PATH 上排第一的往往不是它。这里自己解，文件名一律按 UTF-8，结果与装了哪个 tar 无关。
 *
 * 只落普通文件和目录。链接、设备等条目跳过；名字里带 ..、Windows 不允许的字符或保留设备名的条目同样跳过。
 * 跳过了多少在 stdout 最后一行报告（JSON）；流损坏或提前结束时以非零码退出。
 */
const fs = require('node:fs'), path = require('node:path');

const BLOCK = 512, HEADER_DATA_LIMIT = 1024 * 1024; // 长文件名、pax 记录这类扩展头的数据上限
const root = path.resolve(process.argv[2] || '');
const input = process.stdin[Symbol.asyncIterator]();
let pending = Buffer.alloc(0);

async function fill() {
  const { value, done } = await input.next();
  if (done) return false;
  pending = pending.length ? Buffer.concat([pending, value]) : value;
  return true;
}
async function take(size) {
  while (pending.length < size) if (!await fill()) return null;
  const out = pending.subarray(0, size);
  pending = pending.subarray(size);
  return out;
}
// 条目数据按到达的块交给 write，随后跳过补齐到 512 的填充
async function body(size, write) {
  for (let left = size; left > 0;) {
    if (!pending.length && !await fill()) throw new Error('产物流提前结束');
    const piece = pending.subarray(0, Math.min(left, pending.length));
    pending = pending.subarray(piece.length); left -= piece.length;
    write?.(piece);
  }
  const padding = (BLOCK - size % BLOCK) % BLOCK;
  if (padding && !await take(padding)) throw new Error('产物流提前结束');
}

const field = (block, start, length) => { const end = block.indexOf(0, start); return block.toString('utf8', start, end < 0 || end > start + length ? start + length : end); };
function number(block, start, length) {
  if (block[start] & 0x80) { // GNU 的二进制写法，用于八进制放不下的值（超过 8 GiB 的文件）
    let value = 0;
    for (let i = start + 1; i < start + length; i++) value = value * 256 + block[i];
    return value;
  }
  const value = parseInt(field(block, start, length).trim() || '0', 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('产物流损坏：条目头里的数值非法');
  return value;
}
function checksumOk(block) {
  let sum = 8 * 32; // 校验和字段本身按 8 个空格计
  for (let i = 0; i < BLOCK; i++) if (i < 148 || i >= 156) sum += block[i];
  return sum === parseInt(field(block, 148, 8).trim() || '-1', 8);
}
// pax 扩展头："长度 键=值\n" 逐条排列，长度含整条记录
function paxRecords(data) {
  const records = Object.create(null);
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(32, at), length = space < 0 ? 0 : Number(data.toString('latin1', at, space));
    if (!(length > 0) || at + length > data.length) break;
    const record = data.toString('utf8', space + 1, at + length - 1), equals = record.indexOf('=');
    if (equals > 0) records[record.slice(0, equals)] = record.slice(equals + 1);
    at += length;
  }
  return records;
}
function applyPax(target, records, globalPax) {
  for (const [key, value] of Object.entries(records)) {
    if (value === '') { delete target[key]; if (globalPax) delete globalPax[key]; }
    else target[key] = value;
  }
}
// 条目名 → 目标目录内的路径；'' 表示目录本身，null 表示不能落到本机
function localPath(name) {
  const parts = name.split('/').filter(part => part && part !== '.');
  if (!parts.length) return '';
  for (const part of parts) {
    if (part === '..' || /[<>:"|?*\\\x00-\x1f]/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) return null;
  }
  return path.join(root, ...parts);
}
// 上一次回收留下的只读文件（解包出的 git 对象等）照常覆盖
function openForWrite(file) {
  try { return fs.openSync(file, 'w'); }
  catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
    fs.chmodSync(file, 0o666);
    return fs.openSync(file, 'w');
  }
}

async function main() {
  if (!process.argv[2] || !fs.statSync(root).isDirectory()) throw new Error('用法：node untar.cjs <已存在的目录>');
  let longName = null, pax = Object.create(null), globalPax = Object.create(null), files = 0, skipped = 0, ended = false;
  const examples = [];
  const recordSkipped = (name, reason) => {
    skipped++;
    if (examples.length < 5) examples.push(`${name}（${reason}）`);
  };
  for (let block; (block = await take(BLOCK));) {
    if (block.every(byte => byte === 0)) { ended = true; break; } // 归档以全零块结尾
    if (!checksumOk(block)) throw new Error('产物流损坏：条目头校验和不符（远端登录脚本往标准输出里写了内容时也会这样）');
    const type = String.fromCharCode(block[156] || 48);
    if ('LKxg'.includes(type)) { // 作用于下一个条目的扩展头
      const size = number(block, 124, 12), chunks = [];
      if (size > HEADER_DATA_LIMIT) throw new Error('产物流损坏：扩展头过大');
      await body(size, piece => chunks.push(Buffer.from(piece)));
      const data = Buffer.concat(chunks);
      if (type === 'L') longName = data.toString('utf8').replace(/\0+$/, '');
      else if (type === 'x') applyPax(pax, paxRecords(data), globalPax);
      else if (type === 'g') applyPax(globalPax, paxRecords(data));
      continue;
    }
    const ustar = block.toString('latin1', 257, 263) === 'ustar\0', prefix = ustar ? field(block, 345, 155) : '';
    const name = pax.path ?? longName ?? globalPax.path ?? (prefix ? prefix + '/' : '') + field(block, 0, 100);
    const sizeValue = pax.size ?? globalPax.size;
    const mtimeValue = pax.mtime ?? globalPax.mtime;
    const size = sizeValue === undefined ? number(block, 124, 12) : Number(sizeValue);
    const mtime = mtimeValue === undefined ? number(block, 136, 12) : Number(mtimeValue);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('产物流损坏：条目大小非法');
    longName = null; pax = Object.create(null);
    const directory = type === '5' || ((type === '0' || type === '7') && name.endsWith('/'));
    const supported = directory || type === '0' || type === '7';
    const target = supported ? localPath(name) : null;
    let fd;
    if (target === null) recordSkipped(name, supported ? '名字不能用于本机' : '不是普通文件');
    else try {
      if (directory) { if (target) fs.mkdirSync(target, { recursive: true }); }
      else if (target) { fs.mkdirSync(path.dirname(target), { recursive: true }); fd = openForWrite(target); }
    } catch (error) {
      if (!['EINVAL', 'ENAMETOOLONG'].includes(error.code)) throw error;
      recordSkipped(name, error.code);
    }
    try {
      await body(size, fd === undefined ? null : piece => { for (let at = 0; at < piece.length;) at += fs.writeSync(fd, piece, at); });
      if (fd !== undefined) { if (Number.isFinite(mtime) && mtime > 0) fs.futimesSync(fd, mtime, mtime); files++; }
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  if (!ended) throw new Error('产物流提前结束');
  while (await fill()) pending = Buffer.alloc(0); // 读完结尾的填充再退出：提前关闭管道会让上游以写入错误收场
  process.stdout.write(JSON.stringify({ files, skipped, examples }) + '\n');
}

main().catch(error => { console.error('[untar]', error.message || error); process.exit(2); });
