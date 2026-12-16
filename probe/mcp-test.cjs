'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const source = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
const harness = new Function('require', '__dirname', source.slice(0, source.indexOf("test('operator candidates")) + '\nreturn harness;')(require, __dirname);

test('MCP graph tools preserve revision and claims never dispatch or judge', async t => {
  const { app, call } = await setup(t), c = app.add('MCP graph');
  const read = await call('get_task_graph', { id: c.id }); assert.equal(read.error, false, read.text);
  const args = { id: c.id, revision: read.data.revision, targetKey: read.data.targetKey, node: { id: 'inspect', kind: 'intent', summary: 'Review input' } };
  const saved = await call('report_task_node', args); assert.equal(saved.error, false, saved.text);
  assert.equal(saved.data.nodes.length, 1); assert.equal(c.status, 'draft'); assert.equal(c.sessionId, null);
  assert.equal((await call('report_task_node', args)).error, true);
  assert.equal((await call('update_config', { settings: { monitoring: { quietMinutes: 2, textMinutes: 4, toolMinutes: 8 } } })).error, false);
  assert.equal((await call('get_config', {})).data.monitoring.toolMinutes, 8);
});

test('MCP attachment redirects remove all custom credentials on a different origin', async t => {
  const { call } = await setup(t); let leaked, hits = 0;
  const http = require('node:http');
  const destination = http.createServer((req, res) => { hits++; leaked = req.headers['x-api-key']; res.end('fixture'); });
  await new Promise(r => destination.listen(0, '127.0.0.1', r));
  const origin = http.createServer((req, res) => { assert.equal(req.headers['x-api-key'], 'fixture-secret'); res.writeHead(307, { Location: 'http://127.0.0.1:' + destination.address().port + '/file.bin' }); res.end(); });
  await new Promise(r => origin.listen(0, '127.0.0.1', r));
  t.after(() => { for (const s of [origin, destination]) { s.close(); s.closeAllConnections(); } });
  const result = await call('push_challenge', { title: 'redirect fixture', board: 'web', attachments: ['http://127.0.0.1:' + origin.address().port + '/file'], attachmentHeaders: { 'X-Api-Key': 'fixture-secret' } });
  assert.equal(result.error, false, result.text); assert.equal(hits, 1); assert.equal(leaked, undefined);
});

test('MCP refuses redirects into a cloud drive before following the link', async t => {
  const { call } = await setup(t);
  const origin = require('node:http').createServer((req, res) => { res.writeHead(302, { Location: 'https://pan.baidu.com/s/fixture-no-network' }); res.end(); });
  await new Promise(r => origin.listen(0, '127.0.0.1', r));
  t.after(() => { origin.close(); origin.closeAllConnections(); });
  const result = await call('push_challenge', { title: 'drive redirect', board: 'web', attachments: ['http://127.0.0.1:' + origin.address().port + '/file'] });
  assert.match(result.text, /Cloud drive download requires a human/);
});

test('MCP batches retain every attachment after filename sanitization and truncation', async t => {
  const { app, call } = await setup(t);
  const names = ['a:b.bin', 'a?b.bin', ' a_b.bin. ', 'x'.repeat(140) + 'A.zip', 'x'.repeat(140) + 'B.zip',
    'e'.repeat(118) + '👩‍💻A.bin', 'e'.repeat(118) + '👩‍💻B.bin', 'a.' + 'z'.repeat(140) + 'A', 'a.' + 'z'.repeat(140) + 'B',
    '.\u00a0a', 'a', 'a'.repeat(119) + '\u00a0x', 'a'.repeat(119)];
  const platform = require('node:http').createServer((req, res) => {
    const i = Number(req.url.slice(1));
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(names[i]) });
    res.end('payload-' + i);
  });
  await new Promise(resolve => platform.listen(0, '127.0.0.1', resolve));
  t.after(() => { platform.close(); platform.closeAllConnections(); });
  const result = await call('push_challenge', { board: 'web', title: 'sanitized attachments',
    attachments: names.map((_, i) => `http://127.0.0.1:${platform.address().port}/${i}`) });
  assert.equal(result.error, false, result.text);
  const c = app.store.challenges.find(c => c.id === result.data.id);
  assert.equal(c.attachments.length, names.length, 'name normalization must not overwrite a previous file in the batch');
  assert.deepEqual(Array.from(c.attachments, a => fs.readFileSync(path.join(app.root, 'tasks', c.dir, a.origName), 'utf8')), names.map((_, i) => 'payload-' + i));
  for (const attachment of c.attachments) {
    assert.ok(attachment.origName.length <= 120);
    assert.ok(attachment.origName.isWellFormed());
    assert.doesNotMatch(attachment.origName, /[. ]$/);
    const { sanitizeFileName } = require('../attachment-name.cjs');
    assert.equal(sanitizeFileName(attachment.origName), attachment.origName, 'canonical names remain stable at both entry points');
  }
  names[1] = names[0];
  const updated = await call('add_attachments', { id: c.id, paths: [`http://127.0.0.1:${platform.address().port}/1`] });
  assert.equal(updated.error, false, updated.text);
  assert.equal(c.attachments.length, names.length, 'an explicit later upload still replaces the same filename');
  assert.equal(fs.readFileSync(path.join(app.root, 'tasks', c.dir, c.attachments[0].origName), 'utf8'), 'payload-1');
});

// Drives the real MCP server process over stdio against an isolated console instance.
async function setup(t, token) {
  const app = harness(t);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  return { app, ...connect(t, 'mcp-server.cjs', {
    CTF_OPS_URL: 'http://127.0.0.1:' + app.server.address().port, CTF_OPS_TOKEN: token || app.store.config.token,
  }) };
}

function connect(t, script, env) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', script)], {
    env: { ...process.env, ...env },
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
  return { child, rpc, call, lines };
}

test('MCP config, creation, updates and prompt previews preserve Linux assignment semantics', async t => {
  const { call } = await setup(t);
  const linux = { hosts: [{ id: 'lab', name: 'Lab', enabled: true, source: 'ssh', alias: 'test-lab', os: 'Ubuntu 24.04' }], defaults: ['lab'], byBoard: {} };
  assert.equal((await call('update_config', { settings: { linux } })).error, false);
  assert.equal((await call('get_config', {})).data.linux.hosts.length, 1);
  const created = await call('push_challenge', { board: 'web', title: 'linux fixture', linuxHostIds: [] });
  assert.equal(created.error, false, created.text);
  const id = created.data.id;
  assert.deepEqual((await call('get_challenge', { id })).data.linuxHostIds, []);
  assert.ok(!(await call('preview_prompt', { id })).text.includes('ssh -- test-lab'));
  assert.equal((await call('update_challenge', { id, linuxHostIds: null })).error, false);
  assert.equal((await call('get_challenge', { id })).data.linuxHostIds, null);
  assert.ok((await call('preview_prompt', { id })).text.includes('ssh -- test-lab'));
  assert.equal((await call('update_challenge', { id, linuxHostIds: ['missing'] })).error, true);
});

test('the server completes the handshake and lists tools with schemas', async t => {
  const { rpc, child, lines } = await setup(t);
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(init.result.protocolVersion, '2025-06-18'); assert.ok(init.result.capabilities.tools);
  assert.equal((await rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25', 'unknown versions negotiate to the newest supported');
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n\nnot json\n');
  assert.deepEqual((await rpc('ping')).result, {});
  const { tools } = (await rpc('tools/list')).result;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['add_attachments', 'archive_challenges', 'ask_quiz', 'continue_challenge', 'create_board', 'create_contest', 'delete_board',
    'delete_challenge', 'dispatch_challenge', 'export_writeups', 'get_challenge', 'get_config', 'get_contest', 'get_messages', 'get_output', 'get_status', 'get_templates', 'get_task_graph', 'report_task_node',
    'import_challenges', 'judge_flag', 'list_challenges', 'list_contests', 'list_models', 'list_quiz', 'preview_prompt', 'push_challenge', 'remove_attachment', 'reorder_challenges', 'retry_followup',
    'run_diagnostics', 'send_message', 'stop_challenge', 'test_flag_format', 'update_board', 'update_challenge', 'update_config', 'update_templates', 'wait_for_events', 'list_browser_links', 'browser_command', 'get_browser_result', 'sync_challenge_source'].sort());
  for (const tool of tools) { assert.equal(tool.inputSchema.type, 'object'); assert.ok(tool.description); assert.equal(tool.run, undefined); }
  const hints = name => tools.find(tool => tool.name === name).annotations;
  assert.deepEqual(hints('get_contest'), { readOnlyHint: true, destructiveHint: false }, 'read-only tools are marked so clients can skip confirmation');
  assert.deepEqual(hints('wait_for_events'), { readOnlyHint: true, destructiveHint: false });
  assert.deepEqual(hints('preview_prompt'), { readOnlyHint: true, destructiveHint: false });
  assert.deepEqual(hints('continue_challenge'), { readOnlyHint: false, destructiveHint: false });
  assert.deepEqual(hints('import_challenges'), { readOnlyHint: false, destructiveHint: false });
  assert.deepEqual(hints('delete_challenge'), { readOnlyHint: false, destructiveHint: true });
  assert.equal((await rpc('nope')).error.code, -32601);
  const separators = await rpc('tools/call', { name: 'test_flag_format', arguments: { text: 'a' + String.fromCharCode(0x2028, 0x2029) + 'b' } });
  assert.equal(separators.result?.isError, undefined, 'U+2028 / U+2029 inside a string do not split the frame');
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

test('real Linker and console MCP processes import pages from distinct deployments without losing attachments', async t => {
  const { app, call } = await setup(t);
  const platform = require('node:http').createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Token fixture');
    const [, instance, ...parts] = new URL(req.url, 'http://fixture').pathname.split('/');
    const route = parts.join('/');
    if (/^files\/\d\/payload\.bin$/.test(route)) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(Buffer.from(`${instance}-${parts[1]}\0attachment`));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const challenges = [1, 2, 3].map(id => ({ id, name: 'shared title', category: 'Web', description: `${instance}-${id}`,
      connection_info: 'http://challenge.invalid/', files: [`/files/${id}/payload.bin`] }));
    res.end(JSON.stringify({ data: route === 'api/v1/challenges' ? challenges : challenges.find(c => String(c.id) === parts.at(-1)) }));
  });
  await new Promise(resolve => platform.listen(0, '127.0.0.1', resolve));
  t.after(() => { platform.close(); platform.closeAllConnections(); });
  const challenges = [], importedIds = [];
  for (const instance of ['spring', 'autumn']) {
    const linker = connect(t, 'linkers/ctf-linker.cjs', { LINKER_PLATFORM: 'ctfd', LINKER_TOKEN: 'fixture', LINKER_GAME: '',
      LINKER_URL: `http://127.0.0.1:${platform.address().port}/${instance}`, LINKER_STAGING: path.join(app.root, 'staging') });
    const initialized = await linker.rpc('initialize', { protocolVersion: '2025-11-25' });
    assert.equal(initialized.result.protocolVersion, '2025-11-25');
    let cursor;
    for (let page = 0; page < 3; page++) {
      const listed = await linker.call('list_challenges_page', { details: true, limit: 1, cursor });
      assert.equal(listed.error, false, listed.text);
      assert.equal(listed.data.total, 3);
      assert.equal(listed.data.challenges.length, 1);
      assert.equal(listed.data.challenges[0].attachmentErrors, undefined);
      const batch = listed.data.challenges.map(c => ({ ...c, board: c.category }));
      const imported = await call('import_challenges', { contest: 'Linker fixture', challenges: batch });
      assert.equal(imported.error, false, imported.text);
      assert.deepEqual([imported.data.created, imported.data.existed, imported.data.failed], [1, 0, 0]);
      importedIds.push(...imported.data.results.map(c => c.id));
      challenges.push(...batch);
      cursor = listed.data.nextCursor;
      if (page < 2) assert.equal(typeof cursor, 'string');
      else assert.equal(cursor, null);
    }
  }
  assert.equal(app.store.challenges.length, 6);
  for (const source of challenges) {
    const card = app.store.challenges.find(c => c.platformId === source.platformId);
    assert.ok(card);
    assert.equal(card.desc, source.desc);
    assert.equal(card.extra.target, source.target);
    assert.equal(card.attachments.length, 1);
    assert.equal(fs.readFileSync(path.join(app.root, 'tasks', card.dir, card.attachments[0].origName), 'utf8'), source.desc + '\0attachment');
  }
  const repeated = await call('import_challenges', { contest: 'Linker fixture', challenges });
  assert.equal(repeated.error, false, repeated.text);
  assert.deepEqual([repeated.data.created, repeated.data.existed, repeated.data.failed], [0, 6, 0]);
  assert.deepEqual(repeated.data.results.map(c => c.id), importedIds);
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

  const again = await call('push_challenge', { board: 'web', title: 'runner', start: true });
  assert.equal(again.error, false, again.text);
  assert.deepEqual([again.data.existed, again.data.id, again.data.flag], [true, c.id, 'flag{mcp}'], 'pushing a challenge that is already there returns it untouched');
  assert.equal(app.store.challenges.length, 1, 'a repeated push creates nothing');
  const clash = await call('push_challenge', { board: 'web', title: 'Runner', contest: 'Other Cup' });
  assert.equal(clash.error, false, clash.text);
  assert.deepEqual([clash.data.title, clash.data.contest, clash.data.directory], ['Runner', 'Other Cup', 'Runner (2)'], 'another competition may reuse a title; only the directory gets a number');

  // 导出 WP:只导已确认 flag 的题;没有 writeup 的列在 missing 里
  assert.match((await call('export_writeups', { contest: 'Other Cup' })).text, /没有已确认 flag/);
  const bare = await call('export_writeups', {});
  assert.equal(bare.error, false, bare.text); assert.deepEqual(bare.data.exported, []); assert.equal(bare.data.missing[0].id, c.id);
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'writeup.md'), '# runner writeup\n');
  const exported = await call('export_writeups', { board: 'web', ids: [c.id] });
  assert.equal(exported.error, false, exported.text); assert.deepEqual(exported.data.exported.map(x => x.file), ['Web-runner--' + c.id + '.md']);
  assert.equal(fs.readFileSync(path.join(exported.data.dir, 'Web-runner--' + c.id + '.md'), 'utf8'), '# runner writeup\n');
  assert.equal(path.basename(exported.data.dir), '未分组-wp');
  for (const [name, args, pattern] of [
    ['push_challenge', { board: 'nope', title: 'x' }, /板块/], ['push_challenge', { board: 'web' }, /title/],
    ['push_challenge', { board: 'web', title: 'relative', attachments: ['relative.bin'] }, /绝对路径/],
    ['push_challenge', { board: 'web', title: 'missing', attachments: [path.join(app.root, 'absent.bin')] }, /不存在/],
    ['get_challenge', { id: '../config' }, /id 非法/], ['stop_challenge', { id: 'c_00/../../config' }, /id 非法/],
    ['dispatch_challenge', { id: 'c_ffffffffffffffffffffffff' }, /题目不存在/], ['create_contest', { name: '' }, /name/],
    ['export_writeups', { ids: [] }, /非空/], ['export_writeups', { ids: ['../x'] }, /id 非法/], ['export_writeups', { board: 'nope' }, /板块/],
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
  app.store.config.defaultModel.reasoningLevel = 'max';
  const defaulted = await call('push_challenge', { board: 'web', title: 'default-level', providerId: 'zai-api', modelId: 'glm-flash' });
  assert.equal(defaulted.data.model.reasoningLevel, 'max', 'an omitted thinking level uses the console default, as documented');
  app.store.config.defaultModel.reasoningLevel = 'ultra';
  assert.equal((await call('push_challenge', { board: 'web', title: 'unsupported-default', providerId: 'zai-api', modelId: 'glm-flash' })).data.model.reasoningLevel, undefined, 'a default the model does not support is left to the console');
  app.store.config.defaultModel.reasoningLevel = 'high';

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

test('an agent sees every competition and challenge in it, and the full page-side toolbox', async t => {
  const { app, call } = await setup(t);
  const push = (title, extra = {}) => call('push_challenge', { board: 'web', title, ...extra });
  const one = (await push('one', { desc: 'd'.repeat(2500), target: 'http://t/', contest: 'Cup' })).data;
  const two = (await push('two', { contest: 'Cup' })).data;
  await push('loose');
  await call('create_contest', { name: 'Empty Cup' });

  const contests = (await call('list_contests', {})).data;
  assert.deepEqual(contests, [{ name: 'Empty Cup', total: 0, archived: 0, solved: 0, review: 0, running: 0 },
    { name: 'Cup', total: 2, archived: 0, solved: 0, review: 0, running: 0 },
    { name: '', ungrouped: true, total: 1, archived: 0, solved: 0, review: 0, running: 0 }]);
  assert.deepEqual((await call('list_contests', { includeEmpty: false })).data.map(row => row.name), ['Cup', '']);

  const cup = await call('get_contest', { name: 'Cup' });
  assert.equal(cup.error, false, cup.text);
  assert.equal(cup.data.total, 2);
  assert.deepEqual(cup.data.challenges.map(c => c.title), ['one', 'two']);
  assert.equal(cup.data.challenges[0].board, 'Web'); assert.equal(cup.data.challenges[0].extra.target, 'http://t/');
  assert.equal(cup.data.challenges[0].desc.length, 2000); assert.equal(cup.data.challenges[0].descTruncated, true);
  assert.equal((await call('get_contest', { name: 'Cup', details: false })).data.challenges[0].desc, undefined);
  assert.equal((await call('get_contest', { name: '' })).data.challenges[0].title, 'loose', 'an empty name means the ungrouped bucket');
  assert.match((await call('get_contest', { name: 'Nope' })).text, /list_contests/);

  // 改题 / 附件 / 排序 / 归档 / 删除
  const renamed = await call('update_challenge', { id: one.id, title: 'one renamed', contest: 'Empty Cup', target: 'http://new/', board: 'misc' });
  assert.equal(renamed.error, false, renamed.text);
  const c = app.store.challenges.find(x => x.id === one.id);
  assert.equal(c.title, 'one renamed'); assert.equal(c.contest, 'Empty Cup'); assert.equal(c.extra.target, 'http://new/');
  assert.equal(c.boardId, 'misc'); assert.equal(renamed.data.board, 'Misc'); assert.equal(c.dir, 'one renamed', 'the directory follows the new title');
  assert.match((await call('update_challenge', { id: one.id })).text, /没有要修改/);
  assert.equal((await call('update_challenge', { id: one.id, mode: 'nope' })).error, true);
  assert.equal((await call('update_templates', { global: 5 })).error, true);
  assert.equal((await call('update_board', { board: 'misc', order: 99 })).error, true);
  assert.equal((await call('update_board', { board: 'misc', fields: [{ key: '1bad' }] })).error, true);
  assert.match((await call('delete_challenge', { id: two.id, confirmTitle: 'one renamed' })).text, /题名不匹配/);
  assert.ok(app.store.challenges.some(x => x.id === two.id), 'a wrong confirmation deletes nothing');

  const file = path.join(app.root, 'extra.bin'); fs.writeFileSync(file, Buffer.from([7, 8]));
  const added = await call('add_attachments', { id: two.id, paths: [file] });
  assert.equal(added.error, false, added.text); assert.deepEqual(added.data.attachments, [{ name: 'extra.bin', size: 2 }]);
  assert.equal((await call('add_attachments', { id: two.id, paths: [] })).error, true);
  assert.deepEqual((await call('remove_attachment', { id: two.id, name: 'extra.bin' })).data.attachments, []);
  assert.match((await call('remove_attachment', { id: two.id, name: 'extra.bin' })).text, /没有此附件/);

  const loose = app.store.challenges.find(x => x.title === 'loose');
  assert.deepEqual((await call('reorder_challenges', { ids: [loose.id, two.id] })).data, { ok: true });
  assert.match((await call('reorder_challenges', { ids: ['nope'] })).text, /id 非法/);
  assert.equal((await call('archive_challenges', { contest: 'Cup' })).data.changed, 1);
  assert.equal((await call('list_challenges', { archived: true })).data.length, 1);
  assert.match((await call('archive_challenges', {})).text, /二选一/);
  assert.equal((await call('archive_challenges', { id: two.id, archived: false })).data.changed, 1);
  assert.equal((await call('list_challenges', {})).data.length, 3, 'restoring puts it back in the active list');
  assert.equal((await call('delete_challenge', { id: two.id, confirmTitle: 'two', purgeDirectory: true })).data.deleted, true);
  assert.ok(!app.store.challenges.some(x => x.id === two.id));
  assert.ok(!fs.existsSync(path.join(app.root, 'tasks', 'two')), 'purgeDirectory removes the workspace');

  // 会话消息
  const runner = (await push('chatty', { start: true })).data;
  const chat = app.store.challenges.find(x => x.id === runner.id);
  assert.equal((await call('get_messages', { id: runner.id })).error, true, 'a live turn keeps its output channel');
  app.turnCompleted(chat); app.flushAllLogs(); app.sessions.delete(chat.sessionId);
  app.zc.req = async (method, params) => method === 'session/messages' ? { result: { messages: [
    { info: { id: 'm1', role: 'assistant' }, parts: [{ type: 'text', text: 'first reply' }] },
    { info: { id: 'm2', role: 'assistant' }, parts: [{ type: 'text', text: 'second reply' }] },
  ] } } : { result: {} };
  const history = await call('get_messages', { id: runner.id, limit: 1 });
  assert.equal(history.error, false, history.text); assert.deepEqual(history.data.messages.map(m => m.text), ['second reply']);
  chat.pendingAction = { kind: 'writeup', status: 'failed', revision: chat.verdictRevision, error: 'desktop closed' };
  assert.equal((await call('retry_followup', { id: runner.id, action: 'nope' })).error, true);
  assert.equal((await call('retry_followup', { id: runner.id, action: 'reconcile' })).error, false);
  chat.pendingAction = null;
  assert.match((await call('retry_followup', { id: runner.id })).text, /没有待处理/);

  // 板块 / 模板 / 配置 / 自检
  const board = (await call('create_board', { name: 'Malbio' })).data;
  assert.equal(board.name, 'Malbio'); assert.ok(board.id);
  assert.equal((await call('update_board', { board: 'Malbio', visible: false, fields: [{ key: 'sample', label: '样本', required: true }] })).data.visible, false);
  assert.equal((await call('get_status', {})).data.boards.some(b => b.id === board.id), false, 'a hidden board stays out of the entry list');
  assert.equal((await call('delete_board', { board: 'Malbio' })).data.deleted, board.id);
  const tpl = await call('get_templates', { board: 'web' });
  assert.ok(tpl.data.global.includes('{{描述}}') || tpl.data.global.length > 0); assert.ok(Array.isArray(tpl.data.variants));
  assert.equal((await call('update_templates', { board: 'web', variants: [{ id: 'fast', name: '快解', body: 'x' }] })).data.changed[0], 'web');
  assert.equal((await call('get_templates', { board: 'web' })).data.variants[0].id, 'fast');
  assert.equal((await call('update_templates', { variants: [] })).error, true, 'variants need a board');
  const config = await call('get_config', {});
  assert.equal(config.data.token, undefined); assert.equal(config.data.tokenMasked, undefined);
  assert.equal(config.data.flagAuto, true);
  const updated = await call('update_config', { settings: { maxConcurrent: 2, flagFormats: ['XCTF{...}'], flagAuto: true } });
  assert.equal(updated.error, false, updated.text); assert.deepEqual(updated.data.updated, ['maxConcurrent', 'flagFormats', 'flagAuto']);
  assert.equal(app.store.config.maxConcurrent, 2);
  assert.match((await call('update_config', { settings: { token: 'x' } })).text, /不支持的配置项/);
  assert.match((await call('update_config', {})).text, /settings/);
  assert.equal((await call('update_config', { settings: { defaultModel: { providerId: 'nope', modelId: 'x' } } })).error, true);
  assert.deepEqual((await call('test_flag_format', { text: 'the flag is DASCTF{abc_1234} ok' })).data.hits, ['DASCTF{abc_1234}']);
  assert.deepEqual((await call('test_flag_format', { text: 'FLAG: zzuctf{no_braces_needed}\n' })).data.hits, ['zzuctf{no_braces_needed}']);
  assert.equal((await call('test_flag_format', { text: '' })).error, true);
  assert.equal((await call('run_diagnostics', {})).error, false);
  assert.equal((await call('run_diagnostics', { executor: 'nope' })).error, true);
});

test('an upper-layer agent syncs a platform challenge list idempotently and follows events', async t => {
  const { app, call } = await setup(t);
  const stateReads = [];
  app.server.on('request', req => { if (req.url.startsWith('/api/state')) stateReads.push(req.url); });
  // 比赛平台的附件下载:要登录态,没带 Cookie 时回 200 的登录页
  const platform = require('node:http').createServer((req, res) => {
    if (req.headers.cookie !== 'session=abc') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end('<html>login</html>'); }
    if (req.url === '/files/7') { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="chall src.zip"' }); return res.end(Buffer.from([80, 75, 3, 4])); }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); res.end(Buffer.from([9]));
  });
  await new Promise(resolve => platform.listen(0, '127.0.0.1', resolve));
  t.after(() => platform.close());
  const base = 'http://127.0.0.1:' + platform.address().port, login = { Cookie: 'session=abc' };

  const list = [
    { board: 'Web', title: 'alpha', platformId: '101', desc: 'login form', target: 'http://10.0.0.9/', attachments: [base + '/files/7', base + '/dl/task.bin?token=1', base + '/other/task.bin'] },
    { board: 'crypto', title: 'beta', platformId: '102' },
    { board: 'Reverse Engineering', title: 'gamma', platformId: '103' },
  ];
  const first = await call('import_challenges', { contest: 'Sync Cup', attachmentHeaders: login, challenges: list });
  assert.equal(first.error, false, first.text);
  assert.deepEqual([first.data.created, first.data.existed, first.data.failed], [2, 0, 1], first.text);
  assert.match(first.data.results[2].error, /可用：.*Reverse/, 'an unknown category lists the boards to map it to');
  const alpha = app.store.challenges.find(c => c.title === 'alpha');
  assert.deepEqual([alpha.contest, alpha.platformId, alpha.status, alpha.extra.target], ['Sync Cup', '101', 'draft', 'http://10.0.0.9/']);
  assert.deepEqual(alpha.attachments.map(a => a.origName).join(), 'chall src.zip,task.bin,task (2).bin', 'download names come from the response header, then from the link; a repeated name is numbered, not overwritten');
  assert.deepEqual([...fs.readFileSync(path.join(app.root, 'tasks', alpha.dir, 'chall src.zip'))], [80, 75, 3, 4], 'downloaded bytes arrive intact');
  const meta = JSON.parse(fs.readFileSync(path.join(app.root, 'tasks', alpha.dir, 'meta.json'), 'utf8'));
  assert.equal(meta.platformId, undefined, 'the platform identity is not a solver fact');
  assert.equal(meta.source, undefined, 'source synchronization records stay outside the solver directory');

  // 平台改了题名、分类映射也修好了:重推整份列表只补上缺的那一道
  list[0].title = 'alpha v2'; list[2].board = 'reverse';
  const second = await call('import_challenges', { contest: 'Sync Cup', attachmentHeaders: login, challenges: list });
  assert.deepEqual([second.data.created, second.data.existed, second.data.failed], [1, 2, 0], second.text);
  assert.deepEqual([second.data.results[0].id, second.data.results[0].title, second.data.results[0].existed], [alpha.id, 'alpha', true], 'the platform id finds the challenge again after a rename');
  assert.equal(second.data.results[0].attachments.map(a => a.name).join(), 'chall src.zip,task.bin,task (2).bin');
  assert.equal(app.store.challenges.filter(c => c.contest === 'Sync Cup').length, 3, 'a repeated import creates no duplicates');
  assert.equal((await call('get_contest', { name: 'Sync Cup' })).data.challenges[1].platformId, '102', 'the competition view maps cards back to platform challenges');

  // 页面上手建的同名题被认领并补上平台标识;没带登录态的附件链接不会把登录页存成附件
  await call('push_challenge', { board: 'web', title: 'manual', contest: 'Sync Cup' });
  const adopted = await call('push_challenge', { board: 'web', title: 'manual', contest: 'Sync Cup', platformId: '200' });
  assert.deepEqual([adopted.data.existed, adopted.data.platformId], [true, '200'], adopted.text);
  assert.equal(app.store.challenges.find(c => c.title === 'manual').platformId, '200');
  const walled = await call('push_challenge', { board: 'web', title: 'walled', contest: 'Sync Cup', attachments: [base + '/files/7'] });
  assert.equal(walled.error, true); assert.match(walled.text, /题目已建为草稿.*未登录/);
  assert.equal(app.store.challenges.find(c => c.title === 'walled').attachments.length, 0);
  const patched = await call('add_attachments', { id: app.store.challenges.find(c => c.title === 'walled').id, paths: [base + '/files/7'], attachmentHeaders: login });
  assert.equal(patched.data.attachments[0].name, 'chall src.zip', patched.text);
  assert.equal((await call('update_challenge', { id: alpha.id, platformId: 'p-101' })).data.platformId, 'p-101');
  assert.equal((await call('update_challenge', { id: alpha.id, platformId: 'x'.repeat(201) })).error, true);
  assert.match((await call('import_challenges', { challenges: [] })).text, /非空数组/);
  assert.match((await call('push_challenge', { board: 'web', title: 'hdr', attachmentHeaders: { Cookie: 5 } })).text, /attachmentHeaders/);
  assert.ok(!app.store.challenges.some(c => c.title === 'hdr'));
  assert.equal((await call('get_status', {})).data.maxConcurrent, app.store.config.maxConcurrent);

  // 动态:开跑后解题 Agent 报出候选 flag,等待中的调用随即返回;cursor 接力不漏不重
  const beta = app.store.challenges.find(c => c.title === 'beta');
  const idle = await call('wait_for_events', { timeoutSeconds: 0 });
  assert.equal(idle.error, false, idle.text); assert.deepEqual([idle.data.timedOut, idle.data.changed.length], [true, 0]);
  assert.ok(stateReads.some(url => url.includes('timelineSince=9007199254740991')),
    'the initial cursor read requests an empty event delta instead of every challenge');
  // 快照分批生成期间落下的事件(时间晚于快照时钟)留给下一次读取,游标不能越过它
  beta.timeline.push({ t: idle.data.cursor + 3600000, event: 'candidate', note: 'flag{late}' });
  const early = await call('wait_for_events', { since: idle.data.cursor, timeoutSeconds: 0 });
  assert.deepEqual([early.data.timedOut, early.data.cursor], [true, idle.data.cursor], 'an event newer than the snapshot clock is not consumed');
  beta.timeline.pop();
  const samePush = await call('push_challenge', { board: 'crypto', title: 'BETA', contest: 'Sync Cup' });
  assert.deepEqual([samePush.data.existed, samePush.data.id], [true, beta.id], 'a title differing only in case is the same challenge, not a numbered copy');
  assert.equal((await call('dispatch_challenge', { id: beta.id })).error, false);
  const started = await call('wait_for_events', { since: idle.data.cursor, timeoutSeconds: 0 });
  assert.deepEqual([started.data.changed.length, started.data.changed[0].title, started.data.changed[0].running], [1, 'beta', true], started.text);
  const waiting = call('wait_for_events', { since: started.data.cursor, contest: 'Sync Cup', timeoutSeconds: 20 });
  await new Promise(resolve => setTimeout(resolve, 300));
  app.appendDelta(beta, 'FLAG: flag{sync}\n');
  const woke = await waiting;
  assert.deepEqual([woke.data.timedOut, woke.data.changed.length, woke.data.changed[0].platformId], [false, 1, '102'], woke.text);
  assert.deepEqual(woke.data.changed[0].events, ['candidate: flag{sync}']);
  assert.deepEqual(woke.data.changed[0].candidates.map(x => x.value + ' ' + x.verdict), ['flag{sync} pending']);
  assert.equal((await call('wait_for_events', { since: woke.data.cursor, contest: 'Sync Cup', timeoutSeconds: 0 })).data.timedOut, true, 'nothing is reported twice');
  assert.equal((await call('judge_flag', { id: beta.id, value: 'flag{sync}', correct: true })).data.flag, 'flag{sync}');
  const judged = await call('wait_for_events', { since: woke.data.cursor, timeoutSeconds: 0 });
  assert.ok(judged.data.changed[0].events.includes('flag-correct: flag{sync}'), judged.text); assert.equal(judged.data.changed[0].flag, 'flag{sync}');
  assert.equal((await call('wait_for_events', { since: idle.data.cursor, contest: 'Elsewhere', timeoutSeconds: 0 })).data.timedOut, true);
  assert.match((await call('wait_for_events', { timeoutSeconds: 99 })).text, /0 到 50/);
  assert.match((await call('wait_for_events', { since: Number.MAX_SAFE_INTEGER + 1, timeoutSeconds: 0 })).text,
    /since 需为上次返回的 cursor/, 'unsafe cursors are rejected before contacting the state API');

  const burstCursor = judged.data.cursor;
  const burstEvents = Array.from({ length: 10 }, (_, index) => 'fixture-' + index);
  for (const event of burstEvents) app.setStatus(beta, beta.status, event, event);
  const burst = await call('wait_for_events', { since: burstCursor, timeoutSeconds: 0 });
  assert.deepEqual(burst.data.changed[0].events, burstEvents.map(event => `${event}: ${event}`), 'every retained event after the cursor is returned');
  const retainedCursor = burst.data.cursor;
  for (let i = 0; i < 130; i++) app.setStatus(beta, beta.status, 'overflow-' + i);
  const overflow = await call('wait_for_events', { since: retainedCursor, timeoutSeconds: 0 });
  assert.equal(overflow.data.changed[0].events.length, 120);
  assert.equal(overflow.data.changed[0].truncated, true, 'history lost to the bounded timeline is reported');
});

test('URL attachment bytes reach the console before the source finishes downloading', async t => {
  const { app, call } = await setup(t);
  let firstChunkSent;
  const firstChunk = new Promise(resolve => { firstChunkSent = resolve; });
  const platform = require('node:http').createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.write(Buffer.alloc(64 * 1024, 7));
    firstChunkSent();
    setTimeout(() => res.end(Buffer.alloc(64 * 1024, 9)), 600);
  });
  await new Promise(resolve => platform.listen(0, '127.0.0.1', resolve));
  t.after(() => platform.closeAllConnections());
  t.after(() => platform.close());
  const pushed = call('push_challenge', { board: 'web', title: 'streamed-attachment', attachments: [`http://127.0.0.1:${platform.address().port}/file`] });
  await firstChunk;

  const challengeDir = path.join(app.root, 'tasks', 'streamed-attachment');
  let received = 0;
  const deadline = Date.now() + 400;
  while (Date.now() < deadline) {
    const temporary = fs.readdirSync(challengeDir).find(name => name.startsWith('.upload-'));
    if (temporary) received = fs.statSync(path.join(challengeDir, temporary)).size;
    if (received > 0) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(received > 0, 'the console must receive streamed bytes while the source is still open');
  const result = await pushed;
  assert.equal(result.error, false, result.text);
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

test('an agent reads runtime state, changes a running challenge and resumes it the way an operator would', async t => {
  const { app, call } = await setup(t);
  const draft = (await call('push_challenge', { board: 'web', title: 'lifecycle', desc: 'first description', target: 'http://old/' })).data;
  const c = app.store.challenges.find(x => x.id === draft.id);
  const seen = async () => (await call('get_challenge', { id: c.id, logChars: 0 })).data;
  assert.deepEqual((await seen()).runtime, { sessionId: null, toolTiming: 'unavailable', next: 'dispatch_challenge 开跑' }, 'a draft says how to start it');

  const before = await call('preview_prompt', { id: c.id });
  assert.equal(before.error, false, before.text); assert.match(before.data.prompt, /first description/); assert.match(before.data.prompt, /http:\/\/old\//);
  assert.ok(!c.sessionId, 'previewing the prompt dispatches nothing');

  // 续跑一道草稿 = 派发;回合进行中默认不打断
  const started = await call('continue_challenge', { id: c.id });
  assert.equal(started.error, false, started.text); assert.deepEqual([started.data.action, started.data.status], ['dispatched', 'running']);
  const first = c.sessionId; assert.ok(first);
  const live = (await seen()).runtime;
  assert.equal(live.sessionId, first); assert.equal(live.turn, 'solve'); assert.match(live.next, /interrupt=true/);
  assert.ok(Date.parse(live.dispatchedAt) && Date.parse(live.lastEventAt), 'timestamps are readable');
  assert.deepEqual((await call('continue_challenge', { id: c.id, text: 'hint' })).data, { id: c.id, action: 'none', status: 'running', note: '回合进行中；要打断并续喂请传 interrupt=true' });

  // 平台放出提示:一步改题并续喂。不带 interrupt 时修改照常保存,续喂的失败如实返回
  const refused = await call('update_challenge', { id: c.id, desc: 'second description', message: '平台新提示：看 robots.txt' });
  assert.equal(refused.error, false, refused.text); assert.equal(refused.data.desc, 'second description');
  assert.equal(refused.data.message.sent, false); assert.match(refused.data.message.error, /回合进行中/);
  const told = await call('update_challenge', { id: c.id, target: 'http://new/', message: '靶机换成 http://new/', interrupt: true });
  assert.equal(told.error, false, told.text); assert.deepEqual(told.data.message, { sent: true, interrupted: true });
  assert.equal(told.data.extra.target, 'http://new/'); assert.equal(told.data.running, true); assert.equal(c.sessionId, first, 'the same session keeps its context');
  assert.ok(c.timeline.some(e => e.event === 'manual-message' && /靶机换成/.test(e.note)));
  const after = (await call('preview_prompt', { id: c.id })).data.prompt;
  assert.match(after, /second description/); assert.match(after, /http:\/\/new\//); assert.doesNotMatch(after, /http:\/\/old\//);

  // 插话 + 换模型:从这条消息起用新模型
  fs.mkdirSync(path.join(app.root, '.zcode', 'v2'), { recursive: true });
  fs.writeFileSync(path.join(app.root, '.zcode', 'v2', 'provider_config.json'), JSON.stringify({ config: {
    providerOrder: ['zai-api'],
    providerConfigRules: { rule: { providerId: 'zai-api', providerName: 'ZAI', config: { personalModelIds: ['glm-flash'] } } } } }));
  const switched = await call('send_message', { id: c.id, text: '换个思路', interrupt: true, providerId: 'zai-api', modelId: 'glm-flash' });
  assert.equal(switched.error, false, switched.text); assert.equal(switched.data.interrupted, true);
  assert.deepEqual({ ...c.model }, { providerId: 'zai-api', modelId: 'glm-flash', reasoningLevel: 'high' }, 'the thinking level left out is the console default');

  // 停下后续跑:原会话还在就续喂,默认带「继续解题」提示;空 interrupt 不会多停一次
  assert.equal((await call('stop_challenge', { id: c.id })).error, false);
  assert.match((await seen()).runtime.next, /continue_challenge/);
  const stops = c.timeline.filter(e => e.event === 'stopped').length;
  const resumed = await call('continue_challenge', { id: c.id, interrupt: true });
  assert.equal(resumed.error, false, resumed.text); assert.deepEqual([resumed.data.action, resumed.data.interrupted], ['continued', undefined]);
  assert.equal(c.timeline.filter(e => e.event === 'stopped').length, stops, 'an idle challenge is not stopped again');
  assert.ok(c.timeline.some(e => e.event === 'manual-message' && /继续解题/.test(e.note)));

  // 原会话失效:allowNewSession=false 报错,默认重新派发新会话
  await call('stop_challenge', { id: c.id });
  const request = app.zc.req;
  app.zc.req = async (method, params, ...rest) => ['session/send', 'session/read', 'session/resume'].includes(method) && params.sessionId === first
    ? { error: { code: -32004, message: 'session not resident' } } : request.call(app.zc, method, params, ...rest);
  const kept = await call('continue_challenge', { id: c.id, allowNewSession: false });
  assert.equal(kept.error, true); assert.match(kept.text, /重新派发/);
  const fresh = await call('continue_challenge', { id: c.id, text: 'lost hint' });
  assert.equal(fresh.error, false, fresh.text); assert.equal(fresh.data.action, 'redispatched'); assert.match(fresh.data.note, /text 未送达/);
  assert.notEqual(c.sessionId, first, 'a lost session is replaced');

  // 批量派发:逐题结果,坏的不拖累好的
  const other = (await call('push_challenge', { board: 'web', title: 'batch-two' })).data;
  const batch = await call('dispatch_challenge', { ids: [other.id, 'c_ffffffffffffffffffffffff'] });
  assert.equal(batch.error, false, batch.text); assert.deepEqual([batch.data.dispatched, batch.data.failed], [1, 1]);
  assert.match(batch.data.results[1].error, /题目不存在/);
  for (const [name, args, pattern] of [['dispatch_challenge', {}, /二选一/], ['dispatch_challenge', { id: c.id, ids: [c.id] }, /二选一/],
    ['dispatch_challenge', { ids: [] }, /非空/], ['send_message', { id: c.id, text: 'x', interrupt: 'yes' }, /布尔/],
    ['update_challenge', { id: c.id, message: '' }, /没有要修改|message/], ['preview_prompt', { id: 'c_ffffffffffffffffffffffff' }, /题目不存在/]]) {
    const result = await call(name, args);
    assert.equal(result.error, true, name + ' ' + JSON.stringify(args)); assert.match(result.text, pattern);
  }

  c.alert = { event: 'candidate', note: 'flag{x}', t: 5 };
  assert.match((await call('list_challenges', {})).data.find(x => x.id === c.id).alert, /candidate/);
  assert.equal((await call('update_challenge', { id: c.id, clearAlert: true })).error, false);
  assert.equal(c.alert, null, 'an agent can dismiss an alert like the operator');
});

test('an agent asks a theory question with a screenshot and reads the recognised answer back', async t => {
  const { app, call } = await setup(t), http = require('node:http');
  const provider = http.createServer((req, res) => {
    req.resume().on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: '答案：C\n依据：……' } }] })); });
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => provider.close());
  fs.mkdirSync(path.join(app.root, '.zcode', 'v2'), { recursive: true });
  fs.writeFileSync(path.join(app.root, '.zcode', 'v2', 'provider_config.json'), JSON.stringify({ config: { providerConfigRules: { providerRules: [
    { providerId: 'p', config: { access: { apiKey: 'sk-secret' }, api: { type: 'openai-chat-completions', baseUrl: `http://127.0.0.1:${provider.address().port}/v1` }, personalModelIds: ['m'] } }] } } }));
  const shot = path.join(app.root, 'shot.png');
  fs.writeFileSync(shot, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'));

  const asked = await call('ask_quiz', { text: '哪个端口是 HTTPS？', images: [shot], contest: '理论赛' });
  assert.equal(asked.error, false, asked.text);
  assert.deepEqual([asked.data.status, asked.data.contest, asked.data.images, asked.data.answers], ['done', '理论赛', 1, [{ kind: '单选', value: 'C' }]]);
  assert.ok(!asked.text.includes('sk-secret'));
  assert.deepEqual((await call('list_quiz', { contest: '理论赛' })).data.map(q => q.id), [asked.data.id]);
  assert.deepEqual((await call('list_quiz', { contest: '' })).data, []);
  assert.equal((await call('ask_quiz', {})).error, true, 'an empty question is refused');
  assert.equal((await call('ask_quiz', { images: ['relative.png'] })).error, true);
  assert.equal((await call('list_challenges', {})).data.length, 0, 'theory questions stay out of the CTF list');
});
