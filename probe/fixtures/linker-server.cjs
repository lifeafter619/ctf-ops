'use strict';
// An isolated third-party Linker fixture; no platform requests or candidate submissions.
const fs = require('node:fs');
const fixture = require('../../linkers/fixtures/v1.json');
const mode = process.env.FIXTURE_MODE || 'valid';
const schema = (properties = {}, required = []) => ({ type: 'object', properties, required });
const string = { type: 'string' }, boolean = { type: 'boolean' };
const tools = [
  { name: 'get_capabilities', inputSchema: schema() },
  { name: 'list_challenges', inputSchema: schema({ details: boolean, unsolvedOnly: boolean }) },
  { name: 'list_challenges_page', inputSchema: schema({ details: boolean, unsolvedOnly: boolean, limit: { type: 'integer' }, cursor: string, category: string }) },
  { name: 'get_challenge', inputSchema: schema({ id: string }, ['id']) },
  { name: 'submit_flag', inputSchema: schema({ id: string, flag: string }, ['id', 'flag']) },
  { name: 'get_submission', inputSchema: schema({ id: string, submissionId: string }, ['id', 'submissionId']) },
].map(tool => ({ ...tool, description: 'Fixture tool' }));
if (mode === 'missing-tool') tools.splice(4, 1);
if (mode === 'read-only') tools.splice(4, 2);
if (mode === 'wrong-schema') tools[4].inputSchema.properties.flag = boolean;
if (mode === 'required-extra') tools[1].inputSchema.required = ['tenant'];
if (mode === 'required-null') tools[0].inputSchema.required = null;
if (mode === 'required-false') tools[1].inputSchema.required = false;
let sending = Promise.resolve();
const send = message => {
  const frame = Buffer.from(JSON.stringify(message) + '\n');
  if (mode !== 'split-utf8') return process.stdout.write(frame);
  sending = sending.then(async () => {
    const emoji = frame.indexOf(Buffer.from('😀')), split = emoji < 0 ? Math.min(8, frame.length) : emoji + 1;
    process.stdout.write(frame.subarray(0, split));
    await new Promise(resolve => setTimeout(resolve, 2));
    process.stdout.write(frame.subarray(split));
  });
};
let initialized = false, lists = 0, buffer = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  for (let i; (i = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(i + 1)) handle(JSON.parse(buffer.slice(0, i)));
});
function handle(m) {
  if (!m.method) return;
  if (process.env.FIXTURE_LOG) fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ method: m.method, name: m.params?.name, arguments: m.params?.arguments }) + '\n');
  if (m.method === 'notifications/initialized') { initialized = true; return; }
  const reply = result => send({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'initialize') {
    process.stderr.write('secret diagnostic that must not be exposed\n');
    if (mode === 'silent') return;
    if (mode === 'exit') return process.exit(3);
    if (mode === 'malformed') return process.stdout.write('secret invalid frame\n');
    if (mode === 'large') return process.stdout.write('x'.repeat(9 * 1024 * 1024));
    if (mode === 'stuck') setInterval(() => {}, 1000);
    if (mode === 'ping-flood') {
      process.stdin.pause();
      setInterval(() => {}, 1000);
      for (let i = 0; i < 8000; i++) send({ jsonrpc: '2.0', id: 'secret ping '.repeat(130) + i, method: 'ping' });
      return;
    }
    return reply({ protocolVersion: mode === 'wrong-version' ? '2099-01-01' : '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
  }
  if (!initialized) throw new Error('Client omitted initialized notification');
  if (m.method === 'tools/list') {
    if (mode === 'tool-pages-loop') return reply({ tools: [], nextCursor: 'loop' });
    if (mode === 'duplicate-tools') return reply({ tools: [tools[0], tools[0]] });
    return reply(m.params?.cursor ? { tools: tools.slice(2) } : { tools: tools.slice(0, 2), nextCursor: 'tools-2' });
  }
  if (m.method !== 'tools/call') throw new Error('Unexpected method');
  const { name, arguments: args } = m.params;
  if (name === 'submit_flag' || name === 'get_submission') throw new Error('Read checker must never submit or poll candidates');
  if (mode === 'tool-error') return reply({ isError: true, content: [{ type: 'text', text: 'secret platform token' }] });
  if (mode === 'rpc-error') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'secret RPC token' } });
  let value;
  if (name === 'get_capabilities') {
    value = structuredClone(fixture.capabilities);
    if (mode === 'not-configured') { value.configured = false; value.problem = 'secret auth config'; }
    if (mode === 'wrong-contract') value.linkerContract = '2.0';
    if (mode === 'bad-capability') value.capabilities.paginatedChallenges = 'true';
    if (mode === 'read-only') Object.assign(value.capabilities, { submitFlag: false, submissionQuery: false });
    if (mode === 'instance-array') value.instance = [value.instance];
    if (mode === 'no-optionals') Object.assign(value.capabilities, { challengeDetail: false, submissionQuery: false, paginatedChallenges: false, unsolvedFilter: false });
    if (mode.startsWith('attachment')) { value.capabilities.attachments = 'local-path'; value.staging = process.env.FIXTURE_STAGING; }
  } else if (name === 'list_challenges') {
    value = mode === 'empty' ? [] : structuredClone(fixture.challenges); lists++;
    if (mode === 'duplicate-id') value[1].id = value[0].id;
    if (mode === 'duplicate-platform-id') value[1].platformId = value[0].platformId;
    if (mode === 'bad-platform-id') value[0].platformId = 'x'.repeat(201);
    if (mode === 'too-many-challenges') value = Array.from({ length: 10001 }, (_, i) => ({ ...value[0], id: String(i), platformId: 'fixture:' + i }));
    if (mode === 'identity-drift' && lists > 1) value[0].platformId += ':changed';
    if (mode === 'unicode') value[0].title = 'start\u2028中\u2029😀end';
  } else if (name === 'list_challenges_page') {
    const start = args.cursor ? 1 : 0;
    value = mode === 'empty' ? { challenges: [], total: 0, nextCursor: null }
      : { challenges: [fixture.challenges[start]], total: 2, nextCursor: start ? null : 'page-2' };
    if (mode === 'unicode') { value = structuredClone(value); value.challenges[0].title = 'start\u2028中\u2029😀end'; }
    if (mode === 'page-loop') value.nextCursor = 'page-2';
    if (mode === 'page-duplicate') value.challenges = [fixture.challenges[0]];
    if (mode === 'bad-total') value.total = 3;
    if (mode === 'page-missing') value.nextCursor = null;
    if (mode === 'page-oversize') value.challenges = Array(101).fill(fixture.challenges[0]);
    if (mode === 'empty-successor') value.challenges = [];
  } else if (name === 'get_challenge') {
    value = structuredClone(fixture.detail);
    if (mode === 'detail-mismatch') value.platformId += ':other';
    if (mode === 'detail-error') value.attachmentErrors = ['secret URL'];
    if (mode.startsWith('attachment')) value.attachments = [process.env.FIXTURE_FILE];
  } else throw new Error('Unexpected tool');
  send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'secret diagnostic' } });
  send({ jsonrpc: '2.0', id: 'server-ping', method: 'ping' });
  const result = { content: [{ type: 'text', text: JSON.stringify(value) }] };
  if (mode.startsWith('structured') && !Array.isArray(value)) result.structuredContent = mode === 'structured-mismatch' ? {} : value;
  reply(result);
  if (name === 'get_challenge' && mode === 'trailing-garbage') process.stdout.write('secret trailing invalid frame\n');
  if (name === 'get_challenge' && mode === 'truncated-frame') process.stdout.write('{"secret":');
  if (name === 'get_challenge' && mode === 'exit-nonzero') process.exitCode = 4;
}
