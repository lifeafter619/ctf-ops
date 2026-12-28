'use strict';
// Durable chunk receipts are separate from card snapshots; large uploads never enter memory whole.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const CHUNK_SIZE = 8 * 1024 * 1024;
// Small files verify inline (keeping finish() synchronous for callers); larger ones stream so completion never blocks.
const SYNC_VERIFY_LIMIT = 16 * 1024 * 1024;
const error = (status, message) => Object.assign(new Error(message), { status });
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function regular(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) throw error(403, 'Upload path must be a regular file');
  return stat;
}
function signature(file) {
  const s = regular(file);
  return s ? [s.size, s.mtimeMs, s.ctimeMs, s.ino].join(':') : '';
}
// Verifies stored bytes against the uploaded chunk manifest regardless of read boundaries (chunks count by byte position).
function chunkVerifier(s) {
  let index = 0, chunkHash = crypto.createHash('sha256'), bytes = 0;
  return {
    update(data) {
      for (let start = 0; start < data.length;) {
        const length = Math.min(data.length - start, CHUNK_SIZE - bytes % CHUNK_SIZE);
        chunkHash.update(data.subarray(start, start + length));
        start += length; bytes += length;
        if (bytes % CHUNK_SIZE === 0 || bytes === s.size) {
          if (chunkHash.digest('hex') !== s.hashes[index++]) throw error(422, 'Stored upload checksum mismatch');
          chunkHash = crypto.createHash('sha256');
        }
      }
    },
    end() {
      if (bytes !== s.size || index !== s.hashes.length) throw error(422, 'Stored upload incomplete during checksum verification');
    },
  };
}
function verifyFileSync(file, s) {
  const verify = chunkVerifier(s), fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, 1024 * 1024));
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) verify.update(buffer.subarray(0, count));
  } finally { fs.closeSync(fd); }
  verify.end();
}
async function verifyFile(file, s) {
  const verify = chunkVerifier(s);
  for await (const data of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) verify.update(data);
  verify.end();
}
class UploadStore {
  constructor(root, active = () => false) { this.root = root; this.active = active; this.sessions = null; this.busy = new Set(); }
  load() {
    if (this.sessions) return;
    fs.mkdirSync(this.root, { recursive: true });
    if (fs.lstatSync(this.root).isSymbolicLink()) throw error(403, 'Unsafe upload directory');
    const sessions = new Map();
    for (const name of fs.readdirSync(this.root)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      try {
        const file = path.join(this.root, name); regular(file);
        const s = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!s || typeof s !== 'object' || s.id + '.json' !== name || !/^c_[a-z0-9_]+$/.test(s.owner) || !path.isAbsolute(s.dir)) throw error(500, 'Invalid saved upload');
        // Older clients could persist a digest wrapped in a singleton array.
        if (Array.isArray(s.hashes) && s.hashes.some(Array.isArray)) s.hashes = s.hashes.map(h => Array.isArray(h) ? String(h) : h);
        this.validate(s, Number.MAX_SAFE_INTEGER);
        if (!Number.isSafeInteger(s.offset) || s.offset < 0 || s.offset > s.size || (s.offset !== s.size && s.offset % CHUNK_SIZE)) throw error(500, 'Invalid upload offset');
        sessions.set(s.id, s);
      } catch (e) {
        // Keep the unreadable receipt on disk for inspection; one corrupt file must not disable every upload.
        console.error('[upload] 忽略损坏的上传凭据 ' + name + ': ' + (e.message || e));
      }
    }
    this.sessions = sessions;
  }
  validate(input, limit) {
    if (!input || typeof input.name !== 'string' || !input.name || input.name.length > 120 || /[\\/\x00]/.test(input.name) || ['.', '..'].includes(input.name)) throw error(400, 'Invalid upload name');
    if (!Number.isSafeInteger(input.size) || input.size < 0 || input.size > limit) throw error(413, 'Attachment exceeds size limit');
    if (!Array.isArray(input.hashes) || input.hashes.length !== Math.ceil(input.size / CHUNK_SIZE) || input.hashes.length > 8192 || input.hashes.some(h => typeof h !== 'string' || !/^[a-f0-9]{64}$/.test(h))) throw error(400, 'Invalid chunk checksums');
  }
  part(s) { return path.join(s.dir, '.upload-' + s.id + '.part'); }
  persist(s) {
    const file = path.join(this.root, s.id + '.json'), tmp = file + '.tmp';
    regular(file); regular(tmp);
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeFileSync(fd, JSON.stringify(s)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  }
  get(owner, id) {
    this.load(); const s = this.sessions.get(id);
    if (!s || s.owner !== owner) throw error(404, 'Upload session not found');
    return s;
  }
  pending(owner) {
    this.load(); return [...this.sessions.values()].filter(s => s.owner === owner && !s.done && !s.cancelled)
      .map(s => ({ id: s.id, name: s.name, size: s.size, offset: s.offset }));
  }
  init(owner, input, dir, limit) {
    this.load(); this.validate(input, limit);
    const sameName = [...this.sessions.values()].filter(s => s.owner === owner && s.name.toLowerCase() === input.name.toLowerCase());
    if (sameName.some(s => this.active(s.id))) throw error(409, 'Same filename has an active upload');
    const id = digest(JSON.stringify([owner, input.name.toLowerCase(), input.size, input.hashes]));
    // After normalizing legacy hashes, keep the ID used by the existing staging file.
    const prior = this.sessions.get(id) || sameName.find(s => !s.cancelled && s.size === input.size && s.hashes.every((h, i) => h === input.hashes[i]));
    if (prior) {
      if (!prior.done && prior.dir !== dir) throw error(409, 'Upload directory changed');
      if (!prior.done) {
        if (prior.signature && !regular(this.part(prior)) && prior.signature !== signature(path.join(dir, prior.name))) {
          fs.closeSync(fs.openSync(this.part(prior), 'wx'));
          prior.offset = 0; delete prior.sha256; delete prior.signature; this.persist(prior);
        }
        return prior;
      }
      if (prior.dir === dir && prior.signature === signature(path.join(dir, prior.name))) return prior;
      this.cancel(prior);
    }
    const all = [...this.sessions.values()], pending = all.filter(s => !s.done && !s.cancelled);
    if (pending.some(s => s.owner === owner && s.name.toLowerCase() === input.name.toLowerCase())) throw error(409, 'Same filename has an unfinished upload; resume or cancel it first');
    if (pending.length >= 128 || pending.filter(s => s.owner === owner).length >= 16 || pending.reduce((n, s) => n + s.size, input.size) > 64 * 1024 ** 3) throw error(503, 'Pending uploads are full; finish or cancel existing uploads');
    // Completed receipts contain no partial bytes and are bounded independently.
    const receipts = all.filter(s => s.done);
    for (const old of receipts.filter((s, i) => !this.active(s.id) && ((s.owner === owner && s.name.toLowerCase() === input.name.toLowerCase()) || i < receipts.length - 127))) this.cancel(old);
    const s = { id, owner, dir, name: input.name, size: input.size, hashes: input.hashes, offset: 0 };
    const file = this.part(s); regular(file);
    // A crash before the first receipt can leave an uncommitted deterministic part.
    const fd = fs.openSync(file, 'w'); fs.closeSync(fd);
    try { this.persist(s); } catch (e) { fs.unlinkSync(file); throw e; }
    this.sessions.set(id, s); return s;
  }
  async run(s, action) {
    if (this.busy.has(s.id)) throw error(409, 'Upload operation already in progress');
    this.busy.add(s.id);
    try { return await action(); } finally { this.busy.delete(s.id); }
  }
  async chunk(s, offset, stream) {
    return this.run(s, async () => {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset % CHUNK_SIZE || offset > s.offset || offset >= s.size) throw error(409, 'Invalid upload offset');
      const length = Math.min(CHUNK_SIZE, s.size - offset), hash = crypto.createHash('sha256');
      const duplicate = offset < s.offset || s.done;
      let file, count = 0;
      if (!duplicate) {
        const stat = regular(this.part(s));
        if (!stat || stat.size < s.offset) throw error(409, 'Partial upload missing; cancel and reselect file');
        file = await fs.promises.open(this.part(s), 'r+');
      }
      try {
        if (file) await file.truncate(s.offset);
        for await (const chunk of stream) {
          count += chunk.length;
          if (count > length) throw error(413, 'Upload chunk exceeds expected length');
          hash.update(chunk);
          if (file) {
            let written = 0;
            while (written < chunk.length) {
              const result = await file.write(chunk, written, chunk.length - written, offset + count - chunk.length + written);
              if (result.bytesWritten <= 0) throw error(500, 'Upload write did not advance');
              written += result.bytesWritten;
            }
          }
        }
        if (count !== length || hash.digest('hex') !== s.hashes[offset / CHUNK_SIZE]) throw error(422, 'Upload chunk checksum mismatch');
        if (file) {
          await file.sync();
          const previous = s.offset; s.offset = offset + count;
          try { this.persist(s); } catch (e) { s.offset = previous; throw e; }
        }
      } catch (e) { if (file) try { await file.truncate(s.offset); } catch {} throw e; }
      finally { if (file) await file.close(); }
      return s;
    });
  }
  // fullHash: only remote synchronization consumes the whole-file digest; chunk verification always runs.
  async install(s, final, fullHash = true) {
    return this.run(s, async () => {
      if (s.offset !== s.size) throw error(409, 'Upload is incomplete');
      if (path.dirname(final) !== s.dir || path.basename(final).toLowerCase() !== s.name.toLowerCase()) throw error(403, 'Invalid upload destination');
      const part = this.part(s), exists = regular(part), source = exists ? part : final;
      const stat = regular(source);
      if (!stat || stat.size !== s.size) throw error(409, 'Upload bytes missing; cancel and reselect file');
      const before = signature(source);
      const hash = fullHash && crypto.createHash('sha256'), verify = chunkVerifier(s);
      for await (const data of fs.createReadStream(source, { highWaterMark: 1024 * 1024 })) {
        if (hash) hash.update(data);
        verify.update(data);
      }
      verify.end();
      if (before !== signature(source)) throw error(409, 'Upload file changed during verification');
      // Persist the identity before rename so a lost response or crash can recover from final bytes.
      if (hash) { s.sha256 = hash.digest('hex'); this.persist(s); }
      regular(final);
      if (exists) await fs.promises.rename(part, final);
      s.signature = signature(final); this.persist(s);
      return s;
    });
  }
  // Content is verified, not only the metadata signature: a same-size overwrite inside one filesystem clock tick keeps
  // size/mtime/ctime/ino identical on coarse-timestamp filesystems. A changed file resets the receipt to zero bytes so a
  // retry must re-upload instead of blessing the replacement.
  finish(s) {
    if (s.size <= SYNC_VERIFY_LIMIT) {
      if (this.busy.has(s.id)) throw error(409, 'Upload operation already in progress');
      this.busy.add(s.id);
      try {
        const file = path.join(s.dir, s.name), before = signature(file);
        if (!s.signature || before !== s.signature) throw this.changedDuringSync(s);
        try { verifyFileSync(file, s); }
        catch (e) { if (e.status === 422) throw this.changedDuringSync(s); throw e; }
        if (signature(file) !== before) throw this.changedDuringSync(s);
        this.complete(s);
      } finally { this.busy.delete(s.id); }
      return;
    }
    return this.run(s, async () => {
      const file = path.join(s.dir, s.name), before = signature(file);
      if (!s.signature || before !== s.signature) throw this.changedDuringSync(s);
      try { await verifyFile(file, s); }
      catch (e) { if (e.status === 422) throw this.changedDuringSync(s); throw e; }
      if (signature(file) !== before) throw this.changedDuringSync(s);
      this.complete(s);
    });
  }
  complete(s) {
    s.done = true;
    try { this.persist(s); } catch (e) { delete s.done; throw e; }
  }
  changedDuringSync(s) {
    try {
      const part = this.part(s);
      if (regular(part)) fs.truncateSync(part, 0); else fs.closeSync(fs.openSync(part, 'wx'));
      s.offset = 0; delete s.sha256; delete s.signature;
      this.persist(s);
    } catch {}
    return error(409, 'Upload file changed during synchronization; reselect it to resume');
  }
  deferCancel(s, cleanup) {
    // Remote cleanup has its own durable backlog. Never evict an unprocessed remote deletion.
    const backlog = [...this.sessions.values()].filter(item => item.cancelled);
    if (backlog.some(item => item.owner === s.owner && item.name === s.name && item.size === s.size
      && item.sha256 === s.sha256 && item.cleanup?.executor === cleanup.executor
      && item.cleanup?.dir === cleanup.dir && item.cleanup?.route === cleanup.route)) return this.cancel(s);
    if (backlog.length >= 256) throw error(503, 'Remote cleanup queue is full; retry cancellation after remote recovery');
    const queued = { ...s, id: crypto.randomBytes(32).toString('hex'), cancelled: true, done: false, cleanup };
    this.persist(queued);
    try { this.cancel(s); }
    catch (e) { fs.unlinkSync(path.join(this.root, queued.id + '.json')); throw e; }
    this.sessions.set(queued.id, queued);
  }
  cancel(s) {
    if (this.busy.has(s.id)) throw error(409, 'Upload operation already in progress');
    const file = this.part(s); if (!s.done && regular(file)) fs.unlinkSync(file);
    fs.unlinkSync(path.join(this.root, s.id + '.json')); this.sessions.delete(s.id);
  }
}
module.exports = { UploadStore, CHUNK_SIZE };
