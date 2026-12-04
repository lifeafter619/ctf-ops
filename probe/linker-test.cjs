'use strict';
// 用一个假的平台 HTTP 服务驱动真实的 Linker 进程（stdio MCP），三个平台各一组用例。
// 假平台的路由、字段和状态取自各平台源码：CTFd api/v1/challenges.py、GZCTF GameController.cs、Ret2Shell routes/game/challenge。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto'), fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const fixtures = new WeakMap();

async function setup(t, platform, routes, env = {}) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://x'); hits.push(`${req.method} ${url.pathname}`);
    const send = (status, value, headers = {}) => { res.writeHead(status, { 'Content-Type': Buffer.isBuffer(value) ? 'application/octet-stream' : 'application/json', ...headers }); res.end(Buffer.isBuffer(value) ? value : JSON.stringify(value)); };
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return send(404, { title: 'no route ' + url.pathname });
    handler({ req, res, url, body: body ? JSON.parse(body) : undefined, send });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'linker-test-'));
  const childEnv = { ...process.env, LINKER_PLATFORM: platform, LINKER_URL: `http://127.0.0.1:${server.address().port}`, LINKER_STAGING: staging, LINKER_STATE_DIR: path.join(staging, 'state'), LINKER_SETTLE_MS: '3000',
    LINKER_TOKEN: '', LINKER_USER: '', LINKER_PASSWORD: '', LINKER_COOKIE: '', LINKER_GAME: '', ...env };
  const script = path.join(__dirname, '..', 'linkers', 'ctf-linker.cjs');
  const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, env: childEnv });
  if (!fixtures.has(t)) {
    fixtures.set(t, []);
    t.after(async () => {
      const entries = fixtures.get(t);
      await Promise.all(entries.map(({ child }) => new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('close', resolve); child.kill();
      })));
      for (const { server, staging } of entries) {
        server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
        fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
      }
    });
  }
  fixtures.get(t).push({ child, server, staging });
  const waiting = new Map(); let buffer = '', next = 0;
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) { const message = JSON.parse(buffer.slice(0, end)); waiting.get(message.id)?.(message); waiting.delete(message.id); }
  });
  const rpc = (method, params) => new Promise(resolve => { const id = ++next; waiting.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const call = async (name, args = {}) => {
    const { result } = await rpc('tools/call', { name, arguments: args });
    if (result.isError) return { error: result.content[0].text };
    const value = JSON.parse(result.content[0].text);
    if (name === 'submit_flag' || name === 'get_submission') require('../linkers/contract-v1.cjs').validateSubmission(value, platform !== 'ctfd');
    return value;
  };
  const verify = () => require('../linkers/check.cjs').check(process.execPath, [script], { env: childEnv, details: true, timeoutMs: 5000 });
  return { rpc, call, hits, staging, verify, port: server.address().port };
}

test('submission receipts survive a second Linker process without a second POST', async t => {
  let posts = 0;
  const first = await setup(t, 'ctfd', { 'POST /api/v1/challenges/attempt': ({ send }) => {
    posts++; send(200, { data: { status: 'incorrect', message: 'wrong' } });
  } }, { LINKER_TOKEN: 'same-account' });
  assert.equal((await first.call('submit_flag', { id: '1', flag: 'candidate' })).status, 'incorrect');
  const second = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'same-account', LINKER_URL: `http://127.0.0.1:${first.port}`, LINKER_STATE_DIR: path.join(first.staging, 'state') });
  assert.equal((await second.call('submit_flag', { id: '1', flag: 'candidate' })).status, 'incorrect');
  assert.equal(posts, 1);
  assert.equal((await second.call('list_submission_receipts')).length, 1);
});

test('malformed accepted response is not replayed and HTTP-date cooldown is respected', async t => {
  let posts = 0; const deadline = Date.now() + 172800000;
  const first = await setup(t, 'ctfd', { 'POST /api/v1/challenges/attempt': ({ send, body }) => {
    posts++; if (body.submission === 'cooldown') send(429, {}, { 'Retry-After': new Date(deadline).toUTCString() });
    else send(200, { malformed: true });
  } }, { LINKER_TOKEN: 'fixture' });
  assert.equal((await first.call('submit_flag', { id: '1', flag: 'candidate' })).status, 'unknown');
  const second = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'fixture', LINKER_URL: `http://127.0.0.1:${first.port}`, LINKER_STATE_DIR: path.join(first.staging, 'state') });
  assert.equal((await second.call('submit_flag', { id: '1', flag: 'candidate' })).cached, true); assert.equal(posts, 1);
  assert.ok((await second.call('submit_flag', { id: '1', flag: 'cooldown' })).retryAfter > 172790);
  assert.equal((await first.call('submit_flag', { id: '1', flag: 'cooldown' })).cached, true); assert.equal(posts, 2);
});

test('two Linker processes race on one receipt and unavailable storage sends no POST', async t => {
  let posts = 0;
  const first = await setup(t, 'ctfd', { 'POST /api/v1/challenges/attempt': ({ send }) => { posts++; setTimeout(() => send(200, { data: { status: 'incorrect' } }), 50); } }, { LINKER_TOKEN: 'fixture' });
  const second = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'fixture', LINKER_URL: `http://127.0.0.1:${first.port}`, LINKER_STATE_DIR: path.join(first.staging, 'state') });
  const results = await Promise.all([first, second].map(client => client.call('submit_flag', { id: '1', flag: 'race' })));
  assert.equal(posts, 1); assert.ok(results.some(r => r.status === 'incorrect'));
  const badPath = path.join(first.staging, 'not-a-directory'); fs.writeFileSync(badPath, 'fixture');
  const broken = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'fixture', LINKER_URL: `http://127.0.0.1:${first.port}`, LINKER_STATE_DIR: badPath });
  assert.ok((await broken.call('submit_flag', { id: '1', flag: 'new' })).error); assert.equal(posts, 1);
});

test('pending receipt can be queried after a new process without resubmitting', async t => {
  let posts = 0, verdict = false;
  const first = await setup(t, 'ret2shell', {
    'POST /api/game/1/challenge/1/submit': ({ send }) => { posts++; send(200, { id: 42 }); },
    'GET /api/game/1/challenge/1/submit': ({ send }) => send(200, { id: 42, solved: verdict ? true : null }),
  }, { LINKER_TOKEN: 'fixture', LINKER_GAME: '1', LINKER_SETTLE_MS: '500' });
  assert.equal((await first.call('submit_flag', { id: '1', flag: 'pending' })).status, 'pending');
  const second = await setup(t, 'ret2shell', {}, { LINKER_TOKEN: 'fixture', LINKER_GAME: '1', LINKER_URL: `http://127.0.0.1:${first.port}`, LINKER_STATE_DIR: path.join(first.staging, 'state') });
  assert.equal((await second.call('list_submission_receipts'))[0].submissionId, '42');
  verdict = true; assert.equal((await second.call('get_submission', { id: '1', submissionId: '42' })).status, 'correct');
  assert.equal((await first.call('submit_flag', { id: '1', flag: 'pending' })).status, 'correct'); assert.equal(posts, 1);
});

test('metadata-only collection never downloads and staging rejects declared or streamed oversized files', async t => {
  const { call, hits, staging } = await setup(t, 'ctfd', {
    'GET /api/v1/challenges/1': ({ send }) => send(200, { data: { id: 1, name: 'bounds', category: 'web', description: 'fixture', files: ['/big.bin', '/stream.bin'] } }),
    'GET /big.bin': ({ res }) => { res.writeHead(200, { 'Content-Length': 2 * 1048576 }); res.end(Buffer.alloc(2 * 1048576)); },
    'GET /stream.bin': ({ res }) => { res.writeHead(200); res.write(Buffer.alloc(700000)); res.end(Buffer.alloc(700000)); },
  }, { LINKER_TOKEN: 'fixture', LINKER_MAX_ATTACHMENT_MB: '1' });
  const metadata = await call('get_challenge', { id: '1', downloadAttachments: false });
  assert.deepEqual(metadata.attachments, []); assert.equal(metadata.attachmentLinks.length, 2); assert.equal(hits.length, 1);
  assert.equal(metadata.preparation.target.kind, 'unknown'); assert.equal(metadata.preparation.materials, 'required');
  const downloaded = await call('get_challenge', { id: '1' });
  assert.equal(downloaded.attachments.length, 0); assert.equal(downloaded.attachmentErrors.length, 2);
  assert.equal(fs.readdirSync(staging, { recursive: true }).some(p => /\.part$/.test(p)), false);
});

test('capabilities never return URL credentials or query tokens', async t => {
  const base = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'token', LINKER_URL: 'http://user:password@127.0.0.1:1/path?token=query-secret' });
  const caps = await base.call('get_capabilities');
  assert.ok(!JSON.stringify(caps).includes('password'));
  assert.ok(!JSON.stringify(caps).includes('query-secret'));
  assert.equal(caps.instance, 'http://127.0.0.1:1/path', 'the sanitized instance keeps its reverse-proxy path');
});

test('paged challenge lists filter before downloading and reject stale or foreign cursors', async t => {
  let items = [
    { id: 1, name: 'first', category: 'Web', solved_by_me: false },
    { id: 2, name: 'solved', category: 'Web', solved_by_me: true },
    { id: 3, name: 'third', category: 'Pwn', solved_by_me: false },
    { id: 4, name: 'fourth', category: 'Web', solved_by_me: false },
    { id: 5, name: 'fifth', category: 'Web', solved_by_me: false },
  ];
  const routes = { 'GET /api/v1/challenges': ({ send }) => send(200, { data: items }) };
  for (const c of items) {
    routes[`GET /api/v1/challenges/${c.id}`] = ({ send }) => c.id === 4 ? send(500, { message: 'detail unavailable' })
      : send(200, { data: { ...c, description: 'description ' + c.id, files: [`/files/${c.id}.bin`] } });
    routes[`GET /files/${c.id}.bin`] = ({ send }) => send(200, Buffer.from('file-' + c.id));
  }
  const root = await setup(t, 'ctfd', routes, { LINKER_TOKEN: 'fixture' });
  const { call, rpc, hits } = root;
  assert.ok((await rpc('tools/list')).result.tools.some(tool => tool.name === 'list_challenges_page'));
  assert.equal((await call('get_capabilities')).capabilities.paginatedChallenges, true);
  const args = { category: ' web ', unsolvedOnly: true, limit: 1, details: true };
  const first = await call('list_challenges_page', args);
  assert.equal(first.total, 3); assert.equal(first.challenges[0].id, '1'); assert.ok(first.nextCursor);
  assert.equal(fs.readFileSync(first.challenges[0].attachments[0], 'utf8'), 'file-1');
  assert.deepEqual(hits.filter(hit => /\/challenges\/\d|\/files\//.test(hit)), ['GET /api/v1/challenges/1', 'GET /files/1.bin']);
  const second = await call('list_challenges_page', { ...args, cursor: first.nextCursor });
  assert.equal(second.challenges[0].id, '4'); assert.match(second.challenges[0].error, /500/); assert.ok(second.nextCursor);
  const third = await call('list_challenges_page', { ...args, cursor: second.nextCursor });
  assert.equal(third.challenges[0].id, '5'); assert.equal(third.nextCursor, null);
  const beforeSummary = hits.length;
  const summary = await call('list_challenges_page', { category: 'Web', unsolvedOnly: true, limit: 2 });
  assert.deepEqual(summary.challenges.map(c => c.id), ['1', '4']);
  assert.deepEqual(hits.slice(beforeSummary), ['GET /api/v1/challenges']);
  const resumed = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'fixture', LINKER_URL: `http://127.0.0.1:${root.port}` });
  assert.equal((await resumed.call('list_challenges_page', { ...args, details: false, cursor: first.nextCursor })).challenges[0].id, '4', 'cursor survives a new Linker process');
  assert.match((await call('list_challenges_page', { ...args, category: 'Pwn', cursor: first.nextCursor })).error, /cursor/);
  const other = await setup(t, 'ctfd', routes, { LINKER_TOKEN: 'fixture' });
  assert.match((await other.call('list_challenges_page', { ...args, cursor: first.nextCursor })).error, /cursor/);
  items = [...items].reverse();
  assert.match((await call('list_challenges_page', { ...args, cursor: first.nextCursor })).error, /cursor/);
  items = items.filter(c => c.id !== 4);
  assert.match((await call('list_challenges_page', { ...args, cursor: second.nextCursor })).error, /cursor/);
  assert.deepEqual(await call('list_challenges_page', { category: 'Crypto' }), { challenges: [], total: 0, nextCursor: null });
});

test('pages default to twenty summaries and allow changing page size without skipping items', async t => {
  const items = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, name: 'challenge ' + i, category: 'Web' }));
  const { call, hits } = await setup(t, 'ctfd', { 'GET /api/v1/challenges': ({ send }) => send(200, { data: items }) }, { LINKER_TOKEN: 'fixture' });
  const first = await call('list_challenges_page');
  assert.equal(first.challenges.length, 20); assert.equal(first.total, 25); assert.ok(first.nextCursor);
  const second = await call('list_challenges_page', { cursor: first.nextCursor, limit: 2 });
  assert.equal(second.challenges.length, 2); assert.equal(second.total, 25); assert.ok(second.nextCursor);
  const third = await call('list_challenges_page', { cursor: second.nextCursor, limit: 100 });
  assert.equal(third.challenges.length, 3); assert.equal(third.total, 25); assert.equal(third.nextCursor, null);
  assert.deepEqual([...first.challenges, ...second.challenges, ...third.challenges], await call('list_challenges'), 'old array contract and paged results agree');
  assert.deepEqual(hits, Array(4).fill('GET /api/v1/challenges'), 'summary pages do not fetch details or attachments');
});

test('list options reject invalid values and unsupported filters before platform requests', async t => {
  const { call, rpc, hits } = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'fixture' });
  assert.ok((await rpc('tools/list')).result.tools.some(tool => tool.name === 'list_challenges_page'));
  for (const args of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '2' }, { limit: null }, { category: 7 }, { category: '' },
    { cursor: null }, { cursor: 'not json' }, { cursor: 'a'.repeat(1025) },
    { cursor: Buffer.from(JSON.stringify({ v: 1, offset: -1, snapshot: 'a'.repeat(64) })).toString('base64url') }]) {
    assert.ok((await call('list_challenges_page', args)).error, JSON.stringify(args));
  }
  for (const name of ['list_challenges', 'list_challenges_page']) {
    for (const args of [{ details: 'false' }, { unsolvedOnly: 'false' }, { details: null }]) assert.ok((await call(name, args)).error);
  }
  assert.deepEqual(hits, [], 'invalid arguments cannot trigger a download or platform read');
  const r2 = await setup(t, 'ret2shell', {}, { LINKER_GAME: '1', LINKER_TOKEN: 'fixture' });
  assert.equal((await r2.call('get_capabilities')).capabilities.unsolvedFilter, false);
  for (const name of ['list_challenges', 'list_challenges_page']) assert.match((await r2.call(name, { unsolvedOnly: true })).error, /Ret2Shell|unsolvedOnly/);
  assert.deepEqual(r2.hits, []);
});

test('challenge identity separates reverse-proxy instances and preserves existing root IDs', async t => {
  const routes = {};
  for (const prefix of ['', '/spring', '/autumn']) routes[`GET ${prefix}/api/v1/challenges`] = ({ send }) =>
    send(200, { data: [{ id: 1, name: 'same title', category: 'Web' }] });
  const root = await setup(t, 'ctfd', routes, { LINKER_TOKEN: 'token' });
  const base = `http://127.0.0.1:${root.port}`;
  const spring = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'token', LINKER_URL: base + '/spring' });
  const autumn = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'token', LINKER_URL: base + '/autumn' });
  const alias = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'token', LINKER_URL: base + '/spring/' });
  const ids = await Promise.all([root, spring, autumn, alias].map(async linker => (await linker.call('list_challenges'))[0].platformId));
  assert.equal(ids[0], `ctfd:127.0.0.1:${root.port}:1`, 'ordinary root deployments retain their import identity');
  assert.equal(new Set(ids.slice(0, 3)).size, 3, 'different deployments on one host must not merge on import');
  assert.equal(ids[1], ids[3], 'a trailing slash is the same instance');
});

test('root identity retains Unicode and long legacy IDs while separating ambiguous delimiters', async t => {
  const items = ['ordinary', '中文', 'a?b', 'x'.repeat(250), 'c', 'b:c'].map(id => ({ id, name: id }));
  const root = await setup(t, 'ctfd', {
    'GET /api/v1/challenges': ({ send }) => send(200, { data: items }),
  }, { LINKER_TOKEN: 'token' });
  const listed = await root.call('list_challenges');
  for (const item of listed.filter(c => !c.id.includes(':'))) {
    const legacy = `ctfd:127.0.0.1:${root.port}:${item.id}`;
    assert.equal(item.platformId, legacy.length <= 200 ? legacy : 'sha256:' + crypto.createHash('sha256').update(legacy).digest('hex'));
  }
  const first = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'token', LINKER_URL: `http://127.0.0.1:${root.port}`, LINKER_GAME: 'a:b' });
  const second = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'token', LINKER_URL: `http://127.0.0.1:${root.port}`, LINKER_GAME: 'a' });
  assert.notEqual((await first.call('list_challenges')).find(c => c.id === 'c').platformId,
    (await second.call('list_challenges')).find(c => c.id === 'b:c').platformId, 'game/id boundaries must remain distinct');
});

test('attachment staging separates instance paths and IDs that sanitize to the same name', async t => {
  const routes = {};
  for (const prefix of ['/spring', '/autumn']) {
    for (const id of ['a:b', 'a?b']) routes[`GET ${prefix}/api/v1/challenges/${encodeURIComponent(id)}`] = ({ send }) =>
      send(200, { data: { id, name: 'same title', files: [`/files/${encodeURIComponent(id)}/same.bin`] } });
    for (const id of ['a:b', 'a?b']) routes[`GET ${prefix}/files/${encodeURIComponent(id)}/same.bin`] = ({ send }) =>
      send(200, Buffer.from(prefix + ':' + id));
  }
  const platform = await setup(t, 'ctfd', routes, { LINKER_TOKEN: 'token' });
  const base = `http://127.0.0.1:${platform.port}`;
  const spring = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'token', LINKER_URL: base + '/spring', LINKER_STAGING: platform.staging });
  const autumn = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'token', LINKER_URL: base + '/autumn', LINKER_STAGING: platform.staging });
  const first = await spring.call('get_challenge', { id: 'a:b' });
  const second = await spring.call('get_challenge', { id: 'a?b' });
  const third = await autumn.call('get_challenge', { id: 'a:b' });
  const files = [first, second, third].map(c => { assert.equal(c.error, undefined, JSON.stringify(c)); assert.equal(c.attachmentErrors, undefined); return c.attachments[0]; });
  assert.equal(new Set(files).size, 3, 'distinct source identities must keep distinct files');
  assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), ['/spring:a:b', '/spring:a?b', '/autumn:a:b']);
});

test('submission preserves the exact candidate and rejects non-string flags before posting', async t => {
  const submitted = [];
  const { call } = await setup(t, 'ctfd', {
    'POST /api/v1/challenges/attempt': ({ body, send }) => { submitted.push(body.submission); send(200, { data: { status: 'incorrect' } }); },
  }, { LINKER_TOKEN: 'token' });
  for (const flag of [' flag{spaces} ', 'flag{spaces}', '\tflag{spaces}\n']) {
    const result = await call('submit_flag', { id: '1', flag });
    assert.equal(result.status, 'incorrect');
    assert.equal(result.cached, undefined, 'different candidate bytes are different submissions');
  }
  assert.deepEqual(submitted, [' flag{spaces} ', 'flag{spaces}', '\tflag{spaces}\n']);
  assert.equal((await call('submit_flag', { id: '1', flag: ' flag{spaces} ' })).cached, true);
  for (const flag of [123, null, {}, '', ' \t\n', 'x'.repeat(1001)]) assert.match((await call('submit_flag', { id: '1', flag })).error, /flag/);
  assert.equal(submitted.length, 3, 'invalid arguments never consume a submission attempt');
});

test('attachment redirects cannot reach a different local service', async t => {
  let privateHits = 0;
  const privateServer = http.createServer((_req, res) => { privateHits++; res.end('private'); });
  await new Promise(resolve => privateServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { privateServer.close(); privateServer.closeAllConnections(); });
  const { call, port } = await setup(t, 'ctfd', {
    'GET /api/v1/challenges/1': ({ send }) => send(200, { success: true, data: {
      id: 1, name: 'redirect', files: ['/redirect'],
    } }),
    'GET /redirect': ({ res }) => { res.writeHead(302, { Location: `http://127.0.0.1:${privateServer.address().port}/secret` }); res.end(); },
  }, { LINKER_TOKEN: 't0k' });
  const challenge = await call('get_challenge', { id: '1' });
  assert.deepEqual(challenge.attachments, []);
  assert.match(challenge.attachmentErrors[0], /本机|内网|重定向/);
  assert.equal(privateHits, 0, `redirect from platform port ${port} must be rejected before requesting the private target`);
});

test('ctfd: token auth, details with attachments, and every attempt status maps to the contract', async t => {
  let fileVersion = 1, sendValidators = true, duplicatePosts = 0;
  const authed = req => req.headers.authorization === 'Token t0k' && /json/.test(req.headers['content-type'] || '');
  const guard = handler => ctx => authed(ctx.req) ? handler(ctx) : ctx.send(401, { message: 'Your access token is invalid' });
  const { rpc, call, hits, staging, port, verify } = await setup(t, 'ctfd', {
    'GET /api/v1/challenges': guard(({ send }) => send(200, { success: true, data: [
      { id: 1, name: 'ez sql', category: 'Web', value: 100, solved_by_me: false }, { id: 2, name: 'done', category: 'Pwn', value: 50, solved_by_me: true }] })),
    'GET /api/v1/challenges/1': guard(({ send }) => send(200, { success: true, data: { id: 1, name: 'ez sql', category: 'Web', value: 100, solved_by_me: false,
      description: 'login form', connection_info: 'http://10.0.0.1/', hints: [{ id: 1, cost: 0, content: 'try quotes' }, { id: 2, cost: 50 }], files: ['/files/abc/src.zip?token=signed'] } })),
    'GET /api/v1/challenges/2': guard(({ send }) => send(500, { message: 'boom' })),
    'GET /files/abc/src.zip': ({ req, res, send }) => {
      const etag = `"v${fileVersion}"`;
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); return res.end(); }
      send(200, Buffer.from(fileVersion === 1 ? [1, 2, 3] : [4, 5, 6]), sendValidators ? { ETag: etag } : {});
    },
    'POST /api/v1/challenges/attempt': guard(({ body, send }) => {
      assert.equal(body.challenge_id, 1, 'numeric ids are sent as numbers');
      const flag = body.submission;
      if (flag === 'flag{ok}') return send(200, { success: true, data: { status: 'correct', message: 'Correct' } });
      if (flag === 'flag{dup}') return send(200, { success: true, data: { status: 'already_solved', message: 'Correct but you already solved this' } });
      if (flag === 'flag{slow}') return send(429, { success: true, data: { status: 'ratelimited', message: 'Not accepted. Try again in 17 seconds' } });
      if (flag === 'flag{part}') return send(200, { success: true, data: { status: 'partial', message: 'Partially correct' } });
      if (flag === 'flag{crash}') return send(502, 'bad gateway');
      if (flag === 'flag{race}') { duplicatePosts++; return setTimeout(() => send(200, { success: true, data: { status: 'incorrect', message: 'Incorrect' } }), 50); }
      send(200, { success: true, data: { status: 'incorrect', message: 'Incorrect' } });
    }),
  }, { LINKER_TOKEN: 't0k' });

  const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.result.protocolVersion, '2025-06-18'); assert.equal(init.result.serverInfo.name, 'ctf-linker-ctfd');
  const { tools } = (await rpc('tools/list')).result;
  assert.deepEqual(tools.map(tool => tool.name), ['get_capabilities', 'list_challenges', 'list_challenges_page', 'get_challenge', 'submit_flag', 'list_submission_receipts'], 'ctfd has no submission lookup, so the tool is not offered');
  const caps = await call('get_capabilities');
  assert.equal(caps.configured, true); assert.equal(caps.capabilities.submissionQuery, false); assert.ok(!JSON.stringify(caps).includes('t0k'), 'credentials never reach the agent');

  const pid = `ctfd:127.0.0.1:${port}:1`;
  assert.deepEqual(await call('list_challenges', { unsolvedOnly: true }), [{ id: '1', title: 'ez sql', category: 'Web', score: 100, solved: false, platformId: pid }]);
  const [first, second] = await call('list_challenges', { details: true });
  assert.equal(first.desc, 'login form'); assert.equal(first.target, 'http://10.0.0.1/'); assert.deepEqual(first.hints, ['try quotes']); assert.equal(first.platformId, pid);
  assert.deepEqual([...fs.readFileSync(first.attachments[0])], [1, 2, 3]); assert.ok(first.attachments[0].startsWith(staging)); assert.equal(path.basename(first.attachments[0]), 'src.zip');
  assert.match(second.error, /HTTP 500/, 'one broken challenge does not fail the list'); assert.equal(second.title, 'done');
  await call('get_challenge', { id: '1' });
  assert.equal(hits.filter(hit => hit === 'GET /files/abc/src.zip').length, 2, 'cached attachments are conditionally revalidated');
  fileVersion = 2;
  await call('get_challenge', { id: '1' });
  assert.deepEqual([...fs.readFileSync(first.attachments[0])], [4, 5, 6], 'a changed same-name attachment replaces the cached bytes');
  await call('get_challenge', { id: '1' });
  assert.equal(hits.filter(hit => hit === 'GET /files/abc/src.zip').length, 4, 'unchanged bytes reuse the server validator');
  fileVersion = 3; sendValidators = false;
  await call('get_challenge', { id: '1' });
  const beforeRefresh = hits.filter(hit => hit === 'GET /files/abc/src.zip').length;
  await call('get_challenge', { id: '1' });
  assert.equal(hits.filter(hit => hit === 'GET /files/abc/src.zip').length, beforeRefresh + 1, 'explicit refresh works when the platform has no cache validator');

  assert.deepEqual(await call('submit_flag', { id: '1', flag: 'flag{ok}' }), { status: 'correct', message: 'Correct' });
  assert.deepEqual(await call('submit_flag', { id: '1', flag: 'flag{no}' }), { status: 'incorrect', message: 'Incorrect' });
  assert.equal((await call('submit_flag', { id: '1', flag: 'flag{dup}' })).status, 'already_solved');
  assert.deepEqual(await call('submit_flag', { id: '1', flag: 'flag{slow}' }), { status: 'rate_limited', message: 'Not accepted. Try again in 17 seconds', retryAfter: 17 });
  assert.equal((await call('submit_flag', { id: '1', flag: 'flag{part}' })).status, 'unknown', 'a partial solve is not a verdict and cannot safely be replayed');
  assert.equal((await call('submit_flag', { id: '1', flag: 'flag{crash}' })).status, 'unknown', 'a 5xx leaves acceptance unknown');
  const beforeUnknown = hits.filter(hit => hit === 'POST /api/v1/challenges/attempt').length;
  assert.equal((await call('submit_flag', { id: '1', flag: 'flag{crash}' })).cached, true, 'an unknown submission is not blindly retried');
  assert.equal(hits.filter(hit => hit === 'POST /api/v1/challenges/attempt').length, beforeUnknown);
  const raced = await Promise.all([call('submit_flag', { id: '1', flag: 'flag{race}' }), call('submit_flag', { id: '1', flag: 'flag{race}' })]);
  assert.equal(duplicatePosts, 1, 'parallel calls for one candidate issue a single POST');
  assert.ok(raced.every(result => result.status === 'incorrect'));
  const before = hits.length;
  const cached = await call('submit_flag', { id: '1', flag: 'flag{no}' });
  assert.equal(cached.status, 'incorrect'); assert.equal(cached.cached, true); assert.ok(cached.candidateHash);
  assert.equal(hits.length, before, 'a judged candidate is not submitted twice');
  assert.match((await call('submit_flag', { id: '1', flag: ' ' })).error, /flag/);
  // U+2028 inside a JSON string must not split the frame
  assert.equal((await call('submit_flag', { id: '1', flag: 'flag{a b}' })).status, 'incorrect');
  const report = await verify(); assert.equal(report.ok, true, JSON.stringify(report));
});

test('gzctf: encrypted login, re-login on an expired cookie, async verdict polling', async t => {
  const server = crypto.generateKeyPairSync('x25519');
  const publicKey = server.publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64');
  // GZCTF CryptoUtils.DecryptData: ephemeral key(32) | nonce(12) | ciphertext | tag(16)
  const open = sealed => {
    const data = Buffer.from(sealed, 'base64');
    const peer = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), data.subarray(0, 32)]), format: 'der', type: 'spki' });
    const key = crypto.createHash('sha256').update(crypto.diffieHellman({ privateKey: server.privateKey, publicKey: peer })).digest();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(32, 44)); decipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([decipher.update(data.subarray(44, -16)), decipher.final()]).toString();
  };
  let session = 0, logins = 0, configReads = 0, status102 = 'FlagSubmitted'; const polls = new Map(), flags = new Map();
  const guard = handler => ctx => ctx.req.headers.cookie === 'GZCTF_Token=s' + session ? handler(ctx) : ctx.send(401, { title: 'unauthorized', status: 401 });
  const { call, staging, verify } = await setup(t, 'gzctf', {
    'GET /api/config': ({ send }) => send(++configReads === 1 ? 503 : 200, configReads === 1 ? { title: 'temporary error' } : { title: 'GZ::CTF', apiPublicKey: publicKey }),
    'POST /api/account/login': ({ body, send }) => {
      let password; try { password = open(body.password); } catch { return send(401, { title: 'bad credentials' }); }
      if (body.userName !== 'alice' || password !== 'p@ss') return send(401, { title: 'bad credentials' });
      logins++; send(200, null, { 'Set-Cookie': `GZCTF_Token=s${++session}; path=/; httponly` });
    },
    'GET /api/game/3/details': guard(({ send }) => send(200, { challenges: { Web: [{ id: 7, title: 'gz web', category: 'Web', score: 500, solved: 12 }], Misc: [{ id: 8, title: 'sign in', category: 'Misc', score: 10, solved: 99 }] },
      rank: { solvedChallenges: [{ id: 8, score: 10 }] } })),
    'GET /api/game/3/challenges/7': guard(({ send }) => send(200, { id: 7, title: 'gz web', category: 'Web', score: 500, type: 'StaticAttachment', content: 'desc', hints: ['h1'], context: { url: '/assets/deadbeef/a b.bin', instanceEntry: null } })),
    'GET /api/game/3/challenges/8': guard(({ send }) => send(200, { id: 8, title: 'sign in', category: 'Misc', score: 10, type: 'DynamicContainer', content: '', hints: null, context: { url: null, instanceEntry: null } })),
    'GET /assets/deadbeef/a%20b.bin': ({ send }) => send(200, Buffer.from('gz')),
    'POST /api/game/3/challenges/7': guard(({ body, send }) => { const id = flags.size + 100; flags.set(id, open(body.flag)); send(200, id); }),
    'GET /api/game/3/challenges/7/status/100': guard(({ send }) => { const n = (polls.get(100) || 0) + 1; polls.set(100, n); send(200, n < 2 ? 'FlagSubmitted' : flags.get(100) === 'flag{gz}' ? 'Accepted' : 'WrongAnswer'); }),
    'GET /api/game/3/challenges/7/status/101': guard(({ send }) => send(200, flags.get(101) === 'flag{never}' ? 'FlagSubmitted' : 'WrongAnswer')),
    'GET /api/game/3/challenges/7/status/102': guard(({ send }) => send(200, status102)),
  }, { LINKER_GAME: '3', LINKER_USER: 'alice', LINKER_PASSWORD: 'p@ss', LINKER_SETTLE_MS: '1200' });

  assert.ok((await call('list_challenges')).error, 'a failed config read is reported');
  const list = await call('list_challenges', { details: true });
  assert.equal(configReads, 2, 'a failed config read is retried on the next tool call');
  assert.equal(logins, 1, 'concurrent detail requests share one login');
  assert.deepEqual(list.map(c => [c.id, c.title, c.category, c.solved]), [['7', 'gz web', 'Web', false], ['8', 'sign in', 'Misc', true]]);
  assert.equal(path.basename(list[0].attachments[0]), 'a b.bin'); assert.equal(fs.readFileSync(list[0].attachments[0], 'utf8'), 'gz'); assert.ok(list[0].attachments[0].startsWith(staging));
  assert.equal(list[1].dynamic, true, 'a container challenge without a running instance is flagged'); assert.deepEqual(list[1].attachments, []);

  session = 50; // the platform forgets our cookie
  const accepted = await call('submit_flag', { id: '7', flag: 'flag{gz}' });
  assert.equal(logins, 2, 'a 401 triggers one re-login and the request is retried');
  assert.deepEqual(accepted, { status: 'correct', submissionId: '100', message: 'Accepted' }); assert.equal(flags.get(100), 'flag{gz}', 'the flag is sealed with the platform key');
  assert.equal((await call('submit_flag', { id: '7', flag: 'flag{wrong}' })).status, 'incorrect');
  const stuck = await call('submit_flag', { id: '7', flag: 'flag{never}' });
  assert.equal(stuck.status, 'pending', 'an unjudged submission stays pending instead of becoming a verdict'); assert.equal(stuck.submissionId, '102');
  assert.equal((await call('submit_flag', { id: '7', flag: 'flag{never}' })).cached, true, 'pending candidates are queried, not submitted again');
  assert.equal(flags.size, 3);
  status102 = 'Accepted';
  assert.equal((await call('get_submission', { id: '7', submissionId: '102' })).status, 'correct');
  assert.equal((await call('submit_flag', { id: '7', flag: 'flag{never}' })).status, 'correct', 'a manual lookup refreshes the cached verdict');
  assert.equal(flags.size, 3);
  const known = await call('get_submission', { id: '7', submissionId: '101' });
  assert.equal(known.status, 'incorrect'); assert.equal(known.submissionId, '101'); assert.equal(known.cached, true);
  const report = await verify(); assert.equal(report.ok, true, JSON.stringify(report));
});

test('ret2shell: basic auth, tags, file listing, queue-judged submissions and rate limit', async t => {
  const basic = 'Basic ' + Buffer.from('bob:pw').toString('base64');
  const guard = handler => ctx => ctx.req.headers.authorization === basic ? handler(ctx) : ctx.send(401, 'unauthorized');
  const item = { id: 5, name: 'r2 pwn', content: 'pwn me', hidden: false, game_id: 9, score: 300, tag: [{ name: 'heap', primary: false }, { name: 'Pwn', primary: true }] };
  let submitted = 0;
  const { call, rpc, verify } = await setup(t, 'ret2shell', {
    'GET /api/game/9/challenge': guard(({ send }) => send(200, [[item, { ...item, id: 6, name: 'draft', hidden: true }], 1])),
    'GET /api/game/9/challenge/5': guard(({ send }) => send(200, item)),
    'GET /api/game/9/challenge/5/file': guard(({ url, send }) => url.searchParams.get('file')
      ? send(200, Buffer.from(url.searchParams.get('folder') === 'static' ? 'elf' : 'archive'), { 'Content-Disposition': 'attachment; filename="chall"' })
      : send(200, [{ folder: 'static', file: 'chall' }, { folder: 'archive', file: 'chall' }])),
    'GET /api/game/9/challenge/5/submit': guard(({ url, send }) => {
      const id = url.searchParams.get('id');
      if (!id) return send(200, { solved: false, solves: 3 });
      send(200, { id: Number(id), challenge_id: 5, user_id: 1, solved: id === '41' ? true : id === '42' ? false : null, result: id === '42' ? 'wrong answer' : null });
    }),
    'POST /api/game/9/challenge/5/submit': guard(({ body, send }) => {
      if (body.content === 'flag{flood}') return send(429, 'too many submissions, please calmdown and try again 5 miniutes later');
      if (body.content === 'flag{locked}') return send(403, 'please solve the prerequisite challenges first');
      send(200, { id: 41 + submitted++, challenge_id: 5, content: body.content, solved: null, result: null });
    }),
  }, { LINKER_GAME: '9', LINKER_USER: 'bob', LINKER_PASSWORD: 'pw' });

  assert.ok((await rpc('tools/list')).result.tools.some(tool => tool.name === 'get_submission'));
  assert.ok((await call('get_capabilities')).notes.some(note => note.includes('10 次')), 'the platform submission budget is surfaced');
  const list = await call('list_challenges');
  assert.deepEqual(list.map(c => [c.id, c.title, c.category, c.score]), [['5', 'r2 pwn', 'Pwn', 300]], 'hidden challenges are skipped and the primary tag is the category');
  const full = await call('get_challenge', { id: '5' });
  assert.equal(full.desc, 'pwn me'); assert.equal(full.solved, false);
  assert.notEqual(full.attachments[0], full.attachments[1], 'same-named attachments from different folders keep separate paths');
  assert.deepEqual(full.attachments.map(file => fs.readFileSync(file, 'utf8')), ['elf', 'archive']);
  assert.deepEqual(await call('submit_flag', { id: '5', flag: 'flag{r2}' }), { status: 'correct', submissionId: '41', message: '' });
  assert.deepEqual(await call('submit_flag', { id: '5', flag: 'flag{bad}' }), { status: 'incorrect', submissionId: '42', message: 'wrong answer' });
  const flood = await call('submit_flag', { id: '5', flag: 'flag{flood}' });
  assert.equal(flood.status, 'rate_limited'); assert.equal(flood.retryAfter, 300);
  assert.equal((await call('submit_flag', { id: '5', flag: 'flag{locked}' })).status, 'error');
  const report = await verify(); assert.equal(report.ok, true, JSON.stringify(report));
});

test('a misconfigured linker explains what is missing and an unreachable platform leaves the submission unknown', async t => {
  const missing = await setup(t, 'gzctf', {});
  const caps = await missing.call('get_capabilities');
  assert.equal(caps.configured, false); assert.match(caps.problem, /LINKER_GAME/);
  assert.match((await missing.call('list_challenges')).error, /LINKER_GAME/);
  const dead = await setup(t, 'ctfd', {}, { LINKER_TOKEN: 'x', LINKER_URL: 'http://127.0.0.1:1' });
  assert.equal((await dead.call('submit_flag', { id: '1', flag: 'flag{x}' })).status, 'unknown', 'a transport failure is never reported as incorrect');
  assert.ok((await dead.call('list_challenges')).error);
});
