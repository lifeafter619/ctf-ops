'use strict';
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const fs = require('node:fs'), path = require('node:path');
const digest = value => createHash('sha256').update(value).digest('hex');
const statuses = new Set(['unknown', 'pending', 'correct', 'incorrect', 'already_solved', 'error', 'rate_limited']);
class SubmissionJournal {
  constructor(directory, scope, { now = Date.now, limit = 20000 } = {}) {
    fs.mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(path.join(directory, 'submissions.sqlite'));
    this.scope = digest(scope); this.now = now; this.limit = limit;
    try {
      this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS receipts (
          scope TEXT NOT NULL, challenge TEXT NOT NULL, candidate TEXT NOT NULL,
          status TEXT NOT NULL, submission TEXT, updated INTEGER NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(scope, challenge, candidate));
        CREATE INDEX IF NOT EXISTS receipt_submission ON receipts(scope, challenge, submission);`);
    } catch (error) { this.close(); throw error; }
  }
  close() { if (this.db) { this.db.close(); this.db = null; } }
  view(row) {
    if (!row) return null;
    return { id: row.challenge, candidateHash: row.candidate, status: row.status, updatedAt: row.updated,
      ...(row.submission ? { submissionId: row.submission } : {}),
      ...(row.retry_at > this.now() ? { retryAfter: Math.ceil((row.retry_at - this.now()) / 1000) } : {}) };
  }
  reserve(id, flag) {
    const candidate = digest(flag);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old = this.db.prepare('SELECT * FROM receipts WHERE scope=? AND challenge=? AND candidate=?').get(this.scope, id, candidate);
      if (old && (old.submission || !(old.status === 'error' || old.status === 'rate_limited' && old.retry_at <= this.now()))) {
        this.db.exec('COMMIT'); return { owned: false, receipt: this.view(old) };
      }
      if (!old && this.db.prepare('SELECT COUNT(*) AS n FROM receipts').get().n >= this.limit) throw new Error('Submission journal capacity reached; existing receipts remain readable');
      this.db.prepare(`INSERT INTO receipts VALUES(?,?,?,'unknown',NULL,?,0)
        ON CONFLICT(scope,challenge,candidate) DO UPDATE SET status='unknown',submission=NULL,updated=excluded.updated,retry_at=0`)
        .run(this.scope, id, candidate, this.now());
      this.db.exec('COMMIT'); return { owned: true };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  update(id, flag, result) { return this.write(id, digest(flag), result); }
  write(id, candidate, result) {
    if (!statuses.has(result.status)) throw new Error('Invalid submission status');
    if (result.submissionId != null && (typeof result.submissionId !== 'string' || result.submissionId.length > 512)) throw new Error('Invalid submission identity');
    const retry = result.status === 'rate_limited' ? Math.max(1, Number(result.retryAfter) || 60) : 0;
    if (retry && !Number.isSafeInteger(Math.ceil(this.now() + retry * 1000))) throw new Error('Invalid retry deadline; reservation retained');
    // Platform messages can echo flags or credentials; persist only structured receipt fields.
    this.db.prepare("UPDATE receipts SET status=?,submission=COALESCE(?,submission),updated=?,retry_at=? WHERE scope=? AND challenge=? AND candidate=? AND status NOT IN ('correct','incorrect','already_solved')")
      .run(result.status, result.submissionId ?? null, this.now(), retry ? this.now() + retry * 1000 : 0, this.scope, id, candidate);
  }
  find(id, submission) { return this.view(this.db.prepare('SELECT * FROM receipts WHERE scope=? AND challenge=? AND submission=?').get(this.scope, id, submission)); }
  updateSubmission(id, submission, result) {
    const prior = this.find(id, submission);
    if (prior) this.write(id, prior.candidateHash, { ...result, submissionId: submission });
  }
  list({ limit = 50, offset = 0 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid journal limit or offset');
    return this.db.prepare('SELECT * FROM receipts WHERE scope=? ORDER BY updated DESC,challenge,candidate LIMIT ? OFFSET ?')
      .all(this.scope, limit, offset).map(row => this.view(row));
  }
}
module.exports = { SubmissionJournal };
