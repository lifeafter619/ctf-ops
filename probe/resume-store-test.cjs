'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const modulePath = path.join(__dirname, '../upload-store.cjs');
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
function fixture(t) {
  assert.ok(fs.existsSync(modulePath), 'persistent resumable upload store must exist');
  const { UploadStore, CHUNK_SIZE } = require(modulePath);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-resume-'));
  const dir = path.join(root, 'task'); fs.mkdirSync(dir);
  t.after(() => { assert.ok(path.basename(root).startsWith('ctf-resume-')); fs.rmSync(root, { recursive: true, force: true }); });
  const make = () => new UploadStore(path.join(root, 'uploads'));
  const input = (name, parts) => ({ name, size: parts.reduce((n, b) => n + b.length, 0), hashes: parts.map(hash) });
  return { make, dir, input, chunk: CHUNK_SIZE };
}
test('verified chunks survive restart, retry acknowledgement and interrupted tail', async t => {
  const f = fixture(t), first = Buffer.alloc(f.chunk, 11), last = Buffer.from('tail');
  let store = f.make(), s = store.init('c_fixture', f.input('input.bin', [first, last]), f.dir, 2 ** 32);
  await store.chunk(s, 0, Readable.from(first));
  fs.appendFileSync(store.part(s), 'uncommitted tail');
  store = f.make(); s = store.get('c_fixture', s.id);
  assert.equal(s.offset, first.length);
  await store.chunk(s, 0, Readable.from(first));
  assert.equal(s.offset, first.length, 'lost acknowledgement must not append duplicate data');
  await store.chunk(s, s.offset, Readable.from(last));
  const final = path.join(f.dir, 'input.bin');
  await store.install(s, final);
  assert.equal(hash(fs.readFileSync(final)), hash(Buffer.concat([first, last])));
  store = f.make(); s = store.get('c_fixture', s.id);
  await store.install(s, final); // Lost response after rename must remain recoverable.
  store.finish(s); assert.equal(store.pending('c_fixture').length, 0);
});
test('install verifies chunk boundaries independently of disk read sizes', async t => {
  const f = fixture(t), store = f.make(), first = Buffer.alloc(f.chunk, 11), last = Buffer.from('tail');
  const s = store.init('c_fixture', f.input('input.bin', [first, last]), f.dir, 2 ** 32);
  await store.chunk(s, 0, Readable.from(first));
  await store.chunk(s, first.length, Readable.from(last));
  const read = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (file, options) => read(file, { ...options, highWaterMark: 1024 * 1024 - 1 }));
  const final = path.join(f.dir, s.name);
  await store.install(s, final);
  assert.equal(s.sha256, hash(Buffer.concat([first, last])));
  assert.equal(hash(fs.readFileSync(final)), s.sha256);
});

test('invalid checksum types do not create an unfinished upload', t => {
  const f = fixture(t), store = f.make(), input = f.input('input.bin', [Buffer.from('one')]);
  input.hashes = [input.hashes];
  assert.throws(() => store.init('c_fixture', input, f.dir, 100), error => error.status === 400);
  assert.deepEqual(store.pending('c_fixture'), []);
});

test('an older receipt with a wrapped checksum can still be resumed after restart', async t => {
  const f = fixture(t), store = f.make(), data = Buffer.from('one');
  const input = f.input('input.bin', [data]), owner = 'c_fixture', hashes = [input.hashes];
  const id = hash(JSON.stringify([owner, input.name, input.size, hashes]));
  store.load();
  const receipt = { ...input, owner, dir: f.dir, id, hashes, offset: 0 };
  store.persist(receipt);
  fs.writeFileSync(store.part(receipt), '');
  const reopened = f.make(), s = reopened.init(owner, input, f.dir, 100);
  assert.equal(s.id, id, 'reselecting the original file reuses its staged bytes');
  await reopened.chunk(s, 0, Readable.from(data));
  await reopened.install(s, path.join(f.dir, s.name));
  reopened.finish(s);
  assert.deepEqual(reopened.pending(owner), []);
});

test('corrupt chunks preserve old bytes and same-name content requires explicit cancel', async t => {
  const f = fixture(t), store = f.make(), final = path.join(f.dir, 'input.bin'); fs.writeFileSync(final, 'old');
  const s = store.init('c_fixture', f.input('input.bin', [Buffer.from('new')]), f.dir, 2 ** 32);
  assert.throws(() => store.init('c_fixture', f.input('INPUT.bin', [Buffer.from('bad')]), f.dir, 2 ** 32), /unfinished/i);
  await assert.rejects(store.chunk(s, 0, Readable.from('bad')), /checksum/i);
  assert.equal(s.offset, 0); assert.equal(fs.readFileSync(final, 'utf8'), 'old');
  store.cancel(s); assert.equal(store.pending('c_fixture').length, 0);
  assert.equal(fs.existsSync(store.part(s)), false);
});
test('different files transfer concurrently and empty attachments complete', async t => {
  const f = fixture(t), store = f.make();
  const sessions = [Buffer.from('one'), Buffer.from('two')].map((b, i) => [store.init('c_fixture', f.input(i + '.bin', [b]), f.dir, 2 ** 32), b]);
  await Promise.all(sessions.map(([s, b]) => store.chunk(s, 0, Readable.from(b))));
  for (const [s, b] of sessions) { await store.install(s, path.join(f.dir, s.name)); assert.equal(fs.readFileSync(path.join(f.dir, s.name)).toString(), b.toString()); }
  const empty = store.init('c_fixture', f.input('empty.bin', []), f.dir, 2 ** 32);
  await store.install(empty, path.join(f.dir, 'empty.bin')); assert.equal(fs.statSync(path.join(f.dir, 'empty.bin')).size, 0);
});
test('finished receipts invalidate after overwrite and orphan staging can restart', async t => {
  const f = fixture(t), store = f.make(), input = f.input('input.bin', [Buffer.from('one')]);
  let s = store.init('c_fixture', input, f.dir, 2 ** 32);
  await store.chunk(s, 0, Readable.from('one')); await store.install(s, path.join(f.dir, s.name)); store.finish(s);
  fs.writeFileSync(path.join(f.dir, s.name), 'different');
  s = store.init('c_fixture', input, f.dir, 2 ** 32);
  assert.equal(s.offset, 0); assert.equal(!!s.done, false);
  const part = store.part(s); store.cancel(s); fs.writeFileSync(part, 'orphan');
  s = store.init('c_fixture', input, f.dir, 2 ** 32);
  assert.equal(fs.statSync(part).size, 0); assert.equal(s.offset, 0);
});
test('truncation during verification preserves the previous final file', async t => {
  const f = fixture(t), store = f.make(), s = store.init('c_fixture', f.input('input.bin', [Buffer.from('new')]), f.dir, 2 ** 32);
  const final = path.join(f.dir, s.name); fs.writeFileSync(final, 'old');
  await store.chunk(s, 0, Readable.from('new'));
  const read = fs.createReadStream;
  fs.createReadStream = (file, options) => { if (file === store.part(s)) fs.truncateSync(file); return read(file, options); };
  try { await assert.rejects(store.install(s, final), /checksum|incomplete/i); }
  finally { fs.createReadStream = read; }
  assert.equal(fs.readFileSync(final, 'utf8'), 'old');
});
test('completed receipt does not block the same file after a task directory moves', async t => {
  const f = fixture(t), store = f.make(), input = f.input('input.bin', [Buffer.from('one')]);
  const s = store.init('c_fixture', input, f.dir, 2 ** 32);
  await store.chunk(s, 0, Readable.from('one')); await store.install(s, path.join(f.dir, s.name)); store.finish(s);
  fs.renameSync(f.dir, f.dir + '-renamed');
  assert.equal(store.init('c_fixture', input, f.dir + '-renamed', 2 ** 32).offset, 0);
});
test('final file changes during synchronization are not blessed by completion', async t => {
  const f = fixture(t), store = f.make(), input = f.input('input.bin', [Buffer.from('old')]);
  const s = store.init('c_fixture', input, f.dir, 2 ** 32);
  await store.chunk(s, 0, Readable.from('old')); await store.install(s, path.join(f.dir, s.name));
  fs.writeFileSync(path.join(f.dir, s.name), 'new');
  assert.throws(() => store.finish(s), /changed/i);
  assert.equal(store.init('c_fixture', input, f.dir, 2 ** 32).offset, 0);
});

test('local installs skip the whole-file digest but still verify every stored chunk', async t => {
  const f = fixture(t), store = f.make(), data = Buffer.from('bytes');
  const s = store.init('c_fixture', f.input('input.bin', [data]), f.dir, 2 ** 32), final = path.join(f.dir, s.name);
  await store.chunk(s, 0, Readable.from(data));
  fs.writeFileSync(store.part(s), 'BYTES');
  await assert.rejects(store.install(s, final, false), /checksum/i);
  fs.writeFileSync(store.part(s), data);
  await store.install(s, final, false);
  assert.equal(s.sha256, undefined, 'only remote synchronization needs the whole-file digest');
  assert.equal(fs.readFileSync(final, 'utf8'), 'bytes');
  await store.install(s, final);
  assert.equal(s.sha256, hash(data), 'the default still records the digest for remote synchronization');
  store.finish(s);
});

test('zero progress writes fail promptly and allow upload retry', async t => {
  const f = fixture(t), store = f.make(), data = Buffer.from('bytes');
  const s = store.init('c_fixture', f.input('input.bin', [data]), f.dir, 2 ** 32);
  const open = fs.promises.open;
  let calls = 0, closed = false;
  fs.promises.open = async (...args) => {
    const handle = await open(...args);
    return {
      truncate: (...args) => handle.truncate(...args),
      write: async () => { if (++calls > 1) throw new Error('test stopped repeated zero writes'); return { bytesWritten: 0 }; },
      close: async () => { closed = true; await handle.close(); },
    };
  };
  try { await assert.rejects(store.chunk(s, 0, Readable.from(data)), /write did not advance/i); }
  finally { fs.promises.open = open; }
  assert.equal(calls, 1); assert.equal(closed, true); assert.equal(store.busy.size, 0); assert.equal(s.offset, 0);
  await store.chunk(s, 0, Readable.from(data));
  assert.equal(s.offset, data.length);
});

test('chunk initialization failure closes its file and releases the upload lock', async t => {
  const f = fixture(t), store = f.make(), data = Buffer.from('bytes');
  const s = store.init('c_fixture', f.input('input.bin', [data]), f.dir, 2 ** 32);
  const open = fs.promises.open, handles = [];
  let closed = 0;
  fs.promises.open = async (...args) => {
    const handle = await open(...args); handles.push(handle);
    return {
      truncate: async () => { throw new Error('fixture truncate failure'); },
      close: async () => { closed++; await handle.close(); },
    };
  };
  try {
    await assert.rejects(store.chunk(s, 0, Readable.from(data)), /fixture truncate failure/);
    assert.equal(closed, 1, 'initialization failure must immediately close the opened file');
    assert.equal(store.busy.size, 0);
    assert.equal(s.offset, 0);
  } finally {
    fs.promises.open = open;
    for (const handle of handles) await handle.close();
  }
  await store.chunk(s, 0, Readable.from(data));
  assert.equal(s.offset, data.length, 'retry must work after initialization recovers');
});

test('a corrupt saved receipt is skipped without breaking the rest of the store', t => {
  const f = fixture(t), store = f.make(), input = f.input('input.bin', [Buffer.from('one')]);
  const valid = store.init('c_fixture', input, f.dir, 2 ** 32);
  const uploads = path.join(f.dir, '..', 'uploads');
  const brokenName = 'a'.repeat(64) + '.json', invalidName = 'b'.repeat(64) + '.json';
  fs.writeFileSync(path.join(uploads, brokenName), '{"id": "truncated');
  fs.writeFileSync(path.join(uploads, invalidName), JSON.stringify({
    id: 'b'.repeat(64), owner: 'c_fixture', dir: f.dir, name: 'bad.bin', size: 1, hashes: ['not-a-hash'], offset: 0,
  }));
  const reopened = f.make(), errors = [], original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try { assert.doesNotThrow(() => reopened.load()); }
  finally { console.error = original; }
  assert.equal(errors.length, 2, 'each unreadable receipt is logged');
  assert.ok(errors.some(line => line.includes(brokenName)) && errors.some(line => line.includes(invalidName)));
  assert.equal(reopened.get('c_fixture', valid.id).name, 'input.bin');
  assert.deepEqual(reopened.pending('c_fixture').map(item => item.name), ['input.bin']);
  assert.ok(fs.existsSync(path.join(uploads, brokenName)), 'the unreadable receipt stays on disk for inspection');
  const next = reopened.init('c_fixture', f.input('other.bin', [Buffer.from('two')]), f.dir, 1024);
  assert.equal(next.offset, 0);
  assert.equal(reopened.pending('c_fixture').length, 2, 'new uploads still work after skipping corrupt receipts');
});

test('large uploads stream content verification during completion', async t => {
  const f = fixture(t), store = f.make();
  const parts = [Buffer.alloc(f.chunk, 7), Buffer.alloc(f.chunk, 9), Buffer.from('x')]; // 16 MiB + 1 byte: above the inline limit
  const input = f.input('big.bin', parts), final = path.join(f.dir, 'big.bin');
  const upload = async s => {
    for (let i = 0; i < parts.length; i++) await store.chunk(s, i * f.chunk, Readable.from(parts[i]));
    await store.install(s, final, false);
  };
  let s = store.init('c_fixture', input, f.dir, 2 ** 32);
  await upload(s);
  const fd = fs.openSync(final, 'r+'); fs.writeSync(fd, Buffer.from([0]), 0, 1, 0); fs.closeSync(fd); // same size, in place
  await assert.rejects(store.finish(s), /changed/i);
  assert.deepEqual([s.offset, !!s.done, store.pending('c_fixture').length], [0, false, 1], 'a changed file resets the receipt');
  await upload(s);
  await store.finish(s);
  assert.deepEqual([s.done, store.pending('c_fixture').length, s.offset], [true, 0, s.size]);
});
