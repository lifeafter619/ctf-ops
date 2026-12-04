'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Monitor, validateSettings } = require('../task-monitor.cjs');
const cfg = { quietMinutes: 1, textMinutes: 2, toolMinutes: 3 };
test('activity is distinct from public output and tool duration survives heartbeats', () => {
  const m = new Monitor(0);
  assert.equal(m.check(61000, cfg).kind, 'silent');
  m.activity(120000); assert.equal(m.check(120000, cfg).kind, 'no-text');
  m.text(120000); assert.equal(m.check(120000, cfg), null);
  m.tool({ id: 'a', name: 'shell', phase: 'start' }, 120000);
  m.text(310000); assert.equal(m.check(310000, cfg).kind, 'long-tool');
  m.tool({ id: 'a', name: 'shell', phase: 'start' }, 310000);
  assert.equal(m.check(310000, cfg).since, 120000);
  m.tool({ id: 'a', phase: 'end' }, 310000); assert.equal(m.check(310000, cfg), null);
  m.tool({ id: 'a', name: 'shell', phase: 'start' }, 320000); assert.equal(m.tools.size, 0, 'late start cannot resurrect a completed call');
});
test('multiple reminder snoozes remain independent until their own deadlines', () => {
  const m = new Monitor(0), settings = { quietMinutes: 1, textMinutes: 1, toolMinutes: 1 };
  m.tool({ id: 'a', phase: 'start' }, 0);
  for (const kind of ['long-tool', 'silent', 'no-text']) {
    const warning = m.check(61000, settings); assert.equal(warning.kind, kind);
    m.snooze(warning.key, 61000, settings);
  }
  assert.equal(m.check(62000, settings), null, 'later snoozes do not undo earlier ones');
  assert.equal(m.check(661000, settings).kind, 'long-tool');
  m.tool({ id: 'a', phase: 'end' }, 662000); m.text(662000);
  assert.equal(m.check(662000, settings), null);
  assert.equal(m.snoozed.size, 0, 'resolved reminders release their snooze records');
});
test('snooze affects one alert only, ends on deadline and records stay bounded', () => {
  const m = new Monitor(0), warning = m.check(61000, cfg);
  m.snooze(warning.key, 61000, cfg); assert.equal(m.check(62000, cfg), null);
  m.activity(121000); assert.equal(m.check(121000, cfg).kind, 'no-text');
  assert.equal(m.check(700000, cfg).kind, 'silent');
  for (let i = 0; i < 1000; i++) m.tool({ id: String(i), name: 'shell', phase: 'start' }, i);
  assert.equal(m.tools.size, 64); assert.equal(m.incomplete, true);
  assert.equal(m.check(1000000, { quietMinutes: 0, textMinutes: 0, toolMinutes: 0 }), null);
  assert.throws(() => validateSettings({ toolMinutes: -1 }));
  assert.throws(() => validateSettings({ textMinutes: '2' }));
});
