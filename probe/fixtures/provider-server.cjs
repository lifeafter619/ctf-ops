'use strict';
// Deliberately independent schemas and responses for negative client checks.
const mode = process.env.FIXTURE_MODE;
const specs = {
  get_capabilities: {}, start_session: { requestId: 'string', workspace: 'string', title: 'string', mode: 'string' },
  attach_session: { sessionId: 'string' }, resume_session: { sessionId: 'string' },
  send_input: { sessionId: 'string', requestId: 'string', text: 'string' },
  interrupt_session: { sessionId: 'string', requestId: 'string', turnId: 'string' },
  observe_session: { sessionId: 'string', cursor: 'string', limit: 'integer', waitMs: 'integer' },
};
const tools = Object.entries(specs).map(([name, props]) => ({ name, inputSchema: {
  type: 'object', properties: Object.fromEntries(Object.entries(props).map(([k, type]) => [k, { type }])),
  required: name === 'observe_session' ? ['sessionId'] : Object.keys(props),
} }));
if (mode === 'missing-tool') tools.pop();
if (mode === 'wrong-schema') tools[1].inputSchema.properties.workspace.type = 'integer';
if (mode === 'required-extra') tools[1].inputSchema.required.push('extra');
const cursor = n => Buffer.from(JSON.stringify(['provider', 'session', n])).toString('base64url');
const session = { sessionId: 'session', mode: 'cli', workspace: __dirname, title: 'Fixture', status: 'idle', turnId: null, cursor: cursor(1) };
let buffer = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  for (let n; (n = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(n + 1)) handle(JSON.parse(buffer.slice(0, n)));
});
function handle(m) {
  if (m.id === undefined) return;
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
  if (m.method === 'initialize') return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} } });
  if (m.method === 'tools/list') return reply({ tools });
  if (m.method !== 'tools/call') return;
  let value;
  if (m.params.name === 'get_capabilities') {
    value = { providerContract: mode === 'wrong-contract' ? '2.0' : '1.0', providerId: 'provider', implementation: 'fixture', modes: mode === 'desktop' ? ['desktop_shared'] : ['cli'],
      capabilities: { resume: mode !== 'no-resume', interrupt: true, permissions: mode === 'permissions', desktopShared: false } };
  } else if (mode.endsWith('-error')) {
    return reply({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: mode === 'known-error' ? 'SESSION_BUSY' : 'secret unknown code', message: 'secret remote text' } }) }] });
  } else if (m.params.name === 'attach_session') {
    value = { ...session };
    if (mode === 'empty-session') value.sessionId = '';
    if (mode === 'wrong-session') value.sessionId = 'other';
    if (mode === 'bad-status') value.status = 'waiting';
    if (mode === 'running-no-turn') value.status = 'running';
    if (mode === 'running-created') { value.status = 'running'; value.turnId = 'turn'; }
    if (mode === 'completed-at-start') { value.cursor = cursor(2); value.turnId = 'turn'; }
    if (mode === 'foreign-cursor') value.cursor = Buffer.from(JSON.stringify(['other', 'session', 1])).toString('base64url');
  } else {
    value = { session: { ...session }, events: [{ sessionId: 'session', seq: 1, type: 'session.created' }], nextCursor: cursor(1), hasMore: false };
    if (mode === 'event-gap') value.events[0].seq = 2;
    if (mode === 'event-session') value.events[0].sessionId = 'other';
    if (mode === 'next-gap') value.nextCursor = cursor(0);
    if (mode === 'false-more') value.hasMore = true;
    if (mode === 'empty-more') { value.events = []; value.nextCursor = cursor(0); value.hasMore = true; }
    if (mode === 'oversize-page') value.events = [...value.events, ...value.events, ...value.events];
    if (mode === 'bad-output' || mode === 'bad-reason') {
      value.session.turnId = 'turn'; value.session.cursor = cursor(2); value.nextCursor = cursor(2);
      value.events.push({ sessionId: 'session', seq: 2, turnId: 'turn', type: mode === 'bad-output' ? 'output' : 'turn.interrupted', text: 1, reason: 'unknown' });
    }
    if (mode === 'output-after-creation') {
      value.session.status = 'running'; value.session.turnId = 'turn'; value.session.cursor = cursor(2); value.nextCursor = cursor(2);
      value.events = [{ sessionId: 'session', seq: 2, type: 'output', turnId: 'turn', text: 'without start' }];
    }
    if (['wrong-output-turn', 'wrong-final-turn', 'wrong-final-status', 'double-start', 'idle-output'].includes(mode)) {
      value.events.push(...['turn.started', 'output', 'turn.completed'].map((type, i) => ({ sessionId: 'session', seq: i + 2, type, turnId: 'turn-A', ...(type === 'output' ? { text: 'mock' } : {}) })));
      value.session.turnId = 'turn-A'; value.session.cursor = cursor(4); value.nextCursor = cursor(4);
      if (mode === 'wrong-output-turn') value.events[2].turnId = 'turn-B';
      if (mode === 'wrong-final-turn') value.session.turnId = 'turn-C';
      if (mode === 'wrong-final-status') value.session.status = 'running';
      if (mode === 'double-start') value.events[2].type = 'turn.started';
      if (mode === 'idle-output') value.events[1] = { ...value.events[1], type: 'output', text: 'mock' };
    }
  }
  reply({ content: [{ type: 'text', text: JSON.stringify(value) }] });
}
