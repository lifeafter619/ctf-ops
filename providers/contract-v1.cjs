'use strict';
const path = require('node:path');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const fault = code => Object.assign(new Error(`Provider: ${code}`), { code });
const need = (ok, code = 'INVALID_RESPONSE') => { if (!ok) throw fault(code); };
const ERROR_CODES = new Set(['INVALID_ARGUMENT', 'INVALID_CURSOR', 'SESSION_NOT_FOUND', 'SESSION_BUSY', 'TURN_MISMATCH', 'REQUEST_CONFLICT', 'LIMIT_REACHED', 'STORE_FAILURE']);
const shapes = {
  get_capabilities: {}, start_session: { requestId: 'string', workspace: 'string', title: 'string', mode: 'string' },
  attach_session: { sessionId: 'string' }, resume_session: { sessionId: 'string' },
  send_input: { sessionId: 'string', requestId: 'string', text: 'string' },
  interrupt_session: { sessionId: 'string', requestId: 'string', turnId: 'string' },
  observe_session: { sessionId: 'string', cursor: 'string', limit: 'integer', waitMs: 'integer' },
};
const required = name => name === 'observe_session' ? ['sessionId'] : Object.keys(shapes[name]);
const TOOLS = Object.entries(shapes).map(([name, props]) => ({ name, inputSchema: {
  type: 'object', properties: Object.fromEntries(Object.entries(props).map(([key, type]) => [key, { type }])),
  required: required(name), additionalProperties: false,
} }));

function validateArgs(name, args) {
  need(Object.hasOwn(shapes, name) && object(args), 'INVALID_ARGUMENT');
  need(Object.keys(args).every(key => Object.hasOwn(shapes[name], key)) && required(name).every(key => Object.hasOwn(args, key)), 'INVALID_ARGUMENT');
  for (const [key, value] of Object.entries(args)) {
    if (key === 'requestId') need(typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value), 'INVALID_ARGUMENT');
    if (key === 'sessionId' || key === 'turnId') need(string(value, 128), 'INVALID_ARGUMENT');
    if (key === 'title') need(string(value, 200), 'INVALID_ARGUMENT');
    if (key === 'workspace') need(string(value, 2048) && !value.includes('\0') && path.isAbsolute(value), 'INVALID_ARGUMENT');
    if (key === 'mode') need(value === 'cli', 'INVALID_ARGUMENT');
    if (key === 'text') need(typeof value === 'string' && value.length > 0 && value.length <= 16000, 'INVALID_ARGUMENT');
    if (key === 'limit') need(Number.isInteger(value) && value >= 1 && value <= 100, 'INVALID_ARGUMENT');
    if (key === 'waitMs') need(Number.isInteger(value) && value >= 0 && value <= 1000, 'INVALID_ARGUMENT');
    if (key === 'cursor') need(typeof value === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(value), 'INVALID_CURSOR');
  }
}
const cursor = (providerId, sessionId, seq) => Buffer.from(JSON.stringify([providerId, sessionId, seq])).toString('base64url');
function sequence(value, providerId, sessionId, code = 'INVALID_RESPONSE') {
  let parts;
  try { parts = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); } catch {}
  need(typeof value === 'string' && value.length <= 512 && Array.isArray(parts) && parts.length === 3 && parts[0] === providerId && parts[1] === sessionId && Number.isSafeInteger(parts[2]) && parts[2] >= 0, code);
  need(cursor(...parts) === value, code);
  return parts[2];
}
function validateCapabilities(caps, tools) {
  need(object(caps) && caps.providerContract === '1.0' && string(caps.providerId, 128) && string(caps.implementation, 128));
  need(Array.isArray(caps.modes) && caps.modes.length === 1 && caps.modes[0] === 'cli');
  const c = caps.capabilities;
  need(object(c) && c.resume === true && c.interrupt === true && c.permissions === false && c.desktopShared === false);
  for (const expected of TOOLS) {
    const schema = tools.find(tool => tool.name === expected.name)?.inputSchema;
    need(object(schema) && schema.type === 'object' && Array.isArray(schema.required));
    need(schema.required.length === expected.inputSchema.required.length && new Set(schema.required).size === schema.required.length && schema.required.every(key => expected.inputSchema.required.includes(key)));
    for (const [key, prop] of Object.entries(expected.inputSchema.properties)) need(schema.properties?.[key]?.type === prop.type);
  }
}
function validateSession(s, providerId, sessionId) {
  need(object(s) && string(s.sessionId, 128) && (!sessionId || s.sessionId === sessionId));
  need(s.mode === 'cli' && string(s.title, 200) && string(s.workspace, 2048) && !s.workspace.includes('\0') && path.isAbsolute(s.workspace));
  need(['idle', 'running', 'interrupted'].includes(s.status) && (s.turnId === null || string(s.turnId, 128)));
  need(s.status === 'idle' || s.turnId !== null);
  const seq = sequence(s.cursor, providerId, s.sessionId);
  need(seq >= 1 && (seq === 1 ? s.status === 'idle' && s.turnId === null : s.turnId !== null));
  need(seq !== 2 || s.status === 'running');
  return seq;
}
function validatePage(page, args, providerId) {
  need(object(page));
  const end = validateSession(page.session, providerId, args.sessionId);
  const start = args.cursor === undefined ? 0 : sequence(args.cursor, providerId, args.sessionId);
  need(Array.isArray(page.events) && page.events.length <= (args.limit ?? 100) && typeof page.hasMore === 'boolean');
  const next = sequence(page.nextCursor, providerId, args.sessionId);
  need(next === start + page.events.length && next <= end && page.hasMore === (next < end));
  need(!page.hasMore || page.events.length === (args.limit ?? 100));
  page.events.forEach((event, i) => {
    need(object(event) && event.sessionId === args.sessionId && event.seq === start + i + 1);
    need(['session.created', 'turn.started', 'output', 'turn.completed', 'turn.interrupted'].includes(event.type));
    if (event.type === 'session.created') need(event.seq === 1);
    else need(event.seq > 1 && string(event.turnId, 128));
    need(event.seq !== 2 || event.type === 'turn.started');
    if (event.type === 'output') need(typeof event.text === 'string' && event.text.length <= 16007);
    if (event.type === 'turn.interrupted') need(['requested', 'provider_restart', 'provider_shutdown'].includes(event.reason));
    const previous = page.events[i - 1];
    if (previous) {
      const active = previous.type === 'turn.started' || previous.type === 'output';
      need(active ? ['output', 'turn.completed', 'turn.interrupted'].includes(event.type) && event.turnId === previous.turnId
        : event.type === 'turn.started' && event.turnId !== previous.turnId);
    }
  });
  const last = page.events.at(-1);
  if (last && next === end) {
    const status = last.type === 'turn.interrupted' ? 'interrupted' : ['turn.started', 'output'].includes(last.type) ? 'running' : 'idle';
    need(page.session.status === status && page.session.turnId === (last.turnId ?? null));
  }
}
module.exports = { TOOLS, ERROR_CODES, object, need, fault, validateArgs, cursor, sequence, validateCapabilities, validateSession, validatePage };
