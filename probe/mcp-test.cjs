'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const source = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
const harness = new Function('require', '__dirname', source.slice(0, source.indexOf("test('operator candidates")) + '\nreturn harness;')(require, __dirname);

// Drives the real MCP server process over stdio against an isolated console instance.
async function setup(t, token) {
  const app = harness(t);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'mcp-server.cjs')], {
    env: { ...process.env, CTF_OPS_URL: 'http://127.0.0.1:' + app.server.address().port, CTF_OPS_TOKEN: token || app.store.config.token },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  t.after(() => child.kill());
  const waiting = new Map(), lines = [];
  readline.createInterface({ input: child.stdout }).on('line', line => {
    lines.push(line);
    const message = JSON.parse(line); // every stdout line must be a protocol message
    waiting.get(message.id)?.(message); waiting.delete(message.id);
  });
  let next = 0;
  const rpc = (method, params) => new Promise(resolve => {
    const id = ++next; waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call = async (name, args) => {
    const { result } = await rpc('tools/call', { name, arguments: args });
    return { error: !!result.isError, text: result.content[0].text, data: result.isError ? null : JSON.parse(result.content[0].text) };
  };
  return { app, child, rpc, call, lines };
}

test('the server completes the handshake and lists tools with schemas', async t => {
  const { rpc, child, lines } = await setup(t);
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(init.result.protocolVersion, '2025-06-18'); assert.ok(init.result.capabilities.tools);
  assert.equal((await rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25', 'unknown versions negotiate to the newest supported');
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n\nnot json\n');
  assert.deepEqual((await rpc('ping')).result, {});
  const { tools } = (await rpc('tools/list')).result;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['create_contest', 'dispatch_challenge', 'get_challenge', 'get_output', 'get_status', 'judge_flag', 'list_challenges', 'list_models', 'push_challenge', 'send_message', 'stop_challenge']);
  for (const tool of tools) { assert.equal(tool.inputSchema.type, 'object'); assert.ok(tool.description); assert.equal(tool.run, undefined); }
  assert.equal((await rpc('nope')).error.code, -32601);
  assert.equal((await rpc('tools/call', { name: 'nope' })).error.code, -32602);
  assert.equal(lines.filter(line => line.includes('-32700')).length, 1, 'malformed input gets one parse error and notifications get no reply');
  assert.ok(lines.every(line => !line.includes('\r') && JSON.parse(line).jsonrpc === '2.0'));
});

test('an agent can create a competition, push a challenge with an attachment and read it back', async t => {
  const { app, call } = await setup(t);
  const status = await call('get_status', {});
  assert.equal(status.error, false, status.text);
  assert.ok(status.data.boards.some(board => board.id === 'web')); assert.equal(status.data.stats.total, 0);
  assert.ok(!status.text.includes(app.store.config.token), 'the access token never reaches the agent');
  assert.equal((await call('create_contest', { name: ' Autumn CTF ' })).data.name, 'Autumn CTF');
  assert.deepEqual((await call('get_status', {})).data.contests, ['Autumn CTF']);

  const file = path.join(app.root, 'payload sample.bin'); fs.writeFileSync(file, Buffer.from([0, 1, 2, 255]));
  const pushed = await call('push_challenge', { board: 'Web', title: 'ez sql', desc: 'login form', target: 'http://10.0.0.1/', contest: 'Autumn CTF', attachments: [file] });
  assert.equal(pushed.error, false, pushed.text); assert.equal(pushed.data.status, 'draft');
  const c = app.store.challenges.find(c => c.id === pushed.data.id);
  assert.equal(c.contest, 'Autumn CTF'); assert.equal(c.extra.target, 'http://10.0.0.1/'); assert.equal(c.boardId, 'web');
  assert.deepEqual([...fs.readFileSync(path.join(app.root, 'tasks', c.dir, c.attachments[0].origName))], [0, 1, 2, 255], 'attachment bytes arrive intact');

  const listed = await call('list_challenges', { contest: 'Autumn CTF' });
  assert.equal(listed.data.length, 1); assert.equal(listed.data[0].board, 'Web'); assert.equal(listed.data[0].status, 'draft');
  assert.equal(listed.data[0].logTail, undefined, 'the list stays compact');
  assert.equal((await call('list_challenges', { contest: 'Other' })).data.length, 0);
  assert.equal((await call('list_challenges', { board: 'pwn' })).data.length, 0);
  assert.equal((await call('list_challenges', { archived: true })).data.length, 0);
  const detail = await call('get_challenge', { id: c.id, logChars: 0 });
  assert.equal(detail.data.desc, 'login form'); assert.equal(detail.data.attachments[0].name, 'payload sample.bin'); assert.equal(detail.data.output, undefined);
});

test('an agent can start, stop and judge a challenge, and failures come back as tool errors', async t => {
  const { app, call } = await setup(t);
  const pushed = await call('push_challenge', { board: 'web', title: 'runner', start: true });
  assert.equal(pushed.error, false, pushed.text); assert.equal(pushed.data.status, 'running');
  const c = app.store.challenges.find(c => c.id === pushed.data.id);
  assert.ok(c.sessionId, 'the challenge was dispatched');
  assert.equal((await call('list_challenges', { status: 'running' })).data.length, 1);
  const busy = await call('send_message', { id: c.id, text: 'hint' });
  assert.equal(busy.error, true); assert.match(busy.text, /回合进行中/);
  assert.equal((await call('stop_challenge', { id: c.id })).error, false);
  const resumed = await call('send_message', { id: c.id, text: '继续找' });
  assert.equal(resumed.error, false, 'stopping a turn must allow feeding the same session again: ' + resumed.text);

  c.candidates.push({ value: 'flag{mcp}', confidence: null, verdict: 'pending', observedAt: 1, sessionId: c.sessionId });
  assert.deepEqual((await call('list_challenges', {})).data[0].candidates, [{ value: 'flag{mcp}', verdict: 'pending' }]);
  assert.equal((await call('judge_flag', { id: c.id, value: 'flag{other}', correct: true })).error, true, 'only observed candidates can be judged');
  const judged = await call('judge_flag', { id: c.id, value: 'flag{mcp}', correct: true });
  assert.equal(judged.error, false, judged.text); assert.equal(judged.data.flag, 'flag{mcp}'); assert.equal(c.flag, 'flag{mcp}');

  const duplicate = await call('push_challenge', { board: 'web', title: 'runner' });
  assert.equal(duplicate.error, true); assert.match(duplicate.text, /题目录名已被其他题目使用/);
  for (const [name, args, pattern] of [
    ['push_challenge', { board: 'nope', title: 'x' }, /板块/], ['push_challenge', { board: 'web' }, /title/],
    ['push_challenge', { board: 'web', title: 'relative', attachments: ['relative.bin'] }, /绝对路径/],
    ['push_challenge', { board: 'web', title: 'missing', attachments: [path.join(app.root, 'absent.bin')] }, /不存在/],
    ['get_challenge', { id: '../config' }, /id 非法/], ['stop_challenge', { id: 'c_00/../../config' }, /id 非法/],
    ['dispatch_challenge', { id: 'c_ffffffffffffffffffffffff' }, /题目不存在/], ['create_contest', { name: '' }, /name/],
    ['judge_flag', { id: c.id, value: 'flag{mcp}', correct: 'yes' }, /布尔/],
  ]) {
    const result = await call(name, args);
    assert.equal(result.error, true, name + ' ' + JSON.stringify(args)); assert.match(result.text, pattern);
  }
  assert.ok(!app.store.challenges.some(c => ['relative', 'missing', 'x'].includes(c.title)), 'rejected input creates nothing');
});

test('an agent picks the session model and thinking level for push and dispatch', async t => {
  const { app, call } = await setup(t);
  app.zc.desktop = { models: async () => ({ result: { providers: [{ providerId: 'zai-api', providerName: 'ZAI', models: [
    { modelId: 'glm-flash', config: { optionSpecs: { reasoningLevel: { values: ['low', 'high', 'max'] } } } },
    { modelId: 'plain' },
  ] }] } }) };
  const models = await call('list_models', {});
  assert.equal(models.error, false, models.text);
  assert.deepEqual(models.data, [{ providerId: 'zai-api', providerName: 'ZAI', models: [
    { modelId: 'glm-flash', reasoningLevels: ['low', 'high', 'max'] }, { modelId: 'plain' }] }]);

  const pushed = await call('push_challenge', { board: 'web', title: 'modeled', providerId: 'zai-api', modelId: 'glm-flash', reasoningLevel: 'max' });
  assert.equal(pushed.error, false, pushed.text); assert.equal(pushed.data.status, 'draft');
  const c = app.store.challenges.find(x => x.id === pushed.data.id);
  assert.deepEqual({ ...c.model }, { providerId: 'zai-api', modelId: 'glm-flash', reasoningLevel: 'max' });
  assert.deepEqual(pushed.data.model, { ...c.model });

  for (const [args, pattern] of [
    [{ board: 'web', title: 'bad-provider', providerId: 'nope', modelId: 'x' }, /list_models/],
    [{ board: 'web', title: 'bad-model', providerId: 'zai-api', modelId: 'nope' }, /list_models/],
    [{ board: 'web', title: 'bad-level', providerId: 'zai-api', modelId: 'glm-flash', reasoningLevel: 'ultra' }, /low \/ high \/ max/],
    [{ board: 'web', title: 'half-pair', providerId: 'zai-api' }, /modelId/],
  ]) assert.equal((await call('push_challenge', args)).error, true, JSON.stringify(args));
  assert.ok(!app.store.challenges.some(x => x.title.startsWith('bad-') || x.title === 'half-pair'), 'invalid model input creates nothing');

  // 换成文件型渠道清单(无推理等级信息时等级不预校验),再验证 dispatch_challenge 能带上模型
  app.zc.desktop = null;
  fs.mkdirSync(path.join(app.root, '.zcode', 'v2'), { recursive: true });
  fs.writeFileSync(path.join(app.root, '.zcode', 'v2', 'provider_config.json'), JSON.stringify({ config: {
    providerOrder: ['zai-api'],
    providerConfigRules: { rule: { providerId: 'zai-api', providerName: 'ZAI', config: { personalModelIds: ['glm-flash'] } } } } }));
  const dispatched = await call('dispatch_challenge', { id: c.id, providerId: 'zai-api', modelId: 'glm-flash', reasoningLevel: 'low' });
  assert.equal(dispatched.error, false, dispatched.text);
  assert.deepEqual({ ...c.model }, { providerId: 'zai-api', modelId: 'glm-flash', reasoningLevel: 'low' }, 'dispatch applies the requested model');
  assert.ok(c.sessionId, 'the challenge started with the selected model');
});

test('an agent polls the full solving output by offset and sees alerts and stall', async t => {
  const { app, call } = await setup(t);
  const pushed = await call('push_challenge', { board: 'web', title: 'watcher' });
  assert.equal(pushed.error, false, pushed.text);
  const c = app.store.challenges.find(x => x.id === pushed.data.id);
  const empty = await call('get_output', { id: c.id });
  assert.equal(empty.error, false, empty.text);
  assert.deepEqual({ size: empty.data.size, text: empty.data.text, eof: empty.data.eof }, { size: 0, text: '', eof: true });
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'FLAG: start\n中文输出'); // 中文验证字节偏移按 UTF-8 边界对齐
  const first = await call('get_output', { id: c.id });
  assert.equal(first.data.text, 'FLAG: start\n中文输出');
  assert.equal(first.data.offset, first.data.next);
  fs.appendFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), '\nnew line');
  assert.equal((await call('get_output', { id: c.id, offset: first.data.next })).data.text, '\nnew line', 'the offset from the previous call returns only new output');
  const tail = await call('get_output', { id: c.id, offset: -5 });
  assert.equal(tail.data.text, ' line'); assert.equal(tail.data.eof, true);
  const detail = await call('get_challenge', { id: c.id, logChars: 5 });
  assert.equal(detail.data.output, ' line', 'get_challenge reads its tail from the same log');
  // 小窗口分块拼接:窗口边界切在多字节字符中间时,字符必须完整保留、由下一次调用读出
  const tricky = 'ABC中文😀flag{边界-cut}尾';
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), tricky);
  let stitched = '', cursor = 0;
  for (let round = 0; round < 50; round++) {
    const chunk = await call('get_output', { id: c.id, offset: cursor, limit: 7 });
    assert.equal(chunk.error, false, chunk.text);
    stitched += chunk.data.text; cursor = chunk.data.next;
    if (chunk.data.eof) break;
  }
  assert.equal(stitched, tricky, 'paging must not corrupt or drop multibyte characters at window boundaries');
  const truthy = await call('push_challenge', { board: 'web', title: 'truthy', start: 'false' });
  assert.equal(truthy.error, true); assert.match(truthy.text, /布尔/);
  assert.ok(!app.store.challenges.some(x => x.title === 'truthy'), 'a string start must be rejected before creating a challenge');
  c.alert = { event: 'dispatch-failed', note: '桌面未连接', t: 1700000000000 };
  c.sessionId = 'sess_stall';
  app.sessions.set(c.sessionId, { challengeId: c.id, streamId: 'fx', rb: { total: 0, tail: () => '' }, turnOpen: true, stall: { kind: 'silent', since: 1700000000000 } });
  const flagged = (await call('list_challenges', {})).data.find(x => x.id === c.id);
  assert.equal(flagged.alert, 'dispatch-failed · 桌面未连接');
  assert.equal(flagged.running, true);
  assert.deepEqual(flagged.stall, { kind: 'silent', since: new Date(1700000000000).toISOString() });
});

test('a wrong token or an unreachable console is reported without crashing the server', async t => {
  const { call, rpc, app } = await setup(t, 'wrong-token');
  const denied = await call('get_status', {});
  assert.equal(denied.error, true); assert.match(denied.text, /未授权/);
  await new Promise(resolve => { app.server.closeAllConnections(); app.server.close(resolve); });
  const down = await call('list_challenges', {});
  assert.equal(down.error, true); assert.match(down.text, /连不上控制台/);
  assert.deepEqual((await rpc('ping')).result, {}, 'the server stays alive');
});
