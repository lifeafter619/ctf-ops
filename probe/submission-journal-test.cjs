'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { SubmissionJournal } = require('../linkers/submission-journal.cjs');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-receipts-')), opened = [];
  t.after(() => { for (const j of opened) j.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, open(scope = 'fixture', options = {}) { const j = new SubmissionJournal(dir, scope, options); opened.push(j); return j; } };
}
test('reservation survives a crash boundary and two owners cannot submit twice', t => {
  const f = fixture(t), a = f.open(), b = f.open();
  assert.equal(a.reserve('1', 'flag{secret}').owned, true);
  assert.equal(b.reserve('1', 'flag{secret}').owned, false);
  a.close(); const c = f.open();
  assert.equal(c.reserve('1', 'flag{secret}').receipt.status, 'unknown');
  assert.equal(c.reserve('2', 'flag{secret}').owned, true);
  assert.equal(f.open('another-account').reserve('1', 'flag{secret}').owned, true);
  assert.equal(c.reserve('1', ' flag{secret} ').owned, true, 'hash the exact submitted bytes');
});
test('pending receipt and explicit verdict survive reopen without plaintext credentials or flags', t => {
  const f = fixture(t), a = f.open(); a.reserve('1', 'flag{private}');
  a.update('1', 'flag{private}', { status: 'pending', submissionId: '42', message: 'echo flag{private}' });
  a.close(); const b = f.open();
  assert.equal(b.find('1', '42').status, 'pending');
  b.updateSubmission('1', '42', { status: 'correct' });
  assert.equal(b.reserve('1', 'flag{private}').receipt.status, 'correct');
  assert.equal(b.list({ limit: 1 }).length, 1);
  b.close();
  for (const name of fs.readdirSync(f.dir)) assert.equal(fs.readFileSync(path.join(f.dir, name)).includes(Buffer.from('flag{private}')), false);
});
test('errors can retry, rate limits wait and limits preserve old receipts', t => {
  let at = 1000; const f = fixture(t), j = f.open('limited', { now: () => at, limit: 2 });
  j.reserve('1', 'candidate'); j.update('1', 'candidate', { status: 'rate_limited', retryAfter: 5 });
  assert.equal(j.reserve('1', 'candidate').owned, false); at = 6000;
  assert.equal(j.reserve('1', 'candidate').owned, true);
  j.update('1', 'candidate', { status: 'error' }); assert.equal(j.reserve('1', 'candidate').owned, true);
  j.reserve('2', 'next'); assert.throws(() => j.reserve('3', 'full'), /capacity/);
  assert.equal(j.reserve('2', 'next').owned, false);
  assert.throws(() => j.list({ limit: 101 }), /limit/);
});
test('unavailable storage fails before granting a reservation', t => {
  const f = fixture(t); fs.writeFileSync(path.join(f.dir, 'file'), 'not a directory');
  assert.throws(() => new SubmissionJournal(path.join(f.dir, 'file'), 'scope'));
});
test('accepted submission followed by query error remains reserved', t => {
  const f = fixture(t), j = f.open(); j.reserve('1', 'candidate');
  j.update('1', 'candidate', { status: 'pending', submissionId: 'accepted' });
  j.updateSubmission('1', 'accepted', { status: 'error' }); j.close();
  assert.equal(f.open().reserve('1', 'candidate').owned, false);
});

test('late polling results cannot overwrite a final verdict', t => {
  const j = fixture(t).open(); j.reserve('1', 'candidate');
  j.update('1', 'candidate', { status: 'correct', submissionId: 'accepted' });
  j.updateSubmission('1', 'accepted', { status: 'pending' });
  assert.equal(j.find('1', 'accepted').status, 'correct');
});

test('platform cooldown longer than a day is never shortened', t => {
  let at = 1000; const j = fixture(t).open('long-cooldown', { now: () => at });
  j.reserve('1', 'candidate'); j.update('1', 'candidate', { status: 'rate_limited', retryAfter: 172800 });
  at += 86401000; assert.equal(j.reserve('1', 'candidate').owned, false);
  at += 86400000; assert.equal(j.reserve('1', 'candidate').owned, true);
});
