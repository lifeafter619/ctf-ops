'use strict';
const defaults = { quietMinutes: 5, textMinutes: 10, toolMinutes: 10 };
function validateSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Object.assign(new Error('监视设置需为对象'), { status: 400 });
  const result = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    const n = value[key] ?? fallback;
    if (!Number.isInteger(n) || n < 0 || n > 1440) throw Object.assign(new Error('监视阈值需为 0–1440 分钟'), { status: 400 });
    result[key] = n;
  }
  return result;
}
class Monitor {
  constructor(at) { this.lastActivity = at; this.lastText = at; this.tools = new Map(); this.ended = new Set(); this.snoozed = new Map(); this.incomplete = false; }
  activity(at) { this.lastActivity = at; }
  text(at) { this.lastText = at; this.activity(at); }
  tool(event, at, agent = '') {
    this.activity(at);
    if (!event || typeof event.id !== 'string' || !event.id || event.id.length > 200 || !['start', 'end'].includes(event.phase)) return;
    this.lifecycleSeen = true;
    const key = agent + ':' + event.id;
    if (event.phase === 'end') {
      this.tools.delete(key); this.ended.add(key);
      if (this.ended.size > 64) this.ended.delete(this.ended.values().next().value);
    } else if (!this.tools.has(key) && !this.ended.has(key)) {
      if (this.tools.size >= 64) { this.incomplete = true; return; }
      this.tools.set(key, { name: typeof event.name === 'string' ? event.name.slice(0, 100) : 'tool', since: at });
    }
  }
  check(at, settings = {}) {
    const cfg = { ...defaults, ...settings }, alerts = [];
    if (cfg.toolMinutes) for (const [id, tool] of this.tools) if (at - tool.since >= cfg.toolMinutes * 60000)
      alerts.push({ kind: 'long-tool', since: tool.since, name: tool.name, key: `tool:${id}:${tool.since}` });
    if (cfg.quietMinutes && at - this.lastActivity >= cfg.quietMinutes * 60000)
      alerts.push({ kind: 'silent', since: this.lastActivity, key: `silent:${this.lastActivity}` });
    if (cfg.textMinutes && at - this.lastText >= cfg.textMinutes * 60000)
      alerts.push({ kind: 'no-text', since: this.lastText, key: `text:${this.lastText}` });
    if (this.snoozed.size) {
      const active = new Set(alerts.map(a => a.key));
      for (const key of this.snoozed.keys()) if (!active.has(key)) this.snoozed.delete(key);
    }
    return alerts.find(a => at >= (this.snoozed.get(a.key) || 0)) || null;
  }
  snooze(key, at, settings) {
    if (this.check(at, settings)?.key !== key) throw Object.assign(new Error('提醒已变化，请刷新'), { status: 409 });
    this.snoozed.set(key, at + 600000);
  }
}
module.exports = { Monitor, validateSettings, defaults };
