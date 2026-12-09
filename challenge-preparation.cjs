'use strict';
const { createHash } = require('node:crypto');
const DRIVES = new Set(['pan.baidu.com', 'yun.baidu.com', 'pan.quark.cn', 'www.alipan.com', 'www.aliyundrive.com', 'pan.xunlei.com', 'cloud.189.cn', 'www.123pan.com', 'www.123684.com']);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = message => { throw Object.assign(new Error(message), { status: 400 }); };
function driveLinks(text) {
  const found = new Set();
  for (const match of String(text || '').slice(0, 262144).matchAll(/https?:\/\/[^\s<>"'\u3000-\u303f]+/gi)) {
    try {
      const url = new URL(match[0].replace(/[),.;]+$/, ''));
      if (DRIVES.has(url.hostname.toLowerCase()) && !url.username && !url.password) found.add(url.href);
    } catch {}
    if (found.size >= 32) break;
  }
  return [...found];
}
function webUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) fail('来源链接过长或非法');
  let url; try { url = new URL(value); } catch { fail('来源链接需为 HTTP(S) URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) fail('来源链接需为无账号密码的 HTTP(S) URL');
  return url.href;
}
function attachmentLinks(value) {
  if (!Array.isArray(value) || value.length > 100) fail('附件链接最多 100 项');
  return value.map(a => {
    if (!object(a) || (a.name !== undefined && typeof a.name !== 'string')) fail('附件链接格式非法');
    return { name: (a.name || '').slice(0, 120), url: webUrl(a.url) };
  });
}
function validate(value) {
  if (!object(value)) fail('preparation 必须为对象');
  const materials = value.materials ?? 'unknown';
  if (!['unknown', 'none', 'required', 'ready'].includes(materials)) fail('附件状态非法');
  const target = value.target ?? { kind: 'unknown' };
  if (!object(target) || !['unknown', 'none', 'static', 'dynamic'].includes(target.kind)) fail('靶机类型非法');
  const state = target.state ?? 'unknown';
  if (!['unknown', 'stopped', 'starting', 'running', 'expired'].includes(state)) fail('靶机状态非法');
  if (target.expiresAt != null && (!Number.isSafeInteger(target.expiresAt) || target.expiresAt < 0 || Number.isNaN(new Date(target.expiresAt).getTime()))) fail('到期时间需为有效的毫秒时间戳');
  if (target.instanceId !== undefined && (typeof target.instanceId !== 'string' || target.instanceId.length > 200 || /[\x00-\x1f\x7f]/.test(target.instanceId))) fail('实例标识需为至多 200 字符的单行文本');
  if (value.allowPartial !== undefined && typeof value.allowPartial !== 'boolean') fail('allowPartial 必须为布尔值');
  return { materials, target: { kind: target.kind, state, ...(target.expiresAt ? { expiresAt: target.expiresAt } : {}), ...(target.instanceId ? { instanceId: target.instanceId } : {}) },
    allowPartial: value.allowPartial === true, ...(value.sourceUrl ? { sourceUrl: webUrl(value.sourceUrl) } : {}) };
}
function readiness(c, at = Date.now()) {
  const p = c.preparation;
  if (!p) return { managed: false, phases: ['full'], reasons: [] };
  const files = c.attachments?.length > 0;
  const complete = p.materials === 'none' || p.materials === 'ready' && files;
  const t = p.target, expired = t.expiresAt > 0 && t.expiresAt <= at;
  const targetReady = t.kind === 'none' || ['static', 'dynamic'].includes(t.kind) && t.state === 'running' && !expired && !!c.extra?.target?.trim();
  const phases = [], reasons = [];
  if (files && (p.materials === 'ready' || p.allowPartial)) phases.push('analysis');
  if (complete && targetReady) phases.push('full');
  if (!complete) reasons.push(p.materials === 'unknown' ? '待确认附件需求' : '待补齐并确认附件');
  if (!targetReady) reasons.push(t.kind === 'unknown' ? '待确认靶机需求' : expired || t.state === 'expired' ? '靶机已过期' : '等待靶机');
  return { managed: true, phases, reasons };
}
function fingerprint(c, phase, route) {
  return createHash('sha256').update(JSON.stringify([c.title, c.desc, c.url, c.boardId, c.contest, c.platformId, c.extra,
    c.preparation, c.sourceAttachments, c.preparationConfirmed, c.linuxHostIds, phase, route, c.workspace, c.dir, c.mode, c.model, c.variantId,
    (c.attachments || []).map(a => [a.origName, a.diskPath, a.size, a.sha256, a.id])])).digest('hex');
}
function targetKey(c) {
  return createHash('sha256').update(JSON.stringify([c.preparation?.target.kind || 'unknown', c.extra?.target || '', c.preparation?.target.instanceId || ''])).digest('hex').slice(0, 24);
}
function validateRouting(value) {
  if (!object(value)) fail('派发规则必须为对象');
  const id = value => {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(value)) fail('派发规则的执行器 ID 非法');
    return value;
  };
  const boards = value => {
    if (!object(value) || Object.keys(value).length > 128) fail('题型规则非法或超过 128 项');
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (!/^[a-z0-9_]{1,64}$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) fail('规则题型 ID 非法');
      out[key] = id(entry);
    }
    return out;
  };
  const rule = value => {
    if (!object(value)) fail('派发规则必须为对象');
    return { ...(value.default ? { default: id(value.default) } : {}), byBoard: boards(value.byBoard || {}) };
  };
  const out = { ...rule(value), contests: {} };
  if (value.contests !== undefined && (!object(value.contests) || Object.keys(value.contests).length > 128)) fail('比赛规则非法或超过 128 项');
  for (const [name, item] of Object.entries(value.contests || {})) {
    if (!name || name.length > 120 || /[\x00-\x1f\x7f]/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name)) fail('比赛规则名称非法');
    out.contests[name] = rule(item);
  }
  return out;
}
function route(c, rules = {}) {
  const contest = Object.hasOwn(rules.contests || {}, c.contest || '') ? rules.contests[c.contest] : null;
  return contest?.byBoard?.[c.boardId] || contest?.default || rules.byBoard?.[c.boardId] || rules.default || 'local';
}
module.exports = { driveLinks, webUrl, attachmentLinks, validate, readiness, fingerprint, validateRouting, route, targetKey };
