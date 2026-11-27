'use strict';
const fs = require('node:fs'), path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { ERROR_CODES, fault, need, validateArgs, cursor, sequence } = require('./contract-v1.cjs');
const LIMITS = { sessions: 100, requests: 10000, events: 2000 };

class MockStore {
  constructor(directory) {
    need(typeof directory === 'string' && path.isAbsolute(directory), 'INVALID_ARGUMENT');
    try {
      fs.mkdirSync(directory, { recursive: true });
      this.db = new DatabaseSync(path.join(directory, 'provider.sqlite'), { timeout: 50 });
      this.db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE');
      need(this.db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete', 'STORE_FAILURE');
      const version = this.db.prepare('PRAGMA user_version').get().user_version;
      need(version === 0 || version === 1, 'STORE_FAILURE');
      if (version === 0) {
        need(this.db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get().n === 0, 'STORE_FAILURE');
        this.db.exec(`
          CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(session_id, seq));
          CREATE TABLE requests (id TEXT PRIMARY KEY, hash TEXT NOT NULL, receipt TEXT NOT NULL);
          PRAGMA user_version=1;
        `);
        this.db.prepare('INSERT INTO metadata VALUES (?, ?)').run('providerId', randomUUID());
      }
      // Existing databases must keep their identity and receipts; missing schema is not a fresh store.
      this.db.prepare('SELECT id, data FROM sessions LIMIT 0').all();
      this.db.prepare('SELECT session_id, seq, data FROM events LIMIT 0').all();
      this.db.prepare('SELECT id, hash, receipt FROM requests LIMIT 0').all();
      this.providerId = this.db.prepare('SELECT value FROM metadata WHERE key=?').get('providerId').value;
      need(typeof this.providerId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(this.providerId), 'STORE_FAILURE');
      this.db.exec('COMMIT');
      this.recover('provider_restart');
    } catch {
      try { this.db?.close(); } catch {}
      throw fault('STORE_FAILURE');
    }
  }
  read(fn) {
    try { return fn(); } catch (error) { if (ERROR_CODES.has(error.code)) throw error; throw fault('STORE_FAILURE'); }
  }
  transaction(fn) {
    return this.read(() => {
      this.db.exec('BEGIN EXCLUSIVE');
      try { const result = fn(); this.db.exec('COMMIT'); return result; }
      catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
    });
  }
  get(id) {
    const row = this.db.prepare('SELECT data FROM sessions WHERE id=?').get(id);
    need(row, 'SESSION_NOT_FOUND'); return JSON.parse(row.data);
  }
  snapshot(s) {
    const { seq, ...result } = s;
    return { ...result, cursor: cursor(this.providerId, s.sessionId, seq) };
  }
  save(s) { this.db.prepare('INSERT OR REPLACE INTO sessions VALUES (?, ?)').run(s.sessionId, JSON.stringify(s)); }
  event(s, type, extra = {}) {
    need(s.seq < LIMITS.events, 'LIMIT_REACHED');
    const event = { sessionId: s.sessionId, seq: ++s.seq, type, ...extra };
    this.db.prepare('INSERT INTO events VALUES (?, ?, ?)').run(s.sessionId, event.seq, JSON.stringify(event));
  }
  mutate(name, args) {
    validateArgs(name, args);
    const hash = createHash('sha256').update(JSON.stringify([name, Object.keys(args).sort().map(key => [key, args[key]])])).digest('hex');
    return this.transaction(() => {
      const old = this.db.prepare('SELECT hash, receipt FROM requests WHERE id=?').get(args.requestId);
      if (old) { need(old.hash === hash, 'REQUEST_CONFLICT'); return { receipt: JSON.parse(old.receipt), replayed: true }; }
      need(this.db.prepare('SELECT COUNT(*) AS n FROM requests').get().n < LIMITS.requests, 'LIMIT_REACHED');
      let s;
      if (name === 'start_session') {
        need(this.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n < LIMITS.sessions, 'LIMIT_REACHED');
        s = { sessionId: randomUUID(), mode: args.mode, workspace: args.workspace, title: args.title, status: 'idle', turnId: null, seq: 0 };
        this.event(s, 'session.created');
      } else {
        s = this.get(args.sessionId);
        if (name === 'send_input') {
          need(s.status !== 'running', 'SESSION_BUSY');
          need(s.seq + 3 <= LIMITS.events, 'LIMIT_REACHED');
          s.turnId = randomUUID(); s.status = 'running';
          this.event(s, 'turn.started', { turnId: s.turnId });
        } else {
          need(s.status === 'running' && s.turnId === args.turnId, 'TURN_MISMATCH');
          s.status = 'interrupted'; this.event(s, 'turn.interrupted', { turnId: s.turnId, reason: 'requested' });
        }
      }
      this.save(s);
      const receipt = this.snapshot(s);
      this.db.prepare('INSERT INTO requests VALUES (?, ?, ?)').run(args.requestId, hash, JSON.stringify(receipt));
      return { receipt, replayed: false };
    });
  }
  attach(sessionId) { return this.read(() => this.snapshot(this.get(sessionId))); }
  observe(args) {
    validateArgs('observe_session', args);
    return this.read(() => {
      const s = this.get(args.sessionId);
      const after = args.cursor === undefined ? 0 : sequence(args.cursor, this.providerId, s.sessionId, 'INVALID_CURSOR');
      need(after <= s.seq, 'INVALID_CURSOR');
      const events = this.db.prepare('SELECT data FROM events WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?').all(s.sessionId, after, args.limit ?? 100).map(row => JSON.parse(row.data));
      const next = after + events.length;
      return { session: this.snapshot(s), events, nextCursor: cursor(this.providerId, s.sessionId, next), hasMore: next < s.seq };
    });
  }
  complete(sessionId, turnId, text) {
    return this.transaction(() => {
      const s = this.get(sessionId);
      if (s.status !== 'running' || s.turnId !== turnId) return;
      this.event(s, 'output', { turnId, text: '[mock] ' + text });
      this.event(s, 'turn.completed', { turnId }); s.status = 'idle'; this.save(s);
    });
  }
  recover(reason) {
    this.transaction(() => {
      for (const row of this.db.prepare('SELECT data FROM sessions').all()) {
        const s = JSON.parse(row.data);
        if (s.status !== 'running') continue;
        s.status = 'interrupted'; this.event(s, 'turn.interrupted', { turnId: s.turnId, reason }); this.save(s);
      }
    });
  }
  close() { this.db.close(); }
}
module.exports = { MockStore, LIMITS };
