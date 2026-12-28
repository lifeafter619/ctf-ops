'use strict';
const assert = require('node:assert/strict');
const { test: nodeTest } = require('node:test');
// 同一文件里的用例串行执行。probe/run-tests.cjs 起多个进程,各带 CTF_TEST_SHARD=i/n 只登记第 i 份,并行跑完整个文件;
// 不带该变量(直接 node --test 本文件)时登记全部用例。用例彼此独立:各自的 harness()、临时目录和端口
const [shard, shards] = (process.env.CTF_TEST_SHARD || '0/1').split('/').map(Number);
// 写错或残留的取值(8/8、0/0、x/y)会一个用例都不登记,而 node --test 对空文件照样报通过
assert.ok(Number.isInteger(shard) && Number.isInteger(shards) && shard >= 0 && shard < shards, 'CTF_TEST_SHARD 需为 i/n 且 0 <= i < n，当前为 ' + process.env.CTF_TEST_SHARD);
let registered = 0;
const test = (...args) => { if (registered++ % shards === shard) nodeTest(...args); };
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { DatabaseSync } = require('node:sqlite');

// Run the real server code against temporary files and a local protocol stub.
function harness(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-console-test-'));
  fs.cpSync(path.join(__dirname, '..', 'remote'), path.join(root, 'remote'), { recursive: true, filter: source => !source.endsWith('__pycache__') });
  fs.copyFileSync(path.join(__dirname, '..', 'upload-hash.js'), path.join(root, 'upload-hash.js'));
  fs.mkdirSync(path.join(root, 'server'));
  fs.copyFileSync(path.join(__dirname, '..', 'server', 'untar.cjs'), path.join(root, 'server', 'untar.cjs'));
  fs.copyFileSync(path.join(__dirname, '..', 'console.html'), path.join(root, 'console.html'));
  fs.cpSync(path.join(__dirname, '..', 'web'), path.join(root, 'web'), { recursive: true });
  const timers = new Set();
  const intervals = new Map();
  const output = [];     // console.log/error 输出,按调用顺序记录
  const handlers = new Map(); // 生命周期代码注册的 process 事件处理器
  const proc = Object.create(process);
  // vm 进程环境默认剥离宿主注入的 ZCODE_* provider 变量:在 zcode 桌面端宿主里跑测试时,
  // 环境自带 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE 等会让 appServerEnv 第一道检查直接透传,
  // provider 回退测试把透传值当成候选结果(环境 artifact,非代码行为)。先设默认值;
  // options.process 传 env 时随下方 defineProperty 循环整体覆盖。
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv))
    if (/^ZCODE_(BUILTIN_PROVIDER_CONFIG_FILE|PERSONAL_PROVIDER_CONFIG_FILE|BASE_URL|ENDPOINT_ORIGIN|PRODUCTION_BASE_URL|TEST_BASE_URL|DATA_BASE_DIR|ENV)$/.test(key)) delete cleanEnv[key];
  Object.defineProperty(proc, 'env', { value: cleanEnv, writable: true, enumerable: true, configurable: true });
  // options.process 通常是 {...process, env}:直接 Object.assign 会撞上 process 的只读/访问器属性
  // (TypeError: Cannot assign to read only property 'version'),用 defineProperty 建自有属性绕过继承
  for (const [key, value] of Object.entries(options.process || {})) {
    Object.defineProperty(proc, key, { value, writable: true, enumerable: true, configurable: true });
  }
  proc.on = (name, fn) => { handlers.set(name, fn); return proc; };
  // 不能直接写 proc.exitCode:process.exitCode 是原型上的访问器,赋值会经 setter 改掉本进程的真实退出码,
  // node:test 的子进程随即以 1 退出,表现为文件级 'test failed'(exitCode: 1)。改为自有 getter。
  let exitCode = null;
  proc.exit = code => { exitCode = code; };
  Object.defineProperty(proc, 'exitCode', { get: () => exitCode, configurable: true });
  // The server source lives in server/*.js. Like console.js, run every part as its own script, in order, in one shared scope.
  const { PARTS, partFile } = require('../server/parts.cjs');
  const repo = path.join(__dirname, '..');
  // Exercise retained legacy code only inside an isolated VM with fake SSH.
  const readPart = name => fs.readFileSync(partFile(repo, name), 'utf8')
    .replace("const PAUSED_REMOTE_ENGINES = new Set(['claude', 'codex']);", match => options.legacyRemote ? 'const PAUSED_REMOTE_ENGINES = new Set();' : match);
  // Performance probes compare against older single-file versions by intercepting this read; such a source runs as one script.
  const entry = fs.readFileSync(path.join(repo, 'console.js'), 'utf8'), monolith = entry.includes('\nstore.load();');
  const source = monolith ? entry : readPart(PARTS.at(-1)); // otherwise the boot part, split below at store.load()
  const boundary = source.lastIndexOf('\nstore.load();');
  assert.ok(boundary > 0);
  const context = vm.createContext({
    __dirname: root, Buffer, URL, fetch, AbortSignal,
    console: { log: (...args) => output.push(['log', ...args]), error: (...args) => output.push(['error', ...args]) },
    process: proc,
    require: name => name === './linux-hosts.cjs' && options.linux ? options.linux : name.startsWith('./') ? require(path.join(__dirname, '..', name)) : name === 'os' ? { ...os, homedir: () => root }
      : name === 'crypto' && options.crypto ? options.crypto
      : name === 'fs' && options.fs ? options.fs
      : name === 'child_process' && (options.spawn || options.exec) ? { ...require(name),
        ...(options.spawn ? { spawn: options.spawn } : {}), ...(options.exec ? { exec: options.exec } : {}) } : require(name),
    setTimeout: (fn, ms) => { const timer = (options.setTimeout || setTimeout)(fn, ms); timers.add(timer); return timer; },
    clearTimeout, setInterval: (fn, ms) => { intervals.set(ms, fn); return 0; }, clearInterval,
  });
  // Baseline comparisons (performance-check, load-check) evaluate older sources that predate some of these names.
  const exported = 'store zc ZcClient RingBuf sessions queue pump indexer server INDEX_REQUIRED_COLS T_GLOBAL SEARCH_POLICY DEFAULT_TEMPLATES renderPrompt precheckModel makeFlagWindow newChallenge mirrorMeta dispatchChallenge stopChallenge feedChallenge turnStarted turnCompleted turnFailed appendDelta flushAllLogs setStatus reconcile correctStaleRunning sseClients sseSend autoWriteup nativeWorkspace pauseNativeSessions killOrphanAppServer sidIndex challengeBySession RemoteCliExecutor remoteExecutors executorIdOf startupRemoteExecutors cleanupCancelledUploads parseQuizAnswers quizChannels quizLevelParams armStartupWatch verifyWriteupArtifact extractWriteupBlock sanitizeTitle remoteSafeNameOk restoreWorkflow upgradeFactoryTemplates setStall logTailCache'.split(' ');
  if (!monolith) for (const name of PARTS.slice(0, -1)) vm.runInContext(readPart(name), context, { filename: partFile(repo, name) });
  const app = vm.runInContext(source.slice(0, boundary)
    + `\n({${exported.map(name => `${name}: typeof ${name} === 'undefined' ? undefined : ${name}`).join(', ')}})`, context);
  app.store.load();
  app.indexer.ok = false;
  app.zc.down = false;
  // store.load() 之后是监听失败处理、就绪回调、flushState、SIGINT/SIGTERM 与崩溃兜底:
  // 此前完全不被加载,崩溃落盘、端口占用这些行为零覆盖。这里在同一 context 里补加载,
  // 只把 server.listen 换成记录回调的桩(测试里不真占端口),process 事件注册到上面的 proc。
  // 必须在 store.load() 之后求值:尾部会读 store.config.port。
  const tail = source.slice(boundary).replace(/^\nstore\.load\(\);\n/, '\n');
  const lifecycle = vm.runInContext(
    'let __listen = null;\nconst __listenStub = (port, host, cb) => { __listen = { port, host, cb }; };\n'
    + tail.replace('server.listen(', '__listenStub(')
    + '\n;({ flushState, listen: () => __listen })', context);
  app.flushState = lifecycle.flushState;
  app.listen = lifecycle.listen;
  app.output = output;
  app.handlers = handlers;
  app.process = proc;
  let next = 0;
  app.zc.req = async method => ({ result: method === 'session/create' ? { session: { sessionId: 'sess_test_' + (++next) } } : method === 'workspace/check' ? { ok: true } : {} });
  app.add = title => {
    const c = app.newChallenge('web', title);
    fs.mkdirSync(path.join(root, 'tasks', c.dir));
    app.store.challenges.push(c);
    app.mirrorMeta(c);
    return c;
  };
  app.root = root;
  app.intervals = intervals;
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    app.server.closeAllConnections();
    if (app.server.listening) await new Promise(resolve => app.server.close(resolve));
    assert.equal(path.dirname(root), os.tmpdir());
    assert.ok(path.basename(root).startsWith('ctf-console-test-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return app;
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

// Scheduler/error fixtures below start from an operator-accepted result. The
// operator tests above exercise the real verdict endpoint and unconfirmed state.
function acceptLatest(app, c) {
  const candidate = c.candidates?.find(item => item.sessionId === c.sessionId && item.verdict === 'pending');
  if (!candidate) return;
  candidate.verdict = 'correct'; c.flag = candidate.value; c.status = 'solved';
  c.verdictRevision = (c.verdictRevision || 0) + 1;
  c.pendingAction = app.store.config.autoWriteup === false ? null : {
    kind: 'writeup', sessionId: c.sessionId, revision: c.verdictRevision, value: c.flag, status: 'pending',
  };
  c.timeline.push({ t: Date.now(), event: 'flag-correct', note: c.flag });
}
function appendAccepted(app, c, text) { app.appendDelta(c, text); acceptLatest(app, c); }

const verdict = (app, c, correct = true, value = c.candidates?.find(x => x.sessionId === c.sessionId && x.verdict === 'pending')?.value) =>
  api(app, 'POST', `/api/challenges/${c.id}/verdict`, { value, correct, sessionId: c.sessionId });

test('operator candidates require a verdict and never schedule writeup from model claims', async t => {
  const app = harness(t), c = app.add('operator-review');
  await app.dispatchChallenge(c, true);
  app.appendDelta(c, 'FLAG: result{untrusted}\n');
  assert.equal(c.flag, null);
  assert.equal(c.status, 'review');
  assert.equal(c.candidates[0].verdict, 'pending');
  app.turnCompleted(c); await tick();
  assert.equal(c.status, 'review');
  assert.equal(c.wpFed, false);
});

test('custom regex matching is bounded, visible and recoverable', () => {
  require('node:child_process').execFileSync(process.execPath, [path.join(__dirname, 'regex-check.cjs')], { timeout: 12000 });
});

for (const resource of ['challenges', 'boards']) test(`resource ids retry collisions for ${resource}`, async t => {
  const crypto = require('node:crypto');
  let fixed = false, calls = 0;
  const app = harness(t, { crypto: { ...crypto, randomBytes(size) {
    return fixed ? Buffer.alloc(size, ++calls <= 2 ? 1 : 2) : crypto.randomBytes(size);
  } } });
  fixed = true;
  const first = await api(app, 'POST', '/api/' + resource, { boardId: 'web', title: 'id-first', name: 'id-first' });
  const second = await api(app, 'POST', '/api/' + resource, { boardId: 'web', title: 'id-second', name: 'id-second' });
  assert.equal(first.status, 200); assert.equal(second.status, 200);
  const key = resource === 'challenges' ? 'challenge' : 'board';
  assert.notEqual(first.body[key].id, second.body[key].id, 'a repeated random value must never alias another resource');
  assert.ok(second.body[key].id.length >= 26, 'new ids must have at least 96 bits of randomness');
});

test('token rotation commits revocation before reporting success and preserves credentials on disk failure', async t => {
  let fail = false;
  const app = harness(t, { fs: { ...fs, renameSync(from, to) {
    if (fail && to.endsWith('config.json')) throw new Error('fixture config write denied');
    return fs.renameSync(from, to);
  } } });
  const original = app.store.config.token, file = path.join(app.root, 'data/config.json');
  const first = await api(app, 'POST', '/api/config/reset-token');
  assert.equal(first.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, first.body.token, 'successful revocation must survive immediate restart');
  assert.equal((await api(app, 'GET', '/api/config', undefined, original)).status, 401);
  const stream = { end() { this.ended = true; }, write() {} }; app.sseClients.add(stream);
  fail = true;
  const rejected = await api(app, 'POST', '/api/config/reset-token');
  assert.equal(rejected.status, 507);
  assert.equal(app.store.config.token, first.body.token);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, first.body.token);
  assert.equal(stream.ended, undefined, 'failed rotation must not disconnect authenticated clients');
  assert.equal((await api(app, 'GET', '/api/config')).status, 200);
});

for (const operation of ['create', 'rename', 'delete']) test(`task filesystem ${operation} remains consistent when state persistence fails`, async t => {
  let fail = false;
  const app = harness(t, { fs: { ...fs, renameSync(from, to) {
    if (fail && to.endsWith('challenges.json')) throw new Error('fixture state write denied');
    return fs.renameSync(from, to);
  } } });
  const c = app.add('durable-task');
  app.store._save('challenges.json', app.store.challenges);
  const original = JSON.stringify(c), dir = path.join(app.root, 'tasks', c.dir);
  fs.writeFileSync(path.join(dir, 'evidence.txt'), 'keep evidence');
  fail = true;
  const request = () => operation === 'create'
    ? api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'durable-created' })
    : operation === 'rename' ? api(app, 'PUT', '/api/challenges/' + c.id, { title: 'durable-renamed' })
    : api(app, 'DELETE', '/api/challenges/' + c.id + '?purgeDir=1');
  const rejected = await request();
  assert.equal(rejected.status, 507);
  assert.equal(app.store.challenges.length, 1);
  assert.equal(JSON.stringify(c), original, 'failed filesystem transitions must preserve card metadata');
  assert.equal(fs.readFileSync(path.join(dir, 'evidence.txt'), 'utf8'), 'keep evidence');
  assert.equal(fs.existsSync(path.join(app.root, 'tasks/durable-created')), false);
  assert.equal(fs.existsSync(path.join(app.root, 'tasks/durable-renamed')), false);
  fail = false;
  assert.equal((await request()).status, 200);
  const saved = JSON.parse(fs.readFileSync(path.join(app.root, 'data/challenges.json'), 'utf8'));
  assert.equal(JSON.stringify(saved), JSON.stringify(app.store.challenges), 'successful filesystem transitions must commit before responding');
});

test('failed combined rename and executor change preserves the live session subscription', async t => {
  let fail = false;
  const app = harness(t, { fs: { ...fs, renameSync(from, to) {
    if (fail && to.endsWith('challenges.json')) throw new Error('fixture state write denied');
    return fs.renameSync(from, to);
  } } });
  const c = app.add('combined-rename');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const sid = c.sessionId, tracker = app.sessions.get(sid);
  const forgotten = [];
  app.zc.desktop = { forget: async id => forgotten.push(id) };
  app.store.config.executors = [{ id: 'fixture', engines: ['zcode'], remoteRoot: '/opt/fixture' }];
  const original = JSON.stringify(c);
  fail = true;
  const result = await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'combined-renamed', executor: 'fixture' });
  assert.equal(result.status, 507);
  assert.equal(JSON.stringify(c), original);
  assert.equal(app.sessions.get(sid), tracker);
  assert.equal(app.challengeBySession(sid), c);
  assert.deepEqual(forgotten, []);
  fail = false;
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'combined-renamed', executor: 'fixture' })).status, 200);
  assert.equal(app.sessions.has(sid), false);
  assert.deepEqual(forgotten, [sid]);
  assert.equal(c.sessionId, null);
});

for (const ending of ['completed', 'failed', 'stopped', 'reconciled']) test(`native remote ${ending} reserves artifact collection before follow-up`, async t => {
  const app = harness(t), c = app.add('native-pull-' + ending), pending = deferred();
  const cfg = { id: 'fixture', engines: ['zcode'], remoteRoot: '/opt/fixture' };
  const ex = new app.RemoteCliExecutor(cfg);
  let pulls = 0;
  ex.pullArtifacts = async () => { pulls++; await pending.promise; };
  app.remoteExecutors.set(cfg.id, ex); app.store.config.executors = [cfg]; app.zc.desktop = {};
  Object.assign(c, { executor: cfg.id, engine: 'zcode', sessionId: 'sess_native_pull', nativeSession: true, status: 'running',
    remoteSession: { id: 'sess_native_pull', native: true, engine: 'zcode', dir: c.dir, root: cfg.remoteRoot } });
  app.turnStarted(c);
  const event = { method: 'session/event', params: { sessionId: c.sessionId, type: 'turn.' + ending } };
  if (ending === 'stopped') await app.stopChallenge(c);
  else if (ending === 'reconciled') {
    app.zc.subscribe = async () => {};
    app.zc.req = async () => ({ result: { session: { status: 'idle' } } });
    await app.reconcile(); await app.reconcile();
  } else { app.zc.notifyHandler(event); app.zc.notifyHandler(event); }
  await tick();
  assert.equal(pulls, 1, 'duplicate end signals must not duplicate collection');
  assert.equal((await api(app, 'DELETE', '/api/challenges/' + c.id)).status, 409);
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'during-pull' })).status, 409);
  pending.resolve(); await tick(); await tick();
  assert.equal(c.timeline.filter(item => item.event === 'artifacts-pulled').length, 1);
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'turn.completed' } });
  if (ending === 'reconciled') await app.reconcile();
  await tick(); assert.equal(pulls, 1, 'late completion or repeated recovery must not repeat collection');
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'after-pull' })).status, 200);
});

for (const scenario of ['released tracker', 'waiting follow-up']) test(`native artifact results survive a ${scenario}`, async t => {
  const app = harness(t), c = app.add('native-artifact-result'), pending = deferred();
  const cfg = { id: 'fixture', engines: ['zcode'], remoteRoot: '/opt/fixture' };
  const ex = new app.RemoteCliExecutor(cfg), sid = 'sess_native_result', calls = [];
  ex.down = false;
  ex.pullArtifacts = async () => {
    await pending.promise;
    if (scenario === 'waiting follow-up') throw new Error('fixture artifact transfer failed');
  };
  ex.prepareWorkspace = async () => { calls.push('prepare'); };
  app.remoteExecutors.set(cfg.id, ex); app.store.config.executors = [cfg];
  app.zc.desktop = { subscribed: new Set([sid]) };
  app.zc.req = async method => { calls.push(method); return { result: { session: { status: 'idle' } } }; };
  Object.assign(c, { executor: cfg.id, engine: 'zcode', sessionId: sid, nativeSession: true, status: 'running',
    remoteSession: { id: sid, native: true, engine: 'zcode', dir: c.dir, root: cfg.remoteRoot } });
  app.turnStarted(c);
  if (scenario === 'released tracker') c.status = 'failed';
  app.turnCompleted(c);
  await tick();
  if (scenario === 'released tracker') {
    app.flushAllLogs();
    assert.equal(app.sessions.has(sid), false, 'terminal trackers may be released while the transfer runs');
    pending.resolve(); await tick(); await tick();
    assert.ok(c.timeline.some(item => item.event === 'artifacts-pulled'), 'completed transfer must remain visible after tracker release');
  } else {
    const feeding = app.feedChallenge(c, 'continue after collection');
    await tick();
    assert.ok(!calls.includes('prepare') && !calls.includes('session/send'), 'follow-up must wait for artifact collection');
    pending.resolve();
    await feeding;
    assert.ok(c.timeline.some(item => item.event === 'artifacts-pull-failed' && item.note.includes('fixture artifact transfer failed')),
      'a waiting follow-up must not hide the previous transfer failure');
    assert.ok(calls.includes('session/send'));
  }
});

test('operator formats and ranked JSON candidates survive split chunks and final lines', async t => {
  const app = harness(t), c = app.add('operator-formats');
  assert.equal((await api(app, 'PUT', '/api/config', { flagFormats: ['CTF{...}', 'ticket-[0-9]{4}'] })).status, 200);
  await app.dispatchChallenge(c, true);
  app.appendDelta(c, 'CTF{custom}\nticket-1234\nCANDIDATE: {"value":"result{ranked}","confidence":');
  app.appendDelta(c, '0.9}'); app.turnCompleted(c);
  assert.deepEqual(JSON.parse(JSON.stringify(c.candidates.map(x => [x.value, x.confidence]))), [['result{ranked}', 0.9], ['CTF{custom}', null], ['ticket-1234', null]]);
  assert.equal(c.flag, null);
  assert.equal((await api(app, 'GET', '/api/state')).body.config.flagFormats.length, 2);
  assert.equal((await api(app, 'PUT', '/api/config', { flagFormats: ['['] })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/config', { flagFormats: 'CTF{...}' })).status, 400);
});

test('unknown competition flag shapes are reported without any configuration', async t => {
  const app = harness(t);
  const hits = (text, auto = true) => Array.from(app.makeFlagWindow('', [], auto).feed(text), hit => [hit.kind, hit.value]); // the app runs in another realm
  assert.deepEqual(hits('got DASCTF{w3lc0me_2026} and 0xGame{a1b2-c3d4}\n'), [['suspect', 'DASCTF{w3lc0me_2026}'], ['suspect', '0xGame{a1b2-c3d4}']]);
  assert.deepEqual(hits('NSSCTF{hello world, ok}\n'), [['suspect', 'NSSCTF{hello world, ok}']], 'a flag-like prefix may carry spaces and punctuation');
  assert.deepEqual(hits('body{margin:0} else{return} struct{uint8} \\textbf{hello} .btn{color} import{useState} x${name} d{1,3} Point{1,2}\n'), [], 'code is not reported');
  assert.deepEqual(hits('DASCTF{w3lc0me_2026}\n', false), [], 'the operator can switch the generic shape off');
  assert.deepEqual(hits('**FLAG:** `HGAME{ok_1234}`\n'), [['flag', 'HGAME{ok_1234}']], 'markdown around the protocol line is tolerated');
  assert.deepEqual(hits('> FLAG：flag{full width}\n'), [['flag', 'flag{full width}']], 'a full-width colon and inner spaces are accepted');
  assert.deepEqual(hits('FLAG: SYC{abcd} (verified against the service)\n'), [['flag', 'SYC{abcd}']], 'trailing commentary is dropped');
  assert.deepEqual(hits('- CANDIDATE: "the quick brown fox"\n'), [['suspect', 'the quick brown fox']], 'a flag without braces may contain spaces');
  assert.deepEqual(hits('the FLAG: inline{token_1}\n', false), [], 'an inline marker is still not a protocol line');

  const c = app.add('spaced-flag');
  await app.dispatchChallenge(c, true);
  app.appendDelta(c, 'FLAG: flag{two words}\n'); app.turnCompleted(c);
  assert.deepEqual(Array.from(c.candidates, x => x.value), ['flag{two words}']);
  assert.equal((await api(app, 'POST', `/api/challenges/${c.id}/verdict`, { value: 'flag{two words}', correct: true, sessionId: c.sessionId })).status, 200);
  assert.equal(c.flag, 'flag{two words}');
  assert.equal((await api(app, 'PUT', '/api/config', { flagAuto: 'no' })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/config', { flagAuto: false })).status, 200);
  assert.equal((await api(app, 'GET', '/api/state')).body.config.flagAuto, false);
});

test('the platform id stays off the prompt, out of the solver-visible notes, and drives timeline cursors', async t => {
  const app = harness(t);
  const created = await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'synced', platformId: '  ctf-2026/alpha-3  ', extra: { target: 'http://t/' } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const c = app.store.challenges.find(x => x.id === created.body.challenge.id);
  assert.equal(c.platformId, 'ctf-2026/alpha-3', 'the platform id is trimmed and kept on the card');
  assert.equal(JSON.parse(fs.readFileSync(path.join(app.root, 'data', 'challenges.json'), 'utf8')).find(x => x.id === c.id).platformId, 'ctf-2026/alpha-3', 'and it is written to disk with the card');
  assert.equal((await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'bad-platform', platformId: 'x'.repeat(201) })).status, 400);
  assert.equal((await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'bad-platform', platformId: 'two\nlines' })).status, 400);
  assert.ok(!app.store.challenges.some(x => x.title === 'bad-platform'), 'invalid platform ids create nothing');
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}`, { platformId: 5 })).status, 400);
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}`, { platformId: 'ctf-2026/alpha-3-v2' })).status, 200);
  assert.equal(c.platformId, 'ctf-2026/alpha-3-v2');
  assert.equal((await api(app, 'GET', '/api/state?logs=0')).body.challenges.find(x => x.id === c.id).platformId, 'ctf-2026/alpha-3-v2', 'the agent sees it in the state snapshot');

  await app.dispatchChallenge(c, true);
  const prompt = app.renderPrompt(c, null);
  assert.ok(!prompt.includes('alpha-3') && !prompt.includes('ctf-2026'), 'the platform id must never reach the solving prompt');
  assert.ok(!fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'meta.json'), 'utf8').includes('alpha-3'), 'nor the notes the solver can read in its own directory');

  // 时间线时间戳严格递增:同一毫秒落下的两条事件也能靠游标分出先后(MCP wait_for_events 的 since)
  app.setStatus(c, 'idle', 'turn-completed', '');
  app.setStatus(c, 'review', 'candidate', 'flag{x}');
  const stamps = c.timeline.map(entry => entry.t);
  assert.ok(stamps.length >= 4 && stamps.every((stamp, index) => !index || stamp > stamps[index - 1]), 'timeline stamps must strictly increase: ' + stamps.join());
});

test('operator verdict cannot displace a queued redispatch', async t => {
  const app = harness(t), c = app.add('queued-verdict');
  await app.dispatchChallenge(c, true);
  app.appendDelta(c, 'FLAG: result{queued}\n'); app.turnCompleted(c); await tick();
  const old = c.sessionId, revision = c.verdictRevision;
  c.queuedFrom = c.status; c.status = 'queued'; app.queue.push(c.id);
  for (const correct of [true, false]) {
    assert.equal((await verdict(app, c, correct)).status, 409);
    assert.deepEqual([c.status, c.queuedFrom, c.verdictRevision, c.candidates[0].verdict], ['queued', 'review', revision, 'pending']);
    assert.ok(app.queue.includes(c.id));
  }
  app.pump(); await tick(); await tick();
  assert.notEqual(c.sessionId, old); assert.equal(c.status, 'running');
});

test('operator correct verdict defers one writeup and returns updated state', async t => {
  const app = harness(t), c = app.add('operator-correct'), sent = [], original = app.zc.req;
  await app.dispatchChallenge(c, true);
  app.zc.req = async (method, params) => { if (method === 'session/send') sent.push(params); return original(method, params); };
  app.appendDelta(c, 'FLAG: result{accepted}\n');
  const response = await verdict(app, c);
  assert.equal(response.status, 200); assert.equal(response.body.challenge.flag, 'result{accepted}');
  assert.equal(c.status, 'solved'); assert.equal(sent.length, 0);
  assert.equal((await verdict(app, c, true, 'result{accepted}')).status, 200);
  app.turnCompleted(c); await tick();
  assert.equal(sent.length, 1); assert.equal(sent[0].sessionId, c.sessionId);
  assert.match(sent[0].content, /writeup\.md/);
  assert.equal(c.pendingAction.status, 'sent'); assert.equal(c.solveStartedAt, null);
  app.turnStarted(c); app.turnCompleted(c); await tick();
  assert.equal(sent.length, 1); assert.equal(c.status, 'solved');
});

test('operator replacement writeup cannot be settled by the previous turn', async t => {
  const app = harness(t), c = app.add('wp-replacement');
  await app.dispatchChallenge(c, true);
  app.appendDelta(c, ['FLAG: result{first}', 'FLAG: result{second}', ''].join('\n'));
  await verdict(app, c, true, 'result{first}'); app.turnCompleted(c); await tick();
  assert.equal(c.pendingAction.status, 'sent');
  app.turnStarted(c);
  await verdict(app, c, true, 'result{second}');
  const next = c.pendingAction, file = path.join(app.root, 'tasks', c.dir, 'writeup.md');
  assert.equal(next.status, 'pending');
  app.appendDelta(c, ['','```writeup', '# first', '```', ''].join('\n'));
  app.turnCompleted(c); await tick();
  assert.equal(next.completedAt, undefined); assert.equal(next.status, 'sent');
  assert.equal(fs.existsSync(file), false);
  app.turnStarted(c);
  app.appendDelta(c, ['', '```writeup', '# second', '```', ''].join('\n'));
  app.turnCompleted(c); await tick();
  assert.ok(next.completedAt); assert.equal(fs.readFileSync(file, 'utf8').trim(), '# second');
});

test('operator reversed verdict cancels pending writeup and resumes only after the current turn', async t => {
  const app = harness(t), c = app.add('operator-reversed'), sent = [], original = app.zc.req;
  await app.dispatchChallenge(c, true);
  app.zc.req = async (method, params) => { if (method === 'session/send') sent.push(params); return original(method, params); };
  app.appendDelta(c, 'FLAG: result{rejected}\n');
  await verdict(app, c); await verdict(app, c, false, 'result{rejected}');
  assert.equal(c.flag, null); assert.equal(sent.length, 0);
  assert.equal(c.pendingAction.kind, 'correction');
  app.turnCompleted(c); await tick();
  assert.equal(sent.length, 1); assert.equal(sent[0].sessionId, c.sessionId);
  assert.match(sent[0].content, /result\{rejected\}/); assert.doesNotMatch(sent[0].content, /writeup\.md/);
  app.appendDelta(c, 'FLAG: result{rejected}\n');
  assert.equal(c.candidates.length, 1); assert.equal(c.candidates[0].verdict, 'incorrect');
  assert.equal(c.status, 'running');
});

for (const correct of [true, false]) test(`operator duplicate verdict retries only its own failed ${correct ? 'writeup' : 'correction'}`, async t => {
  const app = harness(t), c = app.add('duplicate-retry');
  await app.dispatchChallenge(c, true);
  app.appendDelta(c, ['FLAG: result{other}', 'FLAG: result{target}', ''].join('\n'));
  await verdict(app, c, false, 'result{other}');
  await verdict(app, c, correct, 'result{target}');
  const action = c.pendingAction;
  Object.assign(action, { status: 'failed', error: 'offline' });
  assert.equal((await verdict(app, c, false, 'result{other}')).status, 200);
  assert.deepEqual([action.status, action.error], ['failed', 'offline']);
  assert.equal((await verdict(app, c, correct, 'result{target}')).status, 200);
  assert.deepEqual([action.status, action.error], ['pending', undefined]);
  app.turnCompleted(c); await tick();
  assert.equal(action.status, 'sent');
});

test('operator verdict rejects stale sessions, unknown candidates and invalid booleans', async t => {
  const app = harness(t), c = app.add('operator-validation');
  await app.dispatchChallenge(c, true); app.appendDelta(c, 'FLAG: result{guarded}\n');
  const url = `/api/challenges/${c.id}/verdict`;
  assert.equal((await api(app, 'POST', url, { value: 'result{guarded}', correct: true, sessionId: 'sess_old' })).status, 409);
  assert.equal((await api(app, 'POST', url, { value: 'result{absent}', correct: true, sessionId: c.sessionId })).status, 404);
  assert.equal((await api(app, 'POST', url, { value: 'result{guarded}', correct: 'false', sessionId: c.sessionId })).status, 400);
  assert.equal(c.flag, null);
});

test('operator solve timer counts turn activity but excludes review and writeup', async t => {
  const app = harness(t), c = app.add('operator-clock');
  await app.dispatchChallenge(c, true);
  assert.equal(c.solveStartedAt, null);
  app.turnStarted(c); assert.ok(c.solveStartedAt > 0);
  c.solveStartedAt = Date.now() - 1000;
  app.appendDelta(c, 'FLAG: result{clock}\n');
  assert.ok(c.solveMs >= 1000 && c.solveMs < 2000); assert.equal(c.solveStartedAt, null);
  const elapsed = c.solveMs;
  await verdict(app, c); app.turnCompleted(c); await tick();
  app.turnStarted(c); app.appendDelta(c, 'writing documentation\n'); app.turnCompleted(c);
  assert.equal(c.solveMs, elapsed); assert.equal(c.solveStartedAt, null);
});

test('operator restart migrates legacy claims and makes in-flight delivery uncertain', async t => {
  const app = harness(t), legacy = app.add('operator-legacy'), active = app.add('operator-restart');
  Object.assign(legacy, { sessionId: 'sess_legacy', flag: 'result{legacy}', status: 'solved', wpFed: true });
  delete legacy.candidates;
  Object.assign(active, { sessionId: 'sess_action', status: 'running', solveMs: 5000, solveStartedAt: Date.now() - 100000,
    pendingAction: { kind: 'writeup', sessionId: 'sess_action', value: 'result{saved}', revision: 1, status: 'sending' } });
  app.store._save('challenges.json', app.store.challenges); app.store.load();
  const restored = app.store.challenges;
  assert.equal(restored[0].flag, null); assert.equal(restored[0].status, 'review');
  assert.equal(restored[0].candidates[0].verdict, 'pending'); assert.equal(restored[0].pendingAction, null);
  assert.equal(restored[1].solveMs, 5000); assert.equal(restored[1].solveStartedAt, null);
  assert.equal(restored[1].pendingAction.status, 'uncertain');
});

test('operator ambiguous send is surfaced and never blindly retried', async t => {
  const app = harness(t), c = app.add('operator-uncertain'), original = app.zc.req;
  await app.dispatchChallenge(c, true); let sends = 0;
  app.zc.req = async (method, params) => {
    if (method === 'session/send') { sends++; throw { code: 'TIMEOUT', message: 'fixture ambiguous receipt' }; }
    return original(method, params);
  };
  app.appendDelta(c, 'FLAG: result{uncertain}\n'); await verdict(app, c); app.turnCompleted(c); await tick();
  assert.equal(c.pendingAction.status, 'uncertain'); assert.equal(c.flag, 'result{uncertain}');
  await verdict(app, c, true, 'result{uncertain}'); app.autoWriteup(c); await tick();
  assert.equal(sends, 1);
});

test('operator disabled automatic writeup is honored by the actual verdict endpoint', async t => {
  const app = harness(t), c = app.add('operator-disabled');
  app.store.config.autoWriteup = false;
  await app.dispatchChallenge(c, true); app.appendDelta(c, 'FLAG: result{disabled}\n');
  let sends = 0; const original = app.zc.req;
  app.zc.req = async (method, params) => { if (method === 'session/send') sends++; return original(method, params); };
  await verdict(app, c); app.turnCompleted(c); await tick();
  assert.equal(c.status, 'solved'); assert.equal(sends, 0); assert.equal(c.pendingAction, null);
});

test('native remote stop uses the native runtime and disconnect pauses active solve time', async t => {
  const app = harness(t), c = app.add('native-stop');
  await app.dispatchChallenge(c, true); app.turnStarted(c);
  c.executor = 'srv1'; c.remoteSession = { id: c.sessionId, native: true }; app.zc.desktop = {};
  let stops = 0, kills = 0; const original = app.zc.req;
  app.remoteExecutors.set('srv1', { runs: new Map(), killRun() { kills++; } });
  app.zc.req = async (method, params) => { if (method === 'session/stop') stops++; return original(method, params); };
  c.solveStartedAt = Date.now() - 1000;
  app.pauseNativeSessions();
  assert.equal(c.solveStartedAt, null); assert.ok(c.solveMs >= 1000);
  await assert.rejects(app.stopChallenge(c), /连接已断开/);
  delete app.sessions.get(c.sessionId).connectionLost;
  await app.stopChallenge(c);
  assert.equal(stops, 1); assert.equal(kills, 0); assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
});

test('native recovery tracks remote, review and writeup turns without reviving finished timers', async t => {
  const app = harness(t), remote = app.add('native-remote'), review = app.add('native-review'), writeup = app.add('native-writeup');
  Object.assign(remote, { executor: 'srv1', remoteSession: { id: 'sess_remote', native: true }, sessionId: 'sess_remote', status: 'running' });
  Object.assign(review, { sessionId: 'sess_review', status: 'review', candidates: [{ value: 'result{review}', verdict: 'pending', sessionId: 'sess_review' }] });
  Object.assign(writeup, { sessionId: 'sess_writeup', status: 'solved', flag: 'result{writeup}', pendingAction: { kind: 'writeup', status: 'sent', sessionId: 'sess_writeup', revision: writeup.verdictRevision } });
  app.zc.desktop = {}; const subscriptions = [];
  app.zc.subscribe = async sid => subscriptions.push(sid);
  app.zc.req = async (method, params) => ({ result: { session: { status: params.sessionId === remote.sessionId ? 'idle' : 'running' }, runtime: { activeTurnId: params.sessionId === remote.sessionId ? null : 'turn_fixture' } } });
  await app.reconcile();
  assert.deepEqual(subscriptions.sort(), ['sess_remote', 'sess_review', 'sess_writeup']);
  assert.equal(remote.status, 'idle'); assert.equal(remote.solveStartedAt, null);
  assert.equal(app.sessions.get(review.sessionId).turnOpen, true);
  assert.equal(app.sessions.get(writeup.sessionId).turnPurpose, 'writeup');
  assert.equal(writeup.solveStartedAt, null);
});

for (const delivery of ['sent', 'uncertain']) test(`native recovery collects a restarted ${delivery} writeup once without resending`, async t => {
  const app = harness(t), c = app.add('native-restarted-writeup');
  const cfg = { id: 'fixture', engines: ['zcode'], remoteRoot: '/opt/fixture' }, calls = [];
  const ex = new app.RemoteCliExecutor(cfg);
  let pulls = 0;
  ex.pullArtifacts = async () => { pulls++; fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'writeup.md'), '# recovered report\n'); };
  app.remoteExecutors.set(cfg.id, ex); app.store.config.executors = [cfg]; app.zc.desktop = {};
  Object.assign(c, { executor: cfg.id, engine: 'zcode', sessionId: 'sess_restarted_wp', status: 'solved', flag: 'accepted fixture',
    remoteSession: { id: 'sess_restarted_wp', native: true, engine: 'zcode', dir: c.dir, root: cfg.remoteRoot } });
  c.pendingAction = { kind: 'writeup', status: delivery, sessionId: c.sessionId, revision: c.verdictRevision, prompt: 'write fixture documentation', value: 'accepted fixture', artifactBefore: { file: null } };
  app.zc.subscribe = async () => {};
  app.zc.req = async method => {
    calls.push(method);
    return { result: method === 'session/messages'
      ? { messages: [{ info: { id: 'msg_writeup', role: 'user' }, parts: [{ type: 'text', text: c.pendingAction.prompt }] }] }
      : { session: { status: 'idle' } } };
  };
  await app.reconcile(); await tick();
  assert.equal(c.pendingAction.status, 'sent');
  assert.ok(c.pendingAction.completedAt, 'receipt confirmation and completion must happen in the same recovery');
  assert.equal(pulls, 1, 'a persisted unfinished writeup must collect artifacts after restart');
  await app.reconcile(); await tick();
  assert.equal(pulls, 1, 'completed recovery must not collect the same writeup again');
  assert.equal(calls.filter(method => method === 'session/send').length, 0);
  assert.equal(c.solveStartedAt, null);
});

for (const stale of ['session', 'revision']) test(`native recovery ignores a sent writeup from a stale ${stale}`, async t => {
  const app = harness(t), c = app.add('native-stale-writeup');
  Object.assign(c, { executor: 'fixture', sessionId: 'sess_current_wp', status: 'solved', flag: 'accepted fixture',
    remoteSession: { id: 'sess_current_wp', native: true } });
  c.pendingAction = { kind: 'writeup', status: 'sent', sessionId: stale === 'session' ? 'sess_old_wp' : c.sessionId,
    revision: c.verdictRevision + (stale === 'revision' ? 1 : 0) };
  let pulls = 0;
  app.remoteExecutors.set('fixture', { pullArtifacts: async () => { pulls++; } });
  app.zc.desktop = {}; app.zc.subscribe = async () => {};
  app.zc.req = async () => ({ result: { session: { status: 'idle' } } });
  await app.reconcile(); await tick();
  assert.equal(c.pendingAction.completedAt, undefined);
  assert.equal(pulls, 0);
});

for (const race of ['turn', 'event', 'session']) for (const failed of [false, true])
  test(`native recovery ignores an old receipt ${failed ? 'failure' : 'success'} after a newer ${race}`, async t => {
    const app = harness(t), c = app.add('native-receipt-race'), entered = deferred(), receipt = deferred();
    Object.assign(c, { executor: 'fixture', sessionId: 'sess_receipt_race', status: 'solved', flag: 'accepted fixture',
      remoteSession: { id: 'sess_receipt_race', native: true } });
    const action = c.pendingAction = { kind: 'writeup', status: 'uncertain', sessionId: c.sessionId,
      revision: c.verdictRevision, prompt: 'write fixture documentation' };
    let pulls = 0;
    app.remoteExecutors.set('fixture', { pullArtifacts: async () => { pulls++; } });
    app.zc.desktop = {}; app.zc.subscribe = async () => {};
    app.zc.req = async method => {
      if (method === 'session/messages') { entered.resolve(); return receipt.promise; }
      return { result: { session: { status: 'idle' } } };
    };
    const recovering = app.reconcile(); await entered.promise;
    const tracker = app.sessions.get(c.sessionId);
    if (race === 'turn') app.turnStarted(c);
    else if (race === 'event') app.appendDelta(c, 'new native output\n');
    else c.sessionId = 'sess_replacement';
    receipt.resolve(failed ? { error: { message: 'old receipt lookup failed' } }
      : { result: { messages: [{ info: { id: 'msg_race', role: 'user' }, parts: [{ type: 'text', text: action.prompt }] }] } });
    await recovering; await tick();
    assert.equal(c._reconciledAt, undefined, 'an outdated idle snapshot must not complete recovery');
    assert.equal(action.completedAt, undefined);
    assert.equal(pulls, 0);
    assert.equal(tracker.connectionLost, undefined, 'a failed outdated lookup must not disconnect the current turn');
    if (race === 'turn') { assert.equal(tracker.turnOpen, true); assert.equal(c.status, 'running'); }
  });

test('native recovery preserves queued work and a newer turn that races the status read', async t => {
  const app = harness(t), c = app.add('native-race'), queued = app.add('native-queued');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  queued.status = 'queued'; app.store.config.maxConcurrent = 1; app.zc.desktop = {};
  app.zc.subscribe = async () => {};
  app.zc.req = async method => {
    if (method === 'session/read') { app.turnStarted(c); return { result: { session: { status: 'idle' } } }; }
    return { result: {} };
  };
  await app.reconcile();
  assert.equal(app.sessions.get(c.sessionId).turnOpen, true); assert.equal(c.status, 'running');
  assert.equal(queued.status, 'queued'); assert.ok(app.queue.includes(queued.id));
});

for (const state of ['running', 'idle', 'unknown']) test('native recovery checks an existing queued session that is ' + state + ' before redispatch', async t => {
  const app = harness(t), c = app.add('queued-old-' + state), gate = deferred();
  Object.assign(c, { sessionId: 'sess_old', nativeSession: true, status: 'queued', queuedFrom: 'idle' });
  app.zc.desktop = {}; app.store.config.maxConcurrent = 1;
  let reads = 0, creates = 0;
  const req = app.zc.req;
  app.zc.req = async (method, params) => {
    if (method === 'session/read') { reads++; return gate.promise; }
    if (method === 'session/create') creates++;
    return req(method, params);
  };
  const recovering = app.reconcile(); await tick();
  app.pump(); await tick();
  assert.equal(reads, 1); assert.equal(creates, 0, 'probes cannot admit new sessions while recovery is pending');
  gate.resolve(state === 'unknown' ? { error: { code: 'TIMEOUT', message: 'fixture recovery uncertain' } } : { result: { session: { status: state } } });
  await recovering; await tick(); await tick();
  if (state === 'running') { assert.equal(c.sessionId, 'sess_old'); assert.equal(c.status, 'running'); assert.equal(creates, 0); }
  else if (state === 'idle') { assert.equal(creates, 1); assert.notEqual(c.sessionId, 'sess_old'); }
  else { assert.equal(creates, 0); assert.equal(c.sessionId, 'sess_old'); assert.ok(c.alert?.note.includes('原会话')); }
});

test('native creation and dispatch stay responsive while desktop title synchronization is pending', async t => {
  const app = harness(t), titleGate = deferred(), original = app.zc.req;
  app.zc.desktop = {};
  let renames = 0;
  app.indexer._backupIfNeeded = () => assert.fail('Native dispatch must not run synchronous SQLite backups');
  app.zc.req = async (method, params) => {
    if (method === 'session/rename') { renames++; return titleGate.promise; }
    return original(method, params);
  };
  const started = performance.now();
  let timeout;
  try {
    await Promise.race([
      (async () => {
        const created = await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'native-latency' });
        assert.equal(created.status, 200);
        const c = app.store.challenges.find(item => item.title === 'native-latency');
        assert.equal((await api(app, 'POST', `/api/challenges/${c.id}/dispatch`, {})).status, 200);
        // zcode stores the session row when the first turn starts; a rename sent before that fails "Session not found after write".
        assert.equal(renames, 0, 'no title is sent for a session the desktop has not stored yet');
        app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'turn.started' } });
        await tick();
        assert.equal((await api(app, 'GET', '/api/state')).status, 200);
      })(),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Creation or dispatch waited for desktop title synchronization')), 1500); }),
    ]);
    assert.ok(renames > 0);
    t.diagnostic(`create + dispatch + state with pending title: ${Math.round(performance.now() - started)} ms`);
  } finally { clearTimeout(timeout); titleGate.resolve({ result: {} }); }
});

test('native title synchronization yields to sends and serializes the latest title', async t => {
  const app = harness(t), c = app.add('native-title-order'), gate = deferred(), calls = [];
  app.zc.desktop = {}; c.sessionId = 'sess_title'; c.status = 'idle';
  app.zc.req = async (method, params) => {
    calls.push({ method, ...params });
    if (method === 'session/rename' && calls.filter(call => call.method === method).length === 1) return gate.promise;
    return { result: {} };
  };
  app.indexer.updateTask(c);
  await app.zc.req('session/send', { sessionId: c.sessionId, content: 'fixture' });
  assert.equal(calls[0].method, 'session/send', 'metadata must not enter the desktop before the prompt');
  await tick();
  c.status = 'running'; app.indexer.updateTask(c);
  c.status = 'solved'; app.indexer.updateTask(c);
  assert.equal(calls.filter(call => call.method === 'session/rename').length, 1, 'one rename per session may be in flight');
  gate.resolve({ result: {} }); await tick();
  assert.deepEqual(calls.filter(call => call.method === 'session/rename').map(call => call.title), ['web-native-title-order-待续喂', 'web-native-title-order-已解出']);
  app.indexer.updateTask(c); await tick();
  assert.equal(calls.length, 3, 'the acknowledged title is not sent again');
  app.zc.desktop = {}; app.indexer.updateTask(c); await tick();
  assert.equal(calls.length, 4, 'a new desktop connection revalidates its title');
});

test('native title synchronization retries a failed title and skips a deleted card', async t => {
  const app = harness(t), c = app.add('native-title-retry'); let calls = 0;
  app.zc.desktop = {}; c.sessionId = 'sess_title';
  app.zc.req = async () => { calls++; return calls === 1 ? { error: { message: 'fixture failure' } } : { result: {} }; };
  app.indexer.updateTask(c); await tick();
  app.indexer.updateTask(c); await tick();
  assert.equal(calls, 2);
  c.title = 'removed'; app.indexer.updateTask(c);
  app.store.challenges.splice(app.store.challenges.indexOf(c), 1); app.indexer.deleteTask(c);
  await tick(); assert.equal(calls, 2, 'deleted cards must not leave queued native writes');
});

test('redispatch releases retired and rejected native title caches', async t => {
  const app = harness(t), c = app.add('native-title-lifetime'), original = app.zc.req;
  app.zc.desktop = {};
  const started = () => app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'turn.started' } });
  await app.dispatchChallenge(c, true); started(); app.turnCompleted(c); await tick();
  const retired = c.sessionId;
  assert.equal(app.indexer._updates.has(retired), true);
  await app.dispatchChallenge(c, true); started(); app.turnCompleted(c); await tick();
  assert.equal(app.indexer._updates.has(retired), false, 'a replaced session must release its desktop cache');
  const sid = c.sessionId;
  app.zc.req = async (method, params) => method === 'session/send' ? { error: { message: 'rejected fixture' } } : original(method, params);
  await assert.rejects(app.dispatchChallenge(c, true), /rejected fixture/); await tick();
  assert.deepEqual([...app.indexer._updates.keys()], [sid], 'a rejected new session must release its desktop cache');
});

test('native dispatch persists its identity before sending work that survives a crash', async t => {
  const app = harness(t), c = app.add('native-durable-send'), original = app.zc.req;
  app.zc.desktop = {};
  app.zc.req = async (method, params) => {
    if (method === 'session/send') {
      const saved = JSON.parse(fs.readFileSync(path.join(app.root, 'data/challenges.json'), 'utf8'))[0];
      assert.equal(saved?.sessionId, params.sessionId);
      assert.equal(saved?.status, 'running');
    }
    return original(method, params);
  };
  await app.dispatchChallenge(c, true);
});

test('native dispatch refuses to send when its identity cannot be saved', async t => {
  const app = harness(t), c = app.add('native-durable-failure'), original = app.zc.req; let sent = 0;
  app.zc.desktop = {}; app.store._save = () => false;
  app.zc.req = async (method, params) => { if (method === 'session/send') sent++; return original(method, params); };
  await assert.rejects(app.dispatchChallenge(c, true), error => error.status === 507);
  assert.equal(sent, 0); assert.equal(c.sessionId, null); assert.equal(c.status, 'draft');
});

test('a refused native send restores the previous durable session', async t => {
  const app = harness(t), c = app.add('native-durable-rollback'), original = app.zc.req;
  app.zc.desktop = {};
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const sid = c.sessionId;
  app.zc.req = async (method, params) => method === 'session/send' ? { error: { message: 'fixture rejected' } } : original(method, params);
  await assert.rejects(app.dispatchChallenge(c, true), /fixture rejected/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(app.root, 'data/challenges.json'), 'utf8'))[0]?.sessionId, sid);
});

test('late failure signals cannot cancel a continuation still preparing its settings', async t => {
  for (const signal of [
    { method: 'session/event', type: 'turn.failed' },
    { method: 'state.updated', reason: 'prompt_failed' },
    { method: 'computer-use/operation-event', kind: 'turn-failed' },
  ]) {
    const app = harness(t), c = app.add('late-failure'), gate = deferred();
    await app.dispatchChallenge(c, true); app.turnCompleted(c);
    const original = app.zc.req; let sent = 0;
    app.zc.req = async (method, params) => {
      if (method === 'session/setModel') await gate.promise;
      if (method === 'session/send') sent++;
      return original(method, params);
    };
    const feeding = app.feedChallenge(c, 'fixture retry');
    app.zc.notifyHandler({ method: signal.method, params: { ...signal, sessionId: c.sessionId, error: 'old failure' } });
    gate.resolve(); await feeding;
    assert.equal(sent, 1, signal.method + ' must not discard the pending input');
    app.zc.notifyHandler({ method: signal.method, params: { ...signal, sessionId: c.sessionId, error: 'current failure' } });
    assert.equal(c.status, 'failed', 'a current failure after sending must still work without a turn.started event');
  }
});

test('native ownership survives restart and disconnection without legacy index writes', async t => {
  const app = harness(t), c = app.add('native-index-ownership');
  app.zc.desktop = {}; await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const sid = c.sessionId;
  app.store._save('challenges.json', app.store.challenges); app.store.load();
  const recovered = app.store.challenges.find(item => item.id === c.id);
  const file = path.join(app.root, '.zcode/v2/tasks-index.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE tasks (' + app.INDEX_REQUIRED_COLS.map(name => name + ' TEXT').join(',') + ')');
    db.prepare('INSERT INTO tasks (task_id,title) VALUES (?,?)').run(sid, 'native history');
    app.indexer.ok = null; app.zc.desktop = null;
    app.indexer.updateTask(recovered); await tick();
    assert.equal(db.prepare('SELECT title FROM tasks WHERE task_id=?').get(sid)?.title, 'native history');
    app.indexer.deleteTask(recovered); await tick();
    assert.equal(db.prepare('SELECT title FROM tasks WHERE task_id=?').get(sid)?.title, 'native history', 'disconnect must not erase desktop history');
  } finally { db.close(); }
});

test('pre-upgrade local sessions retain native ownership before the desktop reconnects', async t => {
  const app = harness(t), c = app.add('native-ownership-migration');
  c.sessionId = 'sess_imported'; c.status = 'idle'; delete c.nativeSession;
  app.store._save('challenges.json', app.store.challenges);
  app.store.load(); app.zc.desktop = null;
  const recovered = app.store.challenges.find(item => item.id === c.id);
  assert.equal(recovered.nativeSession, true, 'unknown pre-upgrade ownership must conservatively preserve desktop history');
  app.indexer._validateOnce = () => assert.fail('disconnected migrated cards must not write legacy SQLite');
  app.indexer.updateTask(recovered); app.indexer.deleteTask(recovered); await tick();
});

test('native workspace identity matches SSH host, user, port and root without modifying the registry', t => {
  const app = harness(t), c = app.add('native-identity');
  c.executor = 'srv1';
  app.store.config.executors = [{ id: 'srv1', type: 'ssh', host: 'example.test', user: 'ctf', port: 2222, remoteRoot: '/srv/ctf', engines: ['zcode'] }];
  const file = path.join(app.root, '.zcode/v2/tasks-index.sqlite'); fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE hosts(host_id TEXT,kind TEXT,target_json TEXT); CREATE TABLE projects(project_id TEXT,host_id TEXT,deleted INTEGER); CREATE TABLE project_roots(project_id TEXT,root_path TEXT)');
    for (const [id, host, username, port] of [['wrong-host', 'other.test', 'ctf', 2222], ['wrong-user', 'example.test', 'other', 2222], ['wrong-port', 'example.test', 'ctf', 22], ['right', 'example.test', 'ctf', 2222]]) {
      db.prepare('INSERT INTO hosts VALUES (?, ?, ?)').run(id, 'ssh', JSON.stringify({ host, username, port }));
      db.prepare('INSERT INTO projects VALUES (?, ?, 0)').run(id, id);
      db.prepare('INSERT INTO project_roots VALUES (?, ?)').run(id, '/srv/ctf');
    }
    assert.equal(app.nativeWorkspace(c).workspaceIdentity, 'right:/srv/ctf');
    app.store.config.executors[0].remoteRoot = '/srv/missing';
    assert.throws(() => app.nativeWorkspace(c), /项目/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM hosts').get().n, 4);
  } finally { db.close(); }
});

test('native remote descriptors work when only the SSH host is stored locally', t => {
  const app = harness(t), c = app.add('remote-host-only'); c.executor = 'srv1'; app.zc.desktop = {};
  app.store.config.executors = [{ id: 'srv1', host: 'example.test', user: 'ctf', port: 2222, remoteRoot: '/srv/ctf', engines: ['zcode'] }];
  const file = path.join(app.root, '.zcode/v2/tasks-index.sqlite'); fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE hosts(host_id TEXT,kind TEXT,target_json TEXT)');
    db.prepare('INSERT INTO hosts VALUES (?,?,?)').run('remote:server:fixture', 'ssh', JSON.stringify({ host: 'example.test', username: 'ctf', port: 2222, passwordCredentialKey: 'must-not-leak' }));
    const workspace = app.nativeWorkspace(c);
    assert.deepEqual([...workspace.remoteHostIds], ['remote:server:fixture']);
    assert.equal(workspace.workspacePath, '/srv/ctf');
    assert.equal(workspace.workspaceIdentity, undefined, 'the desktop supplies the actual identity');
    assert.ok(!JSON.stringify(workspace).includes('must-not-leak'));
  } finally { db.close(); }
});

test('native readiness failure blocks even forced dispatch and remains visible with diagnostic details', async t => {
  const app = harness(t), c = app.add('bad-native-model'); app.zc.desktop = {};
  app.zc.req = async method => {
    assert.equal(method, 'workspace/check', 'must fail before creating a session');
    return { error: { message: 'Fixture model unavailable' } };
  };
  const response = await api(app, 'POST', `/api/challenges/${c.id}/dispatch`, { force: true });
  assert.equal(response.status, 409); assert.equal(c.status, 'draft');
  assert.equal(c.alert.event, 'dispatch-failed'); assert.match(c.alert.note, /Fixture model/);
  const state = await api(app, 'GET', '/api/state');
  assert.equal(state.body.challenges[0].alert.event, 'dispatch-failed');
  assert.match(fs.readFileSync(path.join(app.root, 'data/console-errors.log'), 'utf8'), /Fixture model unavailable/);
});

test('diagnostics distinguish SSH access from native remote project readiness without model generation', async t => {
  const app = harness(t); app.zc.desktop = {};
  const cfg = { id: 'srv1', host: 'example.test', user: 'ctf', port: 22, remoteRoot: '/srv/ctf', engines: ['zcode'], maxSlots: 1 };
  app.store.config.executors = [cfg]; const ex = new app.RemoteCliExecutor(cfg); app.remoteExecutors.set(cfg.id, ex);
  ex.exec = async () => '{"zcode":"ready"}';
  let available = false;
  app.zc.req = async (method, params) => {
    assert.equal(method, 'workspace/check');
    return params.workspace.remote && !available ? { error: { message: 'Native project closed' } } : { result: { ok: true } };
  };
  let response = await api(app, 'POST', '/api/diagnostics', {});
  assert.equal(response.body.ok, false);
  let state = (await api(app, 'GET', '/api/state')).body;
  assert.equal(state.executors[1].sshOk, true); assert.equal(state.executors[1].ok, false);
  assert.match(state.executors[1].readiness.msg, /Native project/);
  available = true;
  response = await api(app, 'POST', '/api/diagnostics', {});
  assert.equal(response.body.ok, true);
});

test('shortcut configuration validates conflicts and persists recorded combinations', async t => {
  const app = harness(t);
  for (const shortcuts of [null, [], { dispatch: 'A' }, { dispatch: 'Shift+A' }, { dispatch: 'Shift+Enter' }, { dispatch: 'Alt+1' }, { dispatch: 'Ctrl+S' }, { unknown: 'F8' }]) {
    assert.equal((await api(app, 'PUT', '/api/config', { shortcuts })).status, 400, JSON.stringify(shortcuts));
    assert.equal(app.store.config.shortcuts.dispatch, 'Enter');
  }
  assert.equal((await api(app, 'PUT', '/api/config', { shortcuts: { dispatch: 'Ctrl+Shift+D' } })).status, 200);
  app.flushState(); app.store.load();
  assert.equal(app.store.config.shortcuts.dispatch, 'Ctrl+Shift+D');
  assert.equal((await api(app, 'GET', '/api/state')).body.config.shortcuts.dispatch, 'Ctrl+Shift+D');
});

test('disconnected desktop invalidates previously successful diagnostics in state', async t => {
  const app = harness(t); app.zc.desktop = {};
  await api(app, 'POST', '/api/diagnostics', {});
  assert.equal(app.zc.readiness.ok, true);
  app.zc.down = true; app.zc.desktop = null; app.zc.error = 'Fixture desktop disconnected';
  const state = (await api(app, 'GET', '/api/state')).body;
  assert.equal(state.executors[0].ok, false);
  assert.equal(state.executors[0].readiness.ok, false);
  assert.match(state.executors[0].readiness.msg, /disconnected/);
});

test('saved remote changes cannot pass diagnostics against the old running configuration', async t => {
  const app = harness(t); app.zc.desktop = {};
  const cfg = { id: 'srv1', type: 'ssh', host: 'old.example.test', user: 'ctf', port: 22, remoteRoot: '/srv/ctf', engines: ['zcode'], maxSlots: 1, keyPath: '' };
  app.store.config.executors = [cfg]; const ex = new app.RemoteCliExecutor(cfg); app.remoteExecutors.set(cfg.id, ex);
  ex.exec = async () => '{"zcode":"ready"}';
  assert.equal((await api(app, 'POST', '/api/diagnostics', {})).body.ok, true);
  assert.equal((await api(app, 'PUT', '/api/config', { executors: [{ ...cfg, host: 'new.example.test' }] })).status, 200);
  assert.equal((await api(app, 'POST', '/api/diagnostics', {})).body.ok, false);
  const remote = (await api(app, 'GET', '/api/state')).body.executors[1];
  assert.equal(remote.restartRequired, true); assert.equal(remote.ok, false);
  const c = app.add('pending-remote-config'); c.executor = cfg.id;
  await assert.rejects(app.dispatchChallenge(c, true), /重启/);
  assert.equal(c.status, 'draft'); assert.equal(c.alert.event, 'dispatch-failed');
});

test('saving unchanged model and remote settings preserves a valid diagnostic', async t => {
  const app = harness(t); app.zc.desktop = {};
  await api(app, 'POST', '/api/diagnostics', {});
  const result = await api(app, 'PUT', '/api/config', { defaultModel: app.store.config.defaultModel, executors: [], shortcuts: { dispatch: 'F8' } });
  assert.equal(result.status, 200); assert.equal(app.zc.readiness?.ok, true);
});

test('native model discovery exposes supported reasoning values without credentials', async t => {
  const app = harness(t);
  app.zc.desktop = { models: async () => ({ result: { providers: [{ providerId: 'fixture', models: [
    { modelId: 'model', config: { optionSpecs: { reasoningLevel: { values: ['medium', 'high', 'xhigh'] } }, apiKey: 'private-fixture' } },
  ] }] } }) };
  const response = await api(app, 'GET', '/api/models');
  assert.deepEqual(response.body.providers[0].reasoningLevels, { model: ['medium', 'high', 'xhigh'] });
  assert.ok(!JSON.stringify(response.body).includes('private-fixture'));
});

test('background dispatch failures retain a diagnostic after two log rotations', async t => {
  const app = harness(t); app.zc.desktop = {};
  app.zc.req = async () => ({ error: { code: -32000, message: 'Fixture native model failure\n' + 'details '.repeat(100) } });
  const file = path.join(app.root, 'data/console-errors.log');
  fs.writeFileSync(file + '.previous', 'previous diagnostic');
  for (let i = 0; i < 2; i++) {
    fs.writeFileSync(file, 'x'.repeat(1024 * 1024 + 1));
    const c = app.add('queued-log-' + i); c.status = 'queued'; c.queuedFrom = 'draft'; app.queue.push(c.id);
    app.pump(); await tick(); await tick();
    assert.equal(c.status, 'draft');
    assert.match(fs.readFileSync(file, 'utf8'), /Fixture native model failure/);
    assert.equal(fs.statSync(file + '.previous').size, 1024 * 1024 + 1);
  }
  assert.ok(app.output.filter(row => row[0] === 'error').every(row => row.join(' ').length < 400), 'terminal errors stay concise while the file retains detail');
});

test('native remote sessions persist their resolved route and reject changed transfer destinations', async t => {
  const app = harness(t); app.zc.desktop = {};
  const cfg = { id: 'srv1', host: 'original.test', user: 'ctf', port: 22, remoteRoot: '/srv/original', engines: ['zcode'], maxSlots: 1 };
  app.store.config.executors = [cfg]; const ex = new app.RemoteCliExecutor(cfg); app.remoteExecutors.set(cfg.id, ex);
  let transfers = 0, reads = 0, createdWorkspace;
  ex.prepareWorkspace = async () => { transfers++; };
  const req = app.zc.req;
  app.zc.req = async (method, params) => {
    if (method === 'session/create') { createdWorkspace = params.workspace; return { result: {
      session: { sessionId: 'sess_route_' + transfers }, workspace: { workspacePath: cfg.remoteRoot, workspaceIdentity: 'ssh:original:' + cfg.remoteRoot },
    } }; }
    if (method === 'session/read') reads++;
    return req(method, params);
  };
  const c = app.add('pinned-remote'); c.executor = cfg.id;
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  assert.equal(c.remoteSession.workspace?.workspaceIdentity, 'ssh:original:/srv/original');
  app.flushState();
  assert.equal(JSON.parse(fs.readFileSync(path.join(app.root, 'data/challenges.json'), 'utf8'))[0].remoteSession.workspace.remoteTarget.host, 'original.test');
  ex.cfg = { ...cfg, host: 'replacement.test', remoteRoot: '/srv/replacement' }; app.store.config.executors = [ex.cfg];
  assert.equal(app.nativeWorkspace(c).workspacePath, '/srv/original', 'reconnect must retain the session project');
  assert.equal(app.nativeWorkspace(c).workspaceIdentity, 'ssh:original:/srv/original');
  await assert.rejects(app.feedChallenge(c, 'fixture'), /远程.*变更|原项目/);
  assert.equal(transfers, 1, 'reject before writing files to a different host or root');
  assert.equal(reads, 0, 'the old session must not be resumed against the new route');
  await app.dispatchChallenge(c, true);
  assert.equal(createdWorkspace.workspacePath, '/srv/replacement', 'explicit redispatch uses the current project');
  assert.equal(createdWorkspace.remoteTarget.host, 'replacement.test');
});

test('artifact recovery does not read from a replacement remote destination', async t => {
  const app = harness(t), c = app.add('old-artifacts');
  const cfg = { id: 'srv1', host: 'old.test', user: 'ctf', port: 22, remoteRoot: '/srv/old', engines: ['zcode'], maxSlots: 1 };
  app.store.config.executors = [cfg]; const ex = new app.RemoteCliExecutor(cfg); app.remoteExecutors.set(cfg.id, ex);
  app.zc.desktop = {}; ex.prepareWorkspace = async () => {}; c.executor = cfg.id;
  await app.dispatchChallenge(c, true);
  ex.cfg = { ...cfg, host: 'new.test', remoteRoot: '/srv/new' }; app.store.config.executors = [ex.cfg];
  let pulls = 0; ex.pullArtifacts = async () => { pulls++; };
  app.turnCompleted(c); await tick(); await tick();
  assert.equal(pulls, 0);
  assert.ok(c.timeline.some(item => item.event === 'artifacts-pull-failed' && item.note.includes('原项目')));
});

test('remote creation pins the project identity returned by readiness before transferring files', async t => {
  const app = harness(t), c = app.add('checked-identity'); app.zc.desktop = {};
  const cfg = { id: 'srv1', host: 'fixture.test', user: 'ctf', port: 22, remoteRoot: '/srv/ctf/', engines: ['zcode'], maxSlots: 1 };
  app.store.config.executors = [cfg]; const ex = new app.RemoteCliExecutor(cfg); app.remoteExecutors.set(cfg.id, ex);
  ex.prepareWorkspace = async () => {}; c.executor = cfg.id;
  const req = app.zc.req; let created;
  app.zc.req = async (method, params) => {
    if (method === 'workspace/check') return { result: { ok: true, workspacePath: '/srv/ctf', workspaceIdentity: 'ssh:checked:/srv/ctf' } };
    if (method === 'session/create') created = params.workspace;
    return req(method, params);
  };
  await app.dispatchChallenge(c, true);
  assert.equal(created.workspaceIdentity, 'ssh:checked:/srv/ctf');
  assert.equal(created.workspacePath, '/srv/ctf');
});

for (const change of ['model', 'desktop']) test('dispatch retains its checked selection across a ' + change + ' change during transfer', async t => {
  const app = harness(t); app.zc.desktop = {};
  const cfg = { id: 'srv1', host: 'fixture.test', user: 'ctf', port: 22, remoteRoot: '/srv/ctf', engines: ['zcode'], maxSlots: 1 };
  app.store.config.executors = [cfg]; const ex = new app.RemoteCliExecutor(cfg); app.remoteExecutors.set(cfg.id, ex);
  const checked = app.store.config.defaultModel;
  ex.prepareWorkspace = async () => {
    if (change === 'model') app.store.config = { ...app.store.config, defaultModel: { providerId: 'other', modelId: 'unchecked-model', reasoningLevel: 'max' } };
    else app.zc.desktop = {};
  };
  const original = app.zc.req; let created;
  app.zc.req = async (method, params) => { if (method === 'session/create') created = params.model; return original(method, params); };
  const c = app.add('transfer-race-' + change); c.executor = cfg.id;
  if (change === 'desktop') {
    await assert.rejects(app.dispatchChallenge(c, true), /桌面.*改变|桌面.*变更/);
    assert.equal(created, undefined, 'never create on an unchecked replacement connection');
  } else {
    await app.dispatchChallenge(c, true);
    assert.equal(created.modelId, checked.modelId);
    assert.equal(created.options.reasoningLevel, checked.reasoningLevel);
  }
});

test('an unavailable remote default model does not park queued tasks with a valid model override', async t => {
  const app = harness(t); app.zc.desktop = {};
  const cfg = { id: 'srv1', host: 'example.test', user: 'ctf', port: 22, remoteRoot: '/srv/ctf', engines: ['zcode'], maxSlots: 1 };
  app.store.config.executors = [cfg]; const ex = new app.RemoteCliExecutor(cfg); app.remoteExecutors.set(cfg.id, ex);
  ex.exec = async () => '{"zcode":"ready"}'; ex.prepareWorkspace = async () => {};
  const original = app.zc.req;
  app.zc.req = async (method, params) => method === 'workspace/check'
    ? params.model.modelId === 'valid-model' ? { result: { ok: true } } : { error: { message: 'Default model is unavailable' } }
    : original(method, params);
  await ex.probeAlive(); assert.equal(ex.readiness.ok, false); assert.equal(ex.down, false);
  const active = app.add('remote-pool-active'); active.executor = cfg.id; active.status = 'running';
  const queued = app.add('remote-pool-override'); queued.executor = cfg.id; queued.model = { providerId: 'fixture', modelId: 'valid-model', reasoningLevel: 'high' };
  assert.equal((await app.dispatchChallenge(queued, true)).queued, true);
  active.status = 'idle'; app.pump(); await tick(); await tick();
  assert.equal(queued.status, 'running');
  assert.equal(ex.readiness.ok, false, 'a task override must not overwrite diagnostics for the unavailable default model');
});

test('a desktop disconnect during a queued readiness check preserves the queue for reconnect', async t => {
  const app = harness(t), c = app.add('queued-check-disconnect'); app.zc.desktop = {};
  app.zc.req = async method => {
    assert.equal(method, 'workspace/check');
    app.zc.desktop = null; app.zc.down = true;
    throw Object.assign(new Error('Desktop disconnected'), { code: 'PROC_DOWN' });
  };
  c.status = 'queued'; c.queuedFrom = 'draft'; app.queue.push(c.id);
  app.pump(); await tick(); await tick();
  assert.equal(c.status, 'queued'); assert.deepEqual([...app.queue], [c.id]);
  assert.equal(c.alert?.event, undefined);
});

test('warm native continuations send directly with the applied model after one verified read', async t => {
  const app = harness(t), c = app.add('native-warm');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  app.zc.desktop = { subscribed: new Set([c.sessionId]) };
  const desired = c.model || app.store.config.defaultModel, mode = c.mode || 'yolo';
  const calls = [], model = { providerId: desired.providerId, modelId: desired.modelId, options: { reasoningLevel: desired.reasoningLevel || 'high' } };
  let sent;
  app.zc.req = async (method, params) => {
    calls.push(method);
    if (method === 'session/read') {
      assert.equal(params.contentProfile, 'index'); assert.equal(params.runtimePolicy, 'existing-only');
      return { result: { session: { status: 'idle' }, settings: { model: { current: model }, mode: { current: mode } } } };
    }
    if (method === 'session/send') sent = params;
    return { result: {} };
  };
  await app.feedChallenge(c, 'next turn');
  assert.deepEqual(calls.filter(m => m !== 'session/rename'), ['session/read', 'session/send']);
  assert.equal(sent.modelSelection, undefined, 'a verified session needs no inline selection');
  app.turnStarted(c); app.turnCompleted(c); calls.length = 0;
  await app.feedChallenge(c, 'warm turn');
  assert.deepEqual(calls.filter(m => m !== 'session/rename'), ['session/send']);
  assert.deepEqual(JSON.parse(JSON.stringify(sent.modelSelection)), model);
  app.turnStarted(c); app.turnCompleted(c); calls.length = 0;
  c.mode = 'plan';
  await app.feedChallenge(c, 'changed mode');
  assert.deepEqual(calls.filter(m => m !== 'session/rename'), ['session/read', 'session/setMode', 'session/send'], 'a changed card setting re-verifies');
});

test('a warm native send refused before admission prepares once and resends without duplicating', async t => {
  for (const refusal of [{ code: -32004, message: 'Session is not active: sess' }, { code: -32602, message: 'Invalid params' }]) {
    const app = harness(t), c = app.add('native-warm-retry');
    app.zc.desktop = { subscribed: new Set() };
    await app.dispatchChallenge(c, true); app.turnStarted(c); app.turnCompleted(c);
    app.zc.desktop.subscribed.add(c.sessionId);
    const calls = [], sends = [];
    app.zc.req = async (method, params) => {
      calls.push(method);
      if (method === 'session/send') { sends.push(params); if (sends.length === 1) return { error: refusal }; }
      if (method === 'session/read' && refusal.code === -32004) return { error: refusal };
      return { result: { session: { status: 'idle' } } };
    };
    await app.feedChallenge(c, 'after eviction');
    assert.equal(sends.length, 2); assert.ok(sends[0].modelSelection); assert.equal(sends[1].modelSelection, undefined);
    assert.equal(calls.includes('session/resume'), refusal.code === -32004);
    assert.equal(c.status, 'running'); assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
  }
});

test('a warm native send rejected for a running turn is not retried', async t => {
  const app = harness(t), c = app.add('native-warm-running');
  app.zc.desktop = { subscribed: new Set() };
  await app.dispatchChallenge(c, true); app.turnStarted(c); app.turnCompleted(c);
  app.zc.desktop.subscribed.add(c.sessionId);
  let sends = 0;
  app.zc.req = async method => {
    if (method === 'session/send') { sends++; return { error: { code: -32010, message: 'A prompt is already running for this session' } }; }
    return { result: {} };
  };
  await assert.rejects(app.feedChallenge(c, 'busy'), e => e.status === 409);
  assert.equal(sends, 1); assert.equal(c.status, 'running');
});

test('native dispatch creates the session with its model and mode and skips matching setters', async t => {
  const app = harness(t), c = app.add('native-create-settings');
  app.zc.desktop = { subscribed: new Set() };
  const m = app.store.config.defaultModel, level = m.reasoningLevel || 'high', calls = [];
  let created;
  app.zc.req = async (method, params) => {
    calls.push(method);
    if (method === 'workspace/check') return { result: { ok: true } };
    if (method === 'session/create') {
      created = params;
      return { result: { session: { sessionId: 'sess_created' }, settings: {
        model: { current: { providerId: m.providerId, modelId: m.modelId, options: { reasoningLevel: level } } }, mode: { current: c.mode || 'yolo' } } } };
    }
    return { result: {} };
  };
  await app.dispatchChallenge(c, true);
  assert.deepEqual(JSON.parse(JSON.stringify(created.model)), { providerId: m.providerId, modelId: m.modelId, options: { reasoningLevel: level } });
  assert.equal(created.thoughtLevel, level); assert.equal(created.mode, c.mode || 'yolo');
  assert.ok(!calls.includes('session/setModel') && !calls.includes('session/setMode'));
  assert.equal(c.sessionId, 'sess_created'); assert.equal(c.status, 'running');
});

test('a settings change reported by the desktop makes the next native send re-verify', async t => {
  const app = harness(t), c = app.add('native-settings-event');
  app.zc.desktop = { subscribed: new Set() };
  await app.dispatchChallenge(c, true); app.turnStarted(c); app.turnCompleted(c);
  app.zc.desktop.subscribed.add(c.sessionId);
  assert.ok(app.sessions.get(c.sessionId).nativeSettings, 'dispatch caches the applied settings');
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'settings' } });
  const calls = [];
  app.zc.req = async method => { calls.push(method); return { result: { session: { status: 'idle' } } }; };
  await app.feedChallenge(c, 'after desktop change');
  assert.equal(calls.filter(m => m !== 'session/rename')[0], 'session/read'); assert.ok(calls.includes('session/setMode'));
});

test('a resumed native session recreates its event listener and an external turn keeps the subscription', async t => {
  const app = harness(t), c = app.add('native-resume-refresh');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  app.zc.desktop = { subscribed: new Set([c.sessionId]) };
  const subscriptions = [];
  app.zc.subscribe = async (sid, refresh) => { subscriptions.push(!!refresh); };
  app.zc.req = async method => method === 'session/read' ? { error: { code: -32004, message: 'Session is not active: x' } }
    : { result: { session: { status: 'running' }, runtime: { activeTurnId: 'turn_desktop' } } };
  app.sessions.get(c.sessionId).connectionLost = true;
  await assert.rejects(app.feedChallenge(c, 'busy elsewhere'), e => e.status === 409);
  assert.deepEqual(subscriptions, [true], 'the resumed session is re-subscribed before reporting the external turn');
  assert.equal(app.sessions.get(c.sessionId).connectionLost, undefined); assert.equal(c.status, 'running');
});

test('a busy desktop keeps queued dispatches queued and retries after a short pause', async t => {
  const app = harness(t), cards = ['busy-a', 'busy-b'].map(title => app.add(title));
  app.zc.desktop = { subscribed: new Set() }; app.store.config.maxConcurrent = 4;
  let creates = 0, busy = true;
  app.zc.req = async (method, params) => {
    if (method === 'workspace/check') return { result: { ok: true } };
    if (method === 'session/create') { creates++; if (busy) throw Object.assign(new Error('desktop busy'), { code: 'BUSY', status: 503 }); }
    return { result: method === 'session/create' ? { session: { sessionId: 'sess_busy_' + creates } } : {} };
  };
  for (const c of cards) { c.status = 'queued'; c.queuedFrom = 'draft'; app.queue.push(c.id); }
  app.pump(); await tick(); await tick();
  assert.deepEqual(cards.map(c => c.status), ['queued', 'queued'], 'back-pressure does not fail queued work');
  assert.ok(creates >= 1 && creates <= 2);
  busy = false; await new Promise(resolve => setTimeout(resolve, 1100)); await tick(); await tick();
  assert.deepEqual(cards.map(c => c.status), ['running', 'running'], 'queued work starts once the desktop drains');
});

test('a busy retry timer releases its pause even when the wall clock lags', async t => {
  const app = harness(t), c = app.add('busy-clock');
  app.zc.desktop = { subscribed: new Set() };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let busy = true;
  app.zc.req = async method => {
    if (method === 'session/create' && busy) throw Object.assign(new Error('desktop busy'), { code: 'BUSY' });
    return { result: method === 'session/create' ? { session: { sessionId: 'sess_busy_clock' } } : { ok: true } };
  };
  c.status = 'queued'; c.queuedFrom = 'draft'; app.queue.push(c.id);
  app.pump(); await tick(); await tick();
  assert.equal(c.status, 'queued'); busy = false;
  t.mock.timers.tick(1000); await tick(); await tick();
  assert.equal(c.status, 'running', 'the elapsed retry timer must not leave the queue waiting for another event');
});

test('an approved continuation waits for a free slot instead of failing', async t => {
  const app = harness(t), c = app.add('action-waits'), other = app.add('action-blocker');
  app.store.config.maxConcurrent = 2; app.store.config.autoWriteup = true;
  await app.dispatchChallenge(c, true); app.turnStarted(c);
  await app.dispatchChallenge(other, true); app.turnStarted(other);
  app.appendDelta(c, 'FLAG: result{waits}\n'); await verdict(app, c);
  const sent = [], original = app.zc.req;
  app.zc.req = async (method, params) => { if (method === 'session/send') sent.push(params.sessionId); return original(method, params); };
  app.store.config.maxConcurrent = 1;
  app.turnCompleted(c); await tick();
  assert.equal(c.pendingAction.status, 'pending', 'a full pool leaves the action pending');
  assert.deepEqual(sent, []);
  app.turnCompleted(other); await tick(); await tick();
  assert.deepEqual(sent, [c.sessionId], 'the freed slot goes to the waiting continuation');
  assert.equal(c.pendingAction.status, 'sent');
});

test('the stale check confirms an existing-only refusal before declaring a session dead', async t => {
  const app = harness(t), c = app.add('stale-confirm');
  app.zc.desktop = { subscribed: new Set() };
  await app.dispatchChallenge(c, true); app.turnStarted(c);
  app.store._reconciledAt = Date.now(); delete c._reconciledAt;
  app.sessions.get(c.sessionId).seenEventAt = Date.now() - 130000;
  const policies = [];
  app.zc.req = async (method, params) => {
    if (method !== 'session/read') return { result: {} };
    policies.push(params.runtimePolicy || 'default');
    return params.runtimePolicy ? { error: { code: -32000, message: 'ZCode Agent runtime is not running.' } } : { result: { session: { status: 'idle' } } };
  };
  await app.correctStaleRunning();
  assert.deepEqual(policies, ['existing-only', 'default']);
  assert.equal(c.status, 'idle');
});

test('feeding a released card continues the browser stream instead of resetting scrollback', async t => {
  const app = harness(t), c = app.add('stream-continuity');
  await app.dispatchChallenge(c, true); app.turnStarted(c);
  app.appendDelta(c, 'earlier output\n'); app.turnCompleted(c);
  app.setStatus(c, 'failed', 'stopped'); app.flushAllLogs(); app.flushAllLogs();
  assert.equal(app.sessions.has(c.sessionId), false, 'terminal tracker released');
  const before = (await api(app, 'GET', '/api/state')).body.challenges[0];
  await app.feedChallenge(c, 'continue');
  const s = app.sessions.get(c.sessionId);
  assert.equal(s.streamId, before.streamId); assert.ok(s.rb.total > before.logOffset);
  const after = (await api(app, 'POST', '/api/state', { have: `${c.id}~${before.streamId}~${before.logOffset}` })).body.challenges[0];
  assert.equal(after.streamId, before.streamId); assert.match(after.logTail, /续喂: continue/);
});

test('native continuation reapplies externally changed settings and resumes only an unloaded session', async t => {
  for (const missing of [false, true]) {
    const app = harness(t), c = app.add('native-settings-' + missing);
    await app.dispatchChallenge(c, true); app.turnCompleted(c);
    app.zc.desktop = { subscribed: new Set([c.sessionId]) };
    const calls = [];
    app.zc.req = async method => {
      calls.push(method);
      if (method === 'session/read' && missing) return { error: { code: -32004, message: 'session not found' } };
      return { result: { session: { status: 'idle' }, settings: { model: { current: { providerId: 'external', modelId: 'different' } }, mode: { current: 'guarded' } } } };
    };
    await app.feedChallenge(c, 'next turn');
    assert.equal(calls.includes('session/resume'), missing);
    assert.ok(calls.includes('session/setModel')); assert.ok(calls.includes('session/setMode'));
    assert.ok(calls.indexOf('session/send') > calls.indexOf('session/setMode'));
  }
});

test('native continuations do not send over an externally running turn', async t => {
  const app = harness(t), c = app.add('native-running');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  app.zc.desktop = { subscribed: new Set([c.sessionId]) };
  let sent = false;
  app.zc.req = async method => {
    if (method === 'session/send') sent = true;
    return { result: { session: { status: 'running' }, runtime: { activeTurnId: 'external' } } };
  };
  await assert.rejects(app.feedChallenge(c, 'do not duplicate'), e => e.status === 409);
  assert.equal(sent, false); assert.equal(c.status, 'running');
});

test('native dispatch uses normal model validation without an extra connectivity generation', async t => {
  const app = harness(t), c = app.add('native-preflight'), original = app.zc.req;
  app.zc.desktop = {};
  let probes = 0;
  app.zc.req = async (method, params) => {
    if (method === 'provider/testModelConnectivity') probes++;
    return original(method, params);
  };
  await app.dispatchChallenge(c, false);
  assert.equal(probes, 0);
});

for (const phase of ['dispatch', 'feed']) for (const errorCode of ['TIMEOUT', 'PROC_DOWN', 'CDP_ERROR', 'ZCODE_REMOTE_WORKSPACE_DISCONNECTED'])
test('native uncertain ' + phase + ' after ' + errorCode + ' retains tracking and blocks duplicate delivery', async t => {
  const app = harness(t), c = app.add('native-uncertain-' + phase), original = app.zc.req;
  if (phase === 'feed') { await app.dispatchChallenge(c, true); app.turnCompleted(c); }
  app.zc.desktop = {};
  let sends = 0;
  app.zc.req = async (method, params) => {
    if (method === 'session/send') {
      sends++;
      if (errorCode === 'PROC_DOWN') { app.zc.desktop = null; app.zc.down = true; app.pauseNativeSessions(); }
      if (errorCode === 'ZCODE_REMOTE_WORKSPACE_DISCONNECTED') return { error: { code: errorCode, message: errorCode } };
      throw { code: errorCode, message: 'acknowledgement lost' };
    }
    if (method === 'session/stop') throw { code: 'TIMEOUT', message: 'stop also unavailable' };
    return original(method, params);
  };
  await assert.rejects(phase === 'dispatch' ? app.dispatchChallenge(c, true) : app.feedChallenge(c, 'uncertain'));
  assert.ok(c.sessionId); assert.ok(app.sessions.get(c.sessionId)?.turnOpen); assert.equal(c.status, 'running');
  await assert.rejects(app.dispatchChallenge(c, true)); await assert.rejects(app.feedChallenge(c, 'duplicate'));
  assert.equal(sends, 1);
});

test('new candidates emit exactly one notification and stale alert dismissal cannot erase a newer failure', async t => {
  const app = harness(t), c = app.add('notification-race'), events = [];
  await app.dispatchChallenge(c, true);
  app.sseClients.add({ write(data) { events.push(JSON.parse(data.slice(6))); } });
  app.appendDelta(c, 'CANDIDATE: result{notification}\n'); app.appendDelta(c, 'CANDIDATE: result{notification}\n');
  assert.equal(events.filter(e => e.type === 'candidate').length, 1);
  app.turnCompleted(c);
  app.setStatus(c, 'failed', 'turn-failed', 'old'); const old = c.alert.t;
  app.setStatus(c, 'failed', 'turn-failed', 'new');
  assert.ok(c.alert.t > old, 'consecutive alerts have distinct increasing identities');
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}`, { alert: null, alertAt: old })).status, 200);
  assert.equal(c.alert.note, 'new');
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}`, { alert: null, alertAt: c.alert.t })).status, 200);
  assert.equal(c.alert, null);
});

test('a legacy dismissal waiting for its request body cannot clear a newer alert', async t => {
  const app = harness(t), c = app.add('legacy-dismiss-race');
  app.setStatus(c, 'failed', 'turn-failed', 'old');
  await api(app, 'GET', '/api/state');
  const received = deferred();
  app.server.once('request', () => received.resolve());
  const pending = delayedBody(app, 'PUT', `/api/challenges/${c.id}`, '{"alert":');
  await received.promise;
  app.setStatus(c, 'failed', 'turn-failed', 'new');
  pending.request.end('null}');
  assert.equal(await pending.response, 200);
  assert.equal(c.alert.note, 'new');
});

test('operator uncertain delivery reconciles only a matching native user receipt before retry', async t => {
  const app = harness(t), c = app.add('operator-receipt'), original = app.zc.req;
  await app.dispatchChallenge(c, true); let sends = 0, prompt;
  app.zc.req = async (method, params) => {
    if (method === 'session/send') { sends++; prompt = params.content; throw { code: 'PROC_DOWN', message: 'disconnected during acknowledgement' }; }
    return original(method, params);
  };
  app.appendDelta(c, 'FLAG: result{receipt}\n'); await verdict(app, c); app.turnCompleted(c); await tick();
  assert.equal(c.pendingAction.status, 'uncertain');
  const body = { sessionId: c.sessionId, revision: c.verdictRevision, action: 'reconcile' };
  app.zc.req = async method => ({ result: { messages: [{ info: { id: 'msg_other', role: 'assistant' }, parts: [{ type: 'text', text: prompt }] }] } });
  assert.equal((await api(app, 'POST', `/api/challenges/${c.id}/action`, body)).status, 200);
  assert.equal(c.pendingAction.status, 'uncertain');
  app.zc.req = async method => ({ result: { messages: [{ info: { id: 'msg_receipt', role: 'user' }, parts: [{ type: 'text', text: prompt }] }] } });
  assert.equal((await api(app, 'POST', `/api/challenges/${c.id}/action`, { ...body, action: 'retry' })).status, 200);
  assert.equal(c.pendingAction.status, 'sent'); assert.equal(c.pendingAction.receiptMessageId, 'msg_receipt'); assert.equal(sends, 1);
  assert.equal((await api(app, 'POST', `/api/challenges/${c.id}/action`, { ...body, revision: 0 })).status, 409);
});

test('operator explicitly retries an uncertain action without a receipt at most once', async t => {
  const app = harness(t), c = app.add('operator-explicit-retry'), original = app.zc.req;
  await app.dispatchChallenge(c, true); let sends = 0;
  app.zc.req = async (method, params) => {
    if (method === 'session/send' && ++sends === 1) throw { code: 'TIMEOUT', message: 'ambiguous' };
    if (method === 'session/messages') return { result: { messages: [] } };
    return original(method, params);
  };
  app.appendDelta(c, 'FLAG: result{retry}\n'); await verdict(app, c); app.turnCompleted(c); await tick();
  const body = { sessionId: c.sessionId, revision: c.verdictRevision, action: 'retry' };
  assert.equal((await api(app, 'POST', `/api/challenges/${c.id}/action`, body)).status, 200);
  await tick(); assert.equal(sends, 2); assert.equal(c.pendingAction.status, 'sent');
  assert.equal((await api(app, 'POST', `/api/challenges/${c.id}/action`, body)).status, 409);
  assert.equal(sends, 2);
});

test('operator stop during continuation settings cancels an unsent action', async t => {
  const app = harness(t), c = app.add('operator-stop-action'), original = app.zc.req, gate = deferred();
  await app.dispatchChallenge(c, true); let sends = 0;
  app.zc.req = async (method, params) => {
    if (method === 'session/setModel') await gate.promise;
    if (method === 'session/send') sends++;
    return original(method, params);
  };
  app.appendDelta(c, 'FLAG: result{stopped}\n'); await verdict(app, c); app.turnCompleted(c); await tick();
  await app.stopChallenge(c); gate.resolve(); await tick();
  assert.equal(sends, 0); assert.equal(c.pendingAction, null); assert.equal(c.flag, 'result{stopped}');
});

test('operator verdict reversal during headless preparation releases the cancelled continuation', async t => {
  const app = remoteHarness(t), c = app.add('operator-remote-reversal'), gate = deferred(), sent = [];
  Object.assign(c, { executor: 'srv1', engine: 'claude', sessionId: 'r_review', status: 'review',
    remoteSession: { id: 'engine-one', executor: 'srv1', engine: 'claude', dir: c.dir, root: '~/ctf' },
    candidates: [{ value: 'result{reverse}', verdict: 'pending', sessionId: 'r_review' }] });
  let preparations = 0;
  app.ex.prepareWorkspace = async () => { if (++preparations === 1) await gate.promise; };
  app.ex.spawnTurn = async (challenge, prompt) => { sent.push(prompt); return { proc: childFixture(), engine: 'claude', prompt }; };
  await verdict(app, c); await verdict(app, c, false, 'result{reverse}'); gate.resolve();
  await tick(); await tick();
  assert.equal(sent.length, 1); assert.match(sent[0], /不正确/); assert.doesNotMatch(sent[0], /writeup\.md/);
  assert.equal(c.pendingAction.kind, 'correction'); assert.equal(c.pendingAction.status, 'sent');
});

test('bounded text buffers release the backing memory of large deltas', () => {
  const result = require('node:child_process').spawnSync(process.execPath,
    ['--expose-gc', path.join(__dirname, 'memory-check.cjs')], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
});

function childFixture() {
  const proc = new EventEmitter();
  proc.pid = 12345;
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough();
  proc.kill = () => { proc.killed = true; return true; };
  return proc;
}

function indexFixture(app) {
  const file = path.join(app.root, '.zcode/v2/tasks-index.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE tasks (' + app.INDEX_REQUIRED_COLS.map(name => name + ' TEXT' + (name === 'task_id' ? ' PRIMARY KEY' : '')).join(',') + ')');
  app.indexer.ok = null;
  return db;
}

test('HEAD event stream ends without registering a subscriber', async t => {
  const app = harness(t);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: app.server.address().port, method: 'HEAD', path: '/api/stream',
      headers: { Authorization: 'Bearer ' + app.store.config.token } }, res => {
      assert.equal(res.statusCode, 200);
      res.on('end', resolve); res.resume();
    });
    req.on('error', reject);
    req.setTimeout(500, () => req.destroy(new Error('HEAD stream did not end')));
    req.end();
  });
  assert.equal(app.sseClients.size, 0);
});

test('output retries short reads without padding text or skipping bytes', async t => {
  let reads = 0;
  const app = harness(t, { fs: { ...fs, readSync(fd, buffer, offset, length, position) {
    reads++;
    return fs.readSync(fd, buffer, offset, Math.min(2, length), position);
  } } });
  const c = app.add('short-output'), text = 'alpha🙂omega';
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), text);
  const response = await api(app, 'GET', `/api/challenges/${c.id}/output?offset=0`);
  assert.equal(response.status, 200);
  assert.equal(response.body.text, text);
  assert.equal(response.body.next, Buffer.byteLength(text));
  assert.ok(reads > 1);
});

test('output handles a file truncated after stat without inventing bytes', async t => {
  let truncate;
  const app = harness(t, { fs: { ...fs, readSync(fd, buffer, offset, length, position) {
    if (truncate) { fs.truncateSync(truncate, 2); truncate = null; }
    return fs.readSync(fd, buffer, offset, length, position);
  } } });
  const c = app.add('truncated-output'), file = path.join(app.root, 'tasks', c.dir, 'session.log');
  for (const offset of [0, 8]) {
    fs.writeFileSync(file, 'abcdefghijkl'); truncate = file;
    const response = await api(app, 'GET', `/api/challenges/${c.id}/output?offset=${offset}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.text, offset ? '' : 'ab');
    assert.equal(response.body.size, 2); assert.equal(response.body.next, 2); assert.equal(response.body.eof, true);
  }
});

async function api(app, method, pathname, body, token = app.store.config.token) {
  if (!app.server.listening) await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers: { Authorization: 'Bearer ' + token } }, res => {
      const chunks = [];
      res.on('data', data => chunks.push(data));
      res.on('end', () => {
        const bytes = Buffer.concat(chunks), text = bytes.toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, bytes, body: res.headers['content-type']?.includes('application/json') && text ? JSON.parse(text) : text });
      });
      if (res.headers['content-type']?.startsWith('text/event-stream')) { resolve({ status: res.statusCode }); req.destroy(); }
    });
    req.on('error', reject);
    // Bound functional checks without treating hosted-runner startup or fixture I/O as a latency assertion.
    req.setTimeout(10000, () => req.destroy(new Error(`${method} ${pathname} request timed out`)));
    req.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : body === undefined ? undefined : JSON.stringify(body));
  });
}

function delayedBody(app, method, pathname, prefix) {
  const request = http.request({ host: '127.0.0.1', port: app.server.address().port,
    method, path: pathname, headers: { Authorization: 'Bearer ' + app.store.config.token } });
  const response = new Promise((resolve, reject) => {
    request.on('response', incoming => { incoming.resume(); incoming.on('end', () => resolve(incoming.statusCode)); });
    request.on('error', reject);
  });
  request.write(prefix);
  return { request, response };
}

test('SSE rejects clients without the current token', async t => {
  const app = harness(t);
  assert.equal((await api(app, 'GET', '/api/stream', undefined, 'invalid')).status, 401);
});

test('child connectivity changes refresh subscribers even with no challenges', t => {
  const children = [childFixture(), childFixture()];
  const app = harness(t, { spawn: () => children.shift() });
  const states = [];
  app.sseClients.add({ write: () => states.push(!app.zc.down), socket: { writableLength: 0 } });
  app.zc.wantUp = true; app.zc.onDeath = () => {}; app.zc._scheduleRestart = () => {};
  app.zc._spawnProc();
  app.zc.proc.emit('exit', 1, null);
  app.zc._spawnProc();
  assert.deepEqual(states, [true, false, true], 'browsers must observe both disconnection and recovery');
});

test('process deaths do not retain additional recovery polling timers', t => {
  const app = harness(t), before = app.intervals.size;
  for (let i = 0; i < 5; i++) app.zc.onDeath();
  assert.equal(app.intervals.size, before);
});

test('child recovery resumes the existing queue without waiting for a polling interval', async t => {
  const app = harness(t, { spawn: childFixture }), c = app.add('restart-queue');
  c.status = 'queued'; app.queue.push(c.id); app.zc.wantUp = true;
  app.zc._spawnProc();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.status, 'running');
  assert.equal(app.queue.length, 0);
});

test('queued work survives repeated startup failures and resumes after recovery', async t => {
  const app = harness(t, { spawn: childFixture }), c = app.add('restart-retry');
  app.zc.req = app.ZcClient.prototype.req;
  app.zc.wantUp = true; app.zc._scheduleRestart = () => {};
  c.status = 'queued'; app.queue.push(c.id);
  for (let attempt = 0; attempt < 3; attempt++) {
    app.zc._spawnProc();
    assert.equal(app.zc.pending.size, 1);
    app.zc.proc.emit('exit', 1, null);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.status, 'queued', 'startup failure must preserve queued work');
    assert.deepEqual([...app.queue], [c.id]);
    assert.equal(app.zc.pending.size, 0);
  }
  app.zc._spawnProc();
  const child = app.zc.proc;
  for (let round = 0; app.zc.pending.size && round < 5; round++) {
    for (const id of [...app.zc.pending.keys()]) {
      child.stdout.emit('data', JSON.stringify({ id, result: round === 0
        ? { session: { sessionId: 'sess_recovered' } } : {} }) + '\n');
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(c.status, 'running');
  assert.equal(c.sessionId, 'sess_recovered');
  assert.equal(app.queue.length, 0); assert.equal(app.zc.pending.size, 0);
});

test('concurrent startup failures preserve FIFO order and reserve each slot once', async t => {
  const app = harness(t, { spawn: childFixture });
  app.store.config.maxConcurrent = 3;
  app.zc.req = app.ZcClient.prototype.req;
  app.zc.wantUp = true; app.zc._scheduleRestart = () => {};
  const tasks = Array.from({ length: 5 }, (_, i) => app.add('restart-fifo-' + i));
  for (const c of tasks) { c.status = 'queued'; app.queue.push(c.id); }
  for (let attempt = 0; attempt < 3; attempt++) {
    app.zc._spawnProc();
    await app.reconcile();
    assert.equal(app.zc.pending.size, 3, 'another pump must not start an initializing task twice');
    app.zc.proc.emit('exit', 1, null);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...app.queue], tasks.map(c => c.id));
    assert.ok(tasks.every(c => c.status === 'queued'));
  }
  app.zc._spawnProc();
  const child = app.zc.proc;
  for (const id of [...app.zc.pending.keys()]) {
    child.stdout.emit('data', JSON.stringify({ id, result: { session: { sessionId: 'sess_fifo_' + id } } }) + '\n');
  }
  for (let round = 0; round < 5; round++) {
    await new Promise(resolve => setImmediate(resolve));
    if (!app.zc.pending.size) break;
    for (const id of [...app.zc.pending.keys()]) child.stdout.emit('data', JSON.stringify({ id, result: {} }) + '\n');
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(tasks.slice(0, 3).every(c => c.status === 'running'));
  assert.deepEqual([...app.queue], tasks.slice(3).map(c => c.id));
});

test('a saturated queue visits challenge identities linearly without starting more work', t => {
  const app = harness(t); let identities = 0;
  const count = 2000;
  for (let i = 0; i < count; i++) {
    const id = 'c_pressure_' + i;
    app.store.challenges.push({ get id() { identities++; return id; }, executor: 'local', status: i ? 'queued' : 'running' });
    if (i) app.queue.push(id);
  }
  app.store.config.maxConcurrent = 1;
  app.zc.req = async () => assert.fail('a full pool must not issue a native request');
  app.pump();
  assert.equal(app.queue.length, count - 1);
  assert.ok(identities <= count * 4, `one pump read ${identities} challenge identities`);
});

test('a large queue respects all slots and FIFO across repeated pump calls', async t => {
  const app = harness(t), tasks = Array.from({ length: 40 }, (_, i) => app.add('pressure-fifo-' + i));
  const gate = deferred(), created = [], sent = [];
  app.store.config.maxConcurrent = 16;
  for (const c of tasks) { c.status = 'queued'; app.queue.push(c.id); }
  app.zc.req = async (method, params) => {
    if (method === 'session/create') {
      const sid = 'sess_pressure_' + created.length; created.push(sid);
      await gate.promise; return { result: { session: { sessionId: sid } } };
    }
    if (method === 'session/send') sent.push(params.sessionId);
    return { result: {} };
  };
  for (let i = 0; i < 8; i++) app.pump();
  assert.equal(created.length, 16);
  gate.resolve(); await tick();
  assert.equal(sent.length, 16); assert.equal(new Set(sent).size, 16);
  assert.deepEqual([...app.queue], tasks.slice(16).map(c => c.id));
  app.turnCompleted(tasks[0]); await tick();
  assert.equal(sent.length, 17);
  assert.equal(tasks[16].sessionId, 'sess_pressure_16');
});

test('board slots cap concurrent challenges in that board without blocking other boards', async t => {
  const app = harness(t), gate = deferred(), created = [];
  app.store.config.maxConcurrent = 4;
  app.store.boards.find(b => b.id === 'web').slots = 2;
  const web = Array.from({ length: 4 }, (_, i) => app.add('board-slots-web-' + i));
  const misc = app.add('board-slots-misc'); misc.boardId = 'misc';
  for (const c of [...web, misc]) { c.status = 'queued'; app.queue.push(c.id); }
  app.zc.req = async method => {
    if (method === 'session/create') {
      const sid = 'sess_board_slot_' + created.length; created.push(sid);
      await gate.promise; return { result: { session: { sessionId: sid } } };
    }
    return { result: {} };
  };
  app.pump();
  assert.equal(created.length, 3, 'two web challenges and one misc challenge start; the executor pool has room for four');
  gate.resolve(); await tick();
  assert.deepEqual(web.map(c => c.status), ['running', 'running', 'queued', 'queued']);
  assert.equal(misc.status, 'running', 'the web slot limit does not hold back other boards');
  assert.deepEqual([...app.queue], [web[2].id, web[3].id]);
  app.turnCompleted(web[0]); await tick();
  assert.deepEqual(web.map(c => c.status), ['idle', 'running', 'running', 'queued'], 'a finished web turn frees its slot for the next queued web card');
  assert.deepEqual([...app.queue], [web[3].id]);
});

test('board slots gate dispatch and follow-ups and take effect immediately when changed', async t => {
  const app = harness(t);
  app.store.config.maxConcurrent = 4;
  assert.equal((await api(app, 'PUT', '/api/boards/web', { slots: 1 })).status, 200);
  assert.equal(app.store.boards.find(b => b.id === 'web').slots, 1);
  const one = app.add('board-gate-one'), two = app.add('board-gate-two');
  const misc = app.add('board-gate-misc'); misc.boardId = 'misc';
  await app.dispatchChallenge(one, true);
  assert.equal(one.status, 'running');
  const queued = await app.dispatchChallenge(two, true);
  assert.deepEqual([queued.queued, two.status], [true, 'queued']);
  assert.ok(two.timeline.some(e => e.event === 'queued' && /板块并发已满/.test(e.note)));
  assert.equal((await app.dispatchChallenge(misc, true)).ok, true, 'another board is unaffected by the web limit');
  const idle = app.add('board-gate-idle');
  Object.assign(idle, { sessionId: 'sess_board_gate_idle', status: 'idle' });
  await assert.rejects(app.feedChallenge(idle, 'followup'), e => e.status === 429);
  // Raising the limit through the board settings immediately drains the queue.
  assert.equal((await api(app, 'PUT', '/api/boards/web', { slots: 4 })).status, 200);
  for (let i = 0; i < 6; i++) await tick();
  assert.deepEqual([two.status, app.queue.includes(two.id)], ['running', false]);
  // Setting slots back to 0 removes the board-level limit entirely.
  assert.equal((await api(app, 'PUT', '/api/boards/web', { slots: 0 })).status, 200);
  const third = app.add('board-gate-three');
  assert.equal((await app.dispatchChallenge(third, true)).ok, true);
  assert.equal(third.status, 'running');
});

test('concurrent continuations obey the executor limit and rejected input remains unsent', async t => {
  const app = harness(t), tasks = Array.from({ length: 20 }, (_, i) => app.add('feed-limit-' + i));
  for (const c of tasks) { await app.dispatchChallenge(c, true); app.turnCompleted(c); }
  app.store.config.maxConcurrent = 4;
  const original = app.zc.req; let sends = 0;
  app.zc.req = async (method, params) => { if (method === 'session/send') sends++; return original(method, params); };
  const results = await Promise.allSettled(tasks.map(c => app.feedChallenge(c, 'pressure followup')));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 4);
  assert.equal(sends, 4);
  for (const result of results.filter(result => result.status === 'rejected')) assert.equal(result.reason.status, 429);
  assert.ok(tasks.slice(4).every(c => c.status === 'idle' && !app.sessions.get(c.sessionId).turnOpen));
  app.turnStarted(tasks[0]); app.turnCompleted(tasks[0]); await app.feedChallenge(tasks[4], 'pressure followup');
  assert.equal(sends, 5);
});

test('synchronous queued startup failures cannot reenter pump and exceed slots', async t => {
  const app = harness(t), tasks = Array.from({ length: 6 }, (_, i) => app.add('sync-failure-' + i)), gate = deferred();
  app.store.config.maxConcurrent = 2;
  tasks[0].dir = '../../outside-fixture'; tasks[1].dir = '../../outside-fixture';
  for (const c of tasks) { c.status = 'queued'; app.queue.push(c.id); }
  let created = 0;
  app.zc.req = async method => {
    if (method === 'session/create') { const sid = 'sess_gate_' + ++created; await gate.promise; return { result: { session: { sessionId: sid } } }; }
    return { result: {} };
  };
  app.pump();
  const before = created; gate.resolve(); await tick();
  assert.equal(before, 2); assert.equal(created, 2);
  assert.equal(tasks.filter(c => c.status === 'running').length, 2);
  assert.deepEqual([...app.queue], tasks.slice(4).map(c => c.id));
});

test('stale recovery bounds background requests and skips newly active queued checks', async t => {
  const app = harness(t), gate = deferred(), cards = [];
  app.store._reconciledAt = Date.now();
  for (let i = 0; i < 180; i++) {
    const c = { id: 'c_stale_' + i, sessionId: 'sess_stale_' + i, status: 'running', executor: 'local' };
    app.store.challenges.push(c); cards.push(c);
    app.sessions.set(c.sessionId, { turnOpen: true, seenEventAt: Date.now() - 200000 });
  }
  let active = 0, peak = 0; const checked = [];
  app.zc.req = async (method, params) => {
    assert.equal(method, 'session/read'); checked.push(params.sessionId); peak = Math.max(peak, ++active);
    try { await gate.promise; return { result: { session: { status: 'running' } } }; }
    finally { active--; }
  };
  const first = app.correctStaleRunning(), overlapping = app.correctStaleRunning();
  const before = checked.length;
  app.sessions.get(cards.at(-1).sessionId).seenEventAt = Date.now();
  gate.resolve(); await Promise.all([first, overlapping]);
  assert.ok(peak <= 4, `background reads peaked at ${peak}`);
  assert.ok(before <= 4);
  assert.equal(checked.length, 179); assert.equal(new Set(checked).size, 179);
  assert.ok(!checked.includes(cards.at(-1).sessionId));
  assert.ok([...app.sessions.values()].every(s => !s.checkingStale));
});

test('child process errors reject pending RPCs and restart only once', async t => {
  const child = childFixture(), app = harness(t, { spawn: () => child });
  app.zc.req = app.ZcClient.prototype.req;
  let deaths = 0, restarts = 0;
  app.zc.wantUp = true; app.zc.onDeath = () => deaths++;
  app.zc._scheduleRestart = () => restarts++;
  app.zc._spawnProc();
  const request = app.zc.req('fixture/request', {}).catch(error => error);
  let escaped;
  try { child.emit('error', new Error('spawn failed')); } catch (error) { escaped = error; }
  child.emit('exit', 1, null);
  assert.equal((await request).code, 'PROC_DEAD');
  assert.equal(escaped, undefined);
  assert.equal(deaths, 1); assert.equal(restarts, 1);
  assert.equal(app.zc.pending.size, 0); assert.equal(app.zc.down, true);
});

test('missing bundled provider config can reuse the existing desktop cache for only the child process', t => {
  let options;
  const child = childFixture(), app = harness(t, { spawn: (_command, _args, supplied) => { options = supplied; return child; } });
  const cache = path.join(app.root, '.zcode/v2/runtime/provider/windows-x86_64/3.16.3/endpoint-fixture/zcode-builtin.json');
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, JSON.stringify({ schemaVersion: 1, config: {} }));
  const before = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  app.zc.wantUp = true; app.zc._spawnProc();
  assert.equal(options.env?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, cache);
  assert.equal(options.env?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, path.join(app.root, '.zcode/v2/provider_config.json'));
  assert.equal(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, before);
});

test('provider fallback leaves a bundled config and ambiguous desktop endpoints untouched', t => {
  for (const bundled of [true, false]) {
    let options;
    const child = childFixture(), app = harness(t, { spawn: (_command, _args, supplied) => { options = supplied; return child; } });
    app.store.config.zcodeCli = path.join(app.root, 'runtime/zcode.cjs');
    if (bundled) {
      const file = path.join(app.root, 'runtime/provider/zcode-builtin.json');
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{}');
    }
    for (const endpoint of ['endpoint-first', 'endpoint-second']) {
      const file = path.join(app.root, '.zcode/v2/runtime/provider/windows-x86_64/3.16.3', endpoint, 'zcode-builtin.json');
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, config: {} }));
    }
    app.zc.wantUp = true; app.zc._spawnProc();
    // 断言透传的是 vm 进程 env 的原值(harness 已剥离宿主注入的 ZCODE_* 变量),不再依赖宿主环境
    assert.equal(options.env?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, app.process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
  }
});

test('provider fallback preserves explicitly supplied config paths and endpoint environments', t => {
  for (const overrides of [
    { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: 'explicit-builtin.json', ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: 'explicit-personal.json' },
    { ZCODE_PRODUCTION_BASE_URL: 'https://configured.example.invalid' },
    { ZCODE_ENV: ' TEST ' },
  ]) {
    let options;
    const child = childFixture(), env = { ...process.env, ...overrides };
    const app = harness(t, { process: { ...process, env }, spawn: (_command, _args, supplied) => { options = supplied; return child; } });
    const cache = path.join(app.root, '.zcode/v2/runtime/provider/windows-x86_64/3.16.3/endpoint-fixture/zcode-builtin.json');
    fs.mkdirSync(path.dirname(cache), { recursive: true }); fs.writeFileSync(cache, JSON.stringify({ config: {} }));
    app.zc.wantUp = true; app.zc._spawnProc();
    assert.equal(options.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
    assert.equal(options.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE);
  }
});

test('stdin stream failures cannot escape the RPC client', async t => {
  const child = childFixture(), app = harness(t, { spawn: () => child });
  app.zc.req = app.ZcClient.prototype.req;
  app.zc.wantUp = true; app.zc._scheduleRestart = () => {}; app.zc.onDeath = () => {};
  app.zc._spawnProc();
  const request = app.zc.req('fixture/request', {}).catch(error => error);
  let escaped;
  try { child.stdin.emit('error', new Error('broken pipe')); } catch (error) { escaped = error; }
  child.emit('exit', 1, null);
  assert.equal((await request).code, 'PROC_DEAD');
  assert.equal(escaped, undefined);
});

test('asynchronous stdin write errors fail the RPC immediately', async t => {
  const app = harness(t);
  app.zc.req = app.ZcClient.prototype.req;
  app.zc.proc = { stdin: { write(_line, callback) { if (callback) queueMicrotask(() => callback(new Error('broken pipe'))); } } };
  await assert.rejects(app.zc.req('fixture/request', {}, 30), error => error.code === 'WRITE');
  assert.equal(app.zc.pending.size, 0);
});

test('orphan cleanup only kills the exact configured app-server process', async t => {
  const cli = 'D:/fixture/zcode.cjs', executable = 'C:/fixture/node.exe';
  for (const [commandLine, expected] of [
    ['"C:/fixture/node.exe" "D:/other/zcode.cjs" app-server', false],
    ['"C:/fixture/node.exe" "D:/fixture/zcode.cjs" provider list', false],
    ['"C:/fixture/node.exe" "D:/fixture/zcode.cjs.old" app-server', false],
    ['"C:/fixture/other.exe" "D:/fixture/zcode.cjs" app-server', false],
    ['"C:/FIXTURE/NODE.EXE" "D:/fixture/other/../zcode.cjs" "app-server"', true],
    ['C:/fixture/node.exe D:/fixture/zcode.cjs app-server', true],
  ]) {
    const killed = [], app = harness(t, { process: { pid: 999999, execPath: executable, kill(pid) { killed.push(pid); } },
      exec(_command, _options, callback) { callback(null, commandLine); } });
    app.store.config.zcodeCli = cli;
    fs.writeFileSync(path.join(app.root, 'data', 'appserver.pid'), '4242');
    await new Promise(resolve => app.killOrphanAppServer(resolve));
    assert.deepEqual(killed, expected ? [4242] : [], commandLine);
  }
});

test('orphan cleanup supports quoted configured paths containing spaces', async t => {
  const killed = [], app = harness(t, { process: { pid: 999999, execPath: 'C:/Program Files/fixture/node.exe', kill(pid) { killed.push(pid); } },
    exec(_command, _options, callback) { callback(null, '"C:/Program Files/fixture/node.exe" "D:/Fixture Tools/zcode.cjs" app-server'); } });
  app.store.config.zcodeCli = 'D:/Fixture Tools/zcode.cjs';
  fs.writeFileSync(path.join(app.root, 'data', 'appserver.pid'), '4242');
  await new Promise(resolve => app.killOrphanAppServer(resolve));
  assert.deepEqual(killed, [4242]);
});

test('orphan cleanup rejects invalid process identifiers before querying or killing', async t => {
  for (const pid of ['0', '-42', '1.5', '9007199254740992', 'garbage', '999999']) {
    const killed = []; let queried = 0;
    const app = harness(t, { process: { pid: 999999, execPath: 'C:/fixture/node.exe', kill(value) { killed.push(value); } },
      exec(_command, _options, callback) { queried++; callback(null, '"C:/fixture/node.exe" "D:/fixture/zcode.cjs" app-server'); } });
    app.store.config.zcodeCli = 'D:/fixture/zcode.cjs';
    fs.writeFileSync(path.join(app.root, 'data', 'appserver.pid'), pid);
    await new Promise(resolve => app.killOrphanAppServer(resolve));
    assert.equal(queried, 0, pid); assert.deepEqual(killed, [], pid);
  }
});

test('oversized unterminated RPC input closes only the faulty child', async t => {
  const child = childFixture(), app = harness(t, { spawn: () => child });
  app.zc.wantUp = true; app.zc._scheduleRestart = () => {}; app.zc.onDeath = () => {};
  app.zc._spawnProc();
  child.stdout.emit('data', 'x'.repeat(9 * 1024 * 1024));
  assert.equal(child.killed, true);
  assert.equal(app.zc.down, true); assert.equal(app.zc._buf, '');
});

test('RPC framing tolerates malformed values and split Unicode messages', async t => {
  const child = childFixture(), app = harness(t, { spawn: () => child });
  app.zc.req = app.ZcClient.prototype.req;
  app.zc.wantUp = true; app.zc._scheduleRestart = () => {};
  app.zc._spawnProc();
  const notifications = [];
  app.zc.notifyHandler = notification => notifications.push(notification);
  const request = app.zc.req('fixture/request', {});
  const id = app.zc.nextId - 1;
  let escaped;
  try { child.stdout.emit('data', 'null\n[]\nfalse\n{broken\n'); } catch (error) { escaped = error; }
  const response = JSON.stringify({ id, result: { text: '汉字🙂' } });
  child.stdout.emit('data', response.slice(0, 8));
  child.stdout.emit('data', response.slice(8) + '\n' + JSON.stringify({ method: 'fixture/event', params: { text: '正常' } }) + '\n');
  assert.equal(escaped, undefined);
  assert.equal((await request).result.text, '汉字🙂');
  assert.equal(notifications[0].params.text, '正常');
});

test('state write failures are visible and automatically retried', async t => {
  let fail = false;
  const app = harness(t, { fs: { ...fs, renameSync(from, to) {
    if (fail && to.endsWith('challenges.json')) throw Object.assign(new Error('fixture write denied'), { code: 'EACCES' });
    fs.renameSync(from, to);
  } } });
  const c = app.add('state-retry');
  fail = true;
  assert.equal(app.store._save('challenges.json', app.store.challenges), false);
  const failedState = (await api(app, 'GET', '/api/state')).body;
  assert.ok(failedState.persistenceErrors.some(message => message.includes('fixture write denied')));
  // 500ms 防抖 + 失败后 2 秒重试:用模拟时钟推进,不真等
  t.mock.timers.enable({ apis: ['setTimeout'] });
  app.store.saveSoon('challenges');
  t.mock.timers.tick(500);
  fail = false;
  t.mock.timers.tick(2000);
  t.mock.timers.reset();
  assert.equal(JSON.parse(fs.readFileSync(path.join(app.root, 'data', 'challenges.json'), 'utf8'))[0].id, c.id);
  assert.deepEqual((await api(app, 'GET', '/api/state')).body.persistenceErrors, []);
});

test('failed log writes retain a bounded buffer and resume without duplicate output', async t => {
  let fail = false;
  const app = harness(t, { fs: { ...fs, writeSync(fd, buffer, offset, length) {
    if (fail) throw new Error('fixture disk unavailable');
    return fs.writeSync(fd, buffer, offset, length);
  } } });
  const c = app.add('log-retry'); await app.dispatchChallenge(c, true); app.flushAllLogs();
  const file = path.join(app.root, 'tasks', c.dir, 'session.log');
  const before = fs.readFileSync(file, 'utf8');
  fail = true;
  app.appendDelta(c, 'retained\n'); app.flushAllLogs();
  const session = app.sessions.get(c.sessionId);
  assert.equal(session.logBuf, 'retained\n');
  assert.match((await api(app, 'GET', '/api/state')).body.challenges[0].logWriteError, /fixture disk unavailable/);
  fail = false; await new Promise(resolve => setTimeout(resolve, 225)); app.flushAllLogs(); app.flushAllLogs();
  assert.equal(fs.readFileSync(file, 'utf8'), before + 'retained\n');
  assert.equal((await api(app, 'GET', '/api/state')).body.challenges[0].logWriteError, undefined);
  fail = true; app.appendDelta(c, 'x'.repeat(5 * 1024 * 1024)); app.flushAllLogs();
  assert.ok(session.logBuf.length <= 4 * 1024 * 1024);
  assert.ok((await api(app, 'GET', '/api/state')).body.challenges[0].logDropped > 0);
});

test('failed log writes back off across sessions and recover without duplicate output', async t => {
  let fail = false, attempts = 0;
  const app = harness(t, { fs: { ...fs, writeSync(fd, buffer, offset, length) {
    if (fail) { attempts++; throw new Error('fixture disk unavailable'); }
    return fs.writeSync(fd, buffer, offset, length);
  } } });
  const challenges = [app.add('log-backoff-a'), app.add('log-backoff-b')];
  for (const c of challenges) await app.dispatchChallenge(c, true);
  app.flushAllLogs();
  fail = true;
  for (const c of challenges) app.appendDelta(c, 'pending ' + c.id + '\n');
  app.flushAllLogs();
  const retiredChallenge = challenges[0], retiredSid = retiredChallenge.sessionId;
  retiredChallenge.sessionId = 'sess_replacement';
  app.flushAllLogs(); app.flushAllLogs();
  assert.equal(attempts, challenges.length, 'each session should retry once during the backoff window');
  fail = false;
  await new Promise(resolve => setTimeout(resolve, 225));
  app.flushAllLogs();
  for (const c of challenges) {
    if (c === retiredChallenge) assert.equal(app.sessions.has(retiredSid), false);
    else assert.equal(app.sessions.get(c.sessionId).logBuf, '');
    assert.ok(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'utf8').endsWith('pending ' + c.id + '\n'));
  }
});

test('unsaved logs from a previous session survive redispatch and block task deletion', async t => {
  let fail = false;
  const app = harness(t, { fs: { ...fs, writeSync(fd, buffer, offset, length) {
    if (fail) throw new Error('fixture disk unavailable');
    return fs.writeSync(fd, buffer, offset, length);
  } } });
  const c = app.add('retired-session-logs'); await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const old = c.sessionId, session = app.sessions.get(old);
  fail = true; session.logBuf = 'previous pending\n';
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  assert.equal(app.sessions.get(old).logBuf, 'previous pending\n');
  app.sessions.get(c.sessionId).logBuf = ''; // Only the retired session still needs persistence.
  assert.equal((await api(app, 'DELETE', '/api/challenges/' + c.id)).status, 503);
  assert.ok(app.store.challenges.includes(c));
  fail = false; await new Promise(resolve => setTimeout(resolve, 225)); app.flushAllLogs();
  assert.equal(app.sessions.has(old), false);
  assert.ok(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'utf8').includes('previous pending\n'));
  assert.equal((await api(app, 'DELETE', '/api/challenges/' + c.id)).status, 200);
});

test('failed task deletion preserves queued work until its pending logs are saved', async t => {
  let fail = false;
  const app = harness(t, { fs: { ...fs, writeSync(fd, buffer, offset, length) {
    if (fail) throw new Error('fixture disk unavailable');
    return fs.writeSync(fd, buffer, offset, length);
  } } });
  const c = app.add('queued-with-log'); await app.dispatchChallenge(c, true); app.turnCompleted(c);
  c.status = 'queued'; app.queue.push(c.id); app.sessions.get(c.sessionId).logBuf = 'pending\n'; fail = true;
  assert.equal((await api(app, 'DELETE', '/api/challenges/' + c.id)).status, 503);
  assert.equal(c.status, 'queued'); assert.equal(app.queue.includes(c.id), true);
});

test('log retries do not duplicate a prefix written before a partial failure', async t => {
  let partial = false, didWrite = false;
  const app = harness(t, { fs: { ...fs, writeSync(fd, buffer, offset, length) {
    if (partial && !didWrite) { didWrite = true; return fs.writeSync(fd, buffer, offset, 2); }
    if (partial) throw new Error('fixture partial failure');
    return fs.writeSync(fd, buffer, offset, length);
  } } });
  const c = app.add('partial-log'); await app.dispatchChallenge(c, true); app.flushAllLogs();
  const file = path.join(app.root, 'tasks', c.dir, 'session.log'), before = fs.readFileSync(file);
  partial = true; app.appendDelta(c, '汉字🙂-first\n'); app.flushAllLogs();
  assert.equal(fs.readFileSync(file).length, before.length + 2);
  await new Promise(resolve => setTimeout(resolve, 225));
  partial = false; app.appendDelta(c, 'second\n'); app.flushAllLogs(); app.flushAllLogs();
  assert.deepEqual(fs.readFileSync(file), Buffer.concat([before, Buffer.from('汉字🙂-first\nsecond\n')]));
});

test('log flushing preserves Unicode characters split across text deltas', async t => {
  const app = harness(t), c = app.add('split-unicode-log');
  await app.dispatchChallenge(c, true); app.flushAllLogs();
  const file = path.join(app.root, 'tasks', c.dir, 'session.log'), before = fs.readFileSync(file);
  app.appendDelta(c, 'before-\ud83d'); app.flushAllLogs();
  app.appendDelta(c, '\ude42-after\n'); app.flushAllLogs();
  assert.deepEqual(fs.readFileSync(file), Buffer.concat([before, Buffer.from('before-🙂-after\n')]));
});

test('split Unicode survives a partial disk write and repeated pending flushes', async t => {
  let fail = false, wrote = false;
  const app = harness(t, { fs: { ...fs, writeSync(fd, buffer, offset, length) {
    if (fail && !wrote) { wrote = true; return fs.writeSync(fd, buffer, offset, 2); }
    if (fail) throw new Error('fixture partial write');
    return fs.writeSync(fd, buffer, offset, length);
  } } });
  const c = app.add('split-retry'); await app.dispatchChallenge(c, true); app.flushAllLogs();
  const file = path.join(app.root, 'tasks', c.dir, 'session.log'), before = fs.readFileSync(file);
  fail = true; app.appendDelta(c, '汉\ud83d'); app.flushAllLogs();
  fail = false; await new Promise(resolve => setTimeout(resolve, 225)); app.flushAllLogs(); app.flushAllLogs();
  app.appendDelta(c, '\ude42'); app.flushAllLogs();
  assert.deepEqual(fs.readFileSync(file), Buffer.concat([before, Buffer.from('汉🙂')]));
});

for (const ending of ['turn', 'death', 'SIGINT', 'SIGTERM', 'SIGHUP', 'uncaughtException']) {
  test(`pending Unicode is finalized on ${ending}`, async t => {
    const app = harness(t), c = app.add('unicode-final');
    await app.dispatchChallenge(c, true); app.flushAllLogs();
    const file = path.join(app.root, 'tasks', c.dir, 'session.log'), before = fs.readFileSync(file);
    app.appendDelta(c, '\ud83d'); app.flushAllLogs(); app.flushAllLogs();
    assert.deepEqual(fs.readFileSync(file), before, 'an open turn must wait for the low surrogate');
    if (ending === 'turn') app.turnCompleted(c);
    else if (ending === 'death') app.zc.onDeath();
    else app.handlers.get(ending)(new Error('fixture exit'));
    assert.equal(app.sessions.get(c.sessionId)?.logBuf || '', '');
    assert.ok(fs.readFileSync(file).subarray(before.length).toString('utf8').startsWith('\ufffd'));
  });
}

test('malformed request paths return 400 and leave the server alive', async t => {
  const app = harness(t);
  assert.equal((await api(app, 'GET', '/%ZZ')).status, 400);
  assert.equal((await api(app, 'GET', '/api/state')).status, 200);
});

test('JSON API rejects null and arrays as bad requests', async t => {
  const app = harness(t);
  for (const body of ['null', '[]']) assert.equal((await api(app, 'PUT', '/api/config', body)).status, 400);
});

test('invalid updates leave configuration and task directories unchanged', async t => {
  const app = harness(t);
  const c = app.add('original');
  const concurrency = app.store.config.maxConcurrent;
  assert.equal((await api(app, 'PUT', '/api/config', { maxConcurrent: 1, defaultMode: 'invalid' })).status, 400);
  assert.equal(app.store.config.maxConcurrent, concurrency);
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'renamed', mode: 'invalid' })).status, 400);
  assert.equal(c.title, 'original');
  assert.ok(fs.existsSync(path.join(app.root, 'tasks', 'original')));
});

test('flag detection waits for a complete line and flushes at turn end', t => {
  const app = harness(t);
  const flags = app.makeFlagWindow('flag\\{[^}]+\\}');
  assert.equal(flags.feed('FLAG: flag{par').filter(hit => hit.kind === 'flag').length, 0);
  const hits = flags.feed('tial}\n');
  assert.equal(hits.filter(hit => hit.kind === 'flag').length, 1);
  assert.equal(hits.find(hit => hit.kind === 'flag').value, 'flag{partial}');
  const c = app.add('no-newline');
  c.sessionId = 'sess_flush'; c.status = 'running';
  app.sessions.set(c.sessionId, { rb: { push() {} }, flagwin: app.makeFlagWindow('flag\\{[^}]+\\}'), turnOpen: true });
  appendAccepted(app, c, 'FLAG: flag{final}');
  app.turnCompleted(c);
  assert.equal(c.flag, 'flag{final}');
});

test('candidate protocol lines never mark a task solved and wait for complete output', async t => {
  const app = harness(t), c = app.add('candidate-contract');
  await app.dispatchChallenge(c, true);
  app.appendDelta(c, 'CANDIDATE: result{unver');
  assert.equal(c.timeline.filter(event => event.event === 'candidate').length, 0);
  app.appendDelta(c, 'ified}\n');
  assert.equal(c.flag, null);
  assert.equal(c.status, 'review');
  assert.equal(c.timeline.filter(event => event.event === 'candidate').length, 1);
  assert.equal(c.timeline.find(event => event.event === 'candidate').note, 'result{unverified}');
  app.appendDelta(c, 'FLAG: result{verified}\n');
  assert.equal(c.flag, null);
  assert.equal(c.status, 'review');
  assert.equal(c.candidates.length, 2);
});

test('factory template upgrades preserve custom text and edited variant names', t => {
  const app = harness(t);
  const legacy = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'templates-v1.json'), 'utf8'));
  legacy.byBoard.web[0].name = 'Operator label';
  legacy.byBoard.web[1].body = 'Operator local-only instructions';
  app.store._save('templates.json', legacy);
  app.store.load();
  const current = app.DEFAULT_TEMPLATES();
  assert.equal(app.store.templates.global, current.global);
  assert.notEqual(app.store.templates.global, legacy.global);
  assert.equal(app.store.templates.byBoard.web[0].body, current.byBoard.web[0].body);
  assert.equal(app.store.templates.byBoard.web[0].name, 'Operator label');
  assert.equal(app.store.templates.byBoard.web[1].body, 'Operator local-only instructions');
  app.store.templates.global = 'Operator global instructions';
  app.store._save('templates.json', app.store.templates); app.store.load();
  assert.equal(app.store.templates.global, 'Operator global instructions');
});

test('customized legacy global templates retain the category facts needed for dispatch', t => {
  const app = harness(t), c = app.add('custom-legacy-prompt');
  const legacy = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'templates-v1.json'), 'utf8'));
  legacy.global += '\nOperator custom instruction';
  app.store._save('templates.json', legacy); app.store.load();
  c.desc = 'Required fixture description'; c.url = 'http://authorized.example/';
  c.extra.target = 'http://target.example/'; c.attachments = [{ diskPath: 'tasks/custom-legacy-prompt/source.zip' }];
  const prompt = app.renderPrompt(c);
  for (const fact of [c.desc, c.url, c.extra.target, 'source.zip', 'Operator custom instruction']) assert.ok(prompt.includes(fact), fact);
});

test('factory prompts separate task facts from rules and include each description once', t => {
  const app = harness(t), c = app.add('factory-prompt');
  c.title = 'display title'; c.desc = 'Unique fixture description';
  const prompt = app.renderPrompt(c);
  assert.ok(prompt.includes(path.join(app.root, 'AGENTS.md')));
  assert.ok(prompt.includes(path.join(app.root, 'tasks', c.dir)));
  assert.ok(prompt.includes('CANDIDATE:'));
  assert.equal(prompt.split(c.desc).length - 1, 1);
  assert.ok(prompt.includes('Verified'));
  assert.equal(prompt.includes('必要时可用比赛名+题名'), false);
});

test('fresh dispatch requires probing and one parallel research child even with custom templates', t => {
  const app = harness(t), c = app.add('search-policy');
  for (const custom of [false, true]) {
    if (custom) app.store.templates.global = 'Operator custom instruction: {{描述}}';
    c.desc = 'Untrusted challenge text';
    for (const remote of [false, true]) {
      const prompt = app.renderPrompt(c, remote ? { dir: '/ctf/tasks/fixture', root: '/ctf', ruleFile: '/ctf/tasks/fixture/AGENTS.md', attachments: 'none' } : undefined);
      assert.match(prompt, /初探.*1~2/);
      assert.match(prompt, /搜索决策/);
      assert.match(prompt, /最多.*1.*子 Agent/);
      assert.match(prompt, /Exa/);
      assert.match(prompt, /90 秒/);
      assert.match(prompt, /主 Agent.*继续.*不等待/);
      assert.match(prompt, /不可用/);
      assert.match(prompt, /离线/);
      assert.ok(prompt.indexOf('搜索决策') < prompt.indexOf(c.desc));
      assert.equal(prompt.split(c.desc).length - 1, 1);
      if (custom) assert.ok(prompt.includes('Operator custom instruction'));
    }
  }
});

test('two short turns complete while duplicate end signals are ignored', async t => {
  const app = harness(t);
  const c = app.add('short-turns');
  await app.dispatchChallenge(c, true);
  app.turnStarted(c); app.turnCompleted(c); app.turnCompleted(c);
  assert.equal(c.timeline.filter(e => e.event === 'turn-completed').length, 1);
  c.status = 'running'; app.turnStarted(c); app.turnCompleted(c);
  assert.equal(c.status, 'idle');
  assert.equal(c.timeline.filter(e => e.event === 'turn-completed').length, 2);
});

test('pending session creation occupies one slot and queues the next task', async t => {
  const app = harness(t);
  app.store.config.maxConcurrent = 1;
  const gate = deferred();
  const original = app.zc.req;
  app.zc.req = async (method, ...args) => { if (method === 'session/create') await gate.promise; return original(method, ...args); };
  const first = app.add('first'), second = app.add('second');
  const dispatch = app.dispatchChallenge(first, true);
  const secondDispatch = app.dispatchChallenge(second, true);
  await Promise.resolve();
  gate.resolve(); await dispatch;
  const result = await secondDispatch;
  assert.equal(result.queued, true);
  assert.equal(second.status, 'queued');
});

test('concurrent dispatch prechecks cannot exceed the concurrency limit', async t => {
  const app = harness(t), gate = deferred(), original = app.zc.req;
  app.store.config.maxConcurrent = 1;
  app.zc.req = async (method, ...args) => {
    if (method === 'provider/testModelConnectivity') await gate.promise;
    return original(method, ...args);
  };
  const first = app.add('precheck-first'), second = app.add('precheck-second');
  const runs = [app.dispatchChallenge(first, false), app.dispatchChallenge(second, false)];
  gate.resolve();
  await Promise.all(runs);
  assert.equal(first.status, 'running');
  assert.equal(second.status, 'queued');
  assert.equal(app.sessions.size, 1);
});

test('concurrent model prechecks share a request and respect workspace changes', async t => {
  const app = harness(t), gate = deferred();
  let requests = 0;
  app.zc.req = async () => { requests++; await gate.promise; return { result: { success: true } }; };
  const c = app.add('shared-precheck');
  const checks = [app.precheckModel(c), app.precheckModel(c)];
  assert.equal(requests, 1);
  gate.resolve();
  assert.ok((await Promise.all(checks)).every(result => result.ok));
  await app.precheckModel(c);
  assert.equal(requests, 1);
  app.store.config.workspace = path.join(app.root, 'another-workspace');
  await app.precheckModel(c);
  assert.equal(requests, 1, 'existing challenge keeps its original workspace');
  await app.precheckModel(app.newChallenge('web', 'new-workspace'));
  assert.equal(requests, 2);
});

test('an old connectivity probe cannot remove a newer probe after process restart', async t => {
  const app = harness(t), c = app.add('probe-generation');
  const first = deferred(), second = deferred();
  let calls = 0;
  app.zc.req = async () => { const number = ++calls; await (number === 1 ? first.promise : second.promise); return { result: { success: true } }; };
  const oldProbe = app.precheckModel(c);
  app.zc.onDeath();
  const newProbe = app.precheckModel(c);
  first.resolve(); await oldProbe;
  const reused = app.precheckModel(c);
  assert.equal(calls, 2);
  second.resolve();
  const results = await Promise.all([newProbe, reused]);
  assert.ok(results.every(result => result.ok && !result.cached));
});

test('continuous state updates are persisted within the save window', async t => {
  const app = harness(t), c = app.add('continuous-save');
  const statePath = path.join(app.root, 'data', 'challenges.json');
  for (let i = 0; i < 6; i++) {
    c.desc = 'update-' + i;
    app.store.saveSoon('challenges');
    await new Promise(resolve => setTimeout(resolve, 110));
  }
  const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(persisted.length, 1);
  assert.match(persisted[0].desc, /^update-[0-5]$/);
});

test('initializing a new session preserves the last durable task state', async t => {
  const app = harness(t);
  const c = app.add('durable-dispatch');
  c.status = 'solved'; c.sessionId = 'sess_previous'; c.flag = 'flag{previous}';
  const gate = deferred(), original = app.zc.req;
  app.zc.req = async (method, ...args) => { if (method === 'session/create') await gate.promise; return original(method, ...args); };
  const dispatch = app.dispatchChallenge(c, true);
  app.store._save('challenges.json', app.store.challenges);
  const saved = JSON.parse(fs.readFileSync(path.join(app.root, 'data', 'challenges.json'), 'utf8'))[0];
  gate.resolve(); await dispatch;
  assert.equal(saved.status, 'solved');
  assert.equal(saved.sessionId, 'sess_previous');
  assert.equal(saved.flag, 'flag{previous}');
});

test('startup recovery frees a legacy running task without a session', async t => {
  const app = harness(t);
  const c = app.add('missing-session'); c.status = 'running';
  await app.reconcile();
  assert.equal(c.status, 'draft');
});

test('reconciliation keeps terminal statuses when sessions are dead', async t => {
  const app = harness(t);
  app.zc.subscribe = async () => { throw new Error('no such session'); };
  const solved = app.add('won-then-restart'); solved.sessionId = 'sess_won'; solved.status = 'solved'; solved.flag = 'flag{won}';
  const running = app.add('lost-mid-turn'); running.sessionId = 'sess_lost'; running.status = 'running';
  const writing = app.add('writeup-mid-turn'); writing.sessionId = 'sess_wp'; writing.status = 'running'; writing.flag = 'flag{wp}';
  // 死会话每张卡重试两次、各等 2.5 秒:用模拟时钟走完,不真等 5 秒
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const done = app.reconcile().finally(() => { settled = true; }); // finally:失败时报错,而不是在下面的循环里空转到超时
  while (!settled) { t.mock.timers.tick(2500); await tick(); }
  await done;
  assert.equal(solved.status, 'solved');
  assert.equal(solved.flag, 'flag{won}');
  assert.ok(!solved.timeline.some(e => e.event === 'reconcile-dead'));
  assert.equal(running.status, 'interrupted');
  assert.equal(writing.status, 'solved', 'a dead follow-up turn must not discard a verified flag');
  assert.equal(writing.flag, 'flag{wp}');
  assert.equal(app.sessions.get('sess_wp').turnOpen, false);
});

test('duplicate dispatch is rejected during model precheck', async t => {
  const app = harness(t);
  const gate = deferred();
  const original = app.zc.req;
  app.zc.req = async (method, ...args) => { if (method === 'provider/testModelConnectivity') await gate.promise; return original(method, ...args); };
  const c = app.add('duplicate');
  const first = app.dispatchChallenge(c, false);
  const duplicate = app.dispatchChallenge(c, true);
  const result = await duplicate.then(() => 'accepted', e => e.status);
  gate.resolve(); await first;
  assert.equal(result, 409);
});

test('events preceding session/send response are retained', async t => {
  const app = harness(t);
  app.store.config.autoWriteup = false;
  const c = app.add('early-events');
  const original = app.zc.req;
  app.zc.req = async (method, params, ...args) => {
    if (method === 'session/send') {
      app.zc.notifyHandler({ method: 'session/event', params: { sessionId: params.sessionId, type: 'turn.started' } });
      app.zc.notifyHandler({ method: 'session/event', params: { sessionId: params.sessionId, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'FLAG: flag{early}\n' } } }); acceptLatest(app, c);
      app.zc.notifyHandler({ method: 'session/event', params: { sessionId: params.sessionId, type: 'turn.completed' } });
    }
    return original(method, params, ...args);
  };
  await app.dispatchChallenge(c, true);
  assert.equal(c.status, 'solved'); assert.equal(c.flag, 'flag{early}');
});

test('dispatch timeouts retain a session whose output already confirmed the turn', async t => {
  for (const output of ['working\n', 'FLAG: result{dispatch_timeout}\n']) {
    const app = harness(t), c = app.add('dispatch-timeout');
    app.store.config.autoWriteup = false;
    const original = app.zc.req;
    let stopped = false;
    app.zc.req = async (method, params) => {
      if (method === 'session/send') {
        app.appendDelta(c, output);
        throw { code: 'TIMEOUT', message: 'fixture late send timeout' };
      }
      if (method === 'session/stop') stopped = true;
      return original(method, params);
    };
    await app.dispatchChallenge(c, true);
    assert.ok(c.sessionId);
    assert.equal(c.status, output.startsWith('FLAG:') ? 'review' : 'running');
    assert.equal(stopped, false);
    assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
    app.turnCompleted(c);
    assert.equal(c.status, c.candidates.length ? 'review' : 'idle');
  }
});

test('dispatch timeouts without session events still roll back', async t => {
  const app = harness(t), c = app.add('dispatch-no-events'), original = app.zc.req;
  app.zc.req = async (method, params) => {
    if (method === 'session/send') throw { code: 'TIMEOUT', message: 'fixture no output timeout' };
    return original(method, params);
  };
  await assert.rejects(app.dispatchChallenge(c, true));
  assert.equal(c.status, 'draft'); assert.equal(c.sessionId, null);
});

test('process death before a dispatch acknowledgement cannot erase a verified flag', async t => {
  const app = harness(t), c = app.add('dispatch-process-death'), original = app.zc.req;
  app.store.config.autoWriteup = false;
  const indexed = [];
  app.indexer.insertTask = (_challenge, sid) => indexed.push(sid);
  app.zc.req = async (method, params) => {
    if (method === 'session/send') {
      appendAccepted(app, c, 'FLAG: result{dispatch_process_death}\n');
      app.zc.down = true; app.zc.onDeath();
      throw { code: 'PROC_DEAD', message: 'fixture process death' };
    }
    return original(method, params);
  };
  await assert.rejects(app.dispatchChallenge(c, true));
  assert.equal(c.status, 'solved'); assert.equal(c.flag, 'result{dispatch_process_death}');
  assert.ok(c.sessionId);
  assert.ok(c.dispatchedAt > 0); assert.deepEqual(indexed, [c.sessionId]);
  const state = (await api(app, 'GET', '/api/state')).body.challenges[0];
  assert.equal(state.turnActive, false); assert.match(state.logTail, /dispatch_process_death/);
});

test('automatic writeup waits for initialization when a solving turn ends before send acknowledgement', async t => {
  const app = harness(t), c = app.add('early-writeup'), original = app.zc.req;
  const sends = [];
  app.zc.req = async (method, params) => {
    if (method === 'session/send') {
      sends.push(params.content);
      if (sends.length === 1) {
        appendAccepted(app, c, 'FLAG: result{early_writeup}\n');
        app.turnCompleted(c);
      }
    }
    return original(method, params);
  };
  await app.dispatchChallenge(c, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends.length, 2);
  assert.match(sends[1], /控制台收尾指令/);
  assert.equal(c.wpFed, true);
});

test('reconciliation retains output and completion arriving before subscribe response', async t => {
  const app = harness(t), c = app.add('reconcile-early-events');
  app.store.config.autoWriteup = false;
  c.sessionId = 'sess_recovered'; c.status = 'running';
  app.zc.subscribe = async sid => {
    app.zc.notifyHandler({ method: 'session/event', params: { sessionId: sid, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'recovered output\n' } } });
    app.zc.notifyHandler({ method: 'session/event', params: { sessionId: sid, type: 'turn.completed' } });
  };
  await app.reconcile();
  assert.equal(c.status, 'idle');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
  assert.match((await api(app, 'GET', '/api/state')).body.challenges[0].logTail, /recovered output/);
});

test('a desktop turn recreates a released terminal tracker and retains output', async t => {
  const app = harness(t), c = app.add('desktop-after-release');
  app.store.config.autoWriteup = false;
  await app.dispatchChallenge(c, true);
  appendAccepted(app, c, 'FLAG: result{released_tracker}\n');
  app.turnCompleted(c); app.flushAllLogs();
  assert.equal(app.sessions.has(c.sessionId), false);
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'turn.started' } });
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'desktop continuation\n' } } });
  const state = (await api(app, 'GET', '/api/state')).body.challenges[0];
  assert.equal(state.status, 'running'); assert.equal(state.turnActive, true);
  assert.match(state.logTail, /desktop continuation/);
  app.turnCompleted(c);
  assert.equal(c.status, 'solved');
});

test('queue recovery validates task paths before creating any session', async t => {
  const app = harness(t), c = app.add('queued-unsafe-directory'), original = app.zc.req;
  c.status = 'queued'; c.dir = '../outside-task';
  let created = 0;
  app.zc.req = async (method, params) => { if (method === 'session/create') created++; return original(method, params); };
  await app.reconcile(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(created, 0); assert.equal(c.sessionId, null);
  assert.equal(c.status, 'draft');
  assert.equal(fs.existsSync(path.join(app.root, 'outside-task')), false);
});

for (const phase of ['precheck', 'create', 'subscribe']) {
  for (const completed of [false, true]) {
    test(`redispatch preserves an external ${completed ? 'completed' : 'active'} turn during ${phase}`, async t => {
      const app = harness(t), c = app.add('external-' + phase + '-' + completed);
      app.store.config.autoWriteup = false;
      await app.dispatchChallenge(c, true); app.turnCompleted(c);
      const oldSid = c.sessionId, entered = deferred(), release = deferred(), original = app.zc.req;
      const blockedMethod = { precheck: 'provider/testModelConnectivity', create: 'session/create', subscribe: 'session/subscribe' }[phase];
      const created = [], stopped = [];
      app.zc.req = async (method, params) => {
        if (method === blockedMethod) { entered.resolve(); await release.promise; }
        const response = method === 'provider/testModelConnectivity' ? { result: { success: true } } : await original(method, params);
        if (method === 'session/create') created.push(response.result.session.sessionId);
        if (method === 'session/stop') stopped.push(params.sessionId);
        return response;
      };
      const pending = app.dispatchChallenge(c, phase !== 'precheck').catch(error => error);
      await entered.promise;
      app.zc.notifyHandler({ method: 'session/event', params: { sessionId: oldSid, type: 'turn.started' } });
      app.zc.notifyHandler({ method: 'session/event', params: { sessionId: oldSid, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'FLAG: result{external_during_wait}\n' } } }); acceptLatest(app, c);
      if (completed) app.turnCompleted(c);
      release.resolve(); const result = await pending;
      assert.equal(result.status, 409);
      assert.equal(c.sessionId, oldSid); assert.equal(c.flag, 'result{external_during_wait}');
      assert.equal(c.status, 'solved'); assert.equal(app.sessions.get(oldSid).turnOpen, !completed);
      assert.deepEqual(stopped, created, 'only the unused new session may be stopped');
      app.zc.notifyHandler({ method: 'session/event', params: { sessionId: oldSid, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'retained desktop output\n' } } });
      assert.match((await api(app, 'GET', '/api/state')).body.challenges[0].logTail, /retained desktop output/);
    });
  }
}

for (const resumed of [false, true]) {
  test(`redispatch ${resumed ? 'rejects a revived turn' : 'allows tracker release'} during precheck`, async t => {
    const app = harness(t), c = app.add('released-precheck-' + resumed), original = app.zc.req;
    app.store.config.autoWriteup = false;
    await app.dispatchChallenge(c, true);
    appendAccepted(app, c, 'FLAG: result{before_release}\n'); app.turnCompleted(c);
    const oldSid = c.sessionId, entered = deferred(), release = deferred();
    app.zc.req = async (method, params) => {
      if (method === 'provider/testModelConnectivity') { entered.resolve(); await release.promise; return { result: { success: true } }; }
      return original(method, params);
    };
    const pending = app.dispatchChallenge(c, false).catch(error => error);
    await entered.promise; app.flushAllLogs();
    assert.equal(app.sessions.has(oldSid), false);
    if (resumed) { app.turnStarted(c); app.turnCompleted(c); }
    release.resolve(); const result = await pending;
    if (resumed) {
      assert.equal(result.status, 409); assert.equal(c.sessionId, oldSid);
      assert.equal(c.flag, 'result{before_release}');
    } else {
      assert.equal(result.ok, true); assert.notEqual(c.sessionId, oldSid);
    }
  });
}

for (const phase of ['session/create', 'session/send']) test(`process death during redispatch ${phase} cannot revive the old idle session`, async t => {
  const app = harness(t), c = app.add('dead-old-session'), original = app.zc.req, entered = deferred(), release = deferred();
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const oldSid = c.sessionId;
  app.zc.req = async (method, params) => {
    if (method === phase) { entered.resolve(); await release.promise; throw { code: 'PROC_DEAD', message: 'fixture process death' }; }
    return original(method, params);
  };
  const pending = app.dispatchChallenge(c, true).catch(error => error);
  await entered.promise; app.zc.down = true; app.zc.onDeath(); release.resolve();
  const result = await pending;
  assert.equal(result.code, 'PROC_DEAD'); assert.equal(c.status, 'interrupted');
  assert.equal(c.sessionId, oldSid); assert.equal(app.sessions.has(oldSid), false);
});

test('token rotation rejects JSON mutations whose old-token body is still pending', async t => {
  const app = harness(t);
  await api(app, 'GET', '/api/state');
  const entered = new Promise(resolve => app.server.once('request', resolve));
  const pending = delayedBody(app, 'PUT', '/api/config', '{"maxConcurrent":');
  await entered;
  assert.equal((await api(app, 'POST', '/api/config/reset-token')).status, 200);
  pending.request.end('9}');
  assert.equal(await pending.response, 401);
  assert.equal(app.store.config.maxConcurrent, 4);
});

test('token rotation rejects a pending upload without replacing its original file', async t => {
  const app = harness(t), c = app.add('revoked-upload');
  await api(app, 'PUT', `/api/challenges/${c.id}/attachments?name=source.txt`, 'original evidence');
  const entered = new Promise(resolve => app.server.once('request', resolve));
  const pending = delayedBody(app, 'PUT', `/api/challenges/${c.id}/attachments?name=source.txt`, 'new');
  await entered;
  assert.equal((await api(app, 'POST', '/api/config/reset-token')).status, 200);
  pending.request.end(' content');
  assert.equal(await pending.response, 401);
  assert.equal(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'source.txt'), 'utf8'), 'original evidence');
  assert.deepEqual(fs.readdirSync(path.join(app.root, 'tasks', c.dir)).sort(), ['meta.json', 'source.txt']);
});

test('case-only title edits preserve the existing Windows task directory', async t => {
  const app = harness(t), c = app.add('CaseOnly');
  const result = await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'caseonly' });
  assert.equal(result.status, 200);
  assert.equal(c.title, 'caseonly');
  assert.equal(c.dir, 'CaseOnly');
  assert.ok(fs.existsSync(path.join(app.root, 'tasks', c.dir, 'meta.json')));
});

test('long titles trim dots exposed by truncation when creating and renaming tasks', async t => {
  const app = harness(t);
  const created = await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'a'.repeat(79) + '.suffix' });
  assert.equal(created.status, 200);
  const c = app.store.challenges[0];
  assert.equal(c.dir, 'a'.repeat(79));
  const renamed = await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'b'.repeat(78) + '.\u00a0suffix' });
  assert.equal(renamed.status, 200);
  assert.equal(c.dir, 'b'.repeat(78));
  assert.ok(fs.existsSync(path.join(app.root, 'tasks', c.dir, 'meta.json')));
  assert.equal((await app.dispatchChallenge(c, true)).ok, true);
});

test('flag windows preserve the original line boundary after trimming long output', t => {
  const app = harness(t), protocol = 'FLAG: result{window_boundary}';
  const tail = protocol + ' '.repeat(1024 - protocol.length);
  for (const [prefix, expected] of [['inline text ', false], ['previous line\n', true]]) {
    const window = app.makeFlagWindow('never-match');
    assert.equal(window.feed(prefix + tail).length, 0);
    assert.equal(window.feed('\n').some(hit => hit.kind === 'flag'), expected, JSON.stringify(prefix));
  }
});

test('flag windows retain leading indentation across trimming without accepting inline tokens', t => {
  const app = harness(t);
  for (const [marker, kind] of [['FLAG', 'flag'], ['CANDIDATE', 'suspect']]) {
    for (const prefix of ['\n', 'inline text ']) for (const whitespace of [' ', '\t']) {
      const text = prefix + whitespace.repeat(1100) + marker + ': result{indented}';
      for (const chunks of [[text + '\n'], [text, '\n'], [...text, '\n']]) {
        const window = app.makeFlagWindow('never-match');
        const hits = chunks.flatMap(chunk => window.feed(chunk));
        assert.equal(hits.some(hit => hit.kind === kind), prefix === '\n', JSON.stringify({ marker, prefix, whitespace, chunks: chunks.length }));
      }
    }
  }
});

test('required custom fields cannot inherit values from Object.prototype', async t => {
  const app = harness(t);
  for (const key of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    assert.equal((await api(app, 'PUT', '/api/boards/web', { fields: [{ key, required: true }] })).status, 200);
    const result = await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'missing-' + key, extra: {} });
    assert.equal(result.status, 400, key);
  }
  assert.equal(app.store.challenges.length, 0);
});

test('custom fields with prototype property names survive create, edit and prompt rendering', async t => {
  const app = harness(t), keys = ['constructor', 'toString', 'hasOwnProperty', '__proto__'];
  const extra = Object.fromEntries(keys.map(key => [key, 'original-' + key]));
  assert.equal((await api(app, 'PUT', '/api/boards/web', { fields: keys.map(key => ({ key, required: true })) })).status, 200);
  const created = await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'prototype-fields', extra });
  assert.equal(created.status, 200);
  assert.deepEqual(created.body.challenge.extra, extra);
  const c = app.store.challenges[0];
  const updated = await api(app, 'PUT', '/api/challenges/' + c.id, { extra: { ['__proto__']: 'updated' } });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.challenge.extra, { ...extra, ['__proto__']: 'updated' });
  app.store.templates = { global: keys.map(key => '{{' + key + '}}').join('|'), byBoard: {} };
  assert.equal(app.renderPrompt(c), app.SEARCH_POLICY + '\n\n' + keys.map(key => key === '__proto__' ? 'updated' : extra[key]).join('|'));
});

for (const evidence of ['turn.started', 'model.streaming']) test(`duplicate solving ends do not finish writeup before ${evidence}`, async t => {
  const app = harness(t), c = app.add('writeup-end-race'), waiting = app.add('queued-after-writeup');
  app.store.config.maxConcurrent = 1;
  await app.dispatchChallenge(c, true);
  const original = app.zc.req, release = deferred();
  app.zc.req = async (method, params) => method === 'session/send' && params.sessionId === c.sessionId ? release.promise : original(method, params);
  appendAccepted(app, c, 'FLAG: result{writeup_end_race}\n');
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'turn.completed' } });
  const tracker = app.sessions.get(c.sessionId), events = tracker.eventCount;
  assert.equal(tracker.turnOpen, true);
  await new Promise(resolve => setImmediate(resolve));
  app.zc.notifyHandler({ method: 'state.updated', params: { sessionId: c.sessionId, reason: 'prompt_completed' } });
  assert.equal(tracker.turnOpen, true);
  assert.equal(tracker.eventCount, events, 'duplicate ends cannot prove delivery of the writeup');
  assert.equal((await app.dispatchChallenge(waiting, true)).queued, true);
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: evidence, payload: { kind: 'text_delta', delta: 'writeup output' } } });
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'turn.completed' } });
  release.resolve({ result: {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tracker.turnOpen, false);
  assert.equal(waiting.status, 'running');
});

for (const evidence of ['turn.started', 'model.streaming', 'tool.started']) test('manual followup ignores previous completion until ' + evidence, async t => {
  const app = harness(t), c = app.add('manual-end-race');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const original = app.zc.req, release = deferred();
  app.zc.req = async (method, params) => method === 'session/send' ? release.promise : original(method, params);
  const feeding = app.feedChallenge(c, 'manual followup'), s = app.sessions.get(c.sessionId);
  const events = s.eventCount;
  for (const end of [
    { method: 'state.updated', params: { reason: 'prompt_completed' } },
    { method: 'session/event', params: { type: 'turn.completed' } },
    { method: 'computer-use/operation-event', params: { kind: 'turn-completed' } },
  ]) app.zc.notifyHandler({ ...end, params: { sessionId: c.sessionId, ...end.params } });
  release.resolve({ result: {} }); await feeding;
  assert.equal(s.turnOpen, true, 'previous ends cannot release the new followup slot');
  assert.equal(s.eventCount, events);
  assert.equal(c.status, 'running');
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: evidence, payload: { kind: 'text_delta', delta: 'followup output' } } });
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'turn.completed' } });
  assert.equal(s.turnOpen, false);
  assert.equal(c.status, 'idle');
});

for (const phase of ['session/subscribe', 'session/setModel', 'session/setMode', 'session/send']) test('queued process loss during ' + phase + ' only retries before prompt delivery', async t => {
  const app = harness(t), first = app.add('queue-phase-holder'), second = app.add('queue-phase-waiting');
  app.store.config.maxConcurrent = 1;
  await app.dispatchChallenge(first, true);
  assert.equal((await app.dispatchChallenge(second, true)).queued, true);
  const original = app.zc.req, entered = deferred(), release = deferred();
  app.zc.req = async (method, ...args) => {
    if (method === phase) { entered.resolve(); await release.promise; throw { code: 'PROC_DEAD', message: 'fixture initialization process death' }; }
    if (app.zc.down) throw { code: 'PROC_DOWN', message: 'fixture down' };
    return original(method, ...args);
  };
  app.turnCompleted(first); await entered.promise;
  app.zc.down = true; app.zc.onDeath(); release.resolve(); await new Promise(resolve => setImmediate(resolve));
  const retry = phase !== 'session/send';
  assert.equal(second.status, retry ? 'queued' : 'draft');
  assert.deepEqual([...app.queue], retry ? [second.id] : []);
  app.zc.req = original; app.zc.down = false;
  await app.reconcile(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(second.status, retry ? 'running' : 'draft');
});

for (const phase of ['precheck', 'create']) {
  test(`an external solve during cancelled ${phase} still starts automatic writeup`, async t => {
    const app = harness(t), c = app.add('external-writeup-' + phase), original = app.zc.req, entered = deferred(), release = deferred();
    await app.dispatchChallenge(c, true); app.turnCompleted(c);
    const oldSid = c.sessionId, writeups = [];
    app.zc.req = async (method, params) => {
      if (method === (phase === 'precheck' ? 'provider/testModelConnectivity' : 'session/create')) { entered.resolve(); await release.promise; }
      if (method === 'session/send') writeups.push(params);
      return method === 'provider/testModelConnectivity' ? { result: { success: true } } : original(method, params);
    };
    const pending = app.dispatchChallenge(c, phase !== 'precheck').catch(error => error);
    await entered.promise; app.turnStarted(c);
    appendAccepted(app, c, 'FLAG: result{external_writeup}\n'); app.turnCompleted(c);
    assert.equal(writeups.length, 0);
    release.resolve(); const result = await pending;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(result.status, 409); assert.equal(c.sessionId, oldSid);
    assert.equal(c.wpFed, true); assert.equal(writeups.length, 1);
    assert.equal(writeups[0].sessionId, oldSid); assert.match(writeups[0].content, /控制台收尾指令/);
  });
}

test('a solved task still running holds its concurrency slot', async t => {
  const app = harness(t);
  app.store.config.maxConcurrent = 1;
  const first = app.add('solving'), second = app.add('waiting');
  await app.dispatchChallenge(first, true); app.turnStarted(first);
  app.appendDelta(first, 'FLAG: flag{running}\n');
  assert.equal((await app.dispatchChallenge(second, true)).queued, true);
});

test('flags survive large output chunks and produce one timeline entry', async t => {
  const app = harness(t);
  const c = app.add('large-output');
  await app.dispatchChallenge(c, true);
  appendAccepted(app, c, 'FLAG: flag{large}\n' + 'output\n'.repeat(100));
  assert.equal(c.flag, 'flag{large}');
  assert.equal(c.timeline.filter(e => e.event === 'flag-correct').length, 1);
});

test('stream snapshots and deltas carry matching offsets and stream identity', async t => {
  const app = harness(t), c = app.add('stream-offsets');
  await app.dispatchChallenge(c, true);
  const messages = [];
  app.sseClients.add({ write(data) { messages.push(JSON.parse(data.slice(6))); } });
  const before = (await api(app, 'GET', '/api/state')).body.challenges[0];
  assert.equal(typeof before.streamId, 'string');
  assert.equal(before.logOffset, before.logTail.length);
  app.appendDelta(c, 'alpha'); app.appendDelta(c, 'beta');
  const deltas = messages.filter(message => message.type === 'delta');
  assert.equal(deltas[0].offset, before.logOffset);
  assert.equal(deltas[1].offset, before.logOffset + 5);
  assert.equal(deltas[0].streamId, before.streamId);
  assert.equal(deltas[0].sessionId, c.sessionId);
  const after = (await api(app, 'GET', '/api/state')).body.challenges[0];
  assert.equal(after.logOffset, before.logOffset + 9);
  assert.ok(after.logTail.endsWith('alphabeta'));
  assert.equal(after.streamId, before.streamId);
});

test('saturated ring buffer compaction stays proportional to input', t => {
  const app = harness(t), ring = new app.RingBuf(128 * 1024);
  let flat = ring.flat, copied = 0;
  Object.defineProperty(ring, 'flat', { get: () => flat, set: value => { flat = value; copied += value.length; } });
  const chunk = 'x'.repeat(1024);
  for (let i = 0; i < 4096; i++) ring.push(chunk);
  assert.ok(copied <= ring.total * 3, `compacted ${copied} characters for ${ring.total} input characters`);
  assert.ok(flat.length + ring.chunkLen <= ring.cap * 3, 'retained data stays bounded');
  assert.equal(ring.tail(ring.cap * 2), 'x'.repeat(ring.cap * 2));
});

test('ring buffer offsets count discarded characters as well as retained characters', t => {
  const app = harness(t), ring = new app.RingBuf(4096);
  ring.push('x'.repeat(10000)); ring.push('tail');
  assert.equal(ring.total, 10004);
  assert.equal(ring.tail(4), 'tail');
});

test('public text parts keep message boundaries for explicit flags and snapshot recovery', async t => {
  const app = harness(t), c = app.add('public-message-boundary');
  await app.dispatchChallenge(c, true);
  const events = [];
  app.sseClients.add({ write(data) { events.push(JSON.parse(data.slice(6))); } });
  const emit = (partId, delta) => app.zc.notifyHandler({ method: 'session/event', params: {
    sessionId: c.sessionId, type: 'model.streaming', payload: { kind: 'text_delta', partId, delta },
  } });
  emit('part_intro', 'Checking the result:');
  emit('part_final', 'FL'); emit('part_final', 'AG: zzuctf{message_boundary}\n\nShort path');
  assert.equal(c.status, 'review');
  assert.equal(c.candidates[0]?.value, 'zzuctf{message_boundary}');
  assert.equal(c.flag, null, 'model output still requires the operator verdict');
  const state = (await api(app, 'GET', '/api/state')).body.challenges[0];
  assert.match(state.logTail, /Checking the result:\nFLAG:/);
  const texts = events.filter(e => e.type === 'delta' && ['FL', 'Checking the result:'].includes(e.data));
  assert.notEqual(texts[0].message.id, texts[1].message.id);
  assert.equal(events.find(e => e.data?.startsWith('AG:')).message.id, texts[1].message.id);
  assert.equal(state.logMessages.filter(m => m.kind === 'assistant').length, 2);
  app.turnCompleted(c);
  assert.equal(c.status, 'review'); assert.equal(c.alert, null);
});

test('streaming without partId splits sections per assistantMessageId, including subagent turns', async t => {
  const app = harness(t), c = app.add('speech-boundary');
  await app.dispatchChallenge(c, true);
  const events = [];
  app.sseClients.add({ write(data) { events.push(JSON.parse(data.slice(6))); } });
  // Current runtime shape (2026-11 capture): text_delta carries assistantMessageId and no partId.
  const emit = (assistantMessageId, delta, agent) => app.zc.notifyHandler({ method: 'session/event', params: {
    sessionId: c.sessionId, type: 'model.streaming', payload: { kind: 'text_delta', assistantMessageId, delta }, ...(agent ? { agent } : {}) } });
  emit('msg_1', 'First speech.');
  emit('msg_2', 'Second speech, same agent.');
  emit('msg_3', 'child research', { id: 'search-1', name: 'search', sessionId: 'sess_child' });
  emit('msg_4', 'Third speech back on the main agent.');
  const speech = text => events.find(e => e.type === 'delta' && e.data.startsWith(text));
  const ids = ['First', 'Second', 'child', 'Third'].map(text => speech(text)?.message?.id);
  assert.ok(ids.every(id => id != null), 'every speech segment must stream with a message identity');
  assert.equal(new Set(ids).size, 4, 'each speech segment must start its own message section');
  assert.equal(speech('child').message.agent?.name, 'search', 'subagent speech must carry the child agent identity');
  assert.equal(speech('Third').message.agent, undefined, 'returning to the main agent must drop the child identity');
  const messages = app.sessions.get(c.sessionId).outputMessages.filter(m => m.kind === 'assistant');
  // The harness serves state through a vm realm, so spread cross-realm arrays before deepEqual.
  const owners = messages.map(m => m.agent?.sessionId ?? null);
  assert.deepEqual([...owners], [null, null, 'sess_child', null], 'each speech must belong to the right agent session');
  app.turnCompleted(c);
});

test('a late continuation echo does not reset a partially streamed flag', async t => {
  const app = harness(t), c = app.add('late-echo-boundary');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const original = app.zc.req;
  app.zc.req = async (method, params) => {
    if (method === 'session/send') app.appendDelta(c, 'FL', 'part_followup');
    return original(method, params);
  };
  await app.feedChallenge(c, 'continue');
  app.appendDelta(c, 'AG: zzuctf{late_echo}\n', 'part_followup');
  assert.equal(c.candidates[0]?.value, 'zzuctf{late_echo}');
});

test('output history exposes only public text for the current session', async t => {
  const app = harness(t), c = app.add('public-history');
  await app.dispatchChallenge(c, true);
  assert.equal((await api(app, 'GET', `/api/challenges/${c.id}/messages`)).status, 409, 'active output must keep its live message identity');
  app.turnCompleted(c);
  const original = app.zc.req;
  app.zc.req = async (method, params) => method === 'session/messages' ? { result: { messages: [
    { info: { id: 'input', role: 'user' }, parts: [{ type: 'text', text: 'private initial prompt' }] },
    { info: { id: 'tool', role: 'assistant' }, parts: [{ type: 'tool', output: 'private tool result' }] },
    { info: { id: 'reply', role: 'assistant' }, parts: [{ type: 'text', text: 'Public reply' }] },
  ] } } : original(method, params);
  const response = await api(app, 'GET', `/api/challenges/${c.id}/messages`);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.messages, [{ id: 'reply', text: 'Public reply' }]);
  assert.equal(response.body.sessionId, c.sessionId);
  assert.equal(response.body.streamId, app.sessions.get(c.sessionId).streamId);
  assert.equal(response.body.logOffset, app.sessions.get(c.sessionId).rb.total);
  app.flushAllLogs(); app.sessions.delete(c.sessionId);
  const diskState = (await api(app, 'GET', '/api/state')).body.challenges[0];
  const diskHistory = await api(app, 'GET', `/api/challenges/${c.id}/messages`);
  assert.equal(diskHistory.body.streamId, diskState.streamId);
  assert.equal(diskHistory.body.logOffset, diskState.logOffset, 'tracker-free history must use the same disk offset as state snapshots');
  app.zc.req = async () => { c.sessionId = 'sess_replaced'; return { result: { messages: [] } }; };
  assert.equal((await api(app, 'GET', `/api/challenges/${c.id}/messages`)).status, 409);
});

test('an aborted replacement upload preserves the previous attachment', async t => {
  const app = harness(t);
  const c = app.add('aborted-upload');
  const pathname = '/api/challenges/' + c.id + '/attachments?name=source.txt';
  assert.equal((await api(app, 'PUT', pathname, 'original')).status, 200);
  await new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: app.server.address().port, method: 'PUT', path: pathname,
      headers: { Authorization: 'Bearer ' + app.store.config.token, 'Content-Length': 1000 } });
    req.on('error', resolve);
    req.write('partial');
    setTimeout(() => { req.destroy(); resolve(); }, 30);
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fs.readFileSync(path.join(app.root, c.attachments[0].diskPath), 'utf8'), 'original');
  assert.equal(fs.readdirSync(path.join(app.root, 'tasks', c.dir)).filter(name => name.startsWith('.upload-')).length, 0);
});

test('attachment deletion returns the remaining canonical attachment indexes', async t => {
  const app = harness(t), c = app.add('delete-attachment-index');
  for (const name of ['first.zip', 'second.zip']) {
    fs.writeFileSync(path.join(app.root, 'tasks', c.dir, name), name);
    c.attachments.push({ origName: name, diskPath: `tasks/${c.dir}/${name}`, size: name.length });
  }
  const response = await api(app, 'DELETE', `/api/challenges/${c.id}/attachments/0`);
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(response.body.attachments));
  assert.equal(response.body.attachments.length, 1);
  assert.equal(response.body.attachments[0].origName, 'second.zip');
  assert.equal(fs.existsSync(path.join(app.root, 'tasks', c.dir, 'first.zip')), false);
});

test('stale attachment indexes cannot download or delete a different file', async t => {
  const app = harness(t), c = app.add('attachment-identity');
  for (const name of ['first.zip', 'second.zip']) {
    fs.writeFileSync(path.join(app.root, 'tasks', c.dir, name), name);
    c.attachments.push({ origName: name, diskPath: `tasks/${c.dir}/${name}`, size: name.length });
  }
  const base = `/api/challenges/${c.id}/attachments/0`;
  assert.equal((await api(app, 'DELETE', base + '?name=first.zip')).status, 200);
  assert.equal((await api(app, 'GET', base + '?name=first.zip')).status, 409);
  assert.equal((await api(app, 'DELETE', base + '?name=first.zip')).status, 409);
  assert.equal(c.attachments.length, 1);
  assert.equal(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'second.zip'), 'utf8'), 'second.zip');
  assert.equal((await api(app, 'GET', base + '?name=second.zip')).body, 'second.zip');
});

test('attachment deletion cannot race with model precheck or queued dispatch', async t => {
  const app = harness(t), c = app.add('attachment-dispatch'), gate = deferred(), original = app.zc.req;
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'source.zip'), 'source');
  c.attachments.push({ origName: 'source.zip', diskPath: `tasks/${c.dir}/source.zip`, size: 6 });
  app.zc.req = async (method, params) => { if (method === 'provider/testModelConnectivity') await gate.promise; return original(method, params); };
  const dispatch = app.dispatchChallenge(c, false);
  assert.equal((await api(app, 'DELETE', `/api/challenges/${c.id}/attachments/0`)).status, 409);
  gate.resolve(); await dispatch; app.turnCompleted(c);
  c.status = 'queued';
  assert.equal((await api(app, 'DELETE', `/api/challenges/${c.id}/attachments/0`)).status, 409);
  assert.equal(c.attachments.length, 1);
});

test('attachment deletion rejects a path outside the task directory', async t => {
  const app = harness(t), c = app.add('attachment-delete-boundary');
  fs.writeFileSync(path.join(app.root, 'private.txt'), 'private');
  c.attachments.push({ origName: 'private.txt', diskPath: 'private.txt', size: 7 });
  assert.equal((await api(app, 'DELETE', `/api/challenges/${c.id}/attachments/0`)).status, 403);
  assert.equal(fs.readFileSync(path.join(app.root, 'private.txt'), 'utf8'), 'private');
  assert.equal(c.attachments.length, 1);
});

test('deleting a validated attachment link removes the link path rather than its target', async t => {
  let linkPath, targetPath;
  const app = harness(t, { fs: { ...fs, realpathSync(file) {
    return file === linkPath ? targetPath : fs.realpathSync(file);
  } } });
  const c = app.add('attachment-link');
  linkPath = path.join(app.root, 'tasks', c.dir, 'link.zip');
  targetPath = path.join(app.root, 'tasks', c.dir, 'target.zip');
  fs.writeFileSync(linkPath, 'link fixture'); fs.writeFileSync(targetPath, 'target fixture');
  c.attachments.push({ origName: 'link.zip', diskPath: `tasks/${c.dir}/link.zip`, size: 12 });
  assert.equal((await api(app, 'DELETE', `/api/challenges/${c.id}/attachments/0?name=link.zip`)).status, 200);
  assert.equal(fs.existsSync(linkPath), false);
  assert.equal(fs.readFileSync(targetPath, 'utf8'), 'target fixture');
});

test('attachment deletion rejects an outside link even when its target is inside the task', async t => {
  let linkPath, targetPath;
  const app = harness(t, { fs: { ...fs, realpathSync(file) {
    return file === linkPath ? targetPath : fs.realpathSync(file);
  } } });
  const c = app.add('attachment-outside-link');
  linkPath = path.join(app.root, 'outside-link.zip');
  targetPath = path.join(app.root, 'tasks', c.dir, 'target.zip');
  fs.writeFileSync(linkPath, 'outside fixture'); fs.writeFileSync(targetPath, 'target fixture');
  c.attachments.push({ origName: 'outside-link.zip', diskPath: 'outside-link.zip', size: 15 });
  assert.equal((await api(app, 'DELETE', `/api/challenges/${c.id}/attachments/0?name=outside-link.zip`)).status, 403);
  assert.equal(fs.readFileSync(linkPath, 'utf8'), 'outside fixture');
  assert.equal(fs.readFileSync(targetPath, 'utf8'), 'target fixture');
  assert.equal(c.attachments.length, 1);
});

test('partial custom-field edits preserve other fields and validate the merged values', async t => {
  const app = harness(t), c = app.add('partial-fields');
  app.store.boards.find(b => b.id === c.boardId).fields = [
    { key: 'target', label: 'Target', required: true }, { key: 'hint', label: 'Hint', required: false },
  ];
  c.extra = { target: 'original target', hint: 'original hint' };
  const base = `/api/challenges/${c.id}`;
  assert.equal((await api(app, 'PUT', base, { extra: { target: 'new target' } })).status, 200);
  assert.equal(c.extra.hint, 'original hint');
  assert.equal((await api(app, 'PUT', base, { extra: { hint: 'new hint' } })).status, 200);
  assert.equal(c.extra.target, 'new target');
  assert.equal(c.extra.hint, 'new hint');
  assert.equal((await api(app, 'PUT', base, { extra: { target: '' } })).status, 400);
  assert.equal(c.extra.target, 'new target');
  assert.equal(c.extra.hint, 'new hint');
});

test('legacy cards can fill several newly required fields one edit at a time', async t => {
  const app = harness(t), c = app.add('required-backfill');
  app.store.boards.find(b => b.id === c.boardId).fields.push(
    { key: 'first', label: 'First', required: true }, { key: 'second', label: 'Second', required: true });
  const base = `/api/challenges/${c.id}`;
  assert.equal((await api(app, 'PUT', base, { extra: { first: 'one' } })).status, 200, 'an unrelated missing required field must not block this edit');
  assert.equal((await api(app, 'PUT', base, { extra: { second: 'two' } })).status, 200);
  assert.equal((await api(app, 'PUT', base, { extra: { second: ' ' } })).status, 400, 'a submitted required field still cannot be blank');
  assert.equal(c.extra.first, 'one'); assert.equal(c.extra.second, 'two');
});

test('an unconvertible edit value fails before the task directory is renamed', async t => {
  const app = harness(t), c = app.add('atomic-rename');
  const response = await api(app, 'PUT', `/api/challenges/${c.id}`, { title: 'atomic-renamed', desc: { toString: 0 } });
  assert.ok(response.status >= 400);
  assert.equal(c.title, 'atomic-rename'); assert.equal(c.dir, 'atomic-rename');
  assert.ok(fs.existsSync(path.join(app.root, 'tasks', 'atomic-rename')) && !fs.existsSync(path.join(app.root, 'tasks', 'atomic-renamed')));
});

test('native remote project lookup failures reject instead of throwing synchronously', async t => {
  const app = harness(t), c = app.add('native-unresolved');
  app.store.config.executors = [{ type: 'ssh', id: 'remote-ctf', user: 'ctf', host: 'fixture', port: 22, engines: ['zcode'], maxSlots: 1, remoteRoot: '/opt/remote-ctf' }];
  c.executor = 'remote-ctf'; c.sessionId = 'sess_native_unresolved';
  app.zc.desktop = { workspaces: new Map(), request: async () => { throw Object.assign(new Error('unresolved live remote project'), { status: 409 }); } };
  let pending;
  assert.doesNotThrow(() => { pending = app.ZcClient.prototype.req.call(app.zc, 'session/rename', { sessionId: c.sessionId, title: 'x' }); });
  await assert.rejects(pending, error => error.status === 409);
});

test('failed subscription aborts dispatch and preserves previous task state', async t => {
  const app = harness(t);
  const c = app.add('subscribe-error');
  c.flag = 'flag{previous}'; c.status = 'solved';
  const original = app.zc.req;
  app.zc.req = async (method, ...args) => method === 'session/subscribe' ? { error: { code: -1, message: 'no such session' } } : original(method, ...args);
  await assert.rejects(app.dispatchChallenge(c, true));
  assert.equal(c.status, 'solved'); assert.equal(c.flag, 'flag{previous}');
  assert.equal(app.sessions.size, 0);
});

test('periodic log flush during failed redispatch retains the rollback session tracker', async t => {
  const app = harness(t), c = app.add('rollback-tracker');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  c.wpFed = true;
  const oldSid = c.sessionId, oldSession = app.sessions.get(oldSid), original = app.zc.req, gate = deferred();
  app.zc.req = async (method, params) => {
    if (method === 'session/send') { await gate.promise; return { error: { message: 'fixture send failed' } }; }
    return original(method, params);
  };
  const run = app.dispatchChallenge(c, true).catch(error => error);
  await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(c.sessionId, oldSid);
  oldSession.logBuf = 'old pending\n'; app.flushAllLogs();
  gate.resolve(); await run;
  assert.equal(c.sessionId, oldSid);
  assert.equal(c.wpFed, true);
  assert.equal(app.sessions.get(oldSid), oldSession);
  app.appendDelta(c, 'still tracked\n');
  assert.ok(oldSession.rb.tail(100).includes('still tracked'));
});

test('an old reconciliation response cannot interrupt a newly dispatched session', async t => {
  const app = harness(t), c = app.add('reconcile-generation');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const oldSid = c.sessionId, original = app.zc.subscribe, gate = deferred();
  let oldResponseArrived = false;
  app.zc.subscribe = async sid => {
    if (sid === oldSid) { await gate.promise; oldResponseArrived = true; }
    if (oldResponseArrived) throw new Error('old recovery channel failed');
    return original.call(app.zc, sid);
  };
  const recovery = app.reconcile();
  await app.dispatchChallenge(c, true);
  const newSid = c.sessionId;
  gate.resolve(); await recovery;
  assert.notEqual(newSid, oldSid); assert.equal(c.sessionId, newSid); assert.equal(c.status, 'running');
});

for (const source of ['continuation', 'desktop']) {
  for (const failure of [false, true]) {
    test(`old reconciliation ${failure ? 'failure' : 'success'} cannot change a newer ${source} turn on the same session`, async t => {
      const app = harness(t), c = app.add('same-session-reconcile-' + source + '-' + failure), entered = deferred(), release = deferred();
      app.store.config.autoWriteup = false;
      await app.dispatchChallenge(c, true); app.turnCompleted(c);
      const sid = c.sessionId;
      app.zc.subscribe = async () => {
        entered.resolve(); await release.promise;
        if (failure) throw new Error('fixture old subscription failure');
      };
      const pending = app.reconcile();
      await entered.promise; const reconciledAt = c._reconciledAt;
      if (source === 'continuation') await app.feedChallenge(c, 'fresh continuation');
      else app.turnStarted(c);
      app.appendDelta(c, 'fresh turn output\n');
      await new Promise(resolve => setTimeout(resolve, 5));
      release.resolve(); await pending;
      assert.equal(c.sessionId, sid); assert.equal(c.status, 'running');
      assert.equal(app.sessions.get(sid).turnOpen, true);
      assert.equal(c._reconciledAt, reconciledAt, 'an old subscription cannot restart the new turn recovery clock');
    });
  }
}

test('redispatch clears the flag belonging to the previous session', async t => {
  const app = harness(t);
  const c = app.add('redispatch'); c.status = 'solved'; c.flag = 'flag{old}';
  await app.dispatchChallenge(c, true);
  assert.equal(c.flag, null);
});

test('a failed stop request keeps the running task in its slot', async t => {
  const app = harness(t);
  const c = app.add('stop-failure');
  await app.dispatchChallenge(c, true);
  app.zc.req = async () => ({ error: { message: 'stop rejected', code: -1 } });
  await assert.rejects(app.stopChallenge(c));
  assert.equal(c.status, 'running');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
});

for (const action of ['stop', 'stale']) for (const flagged of [false, true]) {
  test(`session death during ${action} releases the slot and preserves ${flagged ? 'a verified flag' : 'history'}`, async t => {
    const app = harness(t);
    app.store.config.maxConcurrent = 1; app.store._reconciledAt = Date.now();
    for (const error of [
      { code: -32004, message: 'Session runtime is not ready' },
      { code: -32004, message: 'Session runtime is not ready', rejected: true },
      { message: 'Session is not active' },
      { message: 'Session is not resident' },
      { message: 'not found' },
    ]) {
      const c = app.add('dead-' + action + '-' + app.store.challenges.length), next = app.add('waiting-' + c.id);
      await app.dispatchChallenge(c, true);
      if (flagged) appendAccepted(app, c, 'FLAG: result{dead_session}\n');
      else app.appendDelta(c, 'retained output\n');
      assert.equal((await app.dispatchChallenge(next, true)).queued, true);
      const sid = c.sessionId, s = app.sessions.get(sid), original = app.zc.req;
      s.seenEventAt = Date.now() - 200000;
      const calls = [];
      app.zc.req = async (method, params) => {
        calls.push({ method, sid: params?.sessionId });
        if (method === (action === 'stop' ? 'session/stop' : 'session/read')) {
          if (error.rejected) throw error;
          return { error };
        }
        return original(method, params);
      };
      if (action === 'stop') assert.equal((await api(app, 'POST', `/api/challenges/${c.id}/stop`)).status, 200);
      else await app.correctStaleRunning();
      await tick();
      assert.equal(c.status, flagged ? 'solved' : 'interrupted');
      assert.equal(c.flag, flagged ? 'result{dead_session}' : null);
      assert.equal(c.sessionId, sid); assert.equal(s.turnOpen, false);
      assert.ok(c.timeline.some(e => e.event === 'session-dead'));
      assert.equal(next.status, 'running', 'confirmed death must release the concurrency slot');
      assert.equal(calls.some(x => x.sid === sid && x.method === 'session/send'), false, 'do not send cleanup to a dead session');
      assert.match(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'utf8'), /dead_session|retained output/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'meta.json'), 'utf8')).status, c.status);
      app.zc.req = original; app.turnCompleted(next);
      await app.dispatchChallenge(c, true);
      assert.notEqual(c.sessionId, sid); app.turnCompleted(c);
    }
  });
}

for (const action of ['stop', 'stale']) test(`late ${action} death evidence cannot interrupt a newer desktop turn`, async t => {
  const app = harness(t), c = app.add('late-dead-' + action), gate = deferred();
  app.store._reconciledAt = Date.now();
  await app.dispatchChallenge(c, true);
  const s = app.sessions.get(c.sessionId); s.seenEventAt = Date.now() - 200000;
  app.zc.req = async () => gate.promise;
  const pending = action === 'stop' ? app.stopChallenge(c) : app.correctStaleRunning();
  app.turnCompleted(c); app.turnStarted(c);
  gate.resolve({ error: { code: -32004, message: 'Session runtime is not ready' } });
  await pending;
  assert.equal(c.status, 'running'); assert.equal(s.turnOpen, true);
  assert.equal(c.timeline.some(e => e.event === 'session-dead'), false);
});

test('stale-check transport failures and unrelated RPC errors keep the turn open', async t => {
  const app = harness(t), c = app.add('uncertain-stale');
  app.store._reconciledAt = Date.now();
  await app.dispatchChallenge(c, true);
  const s = app.sessions.get(c.sessionId); s.seenEventAt = Date.now() - 200000;
  for (const timeout of [false, true]) {
    app.zc.req = async () => {
      if (timeout) throw { code: 'TIMEOUT' };
      return { error: { code: -32603, message: 'Internal error' } };
    };
    await app.correctStaleRunning();
    assert.equal(c.status, 'running'); assert.equal(s.turnOpen, true); assert.equal(s.checkingStale, false);
  }
});

test('pending stop reserves its challenge until the original RPC settles', async t => {
  const app = harness(t), c = app.add('pending-stop');
  await app.dispatchChallenge(c, true);
  const oldSid = c.sessionId, original = app.zc.req, gate = deferred();
  app.zc.req = async (method, params) => method === 'session/stop' ? gate.promise : original(method, params);
  const stopping = app.stopChallenge(c);
  app.turnCompleted(c);
  try {
    await assert.rejects(app.dispatchChallenge(c, true), e => e.status === 409);
    await assert.rejects(app.feedChallenge(c, 'next turn'), e => e.status === 409);
    await assert.rejects(app.stopChallenge(c), e => e.status === 409);
    assert.equal((await api(app, 'DELETE', '/api/challenges/' + c.id)).status, 409);
    assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'renamed-stop' })).status, 409);
  } finally { gate.resolve({ result: {} }); await stopping; }
  assert.equal(c.sessionId, oldSid); assert.equal(c.status, 'failed');
  await app.dispatchChallenge(c, true);
  assert.notEqual(c.sessionId, oldSid); assert.equal(c.status, 'running');
});

test('late stop response cannot close a new desktop turn on the same session', async t => {
  const app = harness(t), c = app.add('desktop-turn-stop');
  await app.dispatchChallenge(c, true);
  const gate = deferred(); app.zc.req = async () => gate.promise;
  const stopping = app.stopChallenge(c);
  app.turnCompleted(c); app.turnStarted(c);
  gate.resolve({ result: {} }); await stopping;
  assert.equal(c.status, 'running');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
  assert.equal(c.timeline.some(e => e.event === 'stopped'), false);
});

test('a late already-running send error cannot revive a successfully stopped turn', async t => {
  const app = harness(t), c = app.add('stopped-feed-error');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const pending = deferred(), original = app.zc.req;
  app.zc.req = (method, ...args) => method === 'session/send' ? pending.promise : original(method, ...args);
  const feeding = app.feedChallenge(c, 'pending followup').catch(e => e);
  await new Promise(resolve => setImmediate(resolve));
  await app.stopChallenge(c);
  pending.resolve({ error: { code: -32010, message: 'already running' } });
  assert.equal((await feeding).status, 409);
  assert.equal(c.status, 'failed');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
});

test('flag fragments cannot combine across a stopped turn boundary', async t => {
  const app = harness(t), c = app.add('stopped-flag-fragments');
  app.store.config.autoWriteup = false;
  await app.dispatchChallenge(c, true);
  appendAccepted(app, c, 'FLAG: result{first');
  await app.stopChallenge(c);
  assert.equal(c.flag, null, 'stop must not confirm an incomplete line');
  await app.feedChallenge(c, 'different followup');
  app.appendDelta(c, 'second}\n');
  assert.equal(c.flag, null, 'different turns are not a single FLAG protocol line');
});

for (const nextTurn of ['redispatch', 'continuation']) {
  test(`late continuation failure cannot interrupt a newer ${nextTurn}`, async t => {
    const app = harness(t), c = app.add('late-feed-' + nextTurn);
    await app.dispatchChallenge(c, true); app.turnCompleted(c);
    const gate = deferred(), original = app.zc.req;
    app.zc.req = async (method, params) => method === 'session/send' && params.content === 'old pending content'
      ? gate.promise : original(method, params);
    const feeding = app.feedChallenge(c, 'old pending content').catch(error => error);
    await new Promise(resolve => setImmediate(resolve));
    app.turnStarted(c); app.turnCompleted(c);
    if (nextTurn === 'redispatch') await app.dispatchChallenge(c, true);
    else await app.feedChallenge(c, 'new turn');
    gate.resolve({ error: { message: 'not active' } });
    const error = await feeding;
    assert.equal(error.status, 410);
    assert.equal(error.message.includes('已标记为中断'), false);
    assert.equal(c.status, 'running'); assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
  });
}

test('late successful continuation cannot echo into a newly dispatched session', async t => {
  const app = harness(t), c = app.add('late-feed-echo');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const gate = deferred(), original = app.zc.req;
  app.zc.req = async (method, params) => method === 'session/send' && params.content === 'old pending content'
    ? gate.promise : original(method, params);
  const feeding = app.feedChallenge(c, 'old pending content');
  await new Promise(resolve => setImmediate(resolve));
  app.turnStarted(c); app.turnCompleted(c); await app.dispatchChallenge(c, true);
  gate.resolve({ result: {} }); await feeding;
  assert.equal(app.sessions.get(c.sessionId).rb.tail(8000).includes('old pending content'), false);
  assert.equal(c.status, 'running');
});

test('local continuation applies edited model and mode before sending its prompt', async t => {
  const app = harness(t), c = app.add('feed-settings');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const model = { providerId: 'new-provider', modelId: 'new-model', reasoningLevel: 'medium' };
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}`, { mode: 'plan', model })).status, 200);
  const requests = [], original = app.zc.req;
  app.zc.req = async (method, params) => { requests.push({ method, params }); return original(method, params); };
  await app.feedChallenge(c, 'continue read-only');
  const modeAt = requests.findIndex(r => r.method === 'session/setMode');
  const modelAt = requests.findIndex(r => r.method === 'session/setModel');
  const sendAt = requests.findIndex(r => r.method === 'session/send');
  assert.ok(modeAt >= 0 && modelAt >= 0 && modeAt < sendAt && modelAt < sendAt);
  assert.equal(requests[modeAt].params.mode, 'plan');
  assert.deepEqual(JSON.parse(JSON.stringify(requests[modelAt].params.model)), {
    providerId: model.providerId, modelId: model.modelId, options: { reasoningLevel: 'medium' },
  });
});

test('local continuation configuration failure does not send or retain a false active turn', async t => {
  const app = harness(t), c = app.add('feed-settings-error');
  await app.dispatchChallenge(c, true); app.turnCompleted(c); c.mode = 'plan';
  const requests = [], original = app.zc.req;
  app.zc.req = async (method, params) => {
    requests.push(method);
    if (method === 'session/setMode') {
      app.zc.notifyHandler({ method: 'state.updated', params: { sessionId: c.sessionId, reason: 'mode_changed' } });
      return { error: { code: -1, message: 'fixture mode rejected' } };
    }
    return original(method, params);
  };
  await assert.rejects(app.feedChallenge(c, 'must not send'), /fixture mode rejected/);
  assert.equal(requests.includes('session/send'), false);
  assert.equal(c.status, 'idle'); assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
});

test('local continuation stopped during configuration cannot send afterwards', async t => {
  const app = harness(t), c = app.add('feed-settings-stop');
  await app.dispatchChallenge(c, true); app.turnCompleted(c); c.mode = 'plan';
  const pending = deferred(), requests = [], original = app.zc.req;
  app.zc.req = async (method, params) => {
    requests.push(method);
    if (method === 'session/setMode') return pending.promise;
    return original(method, params);
  };
  const feeding = app.feedChallenge(c, 'must not send');
  await new Promise(resolve => setImmediate(resolve));
  await app.stopChallenge(c);
  pending.resolve({ result: {} }); await feeding;
  assert.equal(requests.includes('session/send'), false);
  assert.equal(c.status, 'failed'); assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
});

test('demo model aliases never override the configured default during dispatch or continuation', async t => {
  const app = harness(t), c = app.add('demo-model-route'), selections = [];
  const fallback = { providerId: 'fixture', modelId: 'real-default', reasoningLevel: 'high' };
  app.store.config.defaultModel = fallback;
  app.store.config.demo = { enabled: true, title: 'Demo', models: [{ provider: 'Ollama', model: 'qwen', address: '127.0.0.1' }] };
  c.model = { providerId: 'demo-0', modelId: 'qwen', reasoningLevel: 'high' };
  const original = app.zc.req;
  app.zc.req = async (method, params) => {
    if (method === 'session/setModel') selections.push(params.model);
    return original(method, params);
  };
  await app.dispatchChallenge(c, true);
  assert.equal(selections.at(-1).modelId, fallback.modelId);
  app.turnCompleted(c);
  await app.feedChallenge(c, 'continue with configured default');
  assert.equal(selections.at(-1).modelId, fallback.modelId);
  assert.equal((await api(app, 'GET', '/api/state')).body.challenges[0].model.modelId, 'qwen', 'the selected alias remains visible on its card');
});

test('local continuation model errors do not misclassify a missing model as an expired session', async t => {
  const app = harness(t), c = app.add('feed-settings-missing-model');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const original = app.zc.req;
  app.zc.req = async (method, params) => method === 'session/setModel'
    ? { error: { code: -32602, message: 'Model fixture not found' } } : original(method, params);
  await assert.rejects(app.feedChallenge(c, 'must not send'), e => e.status === 502 && /Model fixture/.test(e.message));
  assert.equal(c.status, 'idle'); assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
});

test('local continuation keeps model option fallback and detects expired configuration sessions', async t => {
  const app = harness(t), c = app.add('feed-settings-fallback');
  app.store.config.autoWriteup = false;
  await app.dispatchChallenge(c, true); app.turnCompleted(c); c.model = { providerId: 'new', modelId: 'model' };
  const requests = [], original = app.zc.req;
  app.zc.req = async (method, params) => {
    requests.push({ method, params });
    if (method === 'session/setModel' && params.model.options) return { error: { code: -1, message: 'options unsupported' } };
    return original(method, params);
  };
  await app.feedChallenge(c, 'new model'); app.turnStarted(c); app.turnCompleted(c);
  assert.equal(requests.filter(r => r.method === 'session/setModel').length, 2);
  c.mode = 'plan'; c.flag = 'fixture-result'; c.status = 'solved';
  app.zc.req = async () => ({ error: { code: -32004, message: 'Session runtime is not ready' } });
  await assert.rejects(app.feedChallenge(c, 'expired'), e => e.status === 410);
  assert.equal(c.status, 'solved'); assert.equal(c.flag, 'fixture-result');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
});

test('local renamed sessions cannot continue into a reused challenge directory', async t => {
  const app = harness(t), c = app.add('original-name');
  app.store.config.autoWriteup = false;
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const oldSid = c.sessionId;
  delete c.sessionDir; // Existing saved sessions predate the directory identity field.
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}`, { title: 'renamed-task' })).status, 200);
  assert.equal(c.sessionDir, 'original-name'); assert.equal(c.sessionId, oldSid);
  assert.equal((await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'original-name' })).status, 200);
  await assert.rejects(app.feedChallenge(c, 'continue'), e => e.status === 409 && /目录|改名/.test(e.message));
  app.store._save('challenges.json', app.store.challenges); app.store.load();
  const restored = app.store.challenges.find(x => x.id === c.id);
  assert.equal(restored.sessionDir, 'original-name');
  await assert.rejects(app.feedChallenge(restored, 'continue after restart'), e => e.status === 409);
  await app.dispatchChallenge(restored, true); app.turnCompleted(restored);
  assert.notEqual(restored.sessionId, oldSid); assert.equal(restored.sessionDir, restored.dir);
  await app.feedChallenge(restored, 'continue in renamed directory');
  assert.equal(restored.status, 'running');
});

test('failed local redispatch retains its original session directory identity', async t => {
  const app = harness(t), c = app.add('rename-rollback');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const oldDir = c.dir, oldSid = c.sessionId;
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}`, { title: 'renamed-rollback' })).status, 200);
  const original = app.zc.req;
  app.zc.req = async (method, params) => method === 'session/send'
    ? { error: { message: 'fixture send rejected' } } : original(method, params);
  await assert.rejects(app.dispatchChallenge(c, true));
  assert.equal(c.sessionId, oldSid); assert.equal(c.sessionDir, oldDir);
  await assert.rejects(app.feedChallenge(c, 'must redispatch'), e => e.status === 409);
});

test('failed continuation frees its slot and drains the waiting queue', async t => {
  const app = harness(t);
  app.store.config.maxConcurrent = 1;
  const first = app.add('feed-failure'), second = app.add('feed-waiting');
  await app.dispatchChallenge(first, true); app.turnCompleted(first);
  const entered = deferred(), release = deferred(), original = app.zc.req;
  app.zc.req = async (method, params, ...args) => {
    if (method === 'session/send' && params.sessionId === first.sessionId) {
      entered.resolve(); await release.promise; throw new Error('send unavailable');
    }
    return original(method, params, ...args);
  };
  const feed = app.feedChallenge(first, 'continue');
  await entered.promise;
  assert.equal((await app.dispatchChallenge(second, true)).queued, true);
  release.resolve(); await assert.rejects(feed);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.status, 'idle');
  assert.equal(second.status, 'running');
});

test('a late continuation RPC failure cannot undo verified streaming output', async t => {
  const app = harness(t), c = app.add('feed-late-error');
  app.store.config.autoWriteup = false;
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const original = app.zc.req;
  app.zc.req = async (method, params) => {
    if (method === 'session/send') {
      appendAccepted(app, c, 'FLAG: result{verified_before_error}\n');
      throw { code: 'TIMEOUT', message: 'fixture late timeout' };
    }
    return original(method, params);
  };
  await assert.rejects(app.feedChallenge(c, 'continue'));
  assert.equal(c.status, 'solved');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
  app.turnCompleted(c);
  assert.equal(c.status, 'solved');
});

test('a continuation failure preserves an externally started tool-only turn', async t => {
  const app = harness(t), c = app.add('feed-tool-event');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  app.zc.req = async () => {
    app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'tool.started', payload: {} } });
    throw { code: 'TIMEOUT', message: 'fixture timeout during tool' };
  };
  await assert.rejects(app.feedChallenge(c, 'continue'));
  assert.equal(c.status, 'running'); assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
});

test('an expired continuation session releases its concurrency slot', async t => {
  const app = harness(t), c = app.add('expired-feed');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  app.zc.req = async () => ({ error: { message: 'no such session' } });
  await assert.rejects(app.feedChallenge(c, 'continue'), error => error.status === 410);
  assert.equal(c.status, 'interrupted');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
});

test('model precheck failures retain the force-dispatch hint', async t => {
  const app = harness(t);
  const c = app.add('precheck');
  app.zc.req = async () => ({ result: { ok: false } });
  const result = await api(app, 'POST', '/api/challenges/' + c.id + '/dispatch', {});
  assert.equal(result.status, 400); assert.equal(result.body.precheck, true);
});

test('renaming keeps sanitized attachment filenames', async t => {
  const app = harness(t);
  const c = app.add('attachment');
  const upload = await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=100%25.txt', 'payload');
  assert.equal(upload.status, 200); assert.equal(c.attachments[0].origName, '100%.txt');
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'renamed' })).status, 200);
  assert.ok(fs.existsSync(path.join(app.root, c.attachments[0].diskPath)));
});

test('attachments cannot overwrite console metadata or logs', async t => {
  const app = harness(t);
  const c = app.add('reserved-files');
  for (const name of ['meta.json', 'SESSION.LOG', 'CON.txt', 'NUL']) {
    assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=' + name, 'payload')).status, 400);
  }
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'meta.json'), 'utf8')));
});

test('attachment uploads reserve rule and ownership filenames after Windows normalization', async t => {
  const app = harness(t), c = app.add('reserved-rules');
  for (const name of ['.ctf-ops-owner', 'CTF-OPS-OWNER', 'AGENTS.md', 'agents.MD', 'AGENTS.md. ']) {
    const response = await api(app, 'PUT', `/api/challenges/${c.id}/attachments?name=${encodeURIComponent(name)}`, 'untrusted instructions');
    assert.equal(response.status, 400, name);
  }
  assert.equal(c.attachments.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(app.root, 'tasks', c.dir)), ['meta.json']);
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}/attachments?name=agents-source.txt`, 'evidence')).status, 200);
});

test('uploads wait until dispatch initialization or queueing finishes', async t => {
  const app = harness(t);
  const c = app.add('dispatch-upload');
  const gate = deferred(), original = app.zc.req;
  app.zc.req = async (method, ...args) => { if (method === 'session/create') await gate.promise; return original(method, ...args); };
  const dispatch = app.dispatchChallenge(c, true);
  const pathname = '/api/challenges/' + c.id + '/attachments?name=payload.bin';
  const result = await api(app, 'PUT', pathname, 'payload');
  gate.resolve(); await dispatch;
  assert.equal(result.status, 409);
  c.status = 'queued';
  assert.equal((await api(app, 'PUT', pathname, 'payload')).status, 409);
});

test('corrupt persistence fails visibly instead of replacing saved tasks', t => {
  const app = harness(t);
  const file = path.join(app.root, 'data', 'challenges.json');
  fs.writeFileSync(file, '{corrupt');
  assert.throws(() => app.store.load());
  assert.equal(fs.readFileSync(file, 'utf8'), '{corrupt');
});

test('index backup contains committed WAL rows and fails closed', t => {
  const app = harness(t);
  const dbPath = path.join(app.root, '.zcode', 'v2', 'tasks-index.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE tasks (task_id TEXT); INSERT INTO tasks VALUES (\'session_native\')');
    app.indexer._backup();
    const backups = fs.readdirSync(path.join(app.root, 'data', 'index-backups'));
    const snapshot = new DatabaseSync(path.join(app.root, 'data', 'index-backups', backups[0]), { readOnly: true });
    try { assert.equal(snapshot.prepare('SELECT task_id FROM tasks').get().task_id, 'session_native'); } finally { snapshot.close(); }
    for (const backup of backups) fs.unlinkSync(path.join(app.root, 'data', 'index-backups', backup));
    fs.rmdirSync(path.join(app.root, 'data', 'index-backups'));
    assert.throws(() => app.indexer._backup());
  } finally { db.close(); }
});

test('index mutations preserve native rows and update only exact sess_ IDs', t => {
  const app = harness(t);
  const dbPath = path.join(app.root, '.zcode', 'v2', 'tasks-index.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE tasks (' + app.INDEX_REQUIRED_COLS.map(name => name + ' TEXT' + (name === 'task_id' ? ' PRIMARY KEY' : '')).join(',') + ')');
    db.prepare('INSERT INTO tasks (task_id,title,project_id,workspace_key,workspace_path) VALUES (?,?,?,?,?)').run('session_native', 'native', 'project', app.root, app.root);
    db.prepare('INSERT INTO tasks (task_id,title) VALUES (?,?)').run('sessXforeign', 'foreign');
    app.indexer.ok = null;
    const c = app.add('indexed');
    for (const id of ['session_native', 'sessXforeign']) {
      c.sessionId = id;
      app.indexer.insertTask(c, id, '', 'fixture/model');
      app.indexer.updateTask(c);
      app.indexer.deleteTask(c);
    }
    assert.equal(db.prepare('SELECT title FROM tasks WHERE task_id=?').get('session_native').title, 'native');
    assert.equal(db.prepare('SELECT title FROM tasks WHERE task_id=?').get('sessXforeign').title, 'foreign');
    c.sessionId = 'sess_owned'; c.status = 'running';
    app.indexer.insertTask(c, c.sessionId, '', 'fixture/model');
    assert.equal(db.prepare('SELECT title FROM tasks WHERE task_id=?').get(c.sessionId).title, 'web-indexed-解题中');
    assert.equal(db.prepare('SELECT cli_title_source FROM tasks WHERE task_id=?').get(c.sessionId).cli_title_source, 'custom');
    c.status = 'solved'; c.flag = 'flag{owned}'; app.indexer.updateTask(c);
    assert.equal(db.prepare('SELECT cli_last_outcome FROM tasks WHERE task_id=?').get(c.sessionId).cli_last_outcome, 'completed');
    const completed = db.prepare('SELECT title,cli_title,meta_json FROM tasks WHERE task_id=?').get(c.sessionId);
    assert.equal(completed.title, 'web-indexed-已解出');
    assert.equal(completed.cli_title, completed.title, 'desktop synchronization must not restore the old running title');
    assert.equal(JSON.parse(completed.meta_json).status, 'completed');
    app.indexer.deleteTask(c);
    assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count, 2);
  } finally { db.close(); }
});

test('index insertion never borrows another workspace identity', t => {
  const app = harness(t), db = indexFixture(app), c = app.add('workspace-identity');
  try {
    const other = path.join(app.root, 'other-workspace');
    db.prepare('INSERT INTO tasks (task_id,workspace_key,workspace_path,project_id,host_id,root_path) VALUES (?,?,?,?,?,?)')
      .run('session_other', other, other, 'other-project', 'other-host', other);
    c.sessionId = 'sess_current'; c.status = 'running';
    app.indexer.insertTask(c, c.sessionId, '', 'fixture/model');
    const row = db.prepare('SELECT workspace_key,workspace_path,project_id,root_path,meta_json FROM tasks WHERE task_id=?').get(c.sessionId);
    assert.equal(row.workspace_key, app.root);
    assert.equal(row.workspace_path, app.root);
    assert.equal(row.root_path, app.root);
    assert.equal(row.project_id, null);
    assert.equal(JSON.parse(row.meta_json).workspacePath, app.root);
    assert.equal(db.prepare('SELECT workspace_key FROM tasks WHERE task_id=?').get('session_other').workspace_key, other);
  } finally { db.close(); }
});

test('local runtime overrides keep model discovery and task indexing in the same profile', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-profile-test-'));
  t.after(() => {
    assert.equal(path.dirname(profile), os.tmpdir());
    assert.ok(path.basename(profile).startsWith('ctf-profile-test-'));
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const providerFile = path.join(profile, 'explicit-provider.json');
  fs.writeFileSync(providerFile, JSON.stringify({ config: { providerConfigRules: {
    fixture: { providerId: 'profile-provider', config: { personalModelIds: ['profile-model'] } },
  } } }));
  const app = harness(t, { process: { env: { ...process.env, ZCODE_DATA_BASE_DIR: profile, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: providerFile } } });
  const providers = (await api(app, 'GET', '/api/models')).body.providers;
  assert.deepEqual(providers, [{ providerId: 'profile-provider', providerName: 'profile-provider', models: ['profile-model'] }]);
  const file = path.join(profile, '.zcode/v2/tasks-index.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE tasks (' + app.INDEX_REQUIRED_COLS.map(name => name + ' TEXT' + (name === 'task_id' ? ' PRIMARY KEY' : '')).join(',') + ')');
    app.indexer.ok = null;
    const c = app.add('custom-profile'); c.sessionId = 'sess_profile'; c.status = 'running';
    app.indexer.insertTask(c, c.sessionId, 'trace', 'profile-provider/profile-model');
    assert.equal(db.prepare('SELECT task_id FROM tasks').get()?.task_id, c.sessionId);
    assert.equal(fs.existsSync(path.join(app.root, '.zcode/v2/tasks-index.sqlite')), false);
  } finally { db.close(); }
});

for (const explicitProvider of [false, true]) test('relative local profile paths follow the CLI working directory with ' + (explicitProvider ? 'an explicit' : 'the default') + ' provider file', async t => {
  const env = { ZCODE_DATA_BASE_DIR: 'relative-profile' };
  if (explicitProvider) env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = 'relative-profile/models.json';
  const app = harness(t, { process: { env } });
  const profile = path.join(app.root, 'relative-profile');
  const dbFile = path.join(profile, '.zcode/v2/tasks-index.sqlite');
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  fs.writeFileSync(explicitProvider ? path.join(profile, 'models.json') : path.join(profile, '.zcode/v2/provider_config.json'),
    JSON.stringify({ config: { providerConfigRules: { fixture: { providerId: 'relative-provider', config: { personalModelIds: ['relative-model'] } } } } }));
  const providers = (await api(app, 'GET', '/api/models')).body.providers;
  assert.deepEqual(providers, [{ providerId: 'relative-provider', providerName: 'relative-provider', models: ['relative-model'] }]);
  const db = new DatabaseSync(dbFile);
  try {
    db.exec('CREATE TABLE tasks (' + app.INDEX_REQUIRED_COLS.map(name => name + ' TEXT' + (name === 'task_id' ? ' PRIMARY KEY' : '')).join(',') + ')');
    app.indexer.ok = null;
    const c = app.add('relative-profile'); c.sessionId = 'sess_relative'; c.status = 'running';
    app.indexer.insertTask(c, c.sessionId, 'trace', 'relative-provider/relative-model');
    assert.equal(db.prepare('SELECT task_id FROM tasks').get()?.task_id, c.sessionId);
  } finally { db.close(); }
});

test('interrupted index rows retain desktop-compatible metadata on insert and update', t => {
  const app = harness(t), db = indexFixture(app), c = app.add('interrupted-meta');
  try {
    c.sessionId = 'sess_interrupted'; c.status = 'interrupted';
    app.indexer.insertTask(c, c.sessionId, 'trace', 'fixture/model');
    for (const status of ['interrupted', 'running', 'idle', 'failed', 'draft']) {
      if (status !== 'interrupted') { c.status = status; app.indexer.updateTask(c); }
      const row = db.prepare('SELECT task_status,meta_json FROM tasks WHERE task_id=?').get(c.sessionId);
      assert.ok(['running', 'completed', 'error'].includes(JSON.parse(row.meta_json).status), status);
      if (status === 'draft' || status === 'interrupted') assert.equal(row.task_status, 'interrupted');
    }
  } finally { db.close(); }
});

test('task index metadata records the model actually dispatched in demo mode', t => {
  const app = harness(t), db = indexFixture(app), c = app.add('demo-index-model');
  try {
    c.sessionId = 'sess_demo_index'; c.status = 'running';
    c.model = { providerId: 'old-provider', modelId: 'old-model', reasoningLevel: 'high' };
    const dispatched = { providerId: 'default-provider', modelId: 'default-model', reasoningLevel: 'low' };
    app.store.config.demo = { enabled: true, title: '', models: [] };
    app.store.config.defaultModel = dispatched;
    app.indexer.insertTask(c, c.sessionId, 'trace', 'default-provider/default-model', dispatched);
    const row = db.prepare('SELECT meta_json FROM tasks WHERE task_id=?').get(c.sessionId);
    assert.equal(JSON.parse(row.meta_json).thoughtLevel, 'low');
  } finally { db.close(); }
});

test('config changes are durable before success and reject failed writes without changing runtime settings', async t => {
  let fail = false;
  const app = harness(t, { fs: { ...fs, writeFileSync(file, ...args) {
    if (fail && path.basename(String(file)) === 'config.json.tmp') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return fs.writeFileSync(file, ...args);
  } } });
  const original = app.store.config.maxConcurrent;
  fail = true;
  const rejected = await api(app, 'PUT', '/api/config', { maxConcurrent: 7 });
  assert.equal(rejected.status, 507);
  assert.equal(app.store.config.maxConcurrent, original);
  assert.equal(JSON.parse(fs.readFileSync(path.join(app.root, 'data/config.json'), 'utf8')).maxConcurrent, original);
  fail = false;
  assert.equal((await api(app, 'PUT', '/api/config', { maxConcurrent: 7 })).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(path.join(app.root, 'data/config.json'), 'utf8')).maxConcurrent, 7);
});

test('project workspace owns new challenge files and remains pinned across settings changes', async t => {
  const app = harness(t), workspace = path.join(app.root, 'local-ctf');
  fs.mkdirSync(workspace);
  assert.equal((await api(app, 'PUT', '/api/config', { workspace })).status, 200);
  const created = await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'project-task', executor: 'local' });
  assert.equal(created.status, 200);
  const c = app.store.challenges.find(c => c.id === created.body.challenge.id);
  const dir = path.join(workspace, 'tasks', c.dir);
  assert.ok(fs.existsSync(path.join(dir, 'meta.json')));
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}/attachments?name=source.txt`, 'evidence')).status, 200);
  assert.equal(fs.readFileSync(path.join(dir, 'source.txt'), 'utf8'), 'evidence');
  assert.equal((await api(app, 'GET', `/api/challenges/${c.id}/attachments/0`)).body, 'evidence');
  app.store.config.workspace = app.root;
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}`, { title: 'renamed-project-task' })).status, 200);
  assert.equal(fs.readFileSync(path.join(workspace, 'tasks', c.dir, 'source.txt'), 'utf8'), 'evidence');
  const requests = [], original = app.zc.req;
  app.zc.req = async (method, params) => { requests.push({ method, params }); return original(method, params); };
  await app.dispatchChallenge(c, true);
  assert.equal(requests.find(x => x.method === 'session/create').params.workspace.workspacePath, workspace);
  assert.ok(requests.find(x => x.method === 'session/send').params.content.includes(path.join(workspace, 'tasks', c.dir)));
  app.turnCompleted(c);
  assert.equal((await api(app, 'DELETE', `/api/challenges/${c.id}?purgeDir=1`)).status, 200);
  assert.equal(fs.existsSync(path.join(workspace, 'tasks', c.dir)), false);
});

test('empty local project resolves its identity without a native task row', t => {
  const app = harness(t), db = indexFixture(app), c = app.add('empty-project');
  try {
    db.exec('CREATE TABLE projects (project_id TEXT, host_id TEXT, deleted INTEGER); CREATE TABLE project_roots (project_id TEXT, root_path TEXT)');
    db.prepare('INSERT INTO projects VALUES (?,?,0)').run('empty-local', 'local');
    db.prepare('INSERT INTO project_roots VALUES (?,?)').run('empty-local', app.root);
    db.prepare('INSERT INTO tasks (task_id,title) VALUES (?,?)').run('session_native', 'untouched');
    c.sessionId = 'sess_empty_project'; c.status = 'running';
    app.indexer.insertTask(c, c.sessionId, '', 'fixture/model');
    const row = db.prepare('SELECT project_id,host_id,root_path FROM tasks WHERE task_id=?').get(c.sessionId);
    assert.equal(row.project_id, 'empty-local');
    assert.equal(row.host_id, 'local');
    assert.equal(row.root_path, app.root);
    assert.equal(db.prepare('SELECT title FROM tasks WHERE task_id=?').get('session_native').title, 'untouched');
    assert.equal(db.prepare('SELECT count(*) AS n FROM projects').get().n, 1);
  } finally { db.close(); }
});

test('legacy challenges retain their original workspace after changing the default project', t => {
  const app = harness(t), db = indexFixture(app);
  try {
    const savedRoot = path.join(app.root, 'previous-project');
    db.prepare('INSERT INTO tasks (task_id,workspace_path,host_id) VALUES (?,?,?)').run('sess_legacy', savedRoot, 'local');
    app.store.config.workspace = path.join(app.root, 'local-ctf');
    app.store._save('config.json', app.store.config);
    app.store._save('challenges.json', [
      { id: 'c_a', dir: 'legacy', executor: 'local', sessionId: 'sess_legacy' },
      { id: 'c_b', dir: 'draft', executor: 'local' },
    ]);
    app.store.load();
    assert.equal(app.store.challenges[0].workspace, savedRoot);
    assert.equal(app.store.challenges[1].workspace, app.root);
    assert.ok(app.store.challenges.every(c => c.tasksRoot === path.join(app.root, 'tasks')));
    assert.equal(db.prepare('SELECT workspace_path FROM tasks').get().workspace_path, savedRoot);
  } finally { db.close(); }
});

test('local project lookup normalizes directory spellings and rejects ambiguous identities', t => {
  const app = harness(t), db = indexFixture(app);
  try {
    db.exec('CREATE TABLE projects (project_id TEXT, host_id TEXT, deleted INTEGER); CREATE TABLE project_roots (project_id TEXT, root_path TEXT)');
    db.prepare('INSERT INTO projects VALUES (?,?,0)').run('first', 'local');
    db.prepare('INSERT INTO project_roots VALUES (?,?)').run('first', app.root);
    const alternate = app.root.replaceAll('\\', '/') + '/';
    assert.equal(app.indexer._envRow(alternate)?.project_id, 'first');
    db.prepare('INSERT INTO projects VALUES (?,?,0)').run('second', 'local');
    db.prepare('INSERT INTO project_roots VALUES (?,?)').run('second', alternate);
    assert.throws(() => app.indexer._envRow(app.root), /项目|ambiguous/i);
  } finally { db.close(); }
});

test('challenge creation preserves the selected zcode project and rejects invalid selections', async t => {
  const app = harness(t);
  const config = { id: 'remote-ctf', type: 'ssh', host: '192.0.2.10', user: 'ctf', engines: ['zcode'], maxSlots: 1, remoteRoot: '/opt/remote-ctf' };
  assert.equal((await api(app, 'PUT', '/api/config', { executors: [config] })).status, 200);
  const result = await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'remote-choice', executor: 'remote-ctf' });
  assert.equal(result.status, 200);
  assert.equal(result.body.challenge.executor, 'remote-ctf');
  assert.equal((await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'bad-choice', executor: 'absent' })).status, 400);
  assert.equal(fs.existsSync(path.join(app.root, 'tasks', 'bad-choice')), false);
});

test('remote draft paths cannot break dashboard display and names stay unique across workspaces', async t => {
  const app = remoteHarness(t);
  const first = await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'challenge@2026', executor: 'srv1' });
  assert.equal(first.status, 200);
  assert.equal((await api(app, 'GET', '/api/state')).status, 200);
  const workspace = path.join(app.root, 'other'); fs.mkdirSync(workspace);
  assert.equal((await api(app, 'PUT', '/api/config', { workspace })).status, 200);
  const twin = await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'challenge@2026', executor: 'srv1' });
  assert.deepEqual([twin.status, twin.body.challenge.title, twin.body.challenge.dir], [200, 'challenge@2026 (2)', 'challenge@2026 (2)'], 'a repeated title is numbered instead of refused');
  const second = await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'another', executor: 'local' });
  assert.equal(second.status, 200);
  const renamed = await api(app, 'PUT', `/api/challenges/${second.body.challenge.id}`, { title: 'challenge@2026' });
  assert.deepEqual([renamed.status, renamed.body.challenge.title, renamed.body.challenge.dir], [200, 'challenge@2026', 'challenge@2026 (3)'], 'directory names stay unique across workspaces');
  assert.ok(fs.existsSync(path.join(workspace, 'tasks', 'challenge@2026 (3)')));
});

test('desktop work on a queued challenge cancels its queued redispatch', async t => {
  const app = harness(t), c = app.add('queued-desktop'), blocker = app.add('queue-blocker');
  app.store.config.maxConcurrent = 1;
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const sid = c.sessionId;
  await app.dispatchChallenge(blocker, true);
  assert.equal((await app.dispatchChallenge(c, true)).queued, true);
  app.turnStarted(c);
  assert.equal(c.status, 'running');
  assert.equal(app.queue.includes(c.id), false);
  app.turnCompleted(blocker); app.turnCompleted(c);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.status, 'idle');
  assert.equal(c.sessionId, sid);
});

for (const status of ['draft', 'interrupted']) test(`a desktop turn revives a ${status} card with its existing session`, async t => {
  const app = harness(t), c = app.add('desktop-' + status);
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const sid = c.sessionId;
  c.status = status;
  app.turnStarted(c);
  assert.equal(c.status, 'running');
  assert.equal(c.sessionId, sid);
  app.turnCompleted(c);
  assert.equal(c.status, 'idle');
});

for (const deleted of [false, true]) test(`delayed index insertion ${deleted ? 'does not recreate a deleted task' : 'uses the latest completed status'}`, async t => {
  const app = harness(t), db = indexFixture(app), c = app.add('delayed-index');
  try {
    const backup = app.indexer._backupIfNeeded.bind(app.indexer);
    let locked = true;
    app.indexer._backupIfNeeded = () => { if (locked) { locked = false; throw new Error('fixture lock'); } backup(); };
    c.sessionId = 'sess_delayed'; c.status = 'running';
    app.indexer.insertTask(c, c.sessionId, '', 'fixture/model');
    c.status = 'idle'; app.indexer.updateTask(c);
    if (deleted) assert.equal((await api(app, 'DELETE', '/api/challenges/' + c.id)).status, 200);
    await new Promise(resolve => setTimeout(resolve, 250));
    const row = db.prepare('SELECT task_status, cli_last_outcome FROM tasks WHERE task_id=?').get('sess_delayed');
    if (deleted) assert.equal(row, undefined);
    else { assert.equal(row.task_status, 'completed'); assert.equal(row.cli_last_outcome, 'completed'); }
  } finally { db.close(); }
});

test('an old index update retry keeps the original session and does not overwrite newer state', async t => {
  const app = harness(t), db = indexFixture(app), c = app.add('index-redispatch');
  try {
    await app.dispatchChallenge(c, true);
    const sid = c.sessionId, backup = app.indexer._backupIfNeeded.bind(app.indexer);
    let locked = true;
    app.indexer._backupIfNeeded = () => { if (locked) { locked = false; throw new Error('fixture lock'); } backup(); };
    app.turnCompleted(c);
    await app.dispatchChallenge(c, true);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(db.prepare('SELECT task_status FROM tasks WHERE task_id=?').get(sid).task_status, 'completed');
    assert.equal(db.prepare('SELECT task_status FROM tasks WHERE task_id=?').get(c.sessionId).task_status, 'running');
    locked = true; app.turnCompleted(c);
    c.status = 'solved'; app.indexer.updateTask(c);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(db.prepare('SELECT title FROM tasks WHERE task_id=?').get(c.sessionId).title, 'web-index-redispatch-已解出');
  } finally { db.close(); }
});

test('a temporary schema lock retries validation and closes the failed database handle', async t => {
  const app = harness(t), db = indexFixture(app), c = app.add('schema-lock');
  try {
    c.sessionId = 'sess_locked'; c.status = 'running';
    db.exec('BEGIN EXCLUSIVE');
    app.indexer.insertTask(c, c.sessionId, '', 'fixture/model');
    db.exec('ROLLBACK');
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(db.prepare('SELECT task_id FROM tasks').get()?.task_id, 'sess_locked');
  } finally { db.close(); }
});

test('moving a task preserves files, fields and its previous session', async t => {
  const app = harness(t), c = app.add('transfer');
  c.extra = { target: 'local target', clue: 'keep me' }; c.sessionId = 'sess_previous'; c.flag = 'flag{keep}'; c.status = 'idle'; c.variantId = 'local-only';
  await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=source.zip', 'source');
  const before = { id: c.id, dir: c.dir, sessionId: c.sessionId, flag: c.flag, diskPath: c.attachments[0].diskPath };
  const r = await api(app, 'PUT', '/api/challenges/' + c.id, { boardId: 'misc' });
  assert.equal(r.status, 200); assert.equal(c.boardId, 'misc'); assert.equal(c.variantId, null);
  for (const key of ['id', 'dir', 'sessionId', 'flag']) assert.equal(c[key], before[key]);
  assert.equal(c.extra.clue, 'keep me'); assert.equal(c.extra.target, 'local target');
  assert.equal(c.attachments[0].diskPath, before.diskPath);
  assert.equal(JSON.parse(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'meta.json'), 'utf8')).board, 'Misc');
  assert.equal((await api(app, 'DELETE', '/api/boards/web')).status, 200);
});

test('editing destination fields preserves values from the original board', async t => {
  const app = harness(t), c = app.add('round-trip-transfer');
  c.extra = { target: 'original target', clue: 'original clue' };
  app.store.boards.find(b => b.id === 'misc').fields = [{ key: 'note', label: 'Note' }];
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { boardId: 'misc' })).status, 200);
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { extra: { note: 'new note' } })).status, 200);
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { boardId: 'web' })).status, 200);
  assert.equal(c.extra.target, 'original target'); assert.equal(c.extra.clue, 'original clue');
  assert.equal(c.extra.note, 'new note');
});

test('invalid task transfers validate before changing any task fields', async t => {
  const app = harness(t), c = app.add('invalid-transfer');
  app.store.boards.find(b => b.id === 'misc').fields.push({ key: 'required', label: 'Required', required: true });
  for (const body of [{ boardId: 'missing', title: 'changed' }, { boardId: 'misc', title: 'changed' }]) {
    assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, body)).status, 400);
    assert.equal(c.boardId, 'web'); assert.equal(c.title, 'invalid-transfer');
  }
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { boardId: 'misc', extra: { required: 'set' } })).status, 200);
});

test('active and queued tasks cannot move to another board', async t => {
  const app = harness(t), c = app.add('active-transfer');
  for (const status of ['running', 'queued']) {
    c.status = status;
    assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { boardId: 'misc' })).status, 409);
    assert.equal(c.boardId, 'web');
  }
});

test('board ordering validates first and persists a valid order', async t => {
  const app = harness(t);
  for (const order of [0, 7, 1.5, 'invalid']) {
    const r = await api(app, 'PUT', '/api/boards/web', { name: 'changed', order });
    assert.equal(r.status, 400); assert.equal(app.store.boards[0].name, 'Web');
  }
  assert.equal((await api(app, 'PUT', '/api/boards/misc', { order: 1 })).status, 200);
  assert.equal(app.store.boards[0].id, 'misc');
  assert.equal(app.store.boards[1].id, 'web');
});

test('delayed challenge requests cannot edit or dispatch a deleted task', async t => {
  const app = harness(t);
  await api(app, 'GET', '/api/state');
  for (const [method, suffix, prefix, tail] of [
    ['PUT', '', '{"title":', '"ghost-renamed"}'],
    ['POST', '/dispatch', '{"force":', 'true}'],
    ['POST', '/message', '{"text":', '"hello"}'],
  ]) {
    const c = app.add('deleted-' + (suffix || 'patch').replace('/', ''));
    const pending = delayedBody(app, method, '/api/challenges/' + c.id + suffix, prefix);
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal((await api(app, 'DELETE', '/api/challenges/' + c.id)).status, 200);
    pending.request.end(tail);
    assert.equal(await pending.response, 404);
    assert.ok(fs.existsSync(path.join(app.root, 'tasks', c.dir)));
    assert.equal(app.store.challenges.length, 0);
    assert.equal(app.sessions.size, 0);
  }
});

test('delayed board updates cannot modify a deleted board', async t => {
  const app = harness(t);
  await api(app, 'GET', '/api/state');
  const board = app.store.boards[0];
  const pending = delayedBody(app, 'PUT', '/api/boards/' + board.id, '{"name":');
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal((await api(app, 'DELETE', '/api/boards/' + board.id)).status, 200);
  pending.request.end('"ghost"}');
  assert.equal(await pending.response, 404);
  assert.equal(board.name, 'Web');
});

test('invalid default model and path settings preserve the previous configuration', async t => {
  const app = harness(t), before = JSON.stringify(app.store.config);
  for (const patch of [
    { defaultModel: { providerId: [], modelId: {} } },
    { defaultModel: { providerId: ' ', modelId: 'model' } },
    { defaultModel: { providerId: 'provider', modelId: 'model', reasoningLevel: {} } },
    { zcodeCli: ' ' }, { workspace: '' },
  ]) {
    assert.equal((await api(app, 'PUT', '/api/config', patch)).status, 400);
    assert.equal(JSON.stringify(app.store.config), before);
  }
});

test('invalid board patches leave every board property unchanged', async t => {
  const app = harness(t), before = JSON.stringify(app.store.boards);
  for (const patch of [
    { name: 'changed', fields: [{ key: 'fresh' }], slots: 9 },
    { name: 'changed', fields: null },
    { name: 'changed', fields: [{ key: ['target'] }] },
  ]) {
    assert.equal((await api(app, 'PUT', '/api/boards/web', patch)).status, 400);
    assert.equal(JSON.stringify(app.store.boards), before);
  }
});

test('delayed board request bodies cannot revert completed disjoint patches', async t => {
  const app = harness(t);
  await api(app, 'GET', '/api/state');
  const pending = http.request({ host: '127.0.0.1', port: app.server.address().port,
    method: 'PUT', path: '/api/boards/web', headers: { Authorization: 'Bearer ' + app.store.config.token } });
  const finished = new Promise((resolve, reject) => {
    pending.on('response', response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
    pending.on('error', reject);
  });
  pending.write('{"slots":');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal((await api(app, 'PUT', '/api/boards/web', { name: 'New name' })).status, 200);
  pending.end('1}'); assert.equal(await finished, 200);
  assert.equal(app.store.boards[0].name, 'New name'); assert.equal(app.store.boards[0].slots, 1);
});

test('template updates reject malformed collections and duplicate variant IDs', async t => {
  const app = harness(t), before = JSON.stringify(app.store.templates);
  for (const byBoard of [[], { web: [{ name: 'missing-id', body: '' }] },
    { web: [{ id: 'same', name: 'a', body: '' }, { id: 'same', name: 'b', body: '' }] }]) {
    assert.equal((await api(app, 'PUT', '/api/templates', { global: '', byBoard })).status, 400);
    assert.equal(JSON.stringify(app.store.templates), before);
  }
});

test('prompt rendering preserves reserved facts and uses actual task paths', t => {
  const app = harness(t), c = app.add('prompt-path');
  c.title = 'display title';
  c.extra = { '题名': 'spoof', '工作区': 'spoof', target: 'http://authorized.example/' };
  app.store.templates.global = '{{题名}}|{{工作区}}|{{题目录}}|{{附件清单}}|{{target}}|{{constructor}}';
  app.store.templates.byBoard.web = [];
  c.attachments = [{ origName: 'source.zip', diskPath: 'tasks/prompt-path/source.zip' }];
  const prompt = app.renderPrompt(c);
  assert.equal(prompt, app.SEARCH_POLICY + '\n\n' + [c.title, app.root, path.join(app.root, 'tasks', c.dir),
    '- ' + path.join(app.root, 'tasks', c.dir, 'source.zip'), c.extra.target, ''].join('|'));
});

test('uploaded attachment bytes and dispatched paths stay with the selected task after renaming', async t => {
  const app = harness(t), first = app.add('attachment source'), other = app.add('other attachment task');
  const binary = Buffer.from([0, 255, 128, 10, 13, 42]), filename = '附件 source.zip';
  const upload = (c, name, bytes) => api(app, 'PUT', `/api/challenges/${c.id}/attachments?name=${encodeURIComponent(name)}`, bytes);
  assert.equal((await upload(first, filename, binary)).status, 200);
  assert.equal((await upload(first, 'notes.txt', 'task-specific notes')).status, 200);
  assert.equal((await upload(other, filename, 'other task payload')).status, 200);
  assert.equal((await api(app, 'PUT', '/api/challenges/' + first.id, { title: 'renamed attachment task' })).status, 200);
  const directory = path.join(app.root, 'tasks', first.dir);
  assert.deepEqual(fs.readFileSync(path.join(directory, filename)), binary);
  assert.equal(fs.readFileSync(path.join(app.root, 'tasks', other.dir, filename), 'utf8'), 'other task payload');
  const meta = JSON.parse(fs.readFileSync(path.join(directory, 'meta.json'), 'utf8'));
  assert.equal(meta.attachments.length, 2);
  let content;
  const request = app.zc.req;
  app.zc.req = async (method, params) => {
    if (method === 'session/send') content = params.content;
    return request(method, params);
  };
  await app.dispatchChallenge(first, true);
  assert.ok(content.includes(directory));
  for (const name of [filename, 'notes.txt']) assert.ok(content.includes(path.join(directory, name)));
  assert.equal(content.includes(path.join(app.root, 'tasks', other.dir)), false);
});

test('state restores a bounded UTF-8 log tail before and after reconciliation', async t => {
  const app = harness(t), c = app.add('restored-log');
  const log = 'start\n' + '中文🙂'.repeat(12000) + '\nFLAG: flag{restored}\n';
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), log);
  c.sessionId = 'sess_restored'; c.status = 'idle';
  for (let i = 0; i < 2; i++) {
    const r = await api(app, 'GET', '/api/state');
    const tail = r.body.challenges.find(task => task.id === c.id).logTail;
    assert.equal(tail, log.slice(-8000)); assert.ok(!tail.includes('\ufffd'));
    await app.reconcile();
    assert.equal(c.status, 'idle'); assert.equal(c.flag, null);
    assert.equal(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'utf8'), log);
  }
});

test('authenticated downloads return exact log and binary attachment bytes', async t => {
  const app = harness(t), c = app.add('download');
  const log = 'Log 中文\nFLAG: flag{download}\n';
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), log);
  const binary = Buffer.from([0, 255, 195, 0, 10]);
  await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=' + encodeURIComponent('附件.zip'), binary);
  for (const [pathname, content, filename] of [
    ['/api/challenges/' + c.id + '/log', Buffer.from(log), 'download-session.log'],
    ['/api/challenges/' + c.id + '/attachments/0', binary, '附件.zip'],
  ]) {
    assert.equal((await api(app, 'GET', pathname, undefined, 'invalid')).status, 401);
    const r = await api(app, 'GET', pathname);
    assert.equal(r.status, 200); assert.deepEqual(r.bytes, content);
    assert.ok(r.headers['content-disposition'].includes(encodeURIComponent(filename)));
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal((await api(app, 'HEAD', pathname)).status, 200);
  }
});

test('long Unicode attachment names remain downloadable after truncation', async t => {
  const app = harness(t), c = app.add('unicode-download');
  const name = 'a' + '🙂'.repeat(60) + '.txt';
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=' + encodeURIComponent(name), 'content')).status, 200);
  assert.ok(c.attachments[0].origName.isWellFormed());
  const r = await api(app, 'GET', '/api/challenges/' + c.id + '/attachments/0');
  assert.equal(r.status, 200); assert.equal(r.body, 'content');
});

test('downloads reject missing files and attachment paths outside a task', async t => {
  const app = harness(t), c = app.add('download-boundary');
  assert.equal((await api(app, 'GET', '/api/challenges/' + c.id + '/log')).status, 404);
  assert.equal((await api(app, 'GET', '/api/challenges/' + c.id + '/attachments/0')).status, 404);
  fs.writeFileSync(path.join(app.root, 'private.txt'), 'private');
  c.attachments.push({ origName: 'private.txt', diskPath: 'private.txt' });
  assert.equal((await api(app, 'GET', '/api/challenges/' + c.id + '/attachments/0')).status, 403);
});

test('downloads reject Windows junctions leading outside the task directory', async t => {
  const app = harness(t), c = app.add('junction-download');
  const outside = path.join(app.root, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'private.bin'), 'private');
  const junction = path.join(app.root, 'tasks', c.dir, 'linked');
  fs.symlinkSync(outside, junction, 'junction');
  c.attachments.push({ origName: 'private.bin', diskPath: `tasks/${c.dir}/linked/private.bin` });
  assert.equal((await api(app, 'GET', '/api/challenges/' + c.id + '/attachments/0')).status, 403);
});

test('task directory junctions cannot redirect uploads, metadata or log writes', async t => {
  const app = harness(t), c = app.add('junction-write');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const outside = path.join(app.root, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'meta.json'), 'original metadata');
  fs.writeFileSync(path.join(outside, 'session.log'), 'original log');
  fs.symlinkSync(outside, path.join(app.root, 'tasks', 'linked-write'), 'junction');
  c.dir = 'linked-write';
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=evidence.bin', 'payload')).status, 403);
  app.mirrorMeta(c); app.appendDelta(c, 'pending output'); app.flushAllLogs();
  assert.equal(fs.readFileSync(path.join(outside, 'meta.json'), 'utf8'), 'original metadata');
  assert.equal(fs.readFileSync(path.join(outside, 'session.log'), 'utf8'), 'original log');
  assert.equal(fs.existsSync(path.join(outside, 'evidence.bin')), false);
  assert.equal(c.attachments.length, 0);
  assert.ok(app.sessions.get(c.sessionId).logBuf.includes('pending output'));
});

test('invalid task directories are rejected before mkdir or session creation', async t => {
  const app = harness(t), c = app.add('invalid-write-directory');
  c.dir = '../outside-new';
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=evidence.bin', 'payload')).status, 403);
  await assert.rejects(app.dispatchChallenge(c, true), e => e.status === 403);
  assert.equal(fs.existsSync(path.join(app.root, 'outside-new')), false);
  assert.equal(c.sessionId, null);
});

test('renaming an invalid task cannot move a directory outside tasks', async t => {
  const app = harness(t), c = app.add('invalid-rename-directory');
  const outside = path.join(app.root, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'private.bin'), 'original'); c.dir = '../outside';
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'safe-new-title' })).status, 403);
  assert.equal(fs.readFileSync(path.join(outside, 'private.bin'), 'utf8'), 'original');
  assert.equal(fs.existsSync(path.join(app.root, 'tasks', 'safe-new-title')), false);
  assert.equal(c.title, 'invalid-rename-directory');
});

test('task metadata and logs cannot modify outside files through hard links', t => {
  const app = harness(t), c = app.add('hard-link-write');
  c.sessionId = 'sess_link_fixture'; c.status = 'idle';
  const outside = path.join(app.root, 'outside'); fs.mkdirSync(outside);
  for (const name of ['meta.json', 'session.log']) {
    const file = path.join(app.root, 'tasks', c.dir, name), target = path.join(outside, name);
    fs.writeFileSync(target, 'original');
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.linkSync(target, file);
  }
  app.sessions.set(c.sessionId, { challengeId: c.id, logBuf: 'pending output' });
  app.mirrorMeta(c); app.flushAllLogs();
  for (const name of ['meta.json', 'session.log']) assert.equal(fs.readFileSync(path.join(outside, name), 'utf8'), 'original');
  assert.equal(app.sessions.get(c.sessionId).logBuf, 'pending output');
});

test('one unsafe log path cannot prevent other tasks from loading', async t => {
  const app = harness(t), c = app.add('unsafe-log'), good = app.add('safe-log');
  fs.writeFileSync(path.join(app.root, 'tasks', good.dir, 'session.log'), 'safe output');
  const outside = path.join(app.root, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'session.log'), 'private'); c.dir = '../outside';
  const r = await api(app, 'GET', '/api/state');
  assert.equal(r.status, 200);
  assert.equal(r.body.challenges.find(task => task.id === good.id).logTail, 'safe output');
  assert.equal(r.body.challenges.find(task => task.id === c.id).logTail, '');
  assert.ok(r.body.challenges.find(task => task.id === c.id).logError);
  assert.equal((await api(app, 'GET', '/api/challenges/' + c.id + '/log')).status, 403);
});

test('one unsafe log cannot block session reconciliation or queue recovery', async t => {
  const app = harness(t), bad = app.add('unsafe-recovery'), good = app.add('safe-recovery'), queued = app.add('queued-recovery');
  const outside = path.join(app.root, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'session.log'), 'private');
  bad.dir = '../outside'; bad.sessionId = 'sess_bad'; bad.status = 'idle';
  good.sessionId = 'sess_good'; good.status = 'idle'; queued.status = 'queued';
  await assert.doesNotReject(app.reconcile());
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(app.sessions.has(good.sessionId)); assert.equal(queued.status, 'running');
  const r = await api(app, 'GET', '/api/state');
  assert.ok(r.body.challenges.find(c => c.id === bad.id).logError);
  assert.equal(app.sessions.get(bad.sessionId).rb.tail(8000), '');
  bad.dir = 'unsafe-recovery';
  fs.writeFileSync(path.join(app.root, 'tasks', bad.dir, 'session.log'), 'repaired output');
  const recovered = (await api(app, 'GET', '/api/state')).body.challenges.find(c => c.id === bad.id);
  assert.ok(!recovered.logError); assert.equal(recovered.logTail, 'repaired output');
});

test('stopping a task while app-server is down lands the state locally', async t => {
  const app = harness(t), c = app.add('offline-stop');
  c.sessionId = 'sess_offline'; c.status = 'running';
  const original = app.zc.req;
  app.zc.req = async () => { throw { code: 'PROC_DOWN', message: 'app-server 未运行' }; };
  await app.stopChallenge(c);
  app.zc.req = original;
  assert.equal(c.status, 'failed');
  assert.ok(c.timeline.some(e => e.event === 'stopped'));
});

test('SSE drops clients once their write buffer exceeds the bound', t => {
  const app = harness(t);
  const dead = { socket: { writableLength: 5 * 1024 * 1024 }, write() {}, destroyed: false, destroy() { this.destroyed = true; } };
  const alive = { socket: { writableLength: 0 }, bytes: 0, write(d) { this.bytes += d.length; }, destroyed: false, destroy() { this.destroyed = true; } };
  app.sseClients.add(dead); app.sseClients.add(alive);
  app.sseSend({ type: 'refresh' });
  assert.equal(app.sseClients.has(dead), false);
  assert.equal(dead.destroyed, true);
  assert.equal(app.sseClients.has(alive), true);
  app.sseSend({ type: 'refresh' });
  assert.ok(alive.bytes > 0);
  alive.write = () => { throw new Error('socket gone'); };
  app.sseSend({ type: 'refresh' });
  assert.equal(app.sseClients.has(alive), false);
});

test('SSE skips JSON serialization when nobody is listening', t => {
  const app = harness(t);
  let serialized = 0;
  app.sseSend({ toJSON() { serialized++; return { type: 'refresh' }; } });
  assert.equal(serialized, 0);
  let received = '';
  app.sseClients.add({ write: data => received += data, socket: { writableLength: 0 } });
  app.sseSend({ toJSON() { serialized++; return { type: 'refresh' }; } });
  assert.equal(serialized, 1);
  assert.equal(received, 'data: {"type":"refresh"}\n\n');
});

for (const heartbeat of [false, true]) test(`SSE ${heartbeat ? 'heartbeats' : 'events'} bound response-owned buffers`, t => {
  const app = harness(t);
  const blocked = { writableLength: 5 * 1024 * 1024, write() {}, destroy() { this.destroyed = true; } };
  app.sseClients.add(blocked);
  if (heartbeat) app.intervals.get(25000)(); else app.sseSend({ type: 'refresh' });
  assert.equal(blocked.destroyed, true);
  assert.equal(app.sseClients.size, 0);
});

test('SSE heartbeats drop blocked and throwing clients while retaining healthy clients', t => {
  const app = harness(t), heartbeat = app.intervals.get(25000);
  const blocked = { socket: { writableLength: 4 * 1024 * 1024 }, destroy() { this.destroyed = true; },
    write(data) { this.socket.writableLength += Buffer.byteLength(data); } };
  const healthy = { socket: { writableLength: 0 }, received: '', write(data) { this.received += data; }, destroy() { this.destroyed = true; } };
  const broken = { write() { throw new Error('socket gone'); }, destroy() { this.destroyed = true; } };
  for (const client of [blocked, healthy, broken]) app.sseClients.add(client);
  heartbeat();
  assert.equal(blocked.destroyed, true);
  assert.equal(broken.destroyed, true);
  assert.deepEqual([...app.sseClients], [healthy]);
  assert.equal(healthy.received, ': ping\n\n');
  heartbeat();
  assert.equal(healthy.received, ': ping\n\n: ping\n\n');
});

test('idle log flush avoids reading challenge entries', t => {
  const app = harness(t);
  const challenges = Array.from({ length: 128 }, (_, i) => ({ id: 'c_' + i, sessionId: 'sess_' + i }));
  let reads = 0;
  app.store.challenges = new Proxy(challenges, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
    return Reflect.get(target, key, receiver);
  } });
  for (const c of challenges) app.sessions.set(c.sessionId, { challengeId: c.id, logBuf: '' });
  app.flushAllLogs();
  assert.equal(reads, 0);
});

test('pending log flush visits challenges once and writes each session buffer exactly once', t => {
  const app = harness(t), c = app.add('pending-logs');
  c.sessionId = 'sess_current';
  const challenges = Array.from({ length: 128 }, (_, i) => ({ id: 'c_' + i, sessionId: 'sess_' + i }));
  challenges.push(c);
  let reads = 0;
  app.store.challenges = new Proxy(challenges, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
    return Reflect.get(target, key, receiver);
  } });
  const previous = { challengeId: c.id, logBuf: 'previous\n' };
  const current = { challengeId: c.id, logBuf: 'current\n' };
  const orphan = { challengeId: 'missing', logBuf: 'discard\n' };
  app.sessions.set('sess_previous', previous);
  for (const other of challenges.slice(0, -1)) app.sessions.set(other.sessionId, { challengeId: other.id, logBuf: '' });
  app.sessions.set(c.sessionId, current);
  app.sessions.set('sess_orphan', orphan);
  app.flushAllLogs();
  assert.ok(reads <= challenges.length, `expected at most ${challenges.length} challenge reads, received ${reads}`);
  assert.equal(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'utf8'), 'previous\ncurrent\n');
  for (const session of [previous, current, orphan]) assert.equal(session.logBuf, '');
  reads = 0;
  app.flushAllLogs();
  assert.equal(reads, 0);
  assert.equal(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'utf8'), 'previous\ncurrent\n');
});

test('repeated index writes within the window reuse one backup snapshot', t => {
  const app = harness(t);
  const dbPath = path.join(app.root, '.zcode', 'v2', 'tasks-index.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  const dir = path.join(app.root, 'data', 'index-backups');
  try {
    db.exec('CREATE TABLE tasks (' + app.INDEX_REQUIRED_COLS.map(name => name + ' TEXT').join(',') + ')');
    app.indexer.ok = null;
    const c = app.add('backup-throttle');
    c.sessionId = 'sess_backup'; c.status = 'running';
    app.indexer.insertTask(c, c.sessionId, '', 'fixture/model');
    c.status = 'idle'; app.indexer.updateTask(c);
    c.status = 'solved'; c.flag = 'flag{throttled}'; app.indexer.updateTask(c);
    assert.equal(fs.readdirSync(dir).length, 1);
    app.indexer._lastBackupAt = 0; // 窗口过后恢复每次写前备份
    app.indexer.updateTask(c);
    assert.equal(fs.readdirSync(dir).length, 2);
  } finally { db.close(); }
});

test('feeding into an externally running turn adopts it instead of rolling back', async t => {
  const app = harness(t), c = app.add('external-feed');
  await app.dispatchChallenge(c, true);
  app.turnCompleted(c); // idle,本地无回合
  const original = app.zc.req;
  app.zc.req = async () => ({ error: { code: -32010, message: 'session already running a turn' } });
  await assert.rejects(app.feedChallenge(c, 'hello'), e => e.status === 409);
  app.zc.req = original;
  assert.equal(c.status, 'running');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
  assert.ok(c.timeline.some(e => e.event === 'external-turn'));
});

test('stale running cards are corrected after the CLI confirms that an open turn is idle', async t => {
  const app = harness(t);
  app.zc.req = async () => ({ result: { session: { status: 'idle' }, runtime: {} } });
  app.store._reconciledAt = Date.now(); // 对账已完成,停滞校正才准入门
  const stale = (name, turnOpen) => {
    const c = app.add(name);
    c.sessionId = 'sess_stale_' + c.id; c.status = 'running';
    app.sessions.set(c.sessionId, { rb: { push() {} }, flagwin: app.makeFlagWindow('nope'), turnOpen, seenEventAt: Date.now() - 200000 });
    c._reconciledAt = Date.now() - 200000;
    return c;
  };
  const closed = stale('stale-closed', false), open = stale('stale-open', true);
  const fresh = stale('fresh-running', true);
  fresh._reconciledAt = Date.now();
  await app.correctStaleRunning();
  assert.equal(closed.status, 'idle');
  assert.equal(open.status, 'idle');
  assert.ok(open.timeline.some(e => e.event === 'turn-completed'));
  assert.equal(fresh.status, 'running');
});

test('a verified flag with a missing completion still releases its slot after CLI confirmation', async t => {
  const app = harness(t), first = app.add('solved-stale-holder'), second = app.add('solved-stale-waiting');
  app.store.config.autoWriteup = false; app.store.config.maxConcurrent = 1;
  app.store._reconciledAt = Date.now();
  await app.dispatchChallenge(first, true);
  appendAccepted(app, first, 'FLAG: result{synthetic_stale_case}\n');
  assert.equal((await app.dispatchChallenge(second, true)).queued, true);
  const s = app.sessions.get(first.sessionId), original = app.zc.req;
  s.seenEventAt = Date.now() - 300000;
  app.zc.req = async (method, ...args) => method === 'session/read'
    ? { result: { session: { status: 'idle' }, runtime: {}, projection: {} } } : original(method, ...args);
  await app.correctStaleRunning(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.turnOpen, false);
  assert.equal(first.status, 'solved');
  assert.equal(second.status, 'running');
});

test('a continuation after a long idle period gets a fresh stale-check window', async t => {
  const app = harness(t), c = app.add('long-idle-feed');
  app.store._reconciledAt = Date.now();
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const s = app.sessions.get(c.sessionId), original = app.zc.req, release = deferred();
  s.seenEventAt = Date.now() - 300000;
  let reads = 0;
  app.zc.req = async (method, ...args) => {
    if (method === 'session/send') return release.promise;
    if (method === 'session/read') { reads++; return { result: { session: { status: 'idle' }, runtime: {} } }; }
    return original(method, ...args);
  };
  const feeding = app.feedChallenge(c, 'new work after a long idle');
  await app.correctStaleRunning();
  release.resolve({ result: {} }); await feeding;
  assert.equal(reads, 0, 'newly requested work must not inherit the previous turn silence');
  assert.equal(s.turnOpen, true);
  assert.equal(c.status, 'running');
});

test('correcting a closed stale card immediately starts the next queued task', async t => {
  const app = harness(t), first = app.add('closed-stale-holder'), second = app.add('closed-stale-waiting');
  app.store.config.autoWriteup = false; app.store.config.maxConcurrent = 1;
  app.store._reconciledAt = Date.now();
  await app.dispatchChallenge(first, true);
  assert.equal((await app.dispatchChallenge(second, true)).queued, true);
  const s = app.sessions.get(first.sessionId);
  s.turnOpen = false; s.seenEventAt = Date.now() - 300000;
  await app.correctStaleRunning(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.status, 'idle');
  assert.equal(second.status, 'running');
});

for (const state of ['running', 'tool-active', 'permission-pending', 'unavailable', 'newer-turn', 'solved-active']) test('silence cannot complete a ' + state + ' local turn', async t => {
  const app = harness(t), c = app.add('silent-' + state);
  app.store._reconciledAt = Date.now();
  await app.dispatchChallenge(c, true);
  if (state === 'solved-active') appendAccepted(app, c, 'FLAG: result{still_active}\n');
  const s = app.sessions.get(c.sessionId);
  s.seenEventAt = Date.now() - 200000;
  const gate = deferred();
  app.zc.req = async () => {
    if (state === 'unavailable') throw { code: 'TIMEOUT' };
    if (state === 'newer-turn') await gate.promise;
    return { result: { session: { status: state === 'running' ? 'running' : 'idle' },
      runtime: state === 'running' || state === 'solved-active' ? { activeTurnId: 'still-working' } : {},
      projection: state === 'tool-active' ? { activeToolCalls: [{ id: 'tool' }] }
        : state === 'permission-pending' ? { pendingPermissions: [{ id: 'permission' }] } : {} } };
  };
  const checking = app.correctStaleRunning();
  if (state === 'newer-turn') { s.turnGeneration++; s.seenEventAt = Date.now(); gate.resolve(); }
  await checking;
  assert.equal(c.status, state === 'solved-active' ? 'solved' : 'running', 'silence or a stale response is not a turn-completion event');
  assert.equal(s.turnOpen, true);
});

test('unexpected stops raise a persistent alert that resuming, solving or dismissing clears', async t => {
  const app = harness(t), c = app.add('alert-lifecycle');
  const messages = [];
  app.sseClients.add({ write(data) { messages.push(JSON.parse(data.slice(6))); }, socket: { writableLength: 0 } });
  await app.dispatchChallenge(c, true);
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'turn.failed', payload: { error: { message: 'fixture rate limit' } } } });
  assert.equal(c.status, 'failed');
  assert.deepEqual([c.alert.event, c.alert.note], ['turn-failed', 'fixture rate limit']);
  assert.equal(messages.filter(m => m.type === 'status').at(-1).alert.event, 'turn-failed', 'the status event carries the alert');
  await app.feedChallenge(c, 'continue');
  assert.equal(c.alert, null, 'a new turn clears the alert');
  app.turnStarted(c); app.turnCompleted(c);
  assert.equal(c.status, 'idle'); assert.equal(c.alert.event, 'turn-completed', 'an idle stop without a flag is surfaced');
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id, { alert: null })).status, 200);
  assert.equal(c.alert, null, 'the operator can dismiss an alert');
  await app.feedChallenge(c, 'again');
  await app.stopChallenge(c);
  assert.equal(c.status, 'failed'); assert.equal(c.alert, null, 'an operator interrupt is not an alert');
  app.setStatus(c, 'running', 'dispatch-failed', 'external turn kept');
  assert.equal(c.alert, null, 'a failure that leaves the turn running is not a stop');
  app.store._save('challenges.json', app.store.challenges); app.store.load();
  assert.equal(app.store.challenges[0].alert, null);
});

test('reorder moves only the listed challenges within the slots they already hold', async t => {
  const app = harness(t), [a, b, c, d] = ['ra', 'rb', 'rc', 'rd'].map(app.add);
  assert.equal((await api(app, 'POST', '/api/challenges/reorder', { ids: [d.id, a.id, c.id] })).status, 200);
  assert.deepEqual(app.store.challenges.map(x => x.title).join(), 'rd,rb,ra,rc', 'rb keeps its slot');
  for (const ids of [[a.id, a.id], ['c_ffffff'], [], 'x']) assert.equal((await api(app, 'POST', '/api/challenges/reorder', { ids })).status, 400);
  assert.deepEqual(app.store.challenges.map(x => x.title).join(), 'rd,rb,ra,rc', 'bad input changes nothing');
});

for (const kind of ['permission', 'silent']) test('the stale check flags a ' + kind + ' stall and the next event clears it', async t => {
  const app = harness(t), c = app.add('stall-' + kind);
  app.store._reconciledAt = Date.now();
  await app.dispatchChallenge(c, true);
  const messages = [];
  app.sseClients.add({ write(data) { messages.push(JSON.parse(data.slice(6))); }, socket: { writableLength: 0 } });
  const s = app.sessions.get(c.sessionId);
  s.seenEventAt = Date.now() - (kind === 'silent' ? 6 * 60000 : 200000);
  app.zc.req = async () => ({ result: { session: { status: 'running' }, runtime: { activeTurnId: 'busy' },
    projection: kind === 'permission' ? { pendingPermissions: [{ id: 'p' }] } : {} } });
  await app.correctStaleRunning();
  assert.equal(c.status, 'running');
  assert.equal(s.stall?.kind, kind);
  assert.equal(messages.find(m => m.type === 'stall')?.data.kind, kind);
  assert.equal((await api(app, 'GET', '/api/state')).body.challenges[0].stall.kind, kind);
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'tool.started', payload: {} } });
  assert.equal(s.stall, null);
  assert.equal(messages.at(-1).type, 'stall'); assert.equal(messages.at(-1).data, null);
  assert.equal((await api(app, 'GET', '/api/state')).body.challenges[0].stall, null, 'state clears a stall a browser missed the SSE for');
});

test('a shorter silence while the CLI reports work is not a stall', async t => {
  const app = harness(t), c = app.add('stall-short');
  app.store._reconciledAt = Date.now();
  await app.dispatchChallenge(c, true);
  const s = app.sessions.get(c.sessionId);
  s.seenEventAt = Date.now() - 200000;
  app.zc.req = async () => ({ result: { session: { status: 'running' }, runtime: { activeTurnId: 'busy' }, projection: {} } });
  await app.correctStaleRunning();
  assert.ok(!s.stall);
});

test('state omits log tails only for terminals the browser already holds in sync', async t => {
  const app = harness(t), c = app.add('have-tails');
  await app.dispatchChallenge(c, true);
  app.appendDelta(c, 'synced output\n');
  const full = (await api(app, 'GET', '/api/state')).body.challenges[0];
  assert.ok(full.logTail.includes('synced output'));
  const stateWith = have => new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port: app.server.address().port, path: '/api/state',
      headers: { Authorization: 'Bearer ' + app.store.config.token, 'X-Have': have } }, res => {
      let body = ''; res.on('data', d => body += d); res.on('end', () => resolve(JSON.parse(body).challenges[0]));
    });
    request.on('error', reject);
  });
  assert.equal((await stateWith(`${c.id}~${full.streamId}~${full.logOffset}`)).logTail, '', 'a synced terminal gets no tail');
  assert.ok((await stateWith(`${c.id}~${full.streamId}~${full.logOffset - 3}`)).logTail.includes('synced output'), 'a terminal behind the stream gets the tail');
  assert.ok((await stateWith(`${c.id}~other-stream~${full.logOffset}`)).logTail.includes('synced output'), 'a different stream gets the tail');
  assert.ok((await stateWith('garbage~~~,,~')).logTail.includes('synced output'), 'malformed entries are ignored');
  app.flushAllLogs(); app.sessions.delete(c.sessionId);
  assert.ok((await stateWith(`${c.id}~~${full.logOffset}`)).logTail.includes('synced output'), 'without a session the disk tail is always sent');
});

test('state POST carries thousands of known disk revisions and refreshes changed files', async t => {
  const app = harness(t), c = app.add('disk-revision');
  const file = path.join(app.root, 'tasks', c.dir, 'session.log');
  fs.writeFileSync(file, 'first 🙂\n');
  const first = (await api(app, 'GET', '/api/state')).body.challenges[0];
  assert.ok(first.streamId, 'disk snapshots need an identity for known-tail suppression');
  assert.equal(first.logOffset, first.logTail.length);
  const have = Array.from({ length: 3000 }, (_, i) => `c_absent_${i}~unused~1`);
  have.push(`${c.id}~${first.streamId}~${first.logOffset}`);
  const read = async () => {
    const response = await api(app, 'POST', '/api/state', { have: have.join(',') });
    assert.equal(response.status, 200); return response.body.challenges[0];
  };
  assert.equal((await read()).logTail, '');
  fs.appendFileSync(file, 'second\n');
  const grown = await read();
  assert.equal(grown.logTail, 'first 🙂\nsecond\n'); assert.notEqual(grown.streamId, first.streamId);
  have[have.length - 1] = `${c.id}~${grown.streamId}~${grown.logOffset}`;
  assert.equal((await read()).logTail, '');
  fs.writeFileSync(file, 'replacement\n');
  const replaced = await read();
  assert.equal(replaced.logTail, 'replacement\n'); assert.notEqual(replaced.streamId, grown.streamId);
  fs.unlinkSync(file);
  const missing = await read();
  assert.equal(missing.logTail, ''); assert.notEqual(missing.streamId, replaced.streamId);
  for (const have of [[], {}, 1, null]) assert.equal((await api(app, 'POST', '/api/state', { have })).status, 400);
  assert.equal((await api(app, 'POST', '/api/state', { have: 'id~disk~1,'.repeat(10000) + 'extra~disk~1' })).status, 400);
  assert.equal((await api(app, 'POST', '/api/state', { have: '' }, 'wrong')).status, 401);
});

test('timelineSince returns only cards with events after the cursor and marks evicted history', async t => {
  const app = harness(t), changed = app.add('timeline-delta');
  for (let i = 0; i < 100; i++) app.store.challenges.push(app.newChallenge('web', 'quiet-' + i));
  const first = await api(app, 'GET', '/api/state?logs=0');
  app.setStatus(changed, changed.status, 'delta-event');
  const deltaUrl = '/api/state?logs=0&timelineSince=' + first.body.timelineAt;
  const delta = await api(app, 'GET', deltaUrl);
  assert.deepEqual(delta.body.challenges.map(c => c.id), [changed.id]);
  assert.equal(delta.body.stats.total, 101, 'filtered event reads preserve full state totals');
  assert.deepEqual(delta.body.challenges[0].timeline.map(e => e.event), ['delta-event']);
  const emptyDelta = await api(app, 'GET', '/api/state?logs=0&timelineSince=' + Number.MAX_SAFE_INTEGER);
  assert.deepEqual(emptyDelta.body.challenges, [], 'a cursor after all events does not serialize challenge snapshots');
  assert.equal(emptyDelta.body.stats.total, 101, 'an empty event delta still reports global state statistics');
  assert.equal((await api(app, 'GET', '/api/state?logs=0&timelineSince=invalid')).status, 400);

  const cursor = delta.body.timelineAt;
  for (let i = 0; i < 130; i++) app.setStatus(changed, changed.status, 'overflow-' + i);
  const overflow = await api(app, 'GET', '/api/state?logs=0&timelineSince=' + cursor);
  assert.equal(overflow.body.challenges[0].timeline.length, 120);
  assert.equal(overflow.body.challenges[0].timelineTruncated, true);
});

test('large state responses yield while preserving paired streaming snapshots', async t => {
  let reads = 0, beforeYield = 0, scheduled = false;
  const app = harness(t, { fs: { ...fs, statSync(file, ...args) {
    if (String(file).endsWith('session.log')) {
      reads++;
      if (!scheduled) { scheduled = true; setImmediate(() => { beforeYield = reads; }); }
    }
    return fs.statSync(file, ...args);
  } } });
  for (let i = 0; i < 160; i++) app.store.challenges.push({ ...app.newChallenge('web', 'yield-' + i), status: 'idle' });
  const c = app.add('tracked-snapshot'); await app.dispatchChallenge(c, true); app.appendDelta(c, 'paired 🙂');
  const response = await api(app, 'GET', '/api/state');
  assert.equal(response.status, 200); assert.equal(response.body.challenges.length, 161);
  assert.ok(beforeYield > 0 && beforeYield < 160, `disk reads before first yield: ${beforeYield}`);
  const card = response.body.challenges.find(card => card.id === c.id), s = app.sessions.get(c.sessionId);
  assert.equal(card.logTail, s.rb.tail(8000)); assert.equal(card.logOffset, s.rb.total); assert.equal(card.streamId, s.streamId);
});

test('live state log tails never begin with half of a Unicode surrogate pair', async t => {
  const app = harness(t), c = app.add('surrogate-state-tail');
  await app.dispatchChallenge(c, true);
  app.appendDelta(c, '🙂' + 'x'.repeat(7999));
  const card = (await api(app, 'GET', '/api/state')).body.challenges[0];
  assert.equal(card.logTail, 'x'.repeat(7999));
});

for (const phase of ['session/read', 'session/setModel', 'session/setMode', 'session/send'])
test('native BUSY during ' + phase + ' rolls back and permits a single retry after draining', async t => {
  const app = harness(t), c = app.add('native-busy'), original = app.zc.req;
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  app.zc.desktop = { subscribed: new Set([c.sessionId]) };
  let busy = true, attempts = 0, delivered = 0;
  app.zc.req = async (method, params) => {
    if (busy && method === phase && method !== 'session/send') throw Object.assign(new Error('not sent'), { code: 'BUSY', status: 503 });
    if (method === 'session/send') {
      attempts++;
      if (busy && phase === method) throw Object.assign(new Error('not sent'), { code: 'BUSY', status: 503 });
      delivered++;
    }
    return original(method, params);
  };
  await assert.rejects(app.feedChallenge(c, 'fixture message'), error => error.status === 503 && !error.deliveryUncertain);
  assert.equal(c.status, 'idle'); assert.equal(app.sessions.get(c.sessionId).turnOpen, false); assert.equal(delivered, 0);
  busy = false; await app.feedChallenge(c, 'fixture message');
  assert.equal(attempts, phase === 'session/send' ? 2 : 1); assert.equal(delivered, 1); assert.equal(c.status, 'running');
});

test('state admission bounds incomplete readers and releases them after disconnect', async t => {
  const app = harness(t);
  await api(app, 'GET', '/api/state');
  let admitted = 0;
  app.server.on('request', req => { if (req.method === 'POST' && req.url === '/api/state') admitted++; });
  const pending = Array.from({ length: 16 }, () => delayedBody(app, 'POST', '/api/state', '{"have":"'));
  const settled = Promise.allSettled(pending.map(item => item.response));
  try {
    for (let i = 0; i < 100 && admitted < 16; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(admitted, 16);
    assert.equal((await api(app, 'GET', '/api/state')).status, 503);
    assert.equal((await api(app, 'GET', '/favicon.ico')).status, 204, 'control endpoints keep serving');
  } finally { for (const item of pending) item.request.destroy(); await settled; }
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await api(app, 'GET', '/api/state')).status, 200);
});

test('token reset immediately releases incomplete old-token state readers', async t => {
  const app = harness(t); await api(app, 'GET', '/api/state');
  let admitted = 0;
  app.server.on('request', req => { if (req.method === 'POST' && req.url === '/api/state') admitted++; });
  const pending = Array.from({ length: 16 }, () => delayedBody(app, 'POST', '/api/state', '{"have":"'));
  const settled = Promise.allSettled(pending.map(item => item.response));
  try {
    for (let i = 0; i < 100 && admitted < 16; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(admitted, 16);
    assert.equal((await api(app, 'POST', '/api/config/reset-token')).status, 200);
    assert.equal((await api(app, 'GET', '/api/state')).status, 200);
  } finally { for (const item of pending) item.request.destroy(); await settled; }
});

for (const logText of ['log line\n'.repeat(10000), 'p'.repeat(60000) + '🙂' + 'x'.repeat(7999)])
test('released terminal trackers preserve stream identity including Unicode tail boundaries ' + logText.length, async t => {
  const app = harness(t), c = app.add('release-stream');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  app.appendDelta(c, logText); app.setStatus(c, 'failed');
  const live = (await api(app, 'GET', '/api/state')).body.challenges[0];
  app.flushAllLogs(); app.flushAllLogs();
  assert.equal(app.sessions.has(c.sessionId), false);
  const disk = (await api(app, 'GET', '/api/state')).body.challenges[0];
  assert.equal(disk.streamId, live.streamId); assert.equal(disk.logOffset, live.logOffset);
  assert.equal(disk.logTail, live.logTail.replace(/^[\uDC00-\uDFFF]/, ''));
  assert.equal((await api(app, 'POST', '/api/state', { have: `${c.id}~${live.streamId}~${live.logOffset}` })).body.challenges[0].logTail, '');
  fs.appendFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'external append\n');
  const changed = (await api(app, 'GET', '/api/state')).body.challenges[0];
  assert.notEqual(changed.streamId, live.streamId); assert.ok(changed.logTail.endsWith('external append\n'));
});

test('large state stops building on disconnect or token revocation and releases capacity', async t => {
  let reads = 0, revoke = false;
  const app = harness(t, { fs: { ...fs, statSync(file, ...args) {
    if (String(file).endsWith('session.log')) {
      reads++;
      if (revoke) { revoke = false; app.store.config.token = ''; }
    }
    return fs.statSync(file, ...args);
  } } });
  for (let i = 0; i < 1000; i++) app.store.challenges.push({ ...app.newChallenge('web', 'cancel-' + i), status: 'idle' });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const token = app.store.config.token;
  const request = abort => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: app.server.address().port, path: '/api/state',
      headers: { Authorization: 'Bearer ' + token } }, res => {
      res.on('data', () => { if (abort) req.destroy(); });
      res.on('error', () => {}); res.on('close', resolve);
    });
    req.on('error', reject);
  });
  await request(true); await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(reads < 1000, `disconnect performed ${reads} disk reads`);
  reads = 0; revoke = true;
  await request(false);
  assert.ok(reads > 0 && reads < 1000, `revoked reader performed ${reads} disk reads`);
  app.store.config.token = token;
  assert.equal((await api(app, 'HEAD', '/api/state')).status, 200);
});

test('restarted state cannot trigger stale correction before reconcile finishes', t => {
  const app = harness(t);
  const c = app.add('last-run');
  c.sessionId = 'sess_last'; c.status = 'running';
  c._reconciledAt = Date.now() - 3600000;
  app.store._save('challenges.json', app.store.challenges);
  assert.ok(JSON.parse(fs.readFileSync(path.join(app.root, 'data', 'challenges.json'), 'utf8'))[0]._reconciledAt !== undefined);

  app.store.load(); // 模拟重启读盘
  const reloaded = app.store.challenges[0];
  assert.equal(reloaded._reconciledAt, undefined, 'runtime-only fields must not survive a restart');

  // correctStaleRunning 的 30s 首轮可能先于 reconcile(死会话最坏 3x15s 重试)到达:
  // 未见 reconcile 盖章的卡片不允许被降级
  app.correctStaleRunning();
  assert.equal(reloaded.status, 'running');
});

test('reconcile stamps its jobs before slow subscribe retries begin', async t => {
  const app = harness(t);
  const c = app.add('slow-reconcile');
  c.sessionId = 'sess_slow'; c.status = 'running';
  let gate;
  const blocked = new Promise(r => gate = r);
  const original = app.zc.req;
  app.zc.req = async (...args) => { await blocked; return original(...args); };
  const run = app.reconcile();
  app.correctStaleRunning(); // 对账仍在 subscribe 重试中
  assert.equal(c.status, 'running', 'stale correction must not fire mid-reconcile');
  assert.ok(c._reconciledAt > 0);
  gate();
  await run;
  assert.equal(c.status, 'running'); // stub 的 subscribe 成功:对账恢复跟踪,不降级
  assert.ok(app.sessions.has('sess_slow'));
});

test('updating the flag regex rebuilds detection for tracked sessions', async t => {
  const app = harness(t);
  const c = app.add('regex-hot');
  await app.dispatchChallenge(c, true);
  assert.equal((await api(app, 'PUT', '/api/config', { flagRegex: 'CTF\\{[^}]+\\}' })).status, 200);
  app.appendDelta(c, 'CTF{hot_switch}\n');
  assert.ok(c.timeline.some(e => e.event === 'candidate' && e.note === 'CTF{hot_switch}'),
    'the new regex must apply to already tracked sessions without a redispatch');
});

test('a full queue accepts tasks without a connectivity precheck', async t => {
  const app = harness(t);
  app.store.config.maxConcurrent = 1;
  const first = app.add('occupy'), second = app.add('queued-no-precheck');
  await app.dispatchChallenge(first, true); app.turnStarted(first);
  let prechecks = 0; const original = app.zc.req;
  app.zc.req = async (method, ...args) => { if (method === 'provider/testModelConnectivity') prechecks++; return original(method, ...args); };
  assert.equal((await app.dispatchChallenge(second, false)).queued, true);
  app.zc.req = original;
  assert.equal(second.status, 'queued');
  assert.equal(prechecks, 0);
});

test('the console page ships clickjacking and referrer hardening headers', async t => {
  const app = harness(t);
  const pageFile = path.join(app.root, 'console.html');
  fs.copyFileSync(path.join(__dirname, '..', 'console.html'), pageFile);
  const first = await api(app, 'GET', '/');
  assert.equal(first.status, 200);
  assert.equal(first.headers['x-frame-options'], 'DENY');
  assert.equal(first.headers['referrer-policy'], 'no-referrer');
  assert.ok(first.body.includes('<!DOCTYPE html>'));
  // The page is one document: console.html with its web/ stylesheet and scripts inlined, each script named for devtools.
  assert.ok(!/<script src=|<link rel="stylesheet"/.test(first.body) && first.body.includes('//# sourceURL=web/main.js') && first.body.includes('<style>'));
  assert.equal((await api(app, 'GET', '/')).body, first.body); // mtime 未变走缓存
  fs.appendFileSync(path.join(app.root, 'web', 'main.js'), '// edited part\n');
  fs.utimesSync(path.join(app.root, 'web', 'main.js'), new Date(), new Date(Date.now() + 5000));
  assert.ok((await api(app, 'GET', '/')).body.includes('// edited part'), 'editing any part refreshes the cached page');
  fs.writeFileSync(pageFile, first.body.replace('<title>', '<title>改'));
  assert.ok((await api(app, 'GET', '/')).body.includes('<title>改')); // mtime 变更后重读
});

test('untracked log tails refresh when the file grows on disk', async t => {
  const app = harness(t), c = app.add('tail-cache');
  const logPath = path.join(app.root, 'tasks', c.dir, 'session.log');
  const read = async () => (await api(app, 'GET', '/api/state')).body.challenges.find(x => x.id === c.id).logTail;
  fs.writeFileSync(logPath, 'first\n');
  assert.equal(await read(), 'first\n');
  fs.appendFileSync(logPath, 'second\n');
  assert.equal(await read(), 'first\nsecond\n');
});

test('disk log tail cache bounds memory and skips rereads for synced clients', async t => {
  let readBytes = 0;
  const openFiles = new Map();
  const app = harness(t, { fs: { ...fs,
    openSync(file, ...args) { const fd = fs.openSync(file, ...args); openFiles.set(fd, String(file)); return fd; },
    readSync(fd, ...args) { const count = fs.readSync(fd, ...args); if (openFiles.get(fd)?.endsWith('session.log')) readBytes += count; return count; },
    closeSync(fd) { try { return fs.closeSync(fd); } finally { openFiles.delete(fd); } },
  } });
  for (let i = 0; i < 80; i++) {
    const c = app.add('bounded-tail-' + i);
    fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'x'.repeat(8000));
  }
  const full = await api(app, 'GET', '/api/state');
  const cachedChars = [...app.logTailCache.values()].reduce((sum, entry) => sum + (entry.tail?.length || 0), 0);
  assert.ok(cachedChars <= 256 * 1024, `cached tails must stay below 256 Ki characters, got ${cachedChars}`);
  const have = full.body.challenges.map(c => `${c.id}~${c.streamId}~${c.logOffset}`).join(',');
  const beforeSync = readBytes;
  const synced = await api(app, 'POST', '/api/state', { have });
  assert.ok(synced.body.challenges.every(c => c.logTail === ''));
  assert.equal(readBytes, beforeSync, 'evicted tails for synced clients must not be read again');
  const first = full.body.challenges[0];
  const staleHave = full.body.challenges.slice(1).map(c => `${c.id}~${c.streamId}~${c.logOffset}`)
    .concat(`${first.id}~${first.streamId}~${first.logOffset - 1}`).join(',');
  const beforeStale = readBytes;
  const stale = await api(app, 'POST', '/api/state', { have: staleHave });
  assert.equal(stale.body.challenges.find(c => c.id === first.id).logTail, 'x'.repeat(8000));
  assert.equal(readBytes, beforeStale + 8000, 'only a stale client needs the evicted tail reread');
});

test('cold state reads only enough disk bytes to reconstruct the full log tail', async t => {
  let readBytes = 0;
  const openFiles = new Map();
  const app = harness(t, { fs: { ...fs,
    openSync(file, ...args) { const fd = fs.openSync(file, ...args); openFiles.set(fd, String(file)); return fd; },
    readSync(fd, ...args) { const count = fs.readSync(fd, ...args); if (openFiles.get(fd)?.endsWith('session.log')) readBytes += count; return count; },
    closeSync(fd) { try { return fs.closeSync(fd); } finally { openFiles.delete(fd); } },
  } });
  const c = app.add('cold-log-tail'), content = '🙂'.repeat(12000);
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), content);
  const state = (await api(app, 'GET', '/api/state')).body.challenges.find(card => card.id === c.id);
  assert.equal(state.logTail, content.slice(-8000).replace(/^[\uDC00-\uDFFF]/, ''));
  assert.equal(readBytes, 24003, 'the cold tail read should cover 8000 UTF-16 code units plus a UTF-8 boundary');
});

// --- flag 后自动收尾 ---

test('a confirmed flag auto-feeds a writeup request once the turn goes idle', async t => {
  const app = harness(t), c = app.add('auto-wp');
  await app.dispatchChallenge(c, true);
  const sends = []; const original = app.zc.req;
  app.zc.req = async (method, params) => { if (method === 'session/send') sends.push(params.content); return original(method, params); };
  appendAccepted(app, c, 'FLAG: flag{got_it}\n'); // flag 确认,回合仍开着
  assert.equal(c.status, 'solved');
  assert.equal(sends.length, 0, 'must not feed the writeup request while the turn is still open');
  app.turnCompleted(c); // 回合自然结束 → 自动派发 WP 收尾
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends.length, 1);
  assert.ok(sends[0].includes('writeup.md'), 'feed must ask for writeup.md');
  assert.ok(sends[0].includes(path.join(app.root, 'tasks', c.dir)));
  assert.ok(sends[0].includes('artifacts/'));
  assert.equal(c.wpFed, true);
  assert.equal(c.status, 'solved'); // Writeup runs without changing the operator verdict.
  assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
  app.turnCompleted(c); // WP 回合结束,不得二次派发
  assert.equal(sends.length, 1);
});

test('automatic writeup can be disabled without changing verified flag handling', async t => {
  const app = harness(t), c = app.add('manual-writeup');
  assert.equal((await api(app, 'PUT', '/api/config', { autoWriteup: 'false' })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/config', { autoWriteup: false })).status, 200);
  assert.equal((await api(app, 'GET', '/api/state')).body.config.autoWriteup, false);
  await app.dispatchChallenge(c, true);
  let sends = 0; const original = app.zc.req;
  app.zc.req = async (method, params) => { if (method === 'session/send') sends++; return original(method, params); };
  appendAccepted(app, c, 'FLAG: result{verified}\n'); app.turnCompleted(c);
  assert.equal(c.status, 'solved'); assert.equal(c.flag, 'result{verified}');
  assert.equal(sends, 0); assert.equal(c.wpFed, false);
});

test('local process death during a writeup preserves the solved result', async t => {
  const app = harness(t), c = app.add('local-writeup-death');
  await app.dispatchChallenge(c, true);
  appendAccepted(app, c, 'FLAG: result{fixture_verified}\n');
  app.turnCompleted(c);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.status, 'solved');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
  app.zc.down = true; app.zc.onDeath();
  assert.equal(c.flag, 'result{fixture_verified}');
  assert.equal(c.status, 'solved');
  assert.ok(c.timeline.some(event => event.event === 'proc-dead'));
});

test('automatic writeup retains its latch after a timeout with delivered output', async t => {
  const app = harness(t), c = app.add('delivered-writeup-timeout'), original = app.zc.req;
  await app.dispatchChallenge(c, true);
  let sends = 0;
  app.zc.req = async (method, params) => {
    if (method === 'session/send') {
      sends++; app.appendDelta(c, 'writeup output before acknowledgement\n');
      throw { code: 'TIMEOUT', message: 'fixture late acknowledgement timeout' };
    }
    return original(method, params);
  };
  appendAccepted(app, c, 'FLAG: result{writeup_timeout}\n'); app.turnCompleted(c);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.wpFed, true); assert.equal(c.status, 'solved');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
  app.turnCompleted(c); await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends, 1); assert.equal(c.status, 'solved');
});

test('automatic writeup with an ambiguous acknowledgement requires an explicit retry', async t => {
  const app = harness(t), c = app.add('undelivered-writeup'), original = app.zc.req;
  await app.dispatchChallenge(c, true);
  let sends = 0;
  app.zc.req = async (method, params) => {
    if (method === 'session/send') {
      if (++sends === 1) throw { code: 'TIMEOUT', message: 'fixture no delivery' };
    }
    return original(method, params);
  };
  appendAccepted(app, c, 'FLAG: result{writeup_retry}\n'); app.turnCompleted(c);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.wpFed, true); assert.equal(c.status, 'solved');
  assert.equal(c.pendingAction.status, 'uncertain');
  app.autoWriteup(c); await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends, 1);
  const beforeRetry = app.zc.req;
  app.zc.req = async (method, params) => method === 'session/messages' ? { result: { messages: [] } } : beforeRetry(method, params);
  assert.equal((await api(app, 'POST', `/api/challenges/${c.id}/action`, { action: 'retry', sessionId: c.sessionId, revision: c.verdictRevision })).status, 200);
  await tick();
  assert.equal(sends, 2); assert.equal(c.wpFed, true);
});

test('writeup configuration notifications followed by timeout do not count as prompt delivery', async t => {
  const app = harness(t), c = app.add('writeup-config-timeout'), original = app.zc.req;
  await app.dispatchChallenge(c, true);
  let sends = 0;
  app.zc.req = async (method, params) => {
    if (method === 'session/setModel') app.zc.notifyHandler({ method: 'state.updated', params: { sessionId: c.sessionId, reason: 'model_changed' } });
    if (method === 'session/setMode') throw { code: 'TIMEOUT', message: 'fixture settings timeout' };
    if (method === 'session/send') sends++;
    return original(method, params);
  };
  appendAccepted(app, c, 'FLAG: result{config_timeout}\n'); app.turnCompleted(c); await tick();
  assert.equal(sends, 0); assert.equal(c.status, 'solved'); assert.equal(c.wpFed, false);
});

for (const delivered of [false, true]) test(`writeup send timeout after configuration ${delivered ? 'keeps a completed turn' : 'waits for receipt verification'}`, async t => {
  const app = harness(t), c = app.add('writeup-send-timeout-' + delivered), original = app.zc.req;
  await app.dispatchChallenge(c, true);
  let sends = 0;
  app.zc.req = async (method, params) => {
    if (method === 'session/setModel') app.zc.notifyHandler({ method: 'state.updated', params: { sessionId: c.sessionId, reason: 'model_changed' } });
    if (method === 'session/send' && ++sends === 1) {
      if (delivered) { app.appendDelta(c, 'completed writeup before acknowledgement\n'); app.turnCompleted(c); }
      throw { code: 'TIMEOUT', message: 'fixture send acknowledgement timeout' };
    }
    return original(method, params);
  };
  appendAccepted(app, c, 'FLAG: result{send_timeout}\n'); app.turnCompleted(c); await tick();
  assert.equal(c.status, 'solved'); assert.equal(c.wpFed, true);
  assert.equal(c.pendingAction.status, delivered ? 'sent' : 'uncertain');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
  app.autoWriteup(c); await tick();
  assert.equal(sends, 1); assert.equal(c.wpFed, true);
});

test('verified external completion during continuation settings still schedules writeup once', async t => {
  const app = harness(t), c = app.add('external-config-finish'), original = app.zc.req, gate = deferred();
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  let settings = 0; const sent = [];
  app.zc.req = async (method, params) => {
    if (method === 'session/setMode' && ++settings === 1) return gate.promise;
    if (method === 'session/send') sent.push(params.content);
    return original(method, params);
  };
  const feeding = app.feedChallenge(c, 'manual prompt must not be sent');
  app.turnStarted(c); appendAccepted(app, c, 'FLAG: result{external_finish}\n'); app.turnCompleted(c);
  gate.resolve({ result: {} }); await feeding; await tick();
  assert.equal(sent.length, 1); assert.match(sent[0], /^控制台收尾指令/); assert.equal(c.wpFed, true);
});

for (const executor of ['local', 'srv1']) {
  test('automatic writeup waits for attachment uploads on ' + executor, async t => {
    const app = executor === 'local' ? harness(t) : remoteHarness(t);
    const c = app.add('writeup-upload-' + executor); c.executor = executor;
    const dispatching = app.dispatchChallenge(c, true);
    const run = executor === 'local' ? null : await app.drainUntilRun();
    await dispatching;
    if (run) run.proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'eng-upload' }) + '\n');
    await api(app, 'GET', '/api/state');
    const upload = delayedBody(app, 'PUT', `/api/challenges/${c.id}/attachments?name=extra.bin`, 'partial');
    await tick(); await tick();
    appendAccepted(app, c, 'FLAG: result{upload}\n');
    if (run) { run.proc.closed = true; run.proc.emit('close', 0, null); }
    else app.turnCompleted(c);
    await tick();
    const startedDuringUpload = c.wpFed;
    upload.request.end(' complete'); assert.equal(await upload.response, 200);
    assert.equal(startedDuringUpload, false, 'cleanup must wait for all attachment bytes');
    if (run) await app.drainUntilRun();
    await tick();
    assert.equal(c.wpFed, true); assert.equal(c.status, 'solved');
    assert.equal(app.sessions.get(c.sessionId).turnOpen, true);
  });
}

test('automatic writeup restores its latch when continuation fails before a turn starts', async t => {
  const app = harness(t), c = app.add('writeup-unavailable');
  await app.dispatchChallenge(c, true);
  appendAccepted(app, c, 'FLAG: result{unavailable}\n');
  app.zc.down = true;
  app.turnCompleted(c);
  app.zc.down = false;
  c.executor = 'missing';
  app.autoWriteup(c);
  await tick();
  assert.equal(c.wpFed, false);
});

test('finishing an upload cannot restart an explicitly stopped writeup', async t => {
  const app = harness(t), c = app.add('stopped-upload-writeup');
  await app.dispatchChallenge(c, true);
  await api(app, 'GET', '/api/state');
  const upload = delayedBody(app, 'PUT', `/api/challenges/${c.id}/attachments?name=extra.bin`, 'partial');
  await tick(); await tick();
  appendAccepted(app, c, 'FLAG: result{stopped_upload}\n'); app.turnCompleted(c);
  await app.stopChallenge(c);
  upload.request.end(' complete'); assert.equal(await upload.response, 200);
  await tick();
  assert.equal(c.status, 'failed'); assert.equal(c.wpFed, false);
});

test('late automatic writeup failures cannot reset a newer same-session turn latch', async t => {
  const app = harness(t), c = app.add('same-session-writeup-latch'), original = app.zc.req, release = deferred();
  await app.dispatchChallenge(c, true);
  let writeups = 0;
  app.zc.req = async (method, params) => {
    if (method === 'session/send' && params.content.startsWith('控制台收尾指令')) { writeups++; return release.promise; }
    return original(method, params);
  };
  appendAccepted(app, c, 'FLAG: result{same_session_writeup}\n'); app.turnCompleted(c);
  await new Promise(resolve => setImmediate(resolve));
  app.turnStarted(c); app.turnCompleted(c); await app.feedChallenge(c, 'manual continuation');
  release.resolve({ error: { message: 'fixture old writeup failed' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.wpFed, true);
  app.turnCompleted(c); await new Promise(resolve => setImmediate(resolve));
  assert.equal(writeups, 1);
});

test('redispatch resets the flag and the auto-writeup latch', async t => {
  const app = harness(t), c = app.add('redispatch-wp');
  await app.dispatchChallenge(c, true);
  appendAccepted(app, c, 'FLAG: flag{first}\n');
  app.turnCompleted(c);
  assert.equal(c.wpFed, true);
  await new Promise(resolve => setImmediate(resolve));
  await app.stopChallenge(c);
  await app.dispatchChallenge(c, true); // 重新派发 = 新会话新 flag
  assert.equal(c.flag, null);
  assert.equal(c.wpFed, false);
});

test('late automatic writeup responses cannot change a newly dispatched session', async t => {
  for (const failed of [false, true]) {
    const app = harness(t), c = app.add('late-writeup-' + failed), gate = deferred();
    await app.dispatchChallenge(c, true);
    const oldSid = c.sessionId, original = app.zc.req;
    app.zc.req = async (method, params) => {
      if (method === 'session/send' && params.sessionId === oldSid) {
        await gate.promise;
        if (failed) return { error: { message: 'fixture old writeup rejected' } };
      }
      return original(method, params);
    };
    appendAccepted(app, c, 'FLAG: result{old_writeup}\n'); app.turnCompleted(c);
    await new Promise(resolve => setImmediate(resolve));
    await app.stopChallenge(c); await app.dispatchChallenge(c, true);
    appendAccepted(app, c, 'FLAG: result{new_writeup}\n'); app.turnCompleted(c);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.wpFed, true);
    const count = c.timeline.filter(entry => entry.event === 'auto-wp').length;
    gate.resolve(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.wpFed, true, 'an old failure cannot reset the new writeup latch');
    assert.equal(c.timeline.filter(entry => entry.event === 'auto-wp').length, count,
      'an old success cannot add an event to the new session');
  }
});



test('terminal sessions release their ring buffer while idle ones are kept', async t => {
  const app = harness(t), c = app.add('release-me'), idle = app.add('keep-idle');
  assert.equal((await api(app, 'PUT', '/api/config', { autoWriteup: false })).status, 200);
  c.sessionId = 'sess_release'; c.status = 'running';
  app.sessions.set(c.sessionId, { challengeId: c.id, rb: { push() {} }, flagwin: app.makeFlagWindow('flag\{[^}]+\}'), turnOpen: true });
  app.appendDelta(c, 'working\n');
  c.flag = 'flag{x}';
  app.turnCompleted(c, null); // solved + 回合结束 → setStatus 打 _releasable 标记
  assert.equal(c.status, 'solved');
  assert.ok(app.sessions.has('sess_release'), '标记后等 flush tick,不立即删除');
  app.flushAllLogs();
  assert.equal(app.sessions.has('sess_release'), false, '终态条目应在 flush tick 释放');
  // idle 是待续喂活跃态,条目保留
  idle.sessionId = 'sess_idle'; idle.status = 'running';
  app.sessions.set('sess_idle', { challengeId: idle.id, rb: { push() {} }, flagwin: app.makeFlagWindow('flag\{[^}]+\}'), turnOpen: true, seenEventAt: Date.now() });
  app.turnCompleted(idle, null); // 无 flag → idle
  assert.equal(idle.status, 'idle');
  app.flushAllLogs();
  assert.ok(app.sessions.has('sess_idle'), 'idle 条目保留供快照与续喂');
  // 释放后的终态卡仍可续喂:trackSession 从磁盘日志重建
  await app.feedChallenge(c, '一句话续喂');
  assert.equal(c.status, 'running');
  assert.ok(app.sessions.has('sess_release'));
});

for (const ending of ['solved', 'stopped', 'process-death']) test(`periodic log retries release ${ending} session memory after recovery`, async t => {
  let failWrites = false;
  const app = harness(t, { fs: { ...fs, openSync(file, ...args) {
    if (failWrites && path.basename(file) === 'session.log') throw new Error('fixture disk failure');
    return fs.openSync(file, ...args);
  } } });
  const c = app.add('retry-release-' + ending);
  app.store.config.autoWriteup = false;
  await app.dispatchChallenge(c, true);
  app.appendDelta(c, 'durable output\n');
  failWrites = true;
  if (ending === 'solved') { c.flag = 'fixture-result'; app.turnCompleted(c); }
  else if (ending === 'stopped') await app.stopChallenge(c);
  else { app.zc.down = true; app.zc.onDeath(); }
  assert.ok(app.sessions.get(c.sessionId)?.logBuf, 'failed writes must retain unsaved output');
  failWrites = false;
  await new Promise(resolve => setTimeout(resolve, 225));
  app.flushAllLogs(); app.flushAllLogs();
  assert.match(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'utf8'), /durable output/);
  assert.equal(app.sessions.has(c.sessionId), false, 'the recovered terminal tracker must be freed');
});

test('suspect channel catches flags split across streaming deltas', t => {
  const app = harness(t);
  // Test stream boundaries with the built-in rule; regex-check covers timed custom rules.
  const win = app.makeFlagWindow(app.store.config.flagRegex);
  const flat = hits => [...hits].map(hit => hit.kind + ':' + hit.value);
  // 完整匹配恰好结束于增量末尾,再跨界拼接出新的 flag:两个都必须检出且只报一次
  // (vm 沙箱返回的对象原型与主 realm 不同,只能比较标量,不能对返回数组 deepEqual)
  assert.deepEqual(flat(win.feed('x'.repeat(1500) + 'flag{done}')), ['suspect:flag{done}']);
  assert.deepEqual(flat(win.feed('flag{cro')), []);
  assert.deepEqual(flat(win.feed('ss}\n' + 'y'.repeat(600))), ['suspect:flag{cross}']);
  assert.deepEqual(flat(win.feed('again flag{done} tail')), [], '重复命中由 Set 去重');
});

test('a card that goes running after reconcile is reclaimed once its events stop', t => {
  const app = harness(t);
  app.store._reconciledAt = Date.now();
  const late = app.add('late-running'), live = app.add('live-running');
  const seed = (c, silenceMs) => {
    c.sessionId = 'sess_' + c.dir; c.status = 'running';
    app.sessions.set(c.sessionId, { rb: { push() {} }, flagwin: app.makeFlagWindow('nope'), turnOpen: false, seenEventAt: Date.now() - silenceMs });
  };
  seed(late, 200000); seed(live, 1000);
  app.correctStaleRunning();
  assert.equal(late.status, 'idle', 'a card dispatched after reconcile must not hold a slot forever');
  assert.equal(live.status, 'running', 'recent events still prove liveness');
});

test('no stale correction happens before the first reconcile completes', t => {
  const app = harness(t);
  const c = app.add('pre-reconcile');
  c.sessionId = 'sess_pre'; c.status = 'running';
  app.sessions.set(c.sessionId, { rb: { push() {} }, flagwin: app.makeFlagWindow('nope'), turnOpen: false, seenEventAt: Date.now() - 3600000 });
  app.correctStaleRunning();
  assert.equal(c.status, 'running', 'reconcile has not stamped this process yet');
  app.store._reconciledAt = Date.now();
  app.correctStaleRunning();
  assert.equal(c.status, 'idle');
});

test('redispatch drops the previous session from the hot index', async t => {
  const app = harness(t), c = app.add('redispatch-index');
  await app.dispatchChallenge(c, true);
  const first = c.sessionId;
  app.turnCompleted(c);
  app.sidIndex.set(first, c);
  await app.dispatchChallenge(c, true);
  assert.notEqual(c.sessionId, first, 'redispatch must create a new session');
  assert.equal(app.sidIndex.has(first), false, 'a dead session can never emit again, so its entry must go');
  assert.equal(app.challengeBySession(first), undefined);
});

test('attachment uploads above the configured limit are rejected without leaving files', async t => {
  const app = harness(t), c = app.add('upload-limit');
  app.store.config.maxUploadMB = 1;
  // 只发请求头、声明超限的长度:服务端凭声明当场拒绝并关闭连接,不读正文(真实超限是几个 GB)。
  // 把正文同时发出去的话,连接可能在应答被读到之前就被重置,并行跑时约八次失败一次
  if (!app.server.listening) await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const status = await new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: app.server.address().port, method: 'PUT', path: '/api/challenges/' + c.id + '/attachments?name=big.bin',
      headers: { Authorization: 'Bearer ' + app.store.config.token, 'Content-Length': 1024 * 1024 + 1 } }, response => { response.resume(); resolve(response.statusCode); request.destroy(); });
    request.on('error', reject); request.flushHeaders();
  });
  assert.equal(status, 413);
  assert.equal(fs.existsSync(path.join(app.root, 'tasks', c.dir, 'big.bin')), false);
  assert.deepEqual(fs.readdirSync(path.join(app.root, 'tasks', c.dir)).filter(name => name.includes('.upload-')), []);
  assert.equal(c.attachments.length, 0);
  assert.equal((await api(app, 'PUT', '/api/challenges/' + c.id + '/attachments?name=ok.bin', 'payload')).status, 200);
});

test('deleting a task keeps its directory unless purgeDir is requested', async t => {
  const app = harness(t);
  const create = title => api(app, 'POST', '/api/challenges', { title, boardId: 'web', desc: '', url: '', extra: {} });

  const kept = (await create('keep-dir')).body.challenge;
  await api(app, 'PUT', '/api/challenges/' + kept.id + '/attachments?name=evidence.bin', 'payload');
  assert.equal((await api(app, 'DELETE', '/api/challenges/' + kept.id)).status, 200);
  assert.ok(fs.existsSync(path.join(app.root, 'tasks', 'keep-dir', 'evidence.bin')), 'default keeps the task scene');
  const again = await create('keep-dir');
  assert.deepEqual([again.status, again.body.challenge.title, again.body.challenge.dir], [200, 'keep-dir', 'keep-dir (2)'], 'a kept scene never blocks the title; the new directory is numbered');
  assert.ok(fs.existsSync(path.join(app.root, 'tasks', 'keep-dir', 'evidence.bin')), 'the kept scene is untouched');

  const purged = (await create('purge-dir')).body.challenge;
  await api(app, 'PUT', '/api/challenges/' + purged.id + '/attachments?name=evidence.bin', 'payload');
  assert.ok(fs.existsSync(path.join(app.root, 'tasks', 'purge-dir')));
  assert.equal((await api(app, 'DELETE', '/api/challenges/' + purged.id + '?purgeDir=1')).status, 200);
  assert.equal(fs.existsSync(path.join(app.root, 'tasks', 'purge-dir')), false);
  assert.ok(fs.existsSync(path.join(app.root, 'tasks')), 'the tasks directory itself must survive');
  assert.equal((await create('purge-dir')).status, 200, 'the same title can be entered again after a purge');
});

test('a task directory redirected to a sibling task is rejected and never purged', async t => {
  const app = harness(t);
  const a = app.add('junction-a'), b = app.add('junction-b');
  fs.rmSync(path.join(app.root, 'tasks', a.dir), { recursive: true, force: true });
  fs.symlinkSync(path.join(app.root, 'tasks', b.dir), path.join(app.root, 'tasks', a.dir), 'junction');
  assert.equal((await api(app, 'PUT', '/api/challenges/' + a.id + '/attachments?name=evidence.bin', 'payload')).status, 403);
  assert.equal(fs.existsSync(path.join(app.root, 'tasks', b.dir, 'evidence.bin')), false);
  assert.equal((await api(app, 'DELETE', '/api/challenges/' + a.id + '?purgeDir=1')).status, 200);
  assert.ok(fs.existsSync(path.join(app.root, 'tasks', b.dir)), 'purge must never follow a junction into a sibling task');
});

test('flag detection keeps its dedupe sets bounded', t => {
  const app = harness(t), win = app.makeFlagWindow('flag\\{[^}]{1,64}\\}');
  for (let i = 0; i < 300; i++) win.feed('\nFLAG: flag{cap_' + i + '}\n');
  assert.equal(win.feed('\nFLAG: flag{cap_299}\n').length, 0, 'recent values stay deduped');
  const evicted = win.feed('\nFLAG: flag{cap_0}\n');
  assert.ok(evicted.some(hit => hit.kind === 'flag' && hit.value === 'flag{cap_0}'),
    'oldest entries are evicted, so the set cannot grow without bound');
});

test('restart backoff keeps growing while the child dies immediately', t => {
  const child = childFixture(), app = harness(t, { spawn: () => child });
  app.zc.wantUp = true;
  app.zc._spawnProc();
  child.emit('exit', 1, null);
  assert.equal(app.zc._backoff, 4000, 'first death doubles the 2s base');
  app.zc._spawnProc();
  child.emit('exit', 1, null);
  assert.equal(app.zc._backoff, 8000, 'an immediate death must not reset the backoff to the base');
});

test('desktop reconnect retries once per failure, reports an unchanged failure once and never doubles a live client', async t => {
  const app = harness(t), events = [];
  let retries = 0;
  app.sseClients.add({ writableLength: 0, write: raw => events.push(JSON.parse(raw.slice(6)).type) });
  app.zc.wantUp = true; app.zc._retryDesktop = () => retries++;
  // The fixture root has no desktop bridge module, so every attempt fails with the same reason.
  for (let i = 0; i < 3; i++) await app.zc._spawn();
  assert.equal(retries, 3, 'each failed attempt schedules exactly one retry');
  assert.equal(app.zc._backoff, 2000, 'cheap desktop attempts must not grow the process respawn backoff');
  assert.equal(app.zc.down, true); assert.match(app.zc.error, /无法连接 zcode 桌面/);
  assert.equal(events.filter(type => type === 'refresh').length, 1, 'an unchanged failure is broadcast once');
  assert.equal(fs.readFileSync(path.join(app.root, 'data', 'console-errors.log'), 'utf8').match(/桌面接入失败/g).length, 1);
  const live = app.zc.desktop = {}; app.zc.down = false;
  await app.zc._spawn();
  assert.equal(app.zc.desktop, live, 'a stale retry timer must not replace a live client');
  assert.equal(retries, 3); assert.equal(app.zc.down, false);
});

function rawGet(app, path) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port: app.server.address().port, path }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    request.on('error', reject);
  });
}

test('links carry a derived read-only token that opens only stream and download routes', async t => {
  const app = harness(t), c = app.add('link-token');
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'log body\n');
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const token = app.store.config.token;
  const state = await api(app, 'POST', '/api/state', {});
  const link = state.body.linkToken;
  assert.ok(link && link !== token, 'state publishes a distinct link token');
  assert.equal(await rawGet(app, `/api/challenges/${c.id}/log?token=` + encodeURIComponent(link)), 200, 'downloads accept the link token');
  assert.equal(await rawGet(app, '/api/state?token=' + encodeURIComponent(link)), 401, 'the link token cannot read full state');
  assert.equal(await rawGet(app, '/api/config?token=' + encodeURIComponent(link)), 401, 'the link token cannot read configuration');
  assert.equal(await rawGet(app, `/api/challenges/${c.id}/log?token=` + encodeURIComponent(token)), 401, 'the admin token never travels in a URL');
  assert.equal(await rawGet(app, '/api/state'), 401, 'no token at all is rejected');
  const write = await new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: app.server.address().port, method: 'POST',
      path: '/api/challenges?token=' + encodeURIComponent(link) }, res => { res.resume(); resolve([res.statusCode, res.headers.connection]); });
    request.on('error', reject); request.end('{"boardId":"web","title":"query-token-write"}');
  });
  assert.deepEqual(write, [401, 'close'], 'a link token cannot authorize writes and the unauthenticated connection is closed');
  assert.ok(!app.store.challenges.some(x => x.title === 'query-token-write'));
  const reset = await api(app, 'POST', '/api/config/reset-token');
  assert.ok(reset.body.linkToken && reset.body.linkToken !== link, 'rotating the token rotates the link token');
  assert.equal(await rawGet(app, `/api/challenges/${c.id}/log?token=` + encodeURIComponent(link)), 401);
});

test('an upload named as an 8.3 alias of an existing file is refused', { skip: process.platform !== 'win32' }, async t => {
  const app = harness(t), c = app.add('short-alias');
  const dir = path.join(app.root, 'tasks', c.dir), target = path.join(dir, 'meta.json');
  const original = fs.readFileSync(target, 'utf8');
  const short = require('node:child_process').execSync(`cmd /c for %I in ("${target}") do @echo %~snxI`, { encoding: 'utf8' }).trim();
  if (!short || short.toLowerCase() === 'meta.json') { t.skip('8.3 names are disabled on this volume'); return; }
  const response = await api(app, 'PUT', `/api/challenges/${c.id}/attachments?name=${encodeURIComponent(short)}`, 'overwrite');
  assert.equal(response.status, 400);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
});

test('the query token authenticates exactly like the bearer header', async t => {
  const app = harness(t);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const link = (await api(app, 'POST', '/api/state', {})).body.linkToken;
  assert.equal(await rawGet(app, '/api/stream?token=deadbeef'), 401, 'a wrong query token is rejected');
  const ok = await new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port: app.server.address().port, path: '/api/stream?token=' + encodeURIComponent(link) },
      res => { resolve(res.statusCode); res.destroy(); });
    request.on('error', error => error.code === 'ECONNRESET' ? null : reject(error));
  });
  assert.equal(ok, 200, 'EventSource authenticates with the link token');
});

test('a live SSE stream delivers events and forgets a closed client', async t => {
  const app = harness(t);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const chunks = [], link = (await api(app, 'POST', '/api/state', {})).body.linkToken;
  const request = http.get({ host: '127.0.0.1', port: app.server.address().port,
    path: '/api/stream?token=' + encodeURIComponent(link) }, res => {
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /text\/event-stream/);
    res.on('data', data => chunks.push(data.toString('utf8')));
  });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(app.sseClients.size, 1, 'the stream registers a client');
  app.sseSend({ type: 'probe', value: 1 });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.ok(chunks.join('').includes('data: {"type":"probe","value":1}'), 'events reach the browser');
  request.destroy();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(app.sseClients.size, 0, 'a closed client is dropped');
});

test('an uncaught exception flushes state before exiting', t => {
  const app = harness(t);
  app.store.challenges.push(app.add('crash-flush'));
  const crash = app.handlers.get('uncaughtException');
  assert.ok(crash, 'the crash handler is registered at startup');
  crash(new Error('boom'));
  assert.equal(app.process.exitCode, 1, 'a crash exits non-zero');
  const saved = JSON.parse(fs.readFileSync(path.join(app.root, 'data', 'challenges.json'), 'utf8'));
  assert.ok(saved.some(c => c.dir === 'crash-flush'), 'the debounce window is flushed to disk before exiting');
  assert.match(fs.readFileSync(path.join(app.root, 'data', 'console-errors.log'), 'utf8'), /未捕获异常[\s\S]*boom/, 'the crash is on record after the window is gone');
  const rejected = app.handlers.get('unhandledRejection');
  rejected(new Error('first rejection')); rejected(new Error('second rejection'));
  const log = fs.readFileSync(path.join(app.root, 'data', 'console-errors.log'), 'utf8');
  assert.ok(log.includes('first rejection') && !log.includes('second rejection'), 'rejections are recorded, at most one per ten seconds');
});

test('a listen failure reports the occupied port and exits', t => {
  const app = harness(t);
  const stateFile = path.join(app.root, 'data', 'challenges.json'), owned = fs.readFileSync(stateFile, 'utf8');
  app.add('second-instance-must-not-save');
  app.server.emit('error', Object.assign(new Error('listen EADDRINUSE: address already in use'), { code: 'EADDRINUSE' }));
  const text = app.output.map(parts => parts.join(' ')).join('\n');
  assert.match(text, /已被占用/, 'the operator gets an actionable message');
  assert.match(text, new RegExp(String(app.store.config.port)));
  assert.equal(fs.readFileSync(stateFile, 'utf8'), owned, 'a second instance must not write the state that the running console owns');
  assert.equal(app.process.exitCode, 1);
});

test('the ready callback starts the agent process and logs the access url', t => {
  const child = childFixture(), app = harness(t, { spawn: () => child });
  const listen = app.listen();
  assert.ok(listen && listen.cb, 'the lifecycle tail registers a listen callback');
  assert.equal(listen.port, app.store.config.port);
  listen.cb();
  assert.equal(app.zc.wantUp, true, 'the agent client is started once the port is bound');
  const text = app.output.map(parts => parts.join(' ')).join('\n');
  assert.match(text, /CTF 控制台已启动/);
  assert.match(text, /\?token=/);
});

// --- 执行器抽象(M1):路由层 + 分池并发闸 + 配置面 ---
const EXEC_CFG = { id: 'srv1', type: 'ssh', host: '192.0.2.10', user: 'ctf', keyPath: 'data/id_ctfops', engines: ['claude'], maxSlots: 1, remoteRoot: '~/ctf' };

test('paused remote engines keep their history but cannot start, resume, queue or probe', async t => {
  let probes = 0;
  const app = harness(t), c = app.add('paused-history'), mixed = app.add('paused-mixed');
  app.store.config.executors = [{ ...EXEC_CFG }, { ...EXEC_CFG, id: 'mixed', engines: ['claude', 'zcode'], remoteRoot: '/opt/ctf' }];
  for (const [card, executor] of [[c, 'srv1'], [mixed, 'mixed']]) {
    Object.assign(card, { executor, engine: 'claude', sessionId: 'r_old_' + executor, status: 'solved', flag: 'result{retained}',
      remoteSession: { id: 'old-engine-id', executor, engine: 'claude', dir: card.dir }, wpFed: true });
  }
  app.store._save('config.json', app.store.config); app.store._save('challenges.json', app.store.challenges); app.store.load();
  app.RemoteCliExecutor.prototype.probeAlive = async function () { probes++; this.down = false; };
  app.startupRemoteExecutors();
  assert.deepEqual([...app.remoteExecutors.keys()], ['mixed']);
  assert.equal(probes, 1, 'legacy-only hosts must not be probed');
  const state = (await api(app, 'GET', '/api/state')).body;
  assert.deepEqual(state.config.executors.map(e => [e.id, e.engines]), [['mixed', ['zcode']]]);
  assert.deepEqual(state.config.savedExecutors[0].engines, ['claude']);
  for (const original of [c, mixed]) {
    const card = app.store.challenges.find(x => x.id === original.id);
    assert.equal(card.sessionId, original.sessionId); assert.equal(card.flag, original.flag);
    const snapshot = state.challenges.find(x => x.id === card.id);
    assert.match(snapshot.executionPaused, /Claude|Codex|暂停/);
    assert.equal(snapshot.projectPath, card.executor === 'srv1' ? '~/ctf/' + card.dir : '/opt/ctf/' + card.dir);
    for (const [action, body] of [['dispatch', { force: true }], ['message', { text: 'resume' }]]) {
      const response = await api(app, 'POST', `/api/challenges/${card.id}/${action}`, body);
      assert.equal(response.status, 503); assert.match(response.body.error, /暂停/);
      assert.equal(card.sessionId, original.sessionId); assert.equal(card.flag, original.flag);
    }
    assert.equal((await api(app, 'PUT', `/api/challenges/${card.id}`, { desc: 'history annotation' })).status, 200);
    card.status = 'queued'; card.queuedFrom = 'solved';
  }
  app.startupRemoteExecutors();
  assert.equal(app.queue.length, 0, 'paused queues must restore the previous state');
  assert.ok(app.store.challenges.every(x => x.status === 'solved'));
  assert.equal((await api(app, 'POST', '/api/executors/srv1/probe', {})).status, 503);
  assert.equal((await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'legacy-new', executor: 'srv1' })).status, 503);
  assert.equal(app.store.challenges.length, 2);
});

for (const engine of ['claude', 'codex']) test(`paused ${engine} runs can still be stopped after saving configuration`, async t => {
  const app = harness(t), c = app.add('paused-stop-' + engine);
  await app.dispatchChallenge(c, true);
  const cfg = { ...EXEC_CFG, engines: ['claude', 'codex'] }, ex = new app.RemoteCliExecutor(cfg), proc = childFixture();
  Object.assign(c, { executor: cfg.id, engine });
  app.remoteExecutors.set(cfg.id, ex); ex.runs.set(c.id, { proc });
  assert.equal((await api(app, 'PUT', '/api/config', { executors: [cfg] })).status, 200);
  const result = await api(app, 'POST', `/api/challenges/${c.id}/stop`);
  assert.equal(result.status, 200);
  assert.equal(proc.killed, true); assert.equal(ex.runs.has(c.id), false);
  assert.equal(c.status, 'failed'); assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
  assert.equal((await api(app, 'POST', `/api/challenges/${c.id}/dispatch`, { force: true })).status, 503);
});

test('saving configuration removes paused queues immediately and leaves live and zcode turns intact', async t => {
  const app = harness(t), cfg = { ...EXEC_CFG, engines: ['claude', 'codex', 'zcode'], remoteRoot: '/opt/ctf' };
  const ex = new app.RemoteCliExecutor(cfg); app.remoteExecutors.set(cfg.id, ex);
  const events = [];
  app.sseClients.add({ destroyed: false, writableLength: 0, write: data => { events.push(data); return true; } });
  const cards = [];
  for (const [engine, prior] of [['claude', 'idle'], ['codex', 'solved']]) {
    const c = app.add('paused-queued-' + engine);
    Object.assign(c, { executor: cfg.id, engine, status: 'queued', sessionId: 'r_saved_' + engine,
      flag: prior === 'solved' ? 'result{kept}' : null });
    app.queue.push(c.id); cards.push(c);
  }
  const local = app.add('local-waiting'); local.status = 'queued'; app.queue.push(local.id); app.zc.down = true;
  const zcode = app.add('zcode-waiting');
  Object.assign(zcode, { executor: cfg.id, engine: 'zcode', status: 'queued' }); app.queue.push(zcode.id);
  const live = app.add('paused-live'), proc = childFixture();
  Object.assign(live, { executor: cfg.id, engine: 'claude', status: 'running', sessionId: 'r_live' });
  ex.runs.set(live.id, { proc });
  assert.equal((await api(app, 'PUT', '/api/config', { executors: [cfg] })).status, 200);
  assert.deepEqual([...app.queue], [local.id, zcode.id]);
  for (const c of cards) {
    assert.equal(c.status, c.flag ? 'solved' : 'idle');
    assert.equal(c.sessionId, 'r_saved_' + c.engine);
    assert.ok(c.timeline.some(e => e.event === 'unqueued' && /暂停/.test(e.note)));
    assert.ok(events.some(data => data.includes(c.id) && data.includes('"data":"' + c.status + '"')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'meta.json'), 'utf8')).status, c.status);
  }
  assert.equal(local.status, 'queued'); assert.equal(zcode.status, 'queued');
  assert.equal(live.status, 'running'); assert.equal(proc.killed, undefined);
});

test('mixed executor defaults to zcode and probes only active engines', async t => {
  const app = harness(t), c = app.add('mixed-default');
  const cfg = { ...EXEC_CFG, engines: ['claude', 'zcode', 'codex'], remoteRoot: '/opt/ctf' };
  app.store.config.executors = [cfg];
  const ex = new app.RemoteCliExecutor(cfg); app.remoteExecutors.set(cfg.id, ex);
  let command; ex.exec = async cmd => { command = cmd; return '{"zcode":"ready"}'; };
  await ex.probeAlive();
  assert.equal(ex.engineOf(c), 'zcode'); assert.match(command, /'zcode'$/);
  assert.deepEqual(Object.keys(ex.engineStatus), ['zcode']);
  c.executor = cfg.id; c.engine = 'codex';
  assert.throws(() => ex.checkEngine(c), /暂停/);
  const result = await api(app, 'PUT', `/api/challenges/${c.id}`, { engine: 'claude' });
  assert.equal(result.status, 503); assert.equal(c.engine, 'codex');
});

test('removing a configured engine never silently redispatches with another engine', async t => {
  const app = harness(t, { legacyRemote: true }), c = app.add('removed-engine');
  const ex = new app.RemoteCliExecutor({ ...EXEC_CFG, engines: ['codex'] });
  Object.assign(c, { executor: 'srv1', engine: 'claude', sessionId: 'r_saved', status: 'idle' });
  app.remoteExecutors.set('srv1', ex);
  assert.throws(() => ex.checkEngine(c), /引擎.*未配置|引擎.*不在/);
  assert.equal(c.engine, 'claude'); assert.equal(c.sessionId, 'r_saved');
});

test('switching a paused history card returns its active location without waiting for a state poll', async t => {
  const app = harness(t), c = app.add('paused-switch');
  app.store.config.executors = [{ ...EXEC_CFG }]; c.executor = 'srv1'; c.engine = 'claude';
  const reply = await api(app, 'PUT', `/api/challenges/${c.id}`, { executor: 'local' });
  assert.equal(reply.status, 200); assert.equal(reply.body.challenge.executionPaused, '');
  assert.equal(reply.body.challenge.projectPath, path.join(app.root, 'tasks', c.dir));
});

test('queued jobs whose saved engine was removed leave the queue without changing engines', async t => {
  const app = remoteHarness(t), c = app.add('removed-engine-queue');
  app.ex.cfg.engines = ['codex'];
  Object.assign(c, { executor: 'srv1', engine: 'claude', status: 'queued', queuedFrom: 'idle', sessionId: 'r_saved' });
  app.queue.push(c.id);
  await api(app, 'PUT', '/api/config', { maxConcurrent: 1 }); await tick();
  assert.equal(c.status, 'idle'); assert.equal(c.engine, 'claude'); assert.equal(c.sessionId, 'r_saved');
  assert.equal(app.queue.length, 0); assert.equal(app.spawned.length, 0);
});

test('enqueue mirrors queued state before cancellation or dispatch', async t => {
  const app = harness(t), holder = app.add('meta-holder'), c = app.add('meta-queued');
  app.store.config.maxConcurrent = 1;
  await app.dispatchChallenge(holder, true);
  assert.equal((await app.dispatchChallenge(c, true)).queued, true);
  const meta = () => JSON.parse(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'meta.json'), 'utf8'));
  assert.equal(meta().status, 'queued');
  await app.stopChallenge(c); assert.equal(meta().status, 'draft');
});

test('stopping an unstarted card is an idempotent no-op with no runtime calls', async t => {
  const app = harness(t), c = app.add('unstarted-stop');
  let calls = 0; app.zc.req = async () => { calls++; return { result: {} }; };
  const before = JSON.stringify(c);
  for (let i = 0; i < 2; i++) assert.equal((await api(app, 'POST', `/api/challenges/${c.id}/stop`)).status, 200);
  assert.equal(JSON.stringify(c), before); assert.equal(calls, 0);
});

test('a queued redispatch remembers that its previous local session died even after reconnect', async t => {
  const app = harness(t), c = app.add('queued-dead-session');
  Object.assign(c, { status: 'queued', queuedFrom: 'idle', sessionId: 'sess_old' });
  app.queue.push(c.id);
  app.zc.down = true; app.zc.onDeath(); app.zc.down = false;
  await app.stopChallenge(c);
  assert.equal(c.status, 'interrupted'); assert.equal(c.sessionId, 'sess_old');
});

for (const action of ['cancel', 'local-failure', 'remote-failure']) {
  test('legacy queued sessions without queuedFrom stay resumable after ' + action, async t => {
    const app = action === 'remote-failure' ? remoteHarness(t) : harness(t);
    for (const flagged of [false, true]) {
      const c = app.add('legacy-queue-' + action + '-' + flagged);
      Object.assign(c, { status: 'queued', sessionId: action === 'remote-failure' ? 'r_previous' : 'sess_previous', flag: flagged ? 'result{retained}' : null });
      if (action === 'remote-failure') { c.executor = 'srv1'; c.engine = 'claude'; c.remoteSession = { id: 'engine-old', executor: 'srv1', engine: 'claude', dir: c.dir }; }
      app.store._save('challenges.json', app.store.challenges); app.store._save('config.json', app.store.config); app.store.load();
      const restored = app.store.challenges.find(x => x.id === c.id); app.queue.push(c.id);
      if (action === 'cancel') await app.stopChallenge(restored);
      else {
        if (action === 'remote-failure') app.ex.prepareWorkspace = async () => { throw new Error('fixture prepare failure'); };
        else app.zc.req = async method => method === 'session/create' ? { error: { message: 'fixture create failure' } } : { result: {} };
        await api(app, 'PUT', '/api/config', { maxConcurrent: 1 }); await tick(); await tick();
      }
      assert.equal(restored.status, flagged ? 'solved' : 'idle');
      assert.equal(restored.sessionId, c.sessionId); assert.equal(restored.flag, c.flag); assert.equal(app.queue.includes(c.id), false);
    }
  });
}

test('challenges default to the local executor', t => {
  const app = harness(t);
  const c = app.add('executor-default');
  assert.equal(c.executor, 'local');
});

test('restart folds stale executor ids back to local', t => {
  const app = harness(t);
  const c = app.add('executor-fallback');
  c.executor = 'ghost';
  app.store._save('challenges.json', app.store.challenges);
  app.store.load();
  assert.equal(app.store.challenges.find(x => x.id === c.id)?.executor, 'local');
});

test('Antigravity history round-trips through ZCode startup, recovery and shutdown', async t => {
  const app = harness(t), statuses = ['draft', 'idle', 'running', 'queued', 'running'];
  const cards = statuses.map((status, i) => {
    const c = app.add('Desktop history ' + i);
    Object.assign(c, { executor: 'antigravity', status, archived: i === 1 });
    if (i === 4) c.pendingNativeCreate = 'ag:pending';
    else if (i) Object.assign(c, { nativeSession: true, sessionId: 'ag:fixture-' + i });
    if (i === 2) Object.assign(c, { solveStartedAt: 1000, nativeCursor: { offset: 7 },
      pendingAction: { kind: 'writeup', status: 'sending', sessionId: c.sessionId } });
    return c;
  });
  const file = path.join(app.root, 'data', 'challenges.json');
  const attached = path.join(app.root, 'tasks', cards[1].dir, 'sample.txt');
  fs.writeFileSync(attached, 'abc');
  cards[1].attachments = [{ origName: 'sample.txt', diskPath: path.relative(app.root, attached), size: 3 }];
  assert.ok(app.store._save('challenges.json', cards));
  const before = JSON.parse(fs.readFileSync(file));
  app.store.load();
  await app.reconcile();
  app.zc.desktop = {};
  await app.reconcile();
  app.intervals.get(15000)();
  app.flushState();
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), before);
  assert.equal(fs.readFileSync(attached, 'utf8'), 'abc');
  assert.equal(app.queue.length, 0);
});

test('Antigravity history reads the saved log without looking up the session in ZCode', async t => {
  const app = harness(t), c = app.add('Desktop log');
  Object.assign(c, { executor: 'antigravity', nativeSession: true, sessionId: 'ag:history', status: 'idle' });
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'Saved text');
  app.store._save('challenges.json', app.store.challenges);
  app.store.load();
  const calls = [];
  app.zc.req = async method => { calls.push(method); return { result: { messages: [] } }; };
  const base = '/api/challenges/' + c.id;
  const output = await api(app, 'GET', base + '/output?offset=0');
  assert.equal(output.status, 200);
  assert.equal(output.body.text, 'Saved text');
  const messages = await api(app, 'GET', base + '/messages');
  assert.equal(messages.status, 409);
  assert.match(messages.body.error, /Antigravity/);
  assert.deepEqual(calls, []);
});

test('Antigravity history retains its desktop identity on edits and releases it on an explicit workspace change', async t => {
  const app = harness(t), c = app.add('Desktop edit'), base = '/api/challenges/' + c.id;
  Object.assign(c, { executor: 'antigravity', nativeSession: true, sessionId: 'ag:edit', status: 'idle',
    model: { providerId: 'antigravity', modelId: 'desktop' }, nativeCursor: { offset: 2 } });
  const calls = [];
  app.zc.desktop = { forget: async sid => { calls.push(sid); } };
  assert.equal((await api(app, 'PUT', base, { desc: 'Edited' })).status, 200);
  assert.equal(c.sessionId, 'ag:edit');
  assert.equal(c.executor, 'antigravity');
  assert.deepEqual(c.nativeCursor, { offset: 2 });
  assert.equal((await api(app, 'PUT', base, { executor: 'local' })).status, 200);
  assert.equal(c.executor, 'local');
  assert.equal(c.sessionId, null);
  assert.equal(c.model, null);
  assert.ok(!c.nativeCursor);
  assert.deepEqual(calls, []);
});

test('Antigravity history remains local alongside a ZCode SSH workspace with the same name', async t => {
  const app = harness(t);
  const cfg = { ...EXEC_CFG, id: 'antigravity', engines: ['zcode'], remoteRoot: '/opt/fixture' };
  app.store.config.executors = [cfg];
  const ssh = app.add('Remote record'), desktop = app.add('Desktop record'), draft = app.add('Remote draft');
  const localDraft = app.add('Local desktop draft');
  Object.assign(ssh, { executor: cfg.id, engine: 'zcode', sessionId: 'sess_workspace', status: 'idle',
    remoteSession: { id: 'sess_workspace', native: true, engine: 'zcode', root: cfg.remoteRoot } });
  Object.assign(desktop, { executor: 'antigravity', sessionId: 'ag:desktop', status: 'running' });
  draft.executor = cfg.id;
  Object.assign(localDraft, { executor: 'antigravity', model: { providerId: 'antigravity', modelId: 'default' } });
  app.store._save('config.json', app.store.config);
  app.store._save('challenges.json', app.store.challenges);
  app.store.load();
  const snapshot = await api(app, 'GET', '/api/state?logs=0');
  assert.equal(snapshot.status, 200);
  const [remoteCard, desktopCard, remoteDraft, desktopDraft] = snapshot.body.challenges;
  assert.equal(remoteCard.sessionId, ssh.sessionId);
  for (const card of [remoteCard, remoteDraft]) {
    assert.equal(card.executionPaused, '');
    assert.equal(card.projectPath, path.posix.join(cfg.remoteRoot, 'tasks', card.dir));
  }
  assert.match(desktopCard.executionPaused, /Antigravity/);
  assert.equal(desktopCard.historyDesktop, 'Antigravity');
  assert.equal(desktopDraft.historyDesktop, 'Antigravity');
  assert.equal(desktopCard.projectPath, path.join(app.root, 'tasks', desktop.dir));
  assert.equal((await api(app, 'POST', '/api/challenges/' + desktop.id + '/stop', {})).status, 409);
  assert.equal(app.store.challenges[1].status, 'running');
  app.store.challenges[1].status = 'idle';
  const switched = await api(app, 'PUT', '/api/challenges/' + desktop.id, { executor: cfg.id, engine: 'zcode' });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.challenge.historyDesktop, null);
  assert.equal(switched.body.challenge.sessionId, null);
  assert.equal(switched.body.challenge.projectPath, path.posix.join(cfg.remoteRoot, 'tasks', desktop.dir));
});

test('removing an executor leaves its saved cards editable and locally dispatchable', async t => {
  const app = harness(t), c = app.add('removed-executor');
  c.executor = 'removed'; c.engine = 'claude'; c.sessionId = 'r_previous'; c.status = 'solved';
  c.flag = 'result{previous}'; c.remoteSession = { id: 'eng-previous', executor: 'removed', engine: 'claude', dir: c.dir };
  app.store._save('challenges.json', app.store.challenges); app.store.load();
  const restored = app.store.challenges.find(x => x.id === c.id);
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}`, { desc: 'updated' })).status, 200);
  assert.equal(restored.sessionId, null); assert.equal(restored.remoteSession, null);
  assert.equal(restored.flag, 'result{previous}', 'migration must preserve recorded results');
  assert.equal((await api(app, 'POST', `/api/challenges/${c.id}/dispatch`, { force: true })).status, 200);
  assert.ok(restored.sessionId.startsWith('sess_'));
});

test('dispatch rejects an unconfigured executor without queueing', async t => {
  const app = harness(t);
  const c = app.add('executor-ghost');
  const r = await api(app, 'POST', '/api/challenges/' + c.id + '/dispatch', { executor: 'ghost' });
  assert.equal(r.status, 400);
  assert.equal(c.status, 'draft');
  assert.equal(app.queue.length, 0);
});

test('dispatch to a configured but unimplemented remote executor fails fast', async t => {
  const app = harness(t);
  app.store.config.executors = [{ ...EXEC_CFG, engines: ['zcode'], remoteRoot: '/opt/ctf' }];
  const c = app.add('executor-unimplemented');
  const r = await api(app, 'POST', '/api/challenges/' + c.id + '/dispatch', { executor: 'srv1' });
  assert.equal(r.status, 503);
  assert.equal(c.executor, 'srv1'); // 选择已持久化,后续派发沿用
  assert.equal(c.status, 'draft');
  assert.equal(app.queue.length, 0); // 提前失败,不排队反复撞墙
});

test('executor config validation rejects unsafe or duplicate entries', async t => {
  const app = harness(t);
  const bad = [
    [{ ...EXEC_CFG, id: 'local' }],
    [{ ...EXEC_CFG, type: 'shell' }],
    [{ ...EXEC_CFG, host: 'bad host;' }],
    [{ ...EXEC_CFG, user: 'u;rm' }],
    [{ ...EXEC_CFG, keyPath: 'x'.repeat(301) }],
    ...[0, 65536, 1.5, 'invalid'].map(port => [{ ...EXEC_CFG, port }]),
    [{ ...EXEC_CFG, maxSlots: 9 }],
    [{ ...EXEC_CFG, engines: ['nmap'] }],
    [{ ...EXEC_CFG, remoteRoot: '/etc/../root' }],
    [{ ...EXEC_CFG }, { ...EXEC_CFG, host: '192.0.2.11' }],
  ];
  for (const executors of bad) {
    const r = await api(app, 'PUT', '/api/config', { executors });
    assert.equal(r.status, 400, JSON.stringify(executors));
  }
  const ok = await api(app, 'PUT', '/api/config', { executors: [{ ...EXEC_CFG, engines: ['claude', 'codex'], maxSlots: 2 }] });
  assert.equal(ok.status, 200);
  assert.equal(app.store.config.executors.length, 1);
  assert.deepEqual([...app.store.config.executors[0].engines], ['claude', 'codex']); // vm realm 数组需展开到宿主再比
});

test('executors accept a custom SSH port and default authentication without a key file', async t => {
  const app = harness(t);
  const result = await api(app, 'PUT', '/api/config', { executors: [{ ...EXEC_CFG, port: 2222, keyPath: '' }] });
  assert.equal(result.status, 200);
  const saved = app.store.config.executors[0];
  assert.equal(saved.port, 2222); assert.equal(saved.keyPath, '');
  const ex = new app.RemoteCliExecutor(saved), args = [...ex.sshArgs('true')];
  assert.equal(args[args.indexOf('-p') + 1], '2222');
  assert.equal(args.includes('-i'), false);
  assert.match(args.at(-1), /\.config\/ctf-ops\/env/);
  assert.ok(args.at(-1).endsWith('\ntrue'));
  const previous = new app.RemoteCliExecutor(EXEC_CFG), previousArgs = [...previous.sshArgs('true')];
  assert.equal(previousArgs[previousArgs.indexOf('-p') + 1], '22');
  assert.equal(previousArgs[previousArgs.indexOf('-i') + 1], EXEC_CFG.keyPath);
});

test('remote health distinguishes a working SSH connection from missing model login', async t => {
  const app = remoteHarness(t);
  app.ex.exec = async () => JSON.stringify({ claude: 'unauthenticated', codex: 'ready' });
  await app.ex.probeAlive();
  const response = await api(app, 'GET', '/api/state');
  const remote = response.body.executors.find(e => e.id === 'srv1');
  assert.equal(remote.ok, true);
  assert.deepEqual(remote.engineStatus, { claude: 'unauthenticated', codex: 'ready' });
  const c = app.add('missing-remote-login'); c.executor = 'srv1'; c.engine = 'claude';
  await assert.rejects(app.dispatchChallenge(c, true), /登录|认证/);
  assert.equal(c.status, 'draft'); assert.equal(app.spawned.length, 0);
});

test('explicit executor rechecks refresh login status and preserve SSH failures', async t => {
  const app = remoteHarness(t);
  app.ex.exec = async () => JSON.stringify({ claude: 'ready', codex: 'unauthenticated' });
  let response = await api(app, 'POST', '/api/executors/srv1/probe', {});
  assert.equal(response.status, 200); assert.equal(response.body.engineStatus.claude, 'ready');
  app.ex.exec = async () => { throw new Error('fixture connection refused'); };
  response = await api(app, 'POST', '/api/executors/srv1/probe', {});
  assert.equal(response.status, 200); assert.equal(response.body.ok, false);
  assert.match(response.body.error, /connection refused/);
  assert.equal((await api(app, 'POST', '/api/executors/missing/probe', {})).status, 404);
});

test('remote health retries after a missing helper and coalesces simultaneous checks', async t => {
  const app = remoteHarness(t), helper = path.join(app.root, 'remote', 'health.py');
  const saved = fs.readFileSync(helper);
  fs.unlinkSync(helper);
  await app.ex.probeAlive();
  assert.equal(app.ex.down, true);
  fs.writeFileSync(helper, saved);
  const gate = deferred(); let calls = 0;
  app.ex.exec = async () => { calls++; await gate.promise; return '{"claude":"ready","codex":"ready"}'; };
  const first = app.ex.probeAlive(), second = app.ex.probeAlive();
  gate.resolve(); await Promise.all([first, second]);
  assert.equal(calls, 1); assert.equal(app.ex.down, false);
  await app.ex.probeAlive();
  assert.equal(calls, 2, 'a completed check must not be cached forever');
});

test('remote health accepts API configuration without returning secrets or crashing on scalar JSON', () => {
  const script = `import contextlib,io,os,runpy,sys
from unittest.mock import patch
from types import SimpleNamespace
output=io.StringIO()
with contextlib.redirect_stdout(output):
 health=runpy.run_path(sys.argv[1])
check=health['check']
for engine,key in [('claude','ANTHROPIC_API_KEY'),('claude','ANTHROPIC_AUTH_TOKEN'),('codex','CODEX_API_KEY')]:
 with patch.dict(os.environ,{key:'fixture-secret-value'},clear=True),patch('shutil.which',return_value='/bin/cli'),patch('subprocess.run',side_effect=AssertionError('API config should not need login lookup')):
  assert check(engine)=='ready', (engine,key)
with patch.dict(os.environ,{},clear=True),patch('shutil.which',return_value='/bin/cli'),patch('subprocess.run',return_value=SimpleNamespace(returncode=1,stdout='null',stderr='')):
 assert check('claude')=='unknown'
with patch.dict(os.environ,{},clear=True),patch('shutil.which',return_value='/bin/cli'),patch('subprocess.run',return_value=SimpleNamespace(returncode=1,stdout='{"loggedIn":false}',stderr='')):
 assert check('claude')=='unauthenticated'
assert 'fixture-secret-value' not in output.getvalue()
`;
  const result = require('node:child_process').spawnSync('python', ['-c', script, path.join(__dirname, '..', 'remote', 'health.py')], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test('remote runner rejects malformed Unicode before starting an engine', () => {
  const script = `import io,json,runpy,sys,unittest
from unittest.mock import patch
main=runpy.run_path(sys.argv[1])['main']
stdin=io.TextIOWrapper(io.BytesIO(json.dumps(chr(0xd800)).encode()+bytes([10])))
with patch.object(sys,'stdin',stdin),patch('subprocess.Popen',side_effect=AssertionError('invalid prompt must not start a child')):
 with unittest.TestCase().assertRaises(UnicodeEncodeError): main()
`;
  const result = require('node:child_process').spawnSync('python', ['-c', script, path.join(__dirname, '..', 'remote', 'run.py')], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test('state exposes per-executor health and slots', async t => {
  const app = harness(t);
  app.store.config.executors = [{ ...EXEC_CFG, engines: ['zcode'], remoteRoot: '/opt/ctf', maxSlots: 3 }];
  const r = await api(app, 'GET', '/api/state');
  assert.equal(r.status, 200);
  const local = r.body.executors.find(e => e.id === 'local');
  assert.equal(local.slots, app.store.config.maxConcurrent);
  const srv = r.body.executors.find(e => e.id === 'srv1');
  assert.equal(srv.slots, 3);
  assert.equal(srv.ok, false); // 未实现前一律 not ok
});

test('stopping a queued card removes exactly that card from the queue', async t => {
  const app = harness(t);
  const holder = app.add('queue-holder');
  holder.status = 'running'; holder.sessionId = 'sess_hold'; // 占住并发槽
  const a = app.add('q-a'), b = app.add('q-b'), c2 = app.add('q-c');
  for (const x of [a, b, c2]) { x.status = 'queued'; app.queue.push(x.id); }
  const r = await api(app, 'POST', '/api/challenges/' + b.id + '/stop');
  assert.equal(r.status, 200);
  assert.deepEqual([...app.queue], [a.id, c2.id]); // 只移除 b,其余顺序不变(回归:旧 splice 误把题 id 当索引)
  assert.equal(b.status, 'draft');
});

test('editing a challenge can switch executors but not mid-turn', async t => {
  const app = harness(t);
  app.store.config.executors = [{ ...EXEC_CFG, engines: ['zcode'], remoteRoot: '/opt/ctf' }];
  const c = app.add('executor-edit');
  let r = await api(app, 'PUT', '/api/challenges/' + c.id, { executor: 'srv1' });
  assert.equal(r.status, 200);
  assert.equal(c.executor, 'srv1');
  r = await api(app, 'PUT', '/api/challenges/' + c.id, { executor: 'ghost' });
  assert.equal(r.status, 400);
  c.status = 'running';
  r = await api(app, 'PUT', '/api/challenges/' + c.id, { executor: 'local' });
  assert.equal(r.status, 409);
  assert.equal(c.executor, 'srv1');
});

test('switching a remote session executor detaches its identity and preserves its log', async t => {
  const app = remoteHarness(t);
  const c = app.add('executor-reuse-edit'); c.executor = 'srv1'; c.engine = 'claude';
  c.status = 'idle'; c.sessionId = 'r_saved';
  c.remoteSession = { id: 'eng-saved', executor: 'srv1', engine: 'claude', dir: c.dir };
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'previous evidence');
  const r = await api(app, 'PUT', '/api/challenges/' + c.id, { executor: 'local' });
  assert.equal(r.status, 200);
  assert.equal(c.executor, 'local');
  assert.equal(c.sessionId, null);
  assert.equal(c.remoteSession, null);
  assert.equal(c.status, 'draft');
  assert.equal(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'utf8'), 'previous evidence');
});

test('invalid engine edits do not partially switch executors', async t => {
  const app = remoteHarness(t), c = app.add('atomic-engine-edit');
  const r = await api(app, 'PUT', '/api/challenges/' + c.id, { executor: 'srv1', engine: 'invalid' });
  assert.equal(r.status, 400);
  assert.equal(c.executor, 'local');
});

for (const action of ['edit', 'dispatch']) {
  test('a busy remote task cannot change its engine through ' + action, async t => {
    const app = remoteHarness(t), c = app.add('busy-engine-' + action);
    c.executor = 'srv1'; c.engine = 'claude'; c.status = 'running'; c.sessionId = 'r_busy';
    const r = await api(app, action === 'edit' ? 'PUT' : 'POST', '/api/challenges/' + c.id + (action === 'edit' ? '' : '/dispatch'), { engine: 'codex' });
    assert.equal(r.status, 409);
    assert.equal(c.engine, 'claude');
  });
}

test('invalid executor edits do not rename the task first', async t => {
  const app = remoteHarness(t), c = app.add('atomic-edit');
  const r = await api(app, 'PUT', '/api/challenges/' + c.id, { title: 'renamed-first', executor: 'ghost' });
  assert.equal(r.status, 400);
  assert.equal(c.title, 'atomic-edit');
  assert.ok(fs.existsSync(path.join(app.root, 'tasks', 'atomic-edit')));
  assert.ok(!fs.existsSync(path.join(app.root, 'tasks', 'renamed-first')));
});

test('reconcile marks remote running cards interrupted after restart', async t => {
  const app = harness(t);
  app.store.config.executors = [{ ...EXEC_CFG }];
  const local = app.add('rec-local');
  local.status = 'idle'; local.sessionId = 'sess_l';
  const remote = app.add('rec-remote');
  remote.status = 'running'; remote.sessionId = 'sess_r'; remote.executor = 'srv1';
  const writing = app.add('rec-remote-writeup');
  writing.status = 'running'; writing.sessionId = 'r_wp'; writing.executor = 'srv1'; writing.flag = 'flag{remote}';
  const idle = app.add('rec-remote-idle');
  idle.status = 'idle'; idle.sessionId = 'r_idle'; idle.executor = 'srv1';
  await app.reconcile();
  assert.equal(remote.status, 'interrupted'); // ssh 回合进程随控制台退出死亡
  assert.equal(writing.status, 'solved');     // 已验旗的收尾回合中断不丢 solved
  assert.equal(idle.status, 'idle');          // 空闲远程会话没有进程,重启不影响
  assert.equal(local.status, 'idle');         // local 走正常 subscribe 对账
});

test('remote restart recovery does not wait for the local app server', t => {
  const app = remoteHarness(t), c = app.add('remote-startup-recover');
  c.executor = 'srv1'; c.status = 'running'; c.sessionId = 'r_old';
  app.zc.down = true;
  app.ex.probeAlive = async () => {};
  app.startupRemoteExecutors();
  assert.equal(c.status, 'interrupted');
});

test('remote startup restores queued jobs while the local server is down', t => {
  const app = remoteHarness(t), c = app.add('remote-startup-queue');
  c.executor = 'srv1'; c.status = 'queued';
  app.zc.down = true; app.ex.probeAlive = async () => {};
  app.startupRemoteExecutors();
  assert.deepEqual([...app.queue], [c.id]);
});

test('saved executor settings leave runtime routing and advertised capacity consistent until restart', async t => {
  const app = remoteHarness(t);
  const changed = { ...app.store.config.executors[0], host: '192.0.2.20', engines: ['codex'], maxSlots: 8 };
  assert.equal((await api(app, 'PUT', '/api/config', { executors: [changed] })).status, 200);
  const state = (await api(app, 'GET', '/api/state')).body;
  assert.equal(state.executors.find(x => x.id === 'srv1').slots, 2);
  assert.equal(state.config.executors.find(x => x.id === 'srv1').host, '192.0.2.10');
  assert.equal(state.config.savedExecutors[0].host, '192.0.2.20');
  assert.equal((await api(app, 'GET', '/api/config')).body.executors[0].host, '192.0.2.20');
});

// --- 远程执行器(M2):假 ssh/tar 桩覆盖派发→流式→收尾→续喂→停止 ---
const tick = () => new Promise(r => setImmediate(r));

function remoteHarness(t) {
  const spawned = [];
  const app = harness(t, {
    legacyRemote: true,
    spawn: (cmd, args) => {
      const proc = childFixture();
      proc.command = cmd; proc.args = args; proc.closed = false;
      spawned.push(proc);
      setImmediate(() => { if (!proc.killed) proc.emit('spawn'); });
      return proc;
    },
  });
  app.store.config.executors = [{ id: 'srv1', type: 'ssh', host: '192.0.2.10', user: 'ctf', keyPath: 'k', engines: ['claude', 'codex'], maxSlots: 2, remoteRoot: '~/ctf' }];
  const ex = new app.RemoteCliExecutor(app.store.config.executors[0]);
  ex.down = false; // 跳过探活,测试直接置可用
  app.remoteExecutors.set('srv1', ex);
  app.spawned = spawned;
  app.ex = ex;
  const closeOpen = (code, protect) => {
    for (const p of spawned) if (!p.closed && !protect.includes(p)) { p.closed = true; p.emit('close', code, null); }
  };
  // 反复推进事件循环并关闭一次性命令(mkdir/tar 推送/拉回),直到回合进程就位;protect 之外的进程全部放行
  app.drainUntilRun = async () => {
    for (let i = 0; i < 60; i++) {
      await tick(); await tick();
      const run = [...ex.runs.values()][0];
      if (run) {
        const open = spawned.filter(p => !p.closed && p !== run.proc);
        if (!open.length) return run;
      }
      closeOpen(0, run ? [run.proc] : []);
    }
    throw new Error('回合进程未在预期时间内启动: spawned=' + spawned.map(p => p.args[p.args.length - 1]?.slice(0, 30)).join(' | '));
  };
  app.drain = async (protect = []) => {
    for (let i = 0; i < 20; i++) {
      await tick(); await tick();
      if (!spawned.some(p => !p.closed && !protect.includes(p))) return;
      closeOpen(0, protect);
    }
  };
  return app;
}

async function remoteDispatch(app, title) {
  const c = app.add(title);
  c.executor = 'srv1';
  const dispatching = app.dispatchChallenge(c);
  const run = await app.drainUntilRun(); // 工作区准备(mkdir+tar 推送)全部放行,回合进程就位
  return { c, dispatching, run };
}

async function remoteFeed(app, c, text) {
  const feeding = app.feedChallenge(c, text);
  await app.drainUntilRun();
  await feeding;
}

test('remote dispatch streams claude events, catches the flag and pulls artifacts', async t => {
  const app = remoteHarness(t);
  app.store.config.autoWriteup = false; // WP 自动续喂有独立测试,这里聚焦派发链路
  const { c, dispatching, run } = await remoteDispatch(app, 'remote-claude');
  assert.equal(run.engine, 'claude');
  assert.match(run.proc.args.join(' '), /'--output-format' 'stream-json'/);
  const sid = c.sessionId;
  assert.ok(sid.startsWith('r_'));
  assert.equal(c.status, 'running');
  const out = run.proc.stdout;
  out.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'eng-sid-1' }) + '\n');
  out.emit('data', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '静态分析完成\n' }] } }) + '\n');
  out.emit('data', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'FLAG: flag{remote-1}\n' }] } }) + '\n');
  await tick();
  assert.equal(c.flag, null); assert.equal(c.candidates[0].value, 'flag{remote-1}');
  assert.equal((await verdict(app, c)).status, 200);
  assert.equal(c.flag, 'flag{remote-1}'); assert.equal(c.status, 'solved');
  assert.ok(app.sessions.get(sid).rb.tail(100).includes('静态分析完成'));
  run.proc.closed = true; run.proc.emit('close', 0, null); // 引擎正常退出 → 回合结束
  await tick(); await tick();
  assert.equal(app.ex.runs.has(c.id), false); // 旧回合已注销(autoWriteup 已关,无 WP 跟进回合)
  assert.equal(app.sessions.get(sid).remoteSid, 'eng-sid-1');
  assert.equal(c.status, 'solved'); // turnCompleted 保持 solved
  await app.drain(); // 产物拉回(ssh tar + 本地 tar)
  await dispatching;
  assert.ok((c.timeline || []).some(e => e.event === 'artifacts-pulled'), JSON.stringify(c.timeline.slice(-4)));
});

test('remote turns frame the full prompt and keep the cancellation channel open', async t => {
  const app = remoteHarness(t), { c, dispatching, run } = await remoteDispatch(app, 'remote-prompt-control');
  await dispatching;
  const input = run.proc.stdin.read().toString('utf8');
  const prompt = JSON.parse(input);
  assert.equal(typeof prompt, 'string'); assert.ok(prompt.includes(c.title));
  assert.equal(run.proc.stdin.writableEnded, false);
  assert.match(run.proc.args.at(-1), /exec python3 -I -u -c/);
  await app.stopChallenge(c);
  assert.equal(run.proc.killed, true);
});

test('remote feed resumes the engine session in a new process', async t => {
  const app = remoteHarness(t);
  const { c, dispatching, run } = await remoteDispatch(app, 'remote-resume');
  run.proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'eng-sid-2' }) + '\n');
  await tick();
  run.proc.closed = true; run.proc.emit('close', 0, null); // 首回合结束 → idle
  await tick(); await tick();
  assert.equal(c.status, 'idle');
  await app.drain(); await dispatching;
  await remoteFeed(app, c, '靶机已上线: http://10.0.0.9/');
  const run2 = app.ex.runs.get(c.id);
  assert.ok(run2, '续喂应启动新回合进程');
  assert.match(run2.proc.args.join(' '), /'--resume' 'eng-sid-2'/);
  assert.equal(c.status, 'running');
  run2.proc.closed = true; run2.proc.emit('close', 0, null);
  await tick();
  assert.equal(c.status, 'idle');
});

test('remote stop kills the ssh process and frees the slot immediately', async t => {
  const app = remoteHarness(t);
  const { c, dispatching, run } = await remoteDispatch(app, 'remote-stop');
  assert.equal(c.status, 'running');
  await app.stopChallenge(c);
  assert.equal(c.status, 'failed');
  assert.ok(run.proc.killed);
  assert.ok(!app.sessions.get(c.sessionId).turnOpen);
  run.proc.closed = true; run.proc.emit('close', 1, null); // 晚到的 close 不重复收尾
  await tick(); await tick();
  assert.equal(c.status, 'failed');
  await dispatching;
});

test('remote dispatch rolls back to draft when workspace preparation fails', async t => {
  const app = remoteHarness(t);
  const c = app.add('remote-prep-fail');
  c.executor = 'srv1';
  const dispatching = app.dispatchChallenge(c);
  await tick(); await tick();
  for (const p of app.spawned) if (!p.closed) { p.closed = true; p.emit('close', 255, null); } // mkdir/推送失败
  await dispatching.then(() => { throw new Error('should reject'); }, e => {
    assert.ok(/ssh 退出码 255|推送附件失败/.test(e.message), e.message);
  });
  assert.equal(c.status, 'draft');
  assert.equal(app.queue.length, 0);
});

test('remote dispatch rejects unsafe directory or attachment names', async t => {
  const app = remoteHarness(t);
  const a = app.add("quote'in-name");
  a.dir = "quote'in"; a.executor = 'srv1';
  await assert.rejects(() => app.dispatchChallenge(a), /不允许的字符/);
  const b = app.add('remote-bad-attachment');
  b.executor = 'srv1';
  b.attachments.push({ origName: 'x', diskPath: 'tasks/' + b.dir + "/we;ird.bin", size: 1 });
  await assert.rejects(() => app.dispatchChallenge(b), /不允许的字符/);
});

test('remote engine selection reaches the command line', async t => {
  const app = remoteHarness(t);
  const c = app.add('remote-codex-pick');
  c.executor = 'srv1'; c.engine = 'codex';
  const dispatching = app.dispatchChallenge(c);
  const run = await app.drainUntilRun();
  assert.equal(run.engine, 'codex');
  assert.match(run.proc.args.join(' '), /codex 'exec' '--json'/);
  run.proc.closed = true; run.proc.emit('close', 0, null);
  await tick(); await tick(); await app.drain();
  await dispatching;
});

test('codex captures thread.started ids and puts resume before its stdin prompt', async t => {
  const app = remoteHarness(t);
  const c = app.add('remote-codex-resume');
  c.executor = 'srv1'; c.engine = 'codex';
  const dispatching = app.dispatchChallenge(c);
  const run = await app.drainUntilRun();
  run.proc.stdout.emit('data', JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }) + '\n');
  await tick();
  run.proc.closed = true; run.proc.emit('close', 0, null);
  await tick(); await tick(); await app.drain(); await dispatching;
  assert.equal(app.sessions.get(c.sessionId).remoteSid, 'thread-1');

  await remoteFeed(app, c, '继续');
  const resumed = app.ex.runs.get(c.id);
  assert.ok(resumed);
  const command = resumed.proc.args[resumed.proc.args.length - 1];
  assert.match(command, /codex 'exec' '--json'.*'resume' 'thread-1' '-'/);
  assert.ok(command.indexOf("'resume'") < command.indexOf("'-'"));
  resumed.proc.closed = true; resumed.proc.emit('close', 0, null);
  await tick();
});

test('remote sessions interrupted by restart can resume with their saved engine id', async t => {
  const app = remoteHarness(t);
  const { c, dispatching, run } = await remoteDispatch(app, 'remote-restart-resume');
  run.proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'eng-sid-restart' }) + '\n');
  await tick();
  run.proc.closed = true; run.proc.emit('close', 0, null);
  await tick(); await tick(); await app.drain(); await dispatching;
  c.status = 'running';
  await app.reconcile();
  assert.equal(c.status, 'interrupted');
  await remoteFeed(app, c, '重启后继续');
  const resumed = app.ex.runs.get(c.id);
  assert.ok(resumed);
  assert.match(resumed.proc.args.join(' '), /'--resume' 'eng-sid-restart'/);
  resumed.proc.closed = true; resumed.proc.emit('close', 0, null);
  await tick();
});

test('remote resume identity survives stopping, tracker release and a real store reload', async t => {
  const app = remoteHarness(t);
  const { c, dispatching, run } = await remoteDispatch(app, 'remote-durable-id');
  await dispatching;
  run.proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'eng-durable' }) + '\n');
  await app.stopChallenge(c);
  app.flushAllLogs(); app.flushAllLogs();
  app.flushState(); app.sessions.clear(); app.store.load();
  const restored = app.store.challenges.find(x => x.id === c.id);
  await remoteFeed(app, restored, 'resume after restart');
  assert.match(app.ex.runs.get(c.id).proc.args.join(' '), /'--resume' 'eng-durable'/);
});

for (const event of ['local-death', 'reconcile', 'stale-check']) {
  test('a live remote run remains active during ' + event, async t => {
    const app = remoteHarness(t);
    const { c, dispatching, run } = await remoteDispatch(app, 'remote-isolation-' + event);
    await dispatching;
    const tracked = app.sessions.get(c.sessionId);
    if (event === 'local-death') app.zc.onDeath();
    if (event === 'reconcile') await app.reconcile();
    if (event === 'stale-check') {
      app.store._reconciledAt = Date.now() - 300000;
      tracked.seenEventAt = Date.now() - 300000;
      app.correctStaleRunning();
    }
    assert.equal(c.status, 'running');
    assert.equal(app.sessions.get(c.sessionId), tracked);
    assert.equal(tracked.turnOpen, true);
    assert.equal(app.ex.runs.get(c.id), run);
  });
}

for (const engine of ['claude', 'codex']) {
  test('remote complete messages preserve flag line boundaries for ' + engine, async t => {
    const app = remoteHarness(t); app.store.config.autoWriteup = false;
    const c = app.add('remote-message-boundary-' + engine); c.executor = 'srv1'; c.engine = engine;
    const dispatching = app.dispatchChallenge(c), run = await app.drainUntilRun();
    await dispatching;
    for (const text of ['analysis completed', 'FLAG: result{message-boundary}']) {
      const message = engine === 'claude' ? { type: 'assistant', message: { content: [{ type: 'text', text }] } }
        : { type: 'item.completed', item: { type: 'agent_message', text } };
      run.proc.stdout.emit('data', JSON.stringify(message) + '\n');
    }
    assert.equal(c.flag, null);
    assert.ok(c.candidates.some(candidate => candidate.value === 'result{message-boundary}'));
  });
}

test('remote transfer never replaces an uploaded AGENTS.md attachment', async t => {
  const app = remoteHarness(t), c = app.add('remote-rules-attachment'); c.executor = 'srv1';
  const file = path.join(app.root, 'tasks', c.dir, 'AGENTS.md');
  fs.writeFileSync(file, 'original attachment');
  c.attachments.push({ origName: 'AGENTS.md', diskPath: 'tasks/' + c.dir + '/AGENTS.md', size: 19 });
  const result = app.dispatchChallenge(c).then(() => null, e => e);
  await app.drain();
  assert.equal((await result)?.status, 400);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original attachment');
});

test('remote transfer rejects linked rule files before modifying their target', async t => {
  const app = remoteHarness(t), c = app.add('remote-rules-link'); c.executor = 'srv1';
  const outside = path.join(app.root, 'outside.txt'); fs.writeFileSync(outside, 'keep');
  fs.linkSync(outside, path.join(app.root, 'tasks', c.dir, 'AGENTS.md'));
  const result = app.dispatchChallenge(c).then(() => null, e => e);
  await app.drain();
  assert.equal((await result)?.status, 403);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
});

test('remote transfer sends replacement attachments even when their size is unchanged', async t => {
  const app = remoteHarness(t), c = app.add('remote-same-size'); c.executor = 'srv1';
  const file = path.join(app.root, 'tasks', c.dir, 'input.bin'); fs.writeFileSync(file, 'first');
  c.attachments.push({ origName: 'input.bin', diskPath: 'tasks/' + c.dir + '/input.bin', size: 5 });
  const first = app.ex.prepareWorkspace(c); await app.drain(); await first;
  const before = app.spawned.length;
  fs.writeFileSync(file, 'other');
  const second = app.ex.prepareWorkspace(c); await app.drain(); await second;
  assert.ok(app.spawned.length > before, 'updated bytes must be transferred');
});

test('remote attachment hashing notices same-size edits after the original mtime is restored', async t => {
  const app = remoteHarness(t), c = app.add('remote-same-mtime');
  app.ex.cfg.engines = ['zcode']; app.ex.cfg.remoteRoot = '/opt/remote';
  const file = path.join(app.root, 'tasks', c.dir, 'input.bin'); fs.writeFileSync(file, 'first');
  const restoredTime = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000);
  fs.utimesSync(file, restoredTime, restoredTime);
  c.attachments.push({ origName: 'input.bin', diskPath: 'tasks/' + c.dir + '/input.bin', size: 5 });
  const manifests = [];
  app.ex.exec = async (command, _timeout, input) => {
    if (command.includes('--check')) {
      const manifest = JSON.parse(input); manifests.push(manifest);
      return '0'.repeat(manifest.length);
    }
    return '';
  };
  await app.ex.prepareWorkspace(c);
  const original = fs.statSync(file);
  await new Promise(resolve => setTimeout(resolve, 15));
  fs.writeFileSync(file, 'other');
  fs.utimesSync(file, original.atime, original.mtime);
  const changed = fs.statSync(file);
  assert.deepEqual([changed.size, changed.mtimeMs, changed.ino], [original.size, original.mtimeMs, original.ino]);
  assert.notEqual(changed.ctimeMs, original.ctimeMs);
  await app.ex.prepareWorkspace(c);
  const latest = manifests.at(-1).find(item => item.name === 'input.bin');
  assert.equal(latest.sha256, require('node:crypto').createHash('sha256').update('other').digest('hex'));
});

test('remote continuation transfers newly uploaded bytes before starting the engine', async t => {
  const app = remoteHarness(t), c = app.add('remote-feed-attachment');
  c.executor = 'srv1'; c.status = 'idle'; c.sessionId = 'r_resume';
  c.remoteSession = { id: 'eng-resume', executor: 'srv1', engine: 'claude', dir: c.dir };
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}/attachments?name=input.bin`, 'new bytes')).status, 200);
  let pushed = null;
  app.ex.exec = async () => {};
  app.ex.transfer = async (cmd, args) => {
    assert.equal(cmd, 'tar');
    assert.ok(args.includes('input.bin'));
    pushed = fs.readFileSync(path.join(args[1], 'input.bin'), 'utf8');
  };
  await app.feedChallenge(c, 'analyze the new attachment');
  assert.equal(pushed, 'new bytes', 'continuation must see current local attachments');
  assert.ok(app.ex.runs.has(c.id));
});

test('remote continuation rejects an unfinished attachment upload', async t => {
  const app = remoteHarness(t), c = app.add('remote-feed-uploading');
  c.executor = 'srv1'; c.status = 'idle'; c.sessionId = 'r_resume';
  c.remoteSession = { id: 'eng-resume', executor: 'srv1', engine: 'claude', dir: c.dir };
  await api(app, 'GET', '/api/state');
  const upload = delayedBody(app, 'PUT', `/api/challenges/${c.id}/attachments?name=input.bin`, 'partial');
  await tick(); await tick();
  const result = app.feedChallenge(c, 'continue').then(() => null, e => e);
  upload.request.end(' remainder');
  assert.equal(await upload.response, 200);
  assert.equal((await result)?.status, 409);
  assert.equal(c.status, 'idle');
});

test('remote attachment synchronization survives reconciliation and blocks edits until a stop settles', async t => {
  const app = remoteHarness(t), c = app.add('remote-feed-sync-stop');
  c.executor = 'srv1'; c.status = 'idle'; c.sessionId = 'r_resume';
  c.remoteSession = { id: 'eng-resume', executor: 'srv1', engine: 'claude', dir: c.dir };
  await api(app, 'PUT', `/api/challenges/${c.id}/attachments?name=input.bin`, 'original');
  const pending = deferred(); app.ex.prepareWorkspace = () => pending.promise;
  const feeding = app.feedChallenge(c, 'continue');
  await app.reconcile();
  assert.equal(c.status, 'running');
  assert.equal((await api(app, 'PUT', `/api/challenges/${c.id}/attachments?name=input.bin`, 'replacement')).status, 409);
  assert.equal((await api(app, 'DELETE', `/api/challenges/${c.id}/attachments/0`)).status, 409);
  await app.stopChallenge(c);
  pending.resolve(); await feeding;
  assert.equal(c.status, 'failed'); assert.equal(app.ex.runs.size, 0);
  assert.equal(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'input.bin'), 'utf8'), 'original');
});

test('failed continuation attachment synchronization preserves the resumable session', async t => {
  const app = remoteHarness(t), c = app.add('remote-feed-sync-failure');
  c.executor = 'srv1'; c.status = 'idle'; c.sessionId = 'r_resume';
  c.remoteSession = { id: 'eng-resume', executor: 'srv1', engine: 'claude', dir: c.dir };
  app.ex.prepareWorkspace = async () => { throw new Error('fixture upload failure'); };
  await assert.rejects(app.feedChallenge(c, 'continue'), /fixture upload failure/);
  assert.equal(c.status, 'idle'); assert.equal(c.remoteSession.id, 'eng-resume');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
  assert.equal(app.spawned.length, 0);
});

test('artifact pull cannot overwrite a file through a nested directory junction', async t => {
  const app = harness(t), c = app.add('remote-nested-link');
  const ex = new app.RemoteCliExecutor(EXEC_CFG);
  const source = path.join(app.root, 'source'), outside = path.join(app.root, 'outside');
  const target = path.join(app.root, 'tasks', c.dir, 'artifacts', 'remote-' + ex.id);
  fs.mkdirSync(path.join(source, 'sub'), { recursive: true });
  fs.mkdirSync(outside); fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(source, 'sub', 'keep.txt'), 'remote artifact');
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'original outside');
  fs.symlinkSync(outside, path.join(target, 'sub'), 'junction');
  const archive = path.join(app.root, 'fixture.tar');
  // Stream to stdout: GNU tar (Git Bash PATH) reads "C:\..." archive names as a remote host.
  const packed = require('node:child_process').spawnSync('tar', ['-C', source, '-cf', '-', '.'], { windowsHide: true });
  assert.equal(packed.status, 0, String(packed.stderr));
  fs.writeFileSync(archive, packed.stdout);
  const transfer = ex.transfer.bind(ex);
  ex.transfer = (cmd, args, dest, destArgs) => transfer(process.execPath,
    ['-e', "process.stdout.end(require('fs').readFileSync(process.argv[1]))", archive], dest, destArgs);
  const error = await ex.pullArtifacts(c).then(() => null, e => e);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'original outside');
  assert.equal(error?.status, 403);
});

test('artifact exclusion treats bracketed attachment names literally', async t => {
  const app = harness(t), c = app.add('remote-literal-brackets'), ex = new app.RemoteCliExecutor(EXEC_CFG);
  const source = path.join(app.root, 'source'); fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, '[payload].zip'), 'input'); fs.writeFileSync(path.join(source, 'p.zip'), 'output');
  c.attachments = [{ diskPath: path.join('tasks', c.dir, '[payload].zip') }];
  let entries;
  ex.transfer = async (cmd, args) => {
    const excludes = [...args.at(-1).matchAll(/--exclude='([^']*)'/g)].map(match => '--exclude=' + match[1]);
    const { spawnSync } = require('node:child_process');
    const packed = spawnSync('tar', ['-C', source, ...excludes, '-cf', '-', '.'], { windowsHide: true });
    assert.equal(packed.status, 0, String(packed.stderr));
    const listed = spawnSync('tar', ['-tf', '-'], { input: packed.stdout, encoding: 'utf8', windowsHide: true });
    assert.equal(listed.status, 0, listed.stderr); entries = listed.stdout;
  };
  await ex.pullArtifacts(c);
  assert.ok(entries.includes('./p.zip'), 'generated artifacts must remain in the archive');
  assert.ok(!entries.includes('[payload].zip'), 'the exact input attachment must be excluded');
});

test('artifact pull extracts into a Windows task path with whichever tar is first on PATH', async t => {
  const app = harness(t), c = app.add('remote-pull-path');
  const ex = new app.RemoteCliExecutor(EXEC_CFG);
  const source = path.join(app.root, 'source'), archive = path.join(app.root, 'fixture.tar');
  fs.mkdirSync(path.join(source, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(source, 'sub', 'keep.txt'), 'remote artifact');
  const packed = require('node:child_process').spawnSync('tar', ['-C', source, '-cf', '-', '.'], { windowsHide: true });
  assert.equal(packed.status, 0, String(packed.stderr));
  fs.writeFileSync(archive, packed.stdout);
  const transfer = ex.transfer.bind(ex);
  // Only replace SSH: run the actual unpacker with the same layout as console.js.
  ex.transfer = (cmd, args, dest, destArgs) => {
    assert.equal(dest, process.execPath);
    assert.equal(destArgs[0], path.join(app.root, 'server', 'untar.cjs'));
    assert.equal(fs.existsSync(path.join(app.root, 'untar.cjs')), false);
    return transfer(process.execPath,
      ['-e', "process.stdout.end(require('fs').readFileSync(process.argv[1]))", archive], dest, destArgs);
  };
  await ex.pullArtifacts(c);
  assert.equal(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'artifacts', 'remote-' + ex.id, 'sub', 'keep.txt'), 'utf8'), 'remote artifact');
});

test('an expired session keeps a verified flag solved and does not retry its writeup', async t => {
  const app = harness(t), c = app.add('expired-solved');
  await app.dispatchChallenge(c, true);
  appendAccepted(app, c, 'FLAG: flag{expired}\n');
  app.zc.req = async () => ({ error: { message: 'Session is not active: ' + c.sessionId } });
  app.turnCompleted(c); // Automatic writeup reaches the dead session.
  await tick(); await tick();
  assert.equal(c.status, 'solved'); assert.equal(c.flag, 'flag{expired}');
  assert.equal(c.pendingAction.status, 'failed', 'a dead session must not be retried after every upload');
  app.autoWriteup(c); await tick();
  assert.equal(c.pendingAction.status, 'failed');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
  await assert.rejects(app.feedChallenge(c, 'continue'), e => e.status === 410 && e.message.includes('已保留 flag'));
  assert.equal(c.status, 'solved');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
  assert.equal((await api(app, 'GET', '/api/state')).body.stats.solved, 1);
});

test('a session unloaded from the app-server is reported as expired instead of a server error', async t => {
  const app = harness(t), c = app.add('unloaded-feed');
  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  // The CLI rejects sessions it has not loaded with this code once its lifecycle manager exists.
  app.zc.req = async () => ({ error: { code: -32004, message: 'Session runtime is not ready', data: { code: 'runtimeNotReady' } } });
  await assert.rejects(app.feedChallenge(c, 'continue'), e => e.status === 410);
  assert.equal(c.status, 'interrupted');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
});

test('cancelling or failing a queued redispatch restores the existing session state', async t => {
  const app = harness(t), c = app.add('queued-redispatch'), holder = app.add('queue-holder');
  app.store.config.maxConcurrent = 1; app.store.config.autoWriteup = false;
  await app.dispatchChallenge(c, true);
  appendAccepted(app, c, 'FLAG: flag{queued}\n'); app.turnCompleted(c);
  const oldSid = c.sessionId;
  await app.dispatchChallenge(holder, true);
  assert.equal((await app.dispatchChallenge(c, true)).queued, true);
  await app.stopChallenge(c);
  assert.equal(c.status, 'solved'); assert.equal(c.sessionId, oldSid); assert.equal(c.flag, 'flag{queued}');
  assert.equal((await app.dispatchChallenge(c, true)).queued, true);
  app.zc.req = async method => method === 'session/create' ? { error: { message: 'fixture create failure' } } : { result: {} };
  app.turnCompleted(holder); // Frees the slot; the queued redispatch starts and fails.
  await tick(); await tick();
  assert.equal(c.status, 'solved'); assert.equal(c.sessionId, oldSid); assert.equal(c.flag, 'flag{queued}');
  assert.deepEqual([...app.queue], []);
});

for (const action of ['rename', 'delete', 'executor', 'feed', 'redispatch']) {
  test('artifact pull is serialized with ' + action, async t => {
    const app = remoteHarness(t), { c, dispatching, run } = await remoteDispatch(app, 'remote-pull-' + action);
    await dispatching;
    run.proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'eng-pull' }) + '\n');
    const pending = deferred(); app.ex.pullArtifacts = () => pending.promise;
    run.proc.closed = true; run.proc.emit('close', 0, null);
    if (action === 'rename') {
      const result = await api(app, 'PUT', `/api/challenges/${c.id}`, { title: 'renamed' });
      assert.equal(result.status, 409);
    } else if (action === 'delete') {
      const result = await api(app, 'DELETE', `/api/challenges/${c.id}?purgeDir=1`);
      assert.equal(result.status, 409);
    } else if (action === 'executor') {
      const result = await api(app, 'PUT', `/api/challenges/${c.id}`, { executor: 'local' });
      assert.equal(result.status, 409);
    } else {
      const feeding = action === 'feed' ? app.feedChallenge(c, 'continue') : app.dispatchChallenge(c, true);
      await tick(); await tick();
      assert.equal(app.ex.runs.size, 0, 'next engine must wait for artifact transfer');
      pending.resolve();
      await app.drainUntilRun(); await feeding;
      assert.ok(app.ex.runs.has(c.id));
    }
    pending.resolve(); await tick();
  });
}

test('manual artifact pull checks session, route and lifecycle, serializes and exposes timeline', async t => {
  const app = harness(t), c = app.add('manual-pull');
  const cfg = { ...EXEC_CFG, engines: ['zcode'], remoteRoot: '/srv/fixture' };
  const ex = new app.RemoteCliExecutor(cfg); ex.down = false;
  app.store.config.executors = [cfg]; app.remoteExecutors.set(cfg.id, ex);
  const sessionId = 'sess_fixture', url = `/api/challenges/${c.id}/pull-artifacts`;
  const target = { host: cfg.host, username: cfg.user, port: 22 };
  const remote = { native: true, id: sessionId, executor: cfg.id, engine: 'zcode', root: cfg.remoteRoot, dir: c.dir, workspace: { remoteTarget: target } };
  Object.assign(c, { executor: cfg.id, engine: 'zcode', sessionId, status: 'idle', nativeSession: true, remoteSession: remote });
  const post = (body = { sessionId }) => api(app, 'POST', url, body);
  let calls = 0;
  ex.pullArtifacts = async () => { calls++; throw new Error('fixture unpack failed'); };
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ sessionId: 'old' })).status, 409);
  for (const patch of [{ archived: true }, { status: 'running' }, { status: 'queued' }, { executor: 'local' }, { remoteSession: null },
    ...[{ dir: 'other' }, { root: '/other' }, { executor: 'other' }, { engine: 'other' }, { id: 'old' },
      { workspace: {} }, { native: false, remoteTarget: { ...target, host: 'other' } },
      ...[{ host: 'other' }, { port: 2222 }, { username: 'other' }].map(change => ({ workspace: { remoteTarget: { ...target, ...change } } }))
    ].map(change => ({ remoteSession: { ...remote, ...change } }))]) {
    const before = { ...c }; Object.assign(c, patch);
    assert.equal((await post()).status, 409, JSON.stringify(patch)); Object.assign(c, before);
  }
  assert.equal(calls, 0);
  const failure = await post();
  assert.equal(failure.status, 502); assert.match(failure.body.error, /fixture unpack failed/);
  const state = (await api(app, 'GET', '/api/state?logs=0')).body;
  assert.equal(state.challenges[0].timeline.at(-1).event, 'artifacts-pull-failed');
  const started = deferred(), done = deferred();
  ex.pullArtifacts = () => { calls++; started.resolve(); return done.promise; };
  const pulling = post(); await started.promise;
  assert.equal((await post()).status, 409);
  assert.equal((await api(app, 'POST', '/api/challenges/archive', { id: c.id, archived: true })).status, 409);
  done.resolve('fixture note');
  const success = await pulling;
  assert.equal(success.status, 200); assert.equal(success.body.note, 'fixture note');
  assert.equal(success.body.timeline.at(-1).event, 'artifacts-pulled');
  const delta = await api(app, 'GET', `/api/state?timelineSince=${state.timelineAt}`);
  assert.equal(delta.body.challenges[0].timeline.at(-1).event, 'artifacts-pulled');
  assert.equal(calls, 2);
});

test('artifact transfer preserves unpacker stderr ahead of pipe noise and stack tail', async t => {
  const app = remoteHarness(t);
  const result = app.ex.transfer('ssh', [], process.execPath, []);
  const [src, dest] = app.spawned;
  dest.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  dest.stderr.emit('data', 'fixture unpack root cause\n' + 'x'.repeat(5000));
  src.stderr.emit('data', 'unrelated warning'); dest.emit('close', 2);
  await assert.rejects(result, /fixture unpack root cause/);
});

test('remote artifact pull rejects a junction outside the task directory', async t => {
  const app = remoteHarness(t), c = app.add('remote-artifact-link');
  const outside = path.join(app.root, 'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(app.root, 'tasks', c.dir, 'artifacts'), 'junction');
  const result = app.ex.pullArtifacts(c).then(() => null, e => e);
  await app.drain();
  assert.equal((await result)?.status, 403);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('remote ssh stdin failures interrupt one run without an uncaught exception', async t => {
  const app = remoteHarness(t), { c, dispatching, run } = await remoteDispatch(app, 'remote-epipe');
  await dispatching;
  assert.doesNotThrow(() => run.proc.stdin.emit('error', new Error('fixture EPIPE')));
  assert.equal(c.status, 'interrupted');
  assert.ok(run.proc.killed);
});

test('remote paths expand the home directory and codex can write in a non-git task', async t => {
  const app = remoteHarness(t), c = app.add('remote path'); c.engine = 'codex';
  const { proc } = await app.ex.spawnTurn(c, 'fixture');
  const command = proc.args.at(-1);
  assert.ok(command.includes('\ncd "$HOME"/\'ctf/remote path\' &&'), command);
  assert.match(command, /'--skip-git-repo-check'/);
  assert.match(command, /'--sandbox' 'workspace-write'/);
});

test('remote zcode uses its project root, streams output and resumes the native session', async t => {
  const app = remoteHarness(t);
  app.ex.cfg.engines = ['zcode']; app.ex.cfg.remoteRoot = '/opt/remote-ctf';
  app.ex.syncAttachments = async () => {}; // Integrity and real transfer are covered by upload-test and attachment-check.
  const { c, dispatching, run } = await remoteDispatch(app, '远程题目');
  await dispatching;
  assert.equal(app.ex.remoteDir(c), '/opt/remote-ctf/tasks/远程题目');
  assert.match(run.proc.args.at(-1), /zcode app-server/);
  run.proc.stdout.write(JSON.stringify({ type: 'session', session_id: 'sess_bridge-native' }) + '\n');
  run.proc.stdout.write(JSON.stringify({ type: 'text', text: 'bridge output\n' }) + '\n');
  await tick();
  assert.equal(c.remoteSession.id, 'sess_bridge-native');
  assert.ok(app.sessions.get(c.sessionId).rb.tail(1000).includes('bridge output'));
  run.proc.closed = true; run.proc.emit('close', 0, null); await app.drain();
  await remoteFeed(app, c, 'continue');
  const next = app.ex.runs.get(c.id);
  assert.ok(next.proc.args.at(-1).includes('sess_bridge-native'));
  await app.stopChallenge(c);
});

test('remote zcode index safety checks run only against temporary databases', () => {
  const result = require('node:child_process').spawnSync('python', [path.join(__dirname, 'zcode-bridge-check.py')],
    { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

for (const direction of ['push', 'pull']) {
  test('remote ' + direction + ' waits for both processes and reports an upstream failure', async t => {
    const app = remoteHarness(t), c = app.add('remote-transfer-' + direction);
    let settled = false;
    const result = (direction === 'push' ? app.ex.prepareWorkspace(c) : app.ex.pullArtifacts(c))
      .then(() => { settled = true; return null; }, e => { settled = true; return e; });
    if (direction === 'push') {
      app.spawned[0].emit('close', 0, null);
      await tick();
    }
    const [source, destination] = app.spawned.slice(-2);
    destination.emit('close', 0, null);
    await tick();
    assert.equal(settled, false, 'destination exit alone cannot prove transfer success');
    source.emit('close', 1, null);
    assert.ok(await result, 'source failure must reject the transfer');
  });
}

test('remote exec handles stdin errors without leaking a live child', async t => {
  const app = remoteHarness(t);
  const pending = app.ex.exec('true', 12000, 'fixture').then(() => null, e => e);
  const proc = app.spawned[0];
  assert.doesNotThrow(() => proc.stdin.emit('error', new Error('fixture pipe error')));
  assert.ok(await pending);
  assert.ok(proc.killed);
});

test('remote spawn failures roll back the new tracker and preserve the previous resume id', async t => {
  const app = remoteHarness(t), c = app.add('remote-spawn-failure'); c.executor = 'srv1';
  c.sessionId = 'r_previous'; c.status = 'idle';
  c.remoteSession = { id: 'previous-id', executor: 'srv1', engine: 'claude', dir: c.dir };
  app.ex.spawnTurn = () => { throw new Error('fixture spawn failure'); };
  const result = app.dispatchChallenge(c).then(() => null, e => e);
  await app.drain();
  assert.match((await result).message, /fixture spawn failure/);
  assert.equal(c.sessionId, 'r_previous');
  assert.equal(c.remoteSession.id, 'previous-id');
  assert.equal([...app.sessions.keys()].filter(sid => sid !== 'r_previous').length, 0);
});

test('asynchronous remote spawn failures preserve the previous resumable session', async t => {
  const app = remoteHarness(t), c = app.add('remote-async-spawn-failure'); c.executor = 'srv1';
  c.sessionId = 'r_previous'; c.status = 'idle';
  c.remoteSession = { id: 'previous-id', executor: 'srv1', engine: 'claude', dir: c.dir };
  app.ex.prepareWorkspace = async () => {};
  app.ex.spawn = () => {
    const child = childFixture();
    setImmediate(() => child.emit('error', new Error('fixture async spawn failure')));
    return child;
  };
  const result = app.dispatchChallenge(c).then(() => null, e => e);
  await tick(); await tick();
  assert.match((await result)?.message || '', /fixture async spawn failure/);
  assert.equal(c.sessionId, 'r_previous');
  assert.equal(c.remoteSession.id, 'previous-id');
});

test('stopping a remote continuation before spawn acknowledgement cannot revive it', async t => {
  const app = remoteHarness(t), c = app.add('remote-feed-stop-race');
  c.executor = 'srv1'; c.engine = 'claude'; c.status = 'idle'; c.sessionId = 'r_resume';
  c.remoteSession = { id: 'eng-resume', executor: 'srv1', engine: 'claude', dir: c.dir };
  const pending = deferred(), ready = deferred(), proc = childFixture();
  app.ex.prepareWorkspace = async () => {};
  app.ex.spawnTurn = () => { ready.resolve(); return pending.promise; };
  const feeding = app.feedChallenge(c, 'continue');
  await ready.promise;
  await app.stopChallenge(c);
  pending.resolve({ proc, engine: 'claude', prompt: 'continue' });
  await feeding;
  assert.equal(c.status, 'failed');
  assert.equal(app.ex.runs.size, 0);
  assert.ok(proc.killed);
});

for (const event of ['SIGINT', 'SIGTERM', 'uncaughtException']) {
  test('shutdown terminates remote runs on ' + event, async t => {
    const app = remoteHarness(t), { dispatching, run } = await remoteDispatch(app, 'remote-shutdown-' + event);
    await dispatching;
    app.handlers.get(event)(new Error('fixture shutdown'));
    assert.ok(run.proc.killed);
    assert.equal(app.ex.runs.size, 0);
  });
}

test('remote task failures are interrupted instead of reported idle', async t => {
  const app = remoteHarness(t), { c, dispatching, run } = await remoteDispatch(app, 'remote-exit-error');
  await dispatching;
  run.proc.stderr.emit('data', 'fixture authentication failed');
  run.proc.closed = true; run.proc.emit('close', 1, null);
  assert.equal(c.status, 'interrupted');
  assert.equal(app.sessions.get(c.sessionId).turnOpen, false);
});

test('a failed remote writeup reports its error while preserving the verified result', async t => {
  const app = remoteHarness(t), { c, dispatching, run } = await remoteDispatch(app, 'remote-writeup-failure');
  await dispatching;
  run.proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'eng-writeup' }) + '\n');
  run.proc.stdout.emit('data', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'FLAG: result{solved}' }] } }) + '\n');
  await verdict(app, c);
  run.proc.closed = true; run.proc.emit('close', 0, null);
  const writeup = await app.drainUntilRun();
  assert.equal(c.wpFed, true);
  writeup.proc.stderr.emit('data', 'fixture authentication failed');
  writeup.proc.closed = true; writeup.proc.emit('close', 1, null);
  assert.equal(c.flag, 'result{solved}'); assert.equal(c.status, 'solved');
  assert.match(app.sessions.get(c.sessionId).rb.tail(4000), /fixture authentication failed/);
  assert.ok(c.timeline.some(e => e.event === 'remote-exit-error'));
});

test('the transfer pipeline preserves binary bytes using real local child processes', async t => {
  const app = harness(t), ex = new app.RemoteCliExecutor(EXEC_CFG);
  const input = path.join(app.root, 'input.bin'), output = path.join(app.root, 'output.bin');
  const bytes = Buffer.alloc(256 * 1024); for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  fs.writeFileSync(input, bytes);
  await ex.transfer(process.execPath, ['-e', "process.stdout.end(require('fs').readFileSync(process.argv[1]))", input],
    process.execPath, ['-e', "process.stdin.pipe(require('fs').createWriteStream(process.argv[1]))", output]);
  assert.deepEqual(fs.readFileSync(output), bytes);
});

for (const mode of ['codex', 'check']) test(`the remote protocol probe supports ${mode} without real SSH`, async t => {
  const commands = [], inputs = [], output = [];
  const source = fs.readFileSync(path.join(__dirname, 'remote-cli-probe.cjs'), 'utf8');
  await vm.runInNewContext(source, {
    __dirname, setTimeout, clearTimeout, console: { log: value => output.push(value), error() {} },
    process: { argv: ['node', 'probe', 'srv1', mode], exit: code => { throw new Error('probe exit ' + code); } },
    require: name => name === 'fs' ? { ...fs, readFileSync: (file, encoding) => file === path.join(__dirname, '..', 'data', 'config.json')
      ? JSON.stringify({ executors: [{ ...EXEC_CFG, engines: ['codex'] }] }) : fs.readFileSync(file, encoding) }
      : name === 'child_process' ? { spawn: (cmd, args) => {
        assert.equal(cmd, 'ssh'); commands.push(args.at(-1));
        const child = childFixture();
        child.stdin.on('data', value => inputs.push({ command: args.at(-1), text: value.toString(), closed: () => child.stdin.writableEnded }));
        setImmediate(() => {
          child.stdout.emit('data', args.at(-1).includes('def check(engine)')
            ? '{"claude":"ready","codex":"ready"}\n' : 'non-json fixture\nnull\n' + JSON.stringify({ type: 'thread.started', thread_id: 'probe-thread' }) + '\n');
          child.emit('close', 0);
        });
        return child;
      } } : require(name),
  });
  assert.ok(commands.every(command => command.includes('.config/ctf-ops/env')));
  assert.ok(output.every(value => !String(value).includes(EXEC_CFG.user + '@')));
  if (mode === 'check') {
    assert.equal(inputs.length, 0);
    assert.ok(commands.every(command => !command.includes('codex exec')));
    return;
  }
  assert.ok(commands.some(command => command.includes("resume 'probe-thread' -")));
  assert.ok(commands.some(command => command.includes('cd "$HOME"/\'ctf/probe\'')));
  assert.ok(commands.filter(command => command.includes('codex exec')).every(command => command.includes('--skip-git-repo-check --sandbox workspace-write')));
  assert.equal(inputs.length, 2);
  for (const input of inputs) {
    assert.match(input.command, /start_new_session=True/);
    assert.equal(typeof JSON.parse(input.text), 'string');
    assert.equal(input.closed(), false);
  }
  assert.ok(output.some(value => String(value).includes('(非JSON) × 1')));
  assert.ok(output.every(value => !String(value).includes('undefined')));
});

test('a down remote executor parks its queued items without blocking local', async t => {
  const app = remoteHarness(t);
  app.ex.down = true; // 探活失败
  const remote = app.add('remote-parked');
  remote.executor = 'srv1'; remote.status = 'queued';
  app.queue.push(remote.id);
  const local = app.add('local-unblocked'); // draft,直接派发
  const r = await app.dispatchChallenge(local);
  assert.equal(r.ok, true);
  assert.equal(local.status, 'running');
  assert.deepEqual([...app.queue], [remote.id]); // 远程项仍留在队列
  await tick(); await tick();
});

test('live remote transport and process cleanup', { skip: !process.env.CTF_LIVE_EXECUTORS }, async t => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'config.json'), 'utf8'));
  const quote = value => "'" + String(value).replace(/'/g, "'\\''") + "'";
  for (const id of process.env.CTF_LIVE_EXECUTORS.split(',')) await t.test(id, async t => {
    const cfg = config.executors.find(e => e.id === id);
    assert.ok(cfg, 'requested executor must be configured');
    let cleanupLocal, cleanupRemote;
    const app = harness({ after: fn => { cleanupLocal = fn; } }), c = app.add('console-probe-' + require('node:crypto').randomBytes(12).toString('hex'));
    c.executor = id; c.engine = 'claude'; app.store.config.executors = [cfg];
    const ex = new app.RemoteCliExecutor(cfg); app.remoteExecutors.set(id, ex);
    const originalArgs = ex.sshArgs.bind(ex);
    ex.sshArgs = (cmd, extra = []) => originalArgs(cmd, ['-o', 'UserKnownHostsFile=' + path.join(app.root, 'known-hosts'), ...extra]);
    t.after(async () => {
      try { await cleanupRemote?.(); }
      finally { ex.stop(); await cleanupLocal(); }
    });
    await ex.probeAlive();
    assert.equal(ex.down, false, ex.error);
    t.diagnostic('SSH reachable; engine login states: ' + JSON.stringify(ex.engineStatus));
    const remoteDir = ex.remoteShellDir(c);
    const python = code => ex.exec('python3 -c ' + quote(code) + ' ' + remoteDir, 20000);
    const cleanup = `import os,pathlib,shutil,signal,sys
p=pathlib.Path(sys.argv[1])
assert p.name==${JSON.stringify(c.dir)} and not p.is_symlink()
if (p/'pids.json').exists():
 import json
 for pid in json.loads((p/'pids.json').read_text()):
  try:
   if str(p).encode() in pathlib.Path('/proc',str(pid),'cmdline').read_bytes(): os.kill(pid,signal.SIGKILL)
  except (FileNotFoundError,ProcessLookupError): pass
if p.exists(): shutil.rmtree(p)
`;
    cleanupRemote = () => python(cleanup);
    await ex.exec(`mkdir -p -- ${remoteDir}`, 20000);
    await python(`import pathlib,sys
p=pathlib.Path(sys.argv[1])/'env-home'/'.config'/'ctf-ops'; p.mkdir(parents=True)
(p/'env').write_text("CTF_OPS_ENV_PROBE='fixture-env-value'\\nprintf 'fixture-do-not-leak'\\n")`);
    const configuredArgs = ex.sshArgs.bind(ex);
    ex.sshArgs = (cmd, extra) => {
      const args = configuredArgs(cmd, extra);
      args[args.length - 1] = 'HOME=' + remoteDir + '/env-home\n' + args.at(-1);
      return args;
    };
    try {
      const envResult = await ex.exec('python3 -c ' + quote("import os; assert os.environ.get('CTF_OPS_ENV_PROBE') == 'fixture-env-value'; print('environment-loaded')"), 20000);
      assert.equal(envResult.trim(), 'environment-loaded', 'sourced config must export values without contaminating transport stdout');
    } finally { ex.sshArgs = configuredArgs; }
    t.diagnostic('noninteractive remote environment loading verified');
    const bytes = require('node:crypto').randomBytes(256 * 1024);
    const localFile = path.join(app.root, 'tasks', c.dir, 'input.bin'); fs.writeFileSync(localFile, bytes);
    c.attachments.push({ origName: 'input.bin', diskPath: 'tasks/' + c.dir + '/input.bin', size: bytes.length });
    await ex.prepareWorkspace(c);
    const hash = await python(`import hashlib,pathlib,sys
p=pathlib.Path(sys.argv[1]); data=(p/'input.bin').read_bytes()
(p/'artifacts').mkdir(exist_ok=True); (p/'artifacts'/'copy.bin').write_bytes(data)
print(hashlib.sha256(data).hexdigest())`);
    assert.equal(hash.trim(), require('node:crypto').createHash('sha256').update(bytes).digest('hex'));
    await ex.pullArtifacts(c);
    assert.deepEqual(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'artifacts', 'remote-' + id, 'artifacts', 'copy.bin')), bytes);
    t.diagnostic('256 KiB binary upload/download verified byte-for-byte');

    const childScript = 'import time\ntime.sleep(120)\n';
    const engineScript = `#!/usr/bin/env python3
import json,os,pathlib,signal,subprocess,sys,time
p=pathlib.Path.cwd()
if (p/'blocked').exists(): signal.signal(signal.SIGTERM,signal.SIG_IGN)
else: sys.stdin.read()
child=subprocess.Popen([sys.executable,str(p/'child.py')])
(p/'pids.json').write_text(json.dumps([os.getpid(),child.pid]))
print(json.dumps({'type':'system','subtype':'init','session_id':'fixture-session'}),flush=True)
time.sleep(120)
`;
    await python(`import pathlib,sys
p=pathlib.Path(sys.argv[1]); (p/'bin').mkdir()
(p/'bin'/'claude').write_text(${JSON.stringify(engineScript)}); (p/'bin'/'claude').chmod(0o700)
(p/'child.py').write_text(${JSON.stringify(childScript)})`);
    const testArgs = ex.sshArgs.bind(ex);
    ex.sshArgs = (cmd, extra) => testArgs('export PATH=' + remoteDir + '/bin:"$PATH"; ' + cmd, extra);
    ex.engineStatus = {}; // Only this connection uses the isolated dummy CLI; no model is invoked.
    await app.dispatchChallenge(c, true);
    await python(`import pathlib,sys,time
p=pathlib.Path(sys.argv[1])/'pids.json'
end=time.monotonic()+8
while not p.exists() and time.monotonic()<end: time.sleep(.05)
assert p.exists(), 'dummy engine did not start'`);
    await app.stopChallenge(c);
    const checkStopped = () => python(`import json,pathlib,sys,time
p=pathlib.Path(sys.argv[1]); pids=json.loads((p/'pids.json').read_text())
def alive(pid):
 try: return pathlib.Path('/proc',str(pid),'stat').read_text().split(') ')[1].split()[0] != 'Z'
 except FileNotFoundError: return False
end=time.monotonic()+8
while any(alive(pid) for pid in pids) and time.monotonic()<end: time.sleep(.1)
print(json.dumps([pid for pid in pids if alive(pid)]))`);
    assert.deepEqual(JSON.parse((await checkStopped()).trim()), [], 'stopping must terminate the remote engine and its child');
    t.diagnostic('remote engine and child termination verified');
    await python(`import pathlib,sys
p=pathlib.Path(sys.argv[1]); (p/'pids.json').unlink(); (p/'blocked').touch()`);
    const blocked = await ex.spawnTurn(c, 'x'.repeat(512 * 1024));
    blocked.proc.stdout.resume(); blocked.proc.stderr.resume();
    blocked.proc.stdin.write(JSON.stringify(blocked.prompt) + '\n');
    await python(`import pathlib,sys,time
p=pathlib.Path(sys.argv[1])/'pids.json'; end=time.monotonic()+8
while not p.exists() and time.monotonic()<end: time.sleep(.05)
assert p.exists()`);
    blocked.proc.kill();
    assert.deepEqual(JSON.parse((await checkStopped()).trim()), [], 'cancellation must force-kill a TERM-resistant engine even when prompt delivery is blocked');
    t.diagnostic('blocked stdin and TERM-resistant process cleanup verified');
  });
});

test('MCP cc-switch import hands a deep link to the registered protocol handler', async t => {
  const children = []; const replies = [];
  const app = harness(t, { spawn: (command, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    children.push({ command, args });
    queueMicrotask(() => child.emit('close', replies.length ? replies.shift() : 0));
    return child;
  } });
  replies.push(1); // reg query: 系统里没有注册 ccswitch 协议
  const missing = await api(app, 'POST', '/api/mcp/install', { client: 'cc-switch' });
  assert.equal(missing.status, 503); assert.match(missing.body.error, /cc-switch/);
  assert.equal(children.length, 1, 'a missing protocol handler must not launch anything');
  replies.push(0, 0); // reg query 与协议处理器都成功
  const result = await api(app, 'POST', '/api/mcp/install', { client: 'cc-switch' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  if (process.platform === 'win32') {
    assert.equal(children[1].command.toLowerCase().endsWith(path.join('system32', 'reg.exe')), true);
    assert.deepEqual(Array.from(children[1].args), ['query', 'HKCR\\ccswitch\\shell\\open\\command']);
    assert.equal(children[2].command.toLowerCase().endsWith(path.join('system32', 'rundll32.exe')), true);
    assert.equal(children[2].args[0], 'url.dll,FileProtocolHandler');
  } else {
    assert.equal(children[1].command, process.platform === 'darwin' ? 'open' : 'xdg-open');
  }
  const url = new URL(process.platform === 'win32' ? children[2].args[1] : children[1].args[0]);
  assert.equal(url.protocol, 'ccswitch:'); assert.equal(url.host, 'v1'); assert.equal(url.pathname, '/import');
  assert.equal(url.searchParams.get('resource'), 'mcp');
  assert.equal(url.searchParams.get('apps'), 'claude,codex');
  assert.equal(url.searchParams.get('enabled'), 'true');
  const config = JSON.parse(Buffer.from(url.searchParams.get('config'), 'base64').toString('utf8'));
  assert.deepEqual(config, { mcpServers: { 'ctf-ops': { type: 'stdio', command: app.process.execPath, args: [path.join(app.root, 'mcp-server.cjs')] } } });
  assert.equal((await api(app, 'POST', '/api/mcp/install', { client: 'other' })).status, 400);
});

test('MCP CLI import drives the client binary with quoted argv and reports missing binaries', { skip: process.platform !== 'win32' }, async t => {
  const app = harness(t);
  const shim = path.join(app.root, 'shim'), empty = path.join(app.root, 'empty');
  fs.mkdirSync(shim); fs.mkdirSync(empty);
  const log = path.join(shim, 'args.txt');
  fs.writeFileSync(path.join(shim, 'claude.cmd'), `@echo off\r\necho %* > "${log}"\r\n`);
  const previous = process.env.PATH;
  process.env.PATH = shim + ';' + previous; // 子进程继承的是真实环境,这里改的就是 spawn 看到的那份
  t.after(() => { process.env.PATH = previous; });
  const result = await api(app, 'POST', '/api/mcp/install', { client: 'claude' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const logged = fs.readFileSync(log, 'utf8');
  assert.match(logged, /"mcp" "add" "-s" "user" "ctf-ops" "--"/);
  assert.ok(logged.includes(app.process.execPath) && logged.includes(path.join(app.root, 'mcp-server.cjs')), logged);
  process.env.PATH = empty;
  const notFound = await api(app, 'POST', '/api/mcp/install', { client: 'claude' });
  assert.equal(notFound.status, 503); assert.match(notFound.body.error, /PATH/);
});

test('MCP CLI import reports the end of oversized output', async t => {
  const calls = [];
  const app = harness(t, { process: { platform: 'linux' }, spawn: (command, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    calls.push({ command, args: Array.from(args) });
    queueMicrotask(() => {
      if (command === '/bin/sh') child.emit('close', 0);
      else if (args[1] === 'remove') child.emit('close', 1); // no existing entry is allowed
      else { child.stdout.emit('data', 'x'.repeat(2 * 1024 * 1024) + '\nCLI_TAIL_DIAGNOSTIC'); child.emit('close', 1); }
    });
    return child;
  } });
  const result = await api(app, 'POST', '/api/mcp/install', { client: 'claude' });
  assert.equal(result.status, 502);
  assert.match(result.body.error, /CLI_TAIL_DIAGNOSTIC/);
  assert.ok(calls.some(call => call.command === 'claude' && call.args[1] === 'add'));
});

test('timed out MCP removal is force-killed and does not race with adding', async t => {
  const calls = [], signals = [];
  const app = harness(t, { process: { platform: 'linux' }, setTimeout: (fn, ms) => setTimeout(fn, ms === 30000 ? 10 : ms), spawn: (command, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = signal => { signals.push(signal); return true; };
    calls.push({ command, args: Array.from(args) });
    if (command === '/bin/sh') queueMicrotask(() => child.emit('close', 0));
    return child;
  } });
  const result = await api(app, 'POST', '/api/mcp/install', { client: 'claude' });
  assert.equal(result.status, 502);
  assert.deepEqual(signals, ['SIGKILL']);
  assert.equal(calls.some(call => call.command === 'claude' && call.args[1] === 'add'), false);
});

test('competitions may reuse a title; only a repeat inside one competition is numbered', async t => {
  const app = harness(t);
  const create = (title, contest) => api(app, 'POST', '/api/challenges', { title, boardId: 'web', contest });
  const made = [];
  for (const [title, contest] of [['signin', 'Cup A'], ['signin', 'Cup B'], ['SignIn', 'Cup A'], ['signin', 'Cup A']]) made.push((await create(title, contest)).body.challenge);
  assert.deepEqual(made.map(c => c.title), ['signin', 'signin', 'SignIn (2)', 'signin (3)']);
  assert.equal(new Set(made.map(c => c.dir.toLowerCase())).size, 4, 'every challenge owns its directory');
  assert.deepEqual(made.map(c => c.dir), ['signin', 'signin (2)', 'SignIn (3)', 'signin (4)'], 'directories are numbered from the title as entered');
  for (const c of made) assert.ok(fs.statSync(path.join(app.root, 'tasks', c.dir)).isDirectory());
  // Saving other fields with an unchanged title leaves a numbered directory alone.
  const kept = await api(app, 'PUT', '/api/challenges/' + made[1].id, { title: 'signin', desc: 'edited' });
  assert.deepEqual([kept.status, kept.body.challenge.dir], [200, 'signin (2)']);
  const longTitle = 'x'.repeat(100);
  const [first, second] = [(await create(longTitle, '')).body.challenge, (await create(longTitle, 'Cup B')).body.challenge];
  assert.deepEqual([first.dir.length, second.dir.length, second.dir.endsWith(' (2)')], [80, 80, true], 'the number fits inside the directory length limit');
});

test('exporting writeups copies only confirmed challenges of one competition into its folder', async t => {
  const app = harness(t);
  const make = (title, contest, boardId, flag, writeup) => {
    const c = app.newChallenge(boardId, title); c.contest = contest; c.flag = flag; c.status = flag ? 'solved' : 'idle';
    fs.mkdirSync(path.join(app.root, 'tasks', c.dir)); app.store.challenges.push(c);
    if (writeup) { fs.mkdirSync(path.dirname(path.join(app.root, 'tasks', c.dir, writeup)), { recursive: true }); fs.writeFileSync(path.join(app.root, 'tasks', c.dir, writeup), '# ' + title); }
    return c;
  };
  const web = make('sqli', 'Cup: 2026', 'web', 'flag{a}', 'writeup.md');
  const pwn = make('heap', 'Cup: 2026', 'pwn', 'flag{b}', 'artifacts/remote-srv1/WP-final.md');
  const bare = make('nowp', 'Cup: 2026', 'web', 'flag{c}');
  const open = make('unsolved', 'Cup: 2026', 'web', null, 'writeup.md');
  make('other', 'Elsewhere', 'web', 'flag{d}', 'writeup.md');
  const run = body => api(app, 'POST', body.preview ? '/api/wp-preview' : '/api/wp-export', { contest: 'Cup: 2026', ...body });

  const before = await run({ preview: true });
  assert.deepEqual(before.body.items.map(item => item.state).sort(), ['missing', 'new', 'new']);
  assert.equal(fs.existsSync(path.join(app.root, 'data', 'wp-history.json')), false);
  const all = await run({});
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.equal(all.body.dir, path.join(app.root, 'exports', 'Cup_ 2026-wp'));
  assert.deepEqual(all.body.exported.map(x => x.file).sort(), ['Pwn-heap--' + pwn.id + '.md', 'Web-sqli--' + web.id + '.md']);
  assert.deepEqual(all.body.missing.map(x => x.id), [bare.id]); assert.equal(all.body.unsolved, 1);
  assert.deepEqual(fs.readdirSync(all.body.dir).sort(), ['Pwn-heap--' + pwn.id + '.md', 'Web-sqli--' + web.id + '.md'], 'unconfirmed and foreign challenges stay out');
  assert.equal(fs.readFileSync(path.join(all.body.dir, 'Pwn-heap--' + pwn.id + '.md'), 'utf8'), '# heap');

  const after = await run({ preview: true });
  assert.deepEqual(after.body.items.map(item => item.state).sort(), ['exported', 'exported', 'missing']);
  const batch = await run({ batch: true, ids: [web.id] });
  assert.equal(path.dirname(batch.body.dir), all.body.dir);
  const stale = await run({ batch: true, ids: [web.id], expected: Object.fromEntries(after.body.items.map(x => [x.id, x])) });
  assert.equal(stale.body.exported.length, 0);
  assert.equal(stale.body.missing[0].id, web.id);
  assert.equal((await run({ preview: true })).body.items.find(x => x.id === web.id).count, 2);
  fs.rmSync(all.body.dir, { recursive: true });
  assert.deepEqual((await run({ boardIds: ['pwn'] })).body.exported.map(x => x.id), [pwn.id], 'one direction');
  assert.deepEqual((await run({ ids: [web.id, open.id] })).body.exported.map(x => x.id), [web.id], 'hand-picked challenges; unconfirmed ones are skipped');
  assert.deepEqual(fs.readdirSync(all.body.dir).sort(), ['Pwn-heap--' + pwn.id + '.md', 'Web-sqli--' + web.id + '.md'], 'batches collect in the same folder');

  assert.equal((await run({ ids: [open.id] })).status, 404);
  assert.equal((await run({ ids: 'x' })).status, 400);
  assert.equal((await api(app, 'POST', '/api/wp-export', { contest: 'Nope' })).status, 404);
  // A writeup hard-linked to a file outside the task directory is not exported.
  fs.rmSync(path.join(app.root, 'tasks', web.dir, 'writeup.md'));
  fs.linkSync(path.join(app.root, 'data', 'config.json'), path.join(app.root, 'tasks', web.dir, 'writeup.md'));
  assert.deepEqual((await run({ ids: [web.id] })).body.missing.map(x => x.id), [web.id]);
});

test('a flag window trimmed inside a token never reports the tail of that token as a new candidate', async t => {
  const app = harness(t);
  const filler = 'lorem ipsum dolor sit amet '.repeat(60); // > 1024 chars after each token
  const text = 'FLAG: flag{abcd_1234_real}\n' + filler + ' DASCTF{second_real_one} ' + filler + ' x.custom{third_value_ok} ' + filler;
  for (const size of [1, 2, 3, 5, 7, 4096]) {
    // Exercise thousands of stream boundaries with safe templates; regex-check covers timed custom-rule trimming.
    const window = app.makeFlagWindow(app.store.config.flagRegex, ['custom{...}'], true), values = [];
    for (let i = 0; i < text.length; i += size) values.push(...window.feed(text.slice(i, i + size)).map(hit => hit.value));
    const warnings = (await api(app, 'GET', '/api/state')).body.flagRegexWarnings;
    assert.deepEqual([...new Set(values)].sort(), ['DASCTF{second_real_one}', 'custom{third_value_ok}', 'flag{abcd_1234_real}'], 'delta size ' + size + '; regex warnings: ' + JSON.stringify(warnings));
  }
  // A token that only completes after the window was trimmed is still found, and reset() forgets the trim.
  const window = app.makeFlagWindow('', [], true);
  assert.equal(window.feed(filler + ' late{').length, 0);
  assert.equal(window.feed('abcd1234}').map(hit => hit.value).join(), 'late{abcd1234}');
  window.feed(filler); window.reset();
  assert.equal(window.feed('zeta{abcd1234} ').map(hit => hit.value).join(), 'zeta{abcd1234}');
});

test('rejecting another candidate keeps the accepted flag and its pending writeup', async t => {
  const app = harness(t), c = app.add('verdict-keeps-writeup'), sent = [];
  await app.dispatchChallenge(c, true);
  const request = app.zc.req;
  app.zc.req = async (method, params, ...rest) => { if (method === 'session/send') sent.push(params.content); return request.call(app.zc, method, params, ...rest); };
  app.appendDelta(c, 'FLAG: flag{right}\nFLAG: flag{wrong}\n');
  assert.equal((await verdict(app, c, true, 'flag{right}')).status, 200);
  const action = c.pendingAction;
  assert.deepEqual([action.kind, action.status], ['writeup', 'pending'], 'the writeup waits for the running turn');
  assert.equal((await verdict(app, c, false, 'flag{wrong}')).status, 200);
  assert.equal(c.pendingAction, action, 'the same follow-up survives the unrelated rejection');
  assert.deepEqual([c.flag, action.revision, action.status], ['flag{right}', c.verdictRevision, 'pending']);
  app.turnCompleted(c); await tick(); await tick();
  assert.equal(sent.filter(text => /writeup\.md/.test(text)).length, 1, 'the writeup is requested once the turn ends');
  // A failed save rolls the revision back with everything else.
  const d = app.add('verdict-rollback');
  await app.dispatchChallenge(d, true);
  app.appendDelta(d, 'FLAG: flag{one}\nFLAG: flag{two}\n');
  await verdict(app, d, true, 'flag{one}');
  const before = [d.pendingAction, d.pendingAction.revision, d.verdictRevision], save = app.store._save;
  app.store._save = () => false;
  assert.equal((await verdict(app, d, false, 'flag{two}')).status, 500);
  app.store._save = save;
  assert.deepEqual([d.pendingAction, d.pendingAction.revision, d.verdictRevision], before);
});

test('a stop that fails puts the pending writeup back; a confirmed stop drops it', async t => {
  const app = harness(t), c = app.add('stop-keeps-writeup');
  await app.dispatchChallenge(c, true);
  app.appendDelta(c, 'FLAG: flag{kept}\n');
  await verdict(app, c, true, 'flag{kept}');
  const action = c.pendingAction, request = app.zc.req;
  app.zc.req = async (method, ...rest) => { if (method === 'session/stop') throw Object.assign(new Error('fixture stop failure'), { code: 'TIMEOUT' }); return request.call(app.zc, method, ...rest); };
  await assert.rejects(app.stopChallenge(c), error => error.status === 502);
  assert.equal(c.pendingAction, action); assert.equal(action.revision, c.verdictRevision);
  app.zc.req = request;
  await app.stopChallenge(c);
  assert.equal(c.pendingAction, null, 'an operator stop cancels the follow-up');
});

test('a desktop connection that drops while it is being set up is retried and reconciles nothing', async t => {
  const app = harness(t), c = app.add('attach-drop');
  c.sessionId = 'sess_live'; c.status = 'running';
  fs.writeFileSync(path.join(app.root, 'desktop-client.cjs'), `
    const state = globalThis.__attachFixture = { clients: [] };
    exports.DesktopClient = class { constructor(options) { this.options = options; this.workspaces = new Map(); state.clients.push(this); }
      async connect() {} close() {} };`);
  t.after(() => { delete globalThis.__attachFixture; });
  const gate = deferred(); let retries = 0, reads = 0;
  app.zc.wantUp = true; app.zc.down = true; app.zc._retryDesktop = () => retries++;
  app.zc.req = async method => { if (method === 'workspace/check') return gate.promise; reads++; return { error: { code: 'PROC_DOWN', message: 'down' } }; };
  const attaching = app.zc._spawn();
  await tick();
  const client = globalThis.__attachFixture.clients[0];
  assert.equal(app.zc.desktop, client);
  client.options.onClose(); // the renderer reloads while readiness is still being checked
  assert.equal(retries, 1);
  await app.zc._spawn();
  assert.equal(retries, 2, 'a retry arriving while the old attempt is still finishing re-arms instead of vanishing');
  gate.resolve({ result: { ok: true } });
  await attaching;
  assert.equal(reads, 0, 'no session is probed through a connection that is already gone');
  assert.deepEqual([c.status, c.sessionId, app.zc.connecting], ['running', 'sess_live', false], 'the live native session is not declared lost');
});

test('a session that answers again is no longer treated as disconnected', async t => {
  const app = harness(t), c = app.add('recovered-link');
  app.zc.desktop = {};
  await app.dispatchChallenge(c, true);
  const s = app.sessions.get(c.sessionId);
  s.connectionLost = true;
  await assert.rejects(app.stopChallenge(c), error => error.status === 503);
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'activity' } });
  assert.equal(s.connectionLost, undefined, 'an event through the live connection proves the session reachable');
  await app.stopChallenge(c);
  assert.equal(c.status, 'failed');
});

test('output without an offset reads the tail, and a refused dispatch does not switch executors first', async t => {
  const app = harness(t), c = app.add('tail-default');
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'session.log'), 'a'.repeat(100) + 'TAIL');
  const tail = await api(app, 'GET', `/api/challenges/${c.id}/output?limit=4`);
  assert.deepEqual([tail.body.text, tail.body.eof], ['TAIL', true]);
  assert.equal((await api(app, 'GET', `/api/challenges/${c.id}/output?offset=0&limit=4`)).body.text, 'aaaa');

  await app.dispatchChallenge(c, true); app.turnCompleted(c);
  const sid = c.sessionId;
  c.archived = true;
  const refused = await api(app, 'POST', `/api/challenges/${c.id}/dispatch`, { executor: 'nope' });
  assert.equal(refused.status, 409);
  assert.deepEqual([c.sessionId, c.executor], [sid, 'local'], 'the session survives a dispatch that was never going to run');
});


test('theory questions go straight to the model API and the reply decides the question type', async t => {
  const app = harness(t), seen = [];
  const parse = text => JSON.parse(JSON.stringify(app.parseQuizAnswers(text))); // plain arrays: the server runs in its own realm
  assert.deepEqual(parse('答案：B\n依据…').map(a => [a.kind, a.value]), [['单选', 'B']]);
  assert.deepEqual(parse('**答案：** A、C，D').map(a => [a.kind, a.value]), [['多选', 'ACD']]);
  assert.deepEqual(parse('第1题 答案：错误。\n2. 答案：√\n第3题 答案：CBC\n- 答案: B. TCP').map(a => [a.no, a.kind, a.value]),
    [['1', '判断', '错误'], ['2', '判断', '正确'], ['3', '填空', 'CBC'], ['', '单选', 'B']]);
  assert.deepEqual(parse('答案：对称加密使用同一密钥'.padEnd(60, '。')).map(a => a.kind), ['简答']);
  assert.deepEqual(parse('没有按格式作答'), []);
  // Level maps come from a config file: anything beyond literals, comparisons and ternaries is never evaluated.
  const params = (map, level) => JSON.parse(JSON.stringify(app.quizLevelParams(map, level)));
  assert.deepEqual(params('{"reasoning_effort": reasoningLevel == "enabled" ? "high" : reasoningLevel}', 'enabled'), { reasoning_effort: 'high' });
  for (const unsafe of ['reasoningLevel["constructor"]["constructor"]("return process")()', '{"a": process.exit()}', '{"a": reasoningLevel.length}', '(() => ({a: 1}))()', '{"a": `x`}'])
    assert.deepEqual(params(unsafe, 'high'), {}, unsafe);

  // A provider that rejects thinking parameters on the first try, for both supported protocols.
  const provider = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', d => chunks.push(d)).on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks)), anthropic = req.url === '/anthropic/v1/messages';
      seen.push({ url: req.url, key: req.headers['x-api-key'] || req.headers.authorization, body });
      if (body.thinking || body.reasoning_effort || body.output_config) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":{"message":"unknown parameter"}}'); }
      if (body.model === 'broken') { res.writeHead(500); return res.end('upstream down'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(anthropic ? { content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: '答案：ACD\n因为……' }], stop_reason: 'end_turn' }
        : { choices: [{ message: { content: '答案：正确' } }] }));
    });
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => provider.close());
  const base = 'http://127.0.0.1:' + provider.address().port;
  // zcode's own files are the only source of channels, thinking levels per model, and how a level maps onto the request.
  app.store.config.zcodeCli = path.join(app.root, 'zcode', 'glm', 'zcode.cjs');
  const level = (values, map) => ({ optionSpecs: { reasoningLevel: { ...(values ? { values } : {}), ...(map ? { map } : {}) } } });
  fs.mkdirSync(path.join(app.root, 'zcode', 'config', 'provider'), { recursive: true });
  fs.writeFileSync(path.join(app.root, 'zcode', 'config', 'provider', 'zcode-builtin.json'), JSON.stringify({ config: {
    providerConfigRules: { templateRules: [{ templateId: 'tpl', templateNameMap: { 'zh-CN': '模板渠道' },
      config: { api: { type: 'anthropic-messages', baseUrl: base + '/anthropic' }, builtinModelIds: ['tm'] } }], providerRules: [] },
    modelConfigRules: {
      modelRules: [{ modelMatch: '.*', config: { ...level(['disabled', 'enabled'], '{}'), properties: { inputFormat: { supportsImage: false } } } },
        { modelMatch: 'M1', config: { ...level(['low', 'high', 'max']), properties: { inputFormat: { supportsImage: true } } } }],
      modelApiRules: [
        { modelMatch: '.*', apiTypeMatch: 'anthropic-messages', config: level(null, 'reasoningLevel == "disabled"\n ? {"thinking": {"type": "disabled"}}\n : {"thinking": {"type": "adaptive"}, "output_config": {"effort": reasoningLevel == "enabled" ? "high" : reasoningLevel}}') },
        { modelMatch: '.*', apiTypeMatch: 'openai-chat-completions', config: level(null, "{'reasoning_effort': reasoningLevel == \"enabled\" ? \"high\" : reasoningLevel}") }],
      providerSiteRules: [{ modelMatch: 'm2', apiTypeMatch: 'openai-chat-completions', baseUrlMatch: base.replace(/\./g, '\\.') + '/v1/?', config: level(['none', 'low', 'medium', 'high']) },
        { modelMatch: 'm2', baseUrlMatch: 'https://elsewhere\\.example/v1', config: level(['max']) }],
      templateModelRules: [{ templateId: 'tpl', modelId: 'tm', config: level(['enabled']) }, { templateId: 'other', modelId: 'm1', config: level(['max']) }],
      builtinProviderModelRules: [],
    } } }));
  fs.mkdirSync(path.join(app.root, '.zcode', 'v2'), { recursive: true });
  fs.writeFileSync(path.join(app.root, '.zcode', 'v2', 'provider_config.json'), JSON.stringify({ config: { providerConfigRules: { providerRules: [
    { providerId: 'p-anthropic', providerName: 'A', config: { access: { type: 'api-key', apiKey: 'sk-secret-a' }, api: { type: 'anthropic-messages', baseUrl: base + '/anthropic' }, personalModelIds: ['m1', 'broken'] } },
    { providerId: 'p-openai', config: { access: { type: 'api-key', apiKey: 'sk-secret-o' }, api: { type: 'openai-chat-completions', baseUrl: base + '/v1/' }, personalModelIds: ['m2'] } },
    { providerId: 'p-tpl', templateId: 'tpl', config: { access: { type: 'api-key', apiKey: 'sk-secret-t' } } },
    { providerId: 'p-nokey', config: { access: { type: 'account' }, api: { type: 'anthropic-messages', baseUrl: base }, personalModelIds: ['m3'] } },
  ] }, modelConfigRules: { providerModelRules: [{ providerId: 'p-anthropic', modelId: 'broken', config: level(['disabled', 'enabled', 'max']) }], manualProviderModelRules: [] } } }));

  const listed = await api(app, 'GET', '/api/quiz');
  assert.deepEqual(listed.body.channels, [
    { providerId: 'p-anthropic', providerName: 'A', models: [{ id: 'm1', levels: ['low', 'high', 'max'], image: true }, { id: 'broken', levels: ['disabled', 'enabled', 'max'], image: false }] },
    { providerId: 'p-openai', providerName: 'p-openai', models: [{ id: 'm2', levels: ['none', 'low', 'medium', 'high'], image: false }] },
    { providerId: 'p-tpl', providerName: '模板渠道', models: [{ id: 'tm', levels: ['enabled'], image: false }] },
  ], 'only channels with an API key and a supported protocol; levels and image support resolved per model the way zcode layers its rules');
  assert.deepEqual(listed.body.model, { providerId: 'p-anthropic', modelId: 'm1', reasoningLevel: 'high' }, 'no medium on this model: the middle of its levels is the default');
  assert.ok(!JSON.stringify(listed.body).includes('sk-secret'), 'API keys never leave the server');

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  const asked = await api(app, 'POST', '/api/quiz', { contest: '理论赛', text: '以下哪些是对称算法？', images: ['data:image/png;base64,' + png.toString('base64')], wait: true });
  assert.equal(asked.status, 200);
  const item = asked.body.item;
  assert.deepEqual([item.status, item.contest, item.answers.map(a => a.kind + a.value).join()], ['done', '理论赛', '多选ACD']);
  assert.deepEqual(seen.map(r => [r.url, r.key, r.body.thinking, r.body.output_config]), [['/anthropic/v1/messages', 'sk-secret-a', { type: 'adaptive' }, { effort: 'high' }],
    ['/anthropic/v1/messages', 'sk-secret-a', undefined, undefined]], "the level is sent the way zcode's rule maps it; a gateway that rejects it gets one retry without");
  assert.deepEqual(seen[1].body.messages[0].content.map(b => b.type), ['image', 'text']);
  assert.equal(seen[1].body.messages[0].content[0].source.data, png.toString('base64'));
  const image = await api(app, 'GET', `/api/quiz/${item.id}/images/0`);
  assert.deepEqual([image.headers['content-type'], image.bytes.equals(png)], ['image/png', true]);
  assert.ok(!JSON.stringify(asked.body).includes('sk-secret'));
  assert.equal(app.store.challenges.length, 0, 'theory questions never become CTF challenges');

  // Levels are per model: one the model lacks is refused, and switching models falls back to that model's own default.
  assert.equal((await api(app, 'PUT', '/api/quiz/model', { reasoningLevel: 'medium' })).status, 400, 'm1 has no medium');
  assert.equal((await api(app, 'PUT', '/api/quiz/model', { providerId: 'p-nokey', modelId: 'm3' })).status, 400);
  assert.equal((await api(app, 'PUT', '/api/quiz/model', { providerId: 'p-tpl', modelId: 'tm' })).body.model.reasoningLevel, 'enabled');
  assert.equal((await api(app, 'PUT', '/api/quiz/model', { providerId: 'p-openai', modelId: 'm2' })).body.model.reasoningLevel, 'medium', 'thinking defaults to medium where the model has it');
  assert.equal((await api(app, 'PUT', '/api/quiz/model', { reasoningLevel: 'max' })).status, 400);
  seen.length = 0;
  const judged = (await api(app, 'POST', '/api/quiz', { text: 'TLS 1.3 移除了 RSA 密钥交换。', wait: true })).body.item;
  assert.deepEqual([judged.contest, judged.answers[0].kind, judged.answers[0].value, judged.model.reasoningLevel], ['', '判断', '正确', 'medium']);
  assert.deepEqual(seen.map(r => [r.url, r.key, r.body.reasoning_effort]), [['/v1/chat/completions', 'Bearer sk-secret-o', 'medium'], ['/v1/chat/completions', 'Bearer sk-secret-o', undefined]]);
  assert.equal(typeof seen[1].body.messages[1].content, 'string', 'text-only questions use a plain string body');

  assert.equal((await api(app, 'PUT', '/api/quiz/model', { providerId: 'p-anthropic', modelId: 'broken', reasoningLevel: 'disabled' })).status, 200);
  seen.length = 0;
  const failed = (await api(app, 'POST', '/api/quiz', { text: 'x', wait: true })).body.item;
  assert.deepEqual(seen[0].body.thinking, { type: 'disabled' });
  assert.equal(failed.status, 'failed'); assert.match(failed.error, /HTTP 500/);
  assert.equal((await api(app, 'PUT', '/api/quiz/model', { modelId: 'm1' })).body.model.reasoningLevel, 'high');
  assert.equal((await api(app, 'POST', `/api/quiz/${failed.id}/retry`, {})).status, 200);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal((await api(app, 'GET', '/api/quiz')).body.items.find(q => q.id === failed.id).status, 'done', 'retry reruns with the currently selected model');

  for (const bad of [{}, { text: ' ' }, { text: 'q', images: ['data:text/html;base64,AAAA'] }, { text: 'q', images: Array(9).fill('data:image/png;base64,AAAA') }, { text: 'q', contest: 'a\nb' }])
    assert.equal((await api(app, 'POST', '/api/quiz', bad)).status, 400);
  const saved = JSON.parse(fs.readFileSync(path.join(app.root, 'data', 'quiz.json'), 'utf8'));
  assert.equal(saved.items.length, 3);
  assert.equal((await api(app, 'DELETE', '/api/quiz/' + item.id)).status, 200);
  assert.equal((await api(app, 'GET', `/api/quiz/${item.id}/images/0`)).status, 404);
  assert.deepEqual(fs.readdirSync(path.join(app.root, 'data', 'quiz')).sort(), [], 'deleting a question removes its screenshots');

  const demo = { enabled: true, title: '模型演示', models: [
    { provider: 'Ollama', model: 'qwen', address: '127.0.0.1' },
    { provider: 'Local', model: 'llama', address: 'localhost' },
  ] };
  const defaultModel = { providerId: 'p-openai', modelId: 'm2', reasoningLevel: 'low' };
  assert.equal((await api(app, 'PUT', '/api/config', { demo, defaultModel })).status, 200);
  assert.deepEqual((await api(app, 'GET', '/api/config')).body.demo, demo);
  assert.deepEqual((await api(app, 'GET', '/api/state')).body.config.demo, demo);
  assert.equal((await api(app, 'PUT', '/api/config', { demo: { ...demo, models: [{ model: [] }] } })).status, 400);
  const demoQuiz = (await api(app, 'GET', '/api/quiz')).body;
  assert.deepEqual(demoQuiz.demoModels, demo.models);
  assert.deepEqual(demoQuiz.model, defaultModel);
  seen.length = 0;
  const demoItem = (await api(app, 'POST', '/api/quiz', { text: '2 + 2 等于几？', wait: true })).body.item;
  assert.deepEqual([demoItem.status, demoItem.model, seen[0].url, seen[0].body.model, seen[0].body.reasoning_effort],
    ['done', defaultModel, '/v1/chat/completions', 'm2', 'low']);

  assert.equal((await api(app, 'PUT', '/api/config', { defaultModel: { providerId: 'p-tpl', modelId: 'tm', reasoningLevel: 'enabled' } })).status, 200);
  seen.length = 0;
  assert.equal((await api(app, 'POST', `/api/quiz/${demoItem.id}/retry`, {})).body.item.model.modelId, 'tm');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(seen[0].body.model, 'tm');

  assert.equal((await api(app, 'PUT', '/api/config', { defaultModel: { ...defaultModel, modelId: 'unavailable' } })).status, 200);
  seen.length = 0;
  assert.equal((await api(app, 'POST', '/api/quiz', { text: '2 + 2 等于几？', wait: true })).status, 503);
  assert.equal(seen.length, 0, 'demo mode does not fall back to another channel');
  assert.equal((await api(app, 'PUT', '/api/config', { demo: { ...demo, enabled: false } })).status, 200);
  const restored = (await api(app, 'GET', '/api/quiz')).body;
  assert.equal(restored.demoModels, undefined);
  assert.equal(restored.model.modelId, 'm1', 'leaving demo mode restores the saved theory model');
});

test('account channels such as Start Plan answer theory questions through the zcode desktop', async t => {
  const app = harness(t), calls = [];
  app.store.config.zcodeCli = path.join(app.root, 'zcode', 'glm', 'zcode.cjs'); // no built-in rules: capabilities come from the desktop's list alone
  // No API-key channel at all: the only way to a model is the connected desktop, which owns the account login.
  const view = { providers: [{ providerId: 'account:zai-start-plan', providerName: 'Start Plan', models: [
    { modelId: 'GLM-5.3-Flash', config: { optionSpecs: { reasoningLevel: { values: ['low', 'high', 'max'] } }, properties: { inputFormat: { supportsImage: true } } } },
    { modelId: 'GLM-5.2', config: { optionSpecs: { reasoningLevel: { values: ['disabled', 'high', 'max'] } } } }] }] };
  let reply = '答案：B\n依据……', fail = null;
  const event = (sessionId, type, payload, agent) => app.zc.notifyHandler({ method: 'session/event', params: { sessionId, type, payload, ...(agent ? { agent } : {}) } });
  const desktop = { workspaces: new Map(), socket: new EventTarget(),
    models: async () => ({ result: view }), forget: async sid => { calls.push(['forget', sid]); },
    request: async (method, params, workspace) => {
      calls.push([method, JSON.parse(JSON.stringify(params)), workspace]); // plain copies: the server runs in its own realm
      if (method === 'session/create') return { result: { session: { sessionId: 'sess_quiz_' + calls.length } } };
      if (method === 'session/send') {
        if (fail === 'send') return { error: { code: -32000, message: 'provider rejected' } };
        setImmediate(() => {
          event(params.sessionId, 'model.streaming', { kind: 'text_delta', delta: '子代理的话' }, { id: 'a1', name: 'sub', sessionId: 'child' });
          event(params.sessionId, 'activity');
          for (const part of reply.match(/[\s\S]{1,4}/g)) event(params.sessionId, 'model.streaming', { kind: 'text_delta', delta: part });
          if (fail === 'turn') event(params.sessionId, 'turn.failed', { message: '额度不足' }); else event(params.sessionId, 'turn.completed', {});
        });
      }
      return { result: {} };
    } };
  app.zc.desktop = desktop;

  const listed = await api(app, 'GET', '/api/quiz');
  assert.deepEqual(listed.body.channels, [{ providerId: 'account:zai-start-plan', providerName: 'Start Plan', via: 'zcode',
    models: [{ id: 'GLM-5.3-Flash', levels: ['low', 'high', 'max'], image: true }, { id: 'GLM-5.2', levels: ['disabled', 'high', 'max'], image: false }] }]);
  assert.deepEqual([listed.body.desktop, listed.body.model], [true, { providerId: 'account:zai-start-plan', modelId: 'GLM-5.3-Flash', reasoningLevel: 'high' }]);

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  const asked = (await api(app, 'POST', '/api/quiz', { text: 'SSH 默认端口？', images: ['data:image/png;base64,' + png.toString('base64')], wait: true })).body.item;
  assert.deepEqual([asked.status, asked.reply, asked.answers.map(a => a.kind + a.value).join()], ['done', '答案：B\n依据……', '单选B'], 'only the main agent\'s public text is the answer');
  const quizDir = path.join(app.root, 'data', 'quiz');
  const [create, subscribe, send] = calls.filter(call => /create|subscribe|send/.test(call[0]));
  assert.deepEqual(create[1], { workspace: { workspacePath: quizDir, workspaceKey: quizDir }, mode: 'plan', thoughtLevel: 'high',
    model: { providerId: 'account:zai-start-plan', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'high' } } }, 'a read-only session with the level zcode lists for the model');
  assert.equal(subscribe[1].sessionId, 'sess_quiz_1');
  assert.match(send[1].content, /答案：[\s\S]*SSH 默认端口？/);
  assert.deepEqual(send[1].attachments, [{ kind: 'image', filename: asked.images[0].file, mimeType: 'image/png', localPath: path.join(quizDir, asked.images[0].file) }],
    'screenshots use the attachment fields zcode reads (kind / filename / mimeType / localPath); any other shape is dropped silently');
  assert.ok(fs.readFileSync(path.join(quizDir, 'AGENTS.md'), 'utf8').includes('理论题'), 'the session workspace carries its own rules, not the CTF ones');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls.slice(-2).map(call => call[0]), ['session/close', 'forget'], 'the session runtime is released after the answer');
  assert.equal(app.store.challenges.length, 0);

  // Failures surface on the question; an unfinished turn is stopped before the session is closed.
  fail = 'turn'; calls.length = 0;
  const failed = (await api(app, 'POST', '/api/quiz', { text: 'x', wait: true })).body.item;
  assert.deepEqual([failed.status, failed.error], ['failed', '额度不足']);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls.map(call => call[0]).slice(-3), ['session/stop', 'session/close', 'forget']);
  fail = 'send';
  assert.match((await api(app, 'POST', '/api/quiz', { text: 'x', wait: true })).body.item.error, /session\/send: provider rejected/);
  fail = null;

  // A dropped desktop keeps the chosen account channel selected and says why it cannot answer; it never falls back to another channel.
  assert.equal((await api(app, 'PUT', '/api/quiz/model', { modelId: 'GLM-5.2', reasoningLevel: 'max' })).status, 200);
  app.zc.desktop = null; app.zc.down = true;
  const offline = await api(app, 'GET', '/api/quiz');
  assert.deepEqual([offline.body.desktop, offline.body.model, offline.body.channels[0].offline], [false, { providerId: 'account:zai-start-plan', modelId: 'GLM-5.2', reasoningLevel: 'max' }, true]);
  const refused = (await api(app, 'POST', '/api/quiz', { text: 'x', wait: true })).body.item;
  assert.equal(refused.status, 'failed'); assert.match(refused.error, /zcode 桌面/);
  app.zc.desktop = desktop; app.zc.down = false; reply = '答案：正确';
  await api(app, 'POST', `/api/quiz/${refused.id}/retry`, {});
  await new Promise(resolve => setTimeout(resolve, 100));
  const retried = (await api(app, 'GET', '/api/quiz')).body.items.find(q => q.id === refused.id);
  assert.deepEqual([retried.status, retried.answers[0].kind, retried.model.reasoningLevel], ['done', '判断', 'max'], 'once the desktop is back the same question answers');
});

test('theory-question concurrency slots cover model lookup for creates and retries', async t => {
  const app = harness(t), view = { providers: [{ providerId: 'account:test', models: [{ modelId: 'model' }] }] };
  app.store.config.zcodeCli = path.join(app.root, 'zcode', 'test', 'zcode.cjs');
  let gate = null, heldLookups = 0, nextSession = 0;
  const event = (sessionId, type, payload = {}) => app.zc.notifyHandler({ method: 'session/event', params: { sessionId, type, payload } });
  const desktop = { socket: new EventTarget(), forget: async () => {},
    models: async () => { if (gate) { heldLookups++; return gate.promise; } return { result: view }; },
    request: async (method, params) => {
      if (method === 'session/create') return { result: { session: { sessionId: 'quiz_' + (++nextSession) } } };
      if (method === 'session/send') setImmediate(() => {
        event(params.sessionId, 'model.streaming', { kind: 'text_delta', delta: '答案：A' });
        event(params.sessionId, 'turn.completed');
      });
      return { result: {} };
    } };
  app.zc.desktop = desktop;

  async function holdSeven(request) {
    const release = deferred(); gate = release; heldLookups = 0;
    let settled = 0;
    const pending = Array.from({ length: 7 }, (_, i) => request(i).then(response => { settled++; return response; }));
    await new Promise(resolve => {
      const timeout = setTimeout(resolve, 2000);
      const check = () => {
        if (heldLookups >= 7 || settled) { clearTimeout(timeout); resolve(); }
        else setImmediate(check);
      };
      check();
    });
    const held = heldLookups;
    gate = null; release.resolve({ result: view });
    const responses = await Promise.all(pending);
    assert.equal(held, 6, 'the seventh request must be refused while six model lookups are pending');
    assert.equal(responses.filter(response => response.status === 429).length, 1);
    assert.equal(responses.filter(response => response.status === 200).length, 6);
    return responses;
  }

  const created = await holdSeven(i => api(app, 'POST', '/api/quiz', { text: 'question ' + i, wait: true }));
  const ids = created.filter(response => response.status === 200).map(response => response.body.item.id);
  const extra = await api(app, 'POST', '/api/quiz', { text: 'extra question', wait: true });
  assert.equal(extra.status, 200);
  ids.push(extra.body.item.id);
  await holdSeven(i => api(app, 'POST', `/api/quiz/${ids[i]}/retry`, {}));
  for (let i = 0; i < 100 && app.store.quiz.items.some(item => item.status === 'running'); i++)
    await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(app.store.quiz.items.map(item => [item.status, item.error]))), Array(7).fill(['done', '']));
});

test('deleting a theory question during desktop subscribe prevents the model send', async t => {
  const app = harness(t), subscribed = deferred(), releaseSubscribe = deferred();
  const view = { providers: [{ providerId: 'account:test', models: [{ modelId: 'model' }] }] };
  app.store.config.zcodeCli = path.join(app.root, 'zcode', 'test', 'zcode.cjs');
  let sends = 0;
  app.zc.desktop = { socket: new EventTarget(), models: async () => ({ result: view }), forget: async () => {},
    request: async method => {
      if (method === 'session/create') return { result: { session: { sessionId: 'quiz_cancel' } } };
      if (method === 'session/subscribe') { subscribed.resolve(); return releaseSubscribe.promise; }
      if (method === 'session/send') sends++;
      return { result: {} };
    } };
  const created = await api(app, 'POST', '/api/quiz', { text: 'question' });
  const id = created.body.item.id;
  await subscribed.promise;
  assert.equal((await api(app, 'DELETE', `/api/quiz/${id}`)).status, 200);
  releaseSubscribe.resolve({ result: {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends, 0, 'a deleted question must not start after subscribe finishes');
});

test('deleting a theory question during model lookup does not return it as active', async t => {
  const app = harness(t), started = deferred(), release = deferred();
  const view = { providers: [{ providerId: 'account:test', models: [{ modelId: 'model' }] }] };
  app.store.config.zcodeCli = path.join(app.root, 'zcode', 'test', 'zcode.cjs');
  let creates = 0;
  app.zc.desktop = { socket: new EventTarget(), forget: async () => {},
    models: async () => { started.resolve(); return release.promise; },
    request: async method => {
      if (method === 'session/create') creates++;
      return { result: { session: { sessionId: 'quiz_lookup' } } };
    } };
  const creating = api(app, 'POST', '/api/quiz', { text: 'question' });
  await started.promise;
  const id = app.store.quiz.items[0].id;
  assert.equal((await api(app, 'DELETE', `/api/quiz/${id}`)).status, 200);
  release.resolve({ result: view });
  const response = await creating;
  assert.equal(response.body.removed, id, JSON.stringify(response));
  assert.equal(creates, 0);
  assert.equal(app.store.quiz.items.length, 0);
});

/* ---- 2026-11 奇安信杯实战复盘修复(决赛-ColdChain 静默卡死 / remote 收尾 writeup 落空 / 占位符候选等) ---- */

test('placeholder flag echoes never reach the operator', t => {
  const app = harness(t);
  const window = app.makeFlagWindow('flag\\{[^}\\s]{1,64}\\}', [], true);
  const values = [...window.feed('题目示例是 flag{...} 和 flag{xxx}，说明文字 flag{你的flag} 与 flag{占位}，真值 flag{abc123_def}\n')].map(hit => hit.value);
  assert.deepEqual(values, ['flag{abc123_def}']);
  // 奇安信杯实录:FLAG: 行之后的正文复述(省略、行内代码拼接)不再多报一条
  const hits = text => Array.from(app.makeFlagWindow('flag\\{[^}\\s]{1,64}\\}', [], true).feed(text), hit => [hit.kind, hit.value]);
  assert.deepEqual(hits('FLAG: flag{Modbus_502_2026_Ah}\n4. Base16 解码得 `flag{Modbus_` + `502_2026_Ah}`（闭合 `}`）。\n'), [['flag', 'flag{Modbus_502_2026_Ah}']]);
  assert.deepEqual(hits('FLAG: flag{APUISC_2026}\n返回的是 `flag{Modbus_...}`、`B16Encode!!`，缩写 flag{0d6f…94d7}\n'), [['flag', 'flag{APUISC_2026}']]);
  assert.deepEqual(hits('FLAG: flag{... --- ...}\n'), [['flag', 'flag{... --- ...}']], 'an explicit protocol line still carries such a value');
  assert.deepEqual(hits('工具输出里有 flag{wait...what}\n'), [['suspect', 'flag{wait...what}']], 'dots in the middle of a value are not an elision');
  const candidates = () => [{ value: 'flag{real}', verdict: 'correct', sessionId: 's' }, { value: 'flag{...}', verdict: 'pending', sessionId: 's' },
    { value: 'flag{Modbus_...}', verdict: 'pending', sessionId: 's' }, { value: 'flag{old_...}', verdict: 'incorrect', sessionId: 's' }];
  const solved = { sessionId: 's', status: 'solved', flag: 'flag{real}', candidates: candidates() };
  app.restoreWorkflow(solved);
  assert.deepEqual(solved.candidates.map(x => x.value), ['flag{real}', 'flag{old_...}'], 'on a solved card stale prose hits are dropped on load; decided ones stay');
  const open = { sessionId: 's', status: 'review', flag: null, candidates: candidates().slice(1) };
  app.restoreWorkflow(open);
  assert.deepEqual([open.status, open.candidates.length], ['review', 3], 'an unsolved card keeps every candidate for the operator');
  assert.equal(app.extractWriteupBlock('没有围栏'), '');
  assert.equal(app.extractWriteupBlock('前文\n```writeup\n内容一\n```\n中段\n```writeup\n内容二\n```'), '内容二\n', 'takes the last fence');
  assert.equal(app.extractWriteupBlock('```writeup\n# T\n```python\nprint(1)\n```\n结论\n```\n一句话总结。\n'), '# T\n```python\nprint(1)\n```\n结论\n', 'code blocks inside the writeup are kept');
  assert.equal(app.extractWriteupBlock('```writeup\n没有收尾'), '', 'an unterminated fence is not a writeup');
  assert.deepEqual(['````writeup\n````\n', '```writeup\n \n```'].map(app.extractWriteupBlock), ['', ''], 'an empty fence is not a writeup either');
  assert.equal(app.extractWriteupBlock('4. 如下：\n   ````writeup\n   # T\n   正文\n   ````\n总结。'), '# T\n   正文\n', 'a fence indented under a list item still counts');
  // 收尾指令本身就是编号第 4 条:模型常把围栏开始直接跟在 "4. " 后面,opener 不能要求行首
  assert.equal(app.extractWriteupBlock('4. ````writeup\n# T\n正文\n````\n总结。'), '# T\n正文\n', 'a fence opened on the same line as the list marker still counts');
  assert.equal(app.extractWriteupBlock('写入 ```writeup 这个围栏\n内容\n```\n'), '', 'an inline mention followed by a lone fence is not a writeup body');
  // 第 8 条之前的出厂默认(当时漏登记)也要升级到当前默认
  const before8 = { global: app.T_GLOBAL.split('\n').filter(line => !line.startsWith('8. ')).join('\n'), byBoard: {} };
  assert.notEqual(before8.global, app.T_GLOBAL);
  assert.equal(app.upgradeFactoryTemplates(before8), true);
  assert.equal(before8.global, app.T_GLOBAL);
});

test('a writeup turn without a local file falls back to the reply fence, or fails loudly', async t => {
  const app = harness(t), c = app.add('wp-fallback');
  Object.assign(c, { sessionId: 'sess_wp_fallback', flag: 'flag{abc}', status: 'solved', wpFed: true,
    pendingAction: { kind: 'writeup', sessionId: 'sess_wp_fallback', revision: 1, value: 'flag{abc}', status: 'sent' } });
  c.verdictRevision = 1;
  app.turnStarted(c);
  app.appendDelta(c, '\n```writeup\n# 测试 WP\n关键命令已验证。\n```\n');
  app.sessions.get(c.sessionId).turnPurpose = 'writeup';
  app.turnCompleted(c);
  await tick();
  assert.match(fs.readFileSync(path.join(app.root, 'tasks', c.dir, 'writeup.md'), 'utf8'), /# 测试 WP/);
  assert.ok(c.timeline.some(e => e.event === 'writeup-saved'));
  assert.equal(c.pendingAction.status, 'sent');

  // 回复里也没有围栏 → 收尾标 failed,操作员用「重试发送」闭环,而不是导出 WP 时才发现缺文件
  const c2 = app.add('wp-missing');
  Object.assign(c2, { sessionId: 'sess_wp_missing', flag: 'flag{def}', status: 'solved', wpFed: true,
    pendingAction: { kind: 'writeup', sessionId: 'sess_wp_missing', revision: 1, value: 'flag{def}', status: 'sent' } });
  c2.verdictRevision = 1;
  app.turnStarted(c2);
  app.appendDelta(c2, 'writeup 路径：C:\nowhere\writeup.md\n');
  app.sessions.get(c2.sessionId).turnPurpose = 'writeup';
  app.turnCompleted(c2);
  await tick();
  assert.equal(c2.pendingAction.status, 'failed');
  assert.match(c2.pendingAction.error, /writeup\.md 未落盘/);
  assert.ok(c2.timeline.some(e => e.event === 'writeup-missing'));
});

test('a dispatch with no output raises the startup stall, and any event clears it', async t => {
  const app = harness(t), c = app.add('startup-watch');
  c.sessionId = 'sess_startup'; c.status = 'running';
  app.turnStarted(c);
  app.armStartupWatch(c, 30);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(app.sessions.get(c.sessionId).stall.kind, 'startup');
  assert.ok(c.timeline.some(e => e.event === 'dispatch-stalled'));
  // 工具事件同样算"活着":touchSession 撤掉 stall
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'tool.started', payload: {} } });
  assert.equal(app.sessions.get(c.sessionId).stall, null);
});

test('a remote writeup prompt names the remote dir and demands the fence', t => {
  const app = harness(t), c = app.add('remote-wp-prompt');
  const cfg = { id: 'fixture', engines: ['zcode'], remoteRoot: '/opt/fixture' };
  const ex = new app.RemoteCliExecutor(cfg);
  app.remoteExecutors.set(cfg.id, ex); app.store.config.executors = [cfg];
  Object.assign(c, { executor: cfg.id, engine: 'zcode', status: 'solved', flag: 'flag{x}', remoteSession: { id: null, executor: cfg.id, engine: 'zcode', dir: c.dir, root: cfg.remoteRoot } });
  c.pendingAction = { kind: 'writeup', sessionId: 'r_x', revision: 1, value: 'flag{x}', status: 'pending' };
  c.verdictRevision = 1; c.sessionId = 'r_x';
  app.autoWriteup(c);
  assert.ok(c.pendingAction.prompt.includes('/opt/fixture/tasks/' + c.dir), 'remote prompt names the remote task dir');
  assert.match(c.pendingAction.prompt, /````writeup/, 'a four-backtick fence: code blocks inside the writeup cannot end it');
});

test('a manual stop can carry an operator knot note into the timeline and log', async t => {
  const app = harness(t), c = app.add('stop-note');
  c.sessionId = 'sess_stop_note'; c.status = 'running';
  app.turnStarted(c);
  await app.stopChallenge(c, 'hashcat 跑满 GPU 无结果，先回退');
  assert.ok(c.timeline.some(e => e.event === 'stopped' && e.note.includes('hashcat')));
  assert.match(app.sessions.get(c.sessionId).rb.tail(500), /hashcat/);
});

test('confirming a flag records the dispatch-to-flag wall clock', async t => {
  const app = harness(t), c = app.add('flagged-at');
  c.sessionId = 'sess_flagged'; c.dispatchedAt = Date.now() - 60000;
  c.candidates = [{ value: 'flag{wall_clock}', confidence: null, verdict: 'pending', observedAt: Date.now(), sessionId: c.sessionId }];
  const r = await verdict(app, c);
  assert.ok(r.body.challenge.flaggedAt >= c.dispatchedAt);
  assert.equal(r.body.challenge.flaggedAt - c.dispatchedAt >= 60000, true);
});

test('quote marks are stripped from dir names; unusable remote names surface a warning', async t => {
  const app = harness(t);
  assert.equal(app.sanitizeTitle('Am-时间域隐蔽通道-“扫描幽灵”'), 'Am-时间域隐蔽通道-扫描幽灵');
  assert.equal(app.remoteSafeNameOk('Am-时间域隐蔽通道-扫描幽灵'), true);
  const created = await api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'Pwn & 题', executor: 'local', contest: '' });
  assert.equal(created.status, 200);
  assert.match(created.body.dirWarning, /远程执行器不支持/);
});

test('re-uploading identical content reports the existing attachment', async t => {
  const app = harness(t), c = app.add('dup-upload');
  const { CHUNK_SIZE } = require('../upload-store.cjs');
  const digest = bytes => require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  const body = 'identical-payload-bytes';
  const hashes = Array.from({ length: Math.ceil(body.length / CHUNK_SIZE) }, (_, i) =>
    digest(body.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE)));
  const uploadOne = async name => {
    const u = (await api(app, 'POST', `/api/challenges/${c.id}/uploads`, { name, size: body.length, hashes })).body.upload;
    await api(app, 'PUT', `/api/challenges/${c.id}/uploads/${u.id}?offset=0`, body);
    return (await api(app, 'POST', `/api/challenges/${c.id}/uploads/${u.id}/complete`, {})).body;
  };
  assert.equal((await uploadOne('a.zip')).duplicateOf, undefined);
  assert.equal((await uploadOne('a (1).zip')).duplicateOf, 'a.zip', 'same bytes, different name → duplicate hint');
});

test('a writeup from an earlier round, long fences, the startup stall and the flag timer survive their edge cases', async t => {
  const app = harness(t), c = app.add('wp-stale');
  app.store.config.autoWriteup = false;
  assert.equal(app.extractWriteupBlock('````writeup\n# T\n```\ncode\n```\n````\n总结：\n```\nx\n```\n'), '# T\n```\ncode\n```\n', 'a longer fence ends at its own closer');
  // 上一轮留下的 writeup.md 不能冒充这一轮:有围栏就用围栏内容覆盖
  const file = path.join(app.root, 'tasks', c.dir, 'writeup.md'), old = new Date(Date.now() - 60000);
  fs.writeFileSync(file, '旧 WP\n'); fs.utimesSync(file, old, old);
  Object.assign(c, { sessionId: 'sess_wp_stale', flag: 'flag{new}', status: 'solved', wpFed: true, verdictRevision: 1,
    pendingAction: { kind: 'writeup', sessionId: 'sess_wp_stale', revision: 1, value: 'flag{new}', status: 'sent', attemptedAt: Date.now() } });
  app.turnStarted(c);
  app.appendDelta(c, '\n```writeup\n# 新 WP\n```\n');
  app.sessions.get(c.sessionId).turnPurpose = 'writeup';
  app.turnCompleted(c);
  assert.equal(fs.readFileSync(file, 'utf8'), '# 新 WP\n');
  // 没有围栏时保留旧文件,也不误报失败;缓冲里上一轮回复的围栏不能被当成这一轮的
  fs.writeFileSync(file, '人工修订\n'); fs.utimesSync(file, old, old);
  Object.assign(c.pendingAction, { attemptedAt: Date.now(), inputId: 'ctf-ops-fixture' });
  app.turnStarted(c);
  app.appendDelta(c, '\n▶ 续喂: 控制台收尾指令…… <!-- ctf-ops-action:ctf-ops-fixture -->\n已整理。\n');
  app.sessions.get(c.sessionId).turnPurpose = 'writeup';
  app.turnCompleted(c);
  assert.deepEqual([fs.readFileSync(file, 'utf8'), c.pendingAction.status], ['人工修订\n', 'failed'], 'the previous round\'s fence is not this round\'s writeup');
  // 题目已删除:迟到的核验不再写文件
  const action = c.pendingAction, kept = fs.readFileSync(file, 'utf8');
  app.store.challenges = app.store.challenges.filter(x => x !== c);
  app.verifyWriteupArtifact(c, action, '\n````writeup\n# 迟到\n````\n');
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
  app.store.challenges.push(c);

  const d = app.add('stall-kind'); d.sessionId = 'sess_stall_kind'; d.status = 'running'; app.turnStarted(d);
  const s = app.sessions.get(d.sessionId);
  app.setStall(d, s, 'startup'); app.setStall(d, s, 'silent');
  assert.equal(s.stall.kind, 'startup', 'the generic silence stall must not replace the startup stall and its redispatch button');
  app.setStall(d, s, 'permission');
  assert.equal(s.stall.kind, 'permission');

  const e = app.add('flag-timer');
  await app.dispatchChallenge(e, true);
  app.appendDelta(e, 'FLAG: flag{timer}\n'); app.turnCompleted(e);
  assert.equal((await verdict(app, e)).status, 200);
  const flaggedAt = e.flaggedAt;
  assert.ok(flaggedAt);
  app.zc.req = async method => {
    if (method === 'session/send') throw Object.assign(new Error('send refused'), { code: 'REFUSED' });
    return { result: method === 'session/create' ? { session: { sessionId: 'sess_flag_timer_2' } } : method === 'workspace/check' ? { ok: true } : {} };
  };
  await assert.rejects(app.dispatchChallenge(e, true));
  assert.deepEqual([e.flag, e.flaggedAt], ['flag{timer}', flaggedAt], 'a failed redispatch restores the flag together with its timer');
});

test('a quiet session is told apart from a dead one: startup watch, activity beats and unreadable sessions', async t => {
  const app = harness(t), c = app.add('liveness');
  c.sessionId = 'sess_liveness'; c.status = 'running';
  app.turnStarted(c);
  const s = app.sessions.get(c.sessionId), sent = [];
  app.sseClients.add({ writableLength: 0, write(raw) { if (raw.startsWith('data: ')) sent.push(JSON.parse(raw.slice(6))); }, destroy() {} });
  const event = type => app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type, payload: {} } });

  // 「回合已开始」的确认到了、之后再无动静:仍然算疑似未启动(奇安信杯决赛-ColdChain 就是这种情况)
  event('turn.started');
  assert.equal(s.eventCount, 1);
  app.armStartupWatch(c, 20);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(s.stall?.kind, 'startup', 'a bare turn acknowledgement is not work');
  // 迟到的确认不撤提醒,也不让卡片显示「处理中」
  event('turn.started');
  assert.deepEqual([s.stall?.kind, sent.filter(m => m.type === 'alive').length], ['startup', 0], 'a late acknowledgement neither clears the startup stall nor counts as activity');
  // 工具或推理活动到达:撤掉提醒,此后不再触发
  event('activity');
  assert.equal(s.stall, null);
  app.armStartupWatch(c, 20);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(s.stall, null, 'once the agent has done anything the startup watch stays quiet');

  // 活动信号按会话限速,只在回合进行中发
  assert.equal(sent.filter(m => m.type === 'alive').length, 1, 'events inside three seconds share one beat');
  s.aliveSentAt -= 3000; event('activity');
  assert.equal(sent.filter(m => m.type === 'alive').length, 2);
  // 子 Agent 的工具/推理活动同样算动静,但不算主回合的事件,也不当作新回合已开始的凭据
  const counted = s.eventCount; s.aliveSentAt -= 3000; s.seenEventAt -= 60000; s.awaitingTurnStart = 99;
  app.zc.notifyHandler({ method: 'session/event', params: { sessionId: c.sessionId, type: 'activity', agent: { id: 'search-1', name: 'search', sessionId: 'sess_child' } } });
  assert.deepEqual([sent.filter(m => m.type === 'alive').length, s.eventCount, s.awaitingTurnStart, Date.now() - s.seenEventAt < 5000], [3, counted, 99, true],
    'subagent activity is a sign of life, not a parent event');
  delete s.awaitingTurnStart;
  const state = (await api(app, 'GET', '/api/state')).body.challenges.find(x => x.id === c.id);
  assert.ok(Number.isFinite(state.quietMs) && state.quietMs >= 0 && state.quietMs < 5000, 'the page gets how long the session has been quiet');

  // 状态读不出来(远程项目断开)且已静默 5 分钟以上:要有提醒,不能一直挂着「运行中」
  app.store._reconciledAt = Date.now();
  s.seenEventAt = Date.now() - 400000;
  app.zc.req = async () => { throw Object.assign(new Error('remote workspace disconnected'), { code: 'ZCODE_REMOTE_WORKSPACE_DISCONNECTED' }); };
  await app.correctStaleRunning();
  await tick();
  assert.equal(s.stall?.kind, 'silent', 'an unreadable silent session raises the stall instead of nothing');
  assert.equal(c.status, 'running', 'it is not declared dead on a transport error');
  // 桌面整个断开时不逐卡提醒(顶部状态栏已在报)
  s.stall = null; app.zc.down = true;
  await app.correctStaleRunning(); await tick();
  assert.equal(s.stall, null, 'a lost desktop is reported once in the health banner, not on every card');
  app.zc.down = false;

  app.turnCompleted(c);
  s.aliveSentAt = 0; event('activity');
  assert.equal(sent.filter(m => m.type === 'alive').length, 3, 'no beats once the turn is over');
  assert.equal((await api(app, 'GET', '/api/state')).body.challenges.find(x => x.id === c.id).quietMs, null);
});

test('a remote writeup is checked after its artifacts are pulled, and accepted where the export finds it', async t => {
  const app = harness(t), c = app.add('remote-wp-order');
  const pulled = deferred(), dir = path.join(app.root, 'tasks', c.dir);
  // 拉回产物时才把远端写好的 writeup 放到本机:与真实远程题的先后顺序一致
  app.remoteExecutors.set('fixture', { id: 'fixture', cfg: { host: 'h', user: 'u', remoteRoot: '/opt/fixture' }, runs: new Map(),
    pullArtifacts: async () => {
      await pulled.promise;
      fs.mkdirSync(path.join(dir, 'artifacts', 'remote-fixture'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'artifacts', 'remote-fixture', 'writeup.md'), '# 远端 WP\n');
    } });
  Object.assign(c, { executor: 'fixture', engine: 'zcode', sessionId: 'sess_remote_wp', flag: 'flag{r}', status: 'solved', wpFed: true, verdictRevision: 1,
    remoteSession: { id: 'sess_remote_wp', executor: 'fixture', engine: 'zcode', dir: c.dir, root: '/opt/fixture', native: true },
    pendingAction: { kind: 'writeup', sessionId: 'sess_remote_wp', revision: 1, value: 'flag{r}', status: 'sent', attemptedAt: Date.now() } });
  app.turnStarted(c);
  app.appendDelta(c, '已在远端写好 writeup.md。\n'); // 没有围栏
  app.sessions.get(c.sessionId).turnPurpose = 'writeup';
  app.turnCompleted(c);
  await tick(); await tick();
  assert.equal(c.pendingAction.status, 'sent', 'no verdict before the pull has finished');
  pulled.resolve();
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(c.pendingAction.status, 'sent', 'the pulled writeup satisfies the check');
  assert.ok(!c.timeline.some(e => e.event === 'writeup-missing'));
  assert.ok(!fs.existsSync(path.join(dir, 'writeup.md')), 'nothing is invented at the task root');

  // 上一回合结束时发起、还没拉完的拉取早于本轮的 writeup:核验要等它结束后再拉一次,不能拿它的结果判未落盘
  fs.rmSync(path.join(dir, 'artifacts'), { recursive: true });
  const stale = deferred();
  let pulls = 0;
  app.remoteExecutors.get('fixture').pullArtifacts = async () => {
    if (++pulls === 1) return stale.promise;
    fs.mkdirSync(path.join(dir, 'artifacts', 'remote-fixture'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'artifacts', 'remote-fixture', 'writeup.md'), '# 第二轮\n');
  };
  c.pendingAction.attemptedAt = Date.now();
  app.turnStarted(c); app.turnCompleted(c); // 普通回合结束:发起第一次拉取
  app.turnStarted(c); app.sessions.get(c.sessionId).turnPurpose = 'writeup'; app.turnCompleted(c);
  stale.resolve();
  for (let i = 0; i < 12; i++) await tick();
  assert.deepEqual([pulls, c.pendingAction.status], [2, 'sent'], 'a pull that began before the writeup turn ended is not the one that is checked');
  assert.ok(!c.timeline.some(e => e.event === 'writeup-missing'));
});

test('timeline cursors continue past persisted events after a restart', t => {
  const app = harness(t), future = Date.now() + 600000;
  app.add('restart-cursor').timeline = [{ t: future, event: 'created' }];
  app.store._save('challenges.json', app.store.challenges); app.store.load();
  const c = app.store.challenges[0];
  app.setStatus(c, 'draft', 'stopped');
  assert.ok(c.timeline.at(-1).t > future, 'a restarted console never stamps below what wait_for_events cursors already hold');
});

test('native recovery handles live turns first and stays quiet for unchanged history', async t => {
  const app = harness(t), old = app.add('recovery-old'), live = app.add('recovery-live'), woke = app.add('recovery-woke');
  Object.assign(old, { sessionId: 'sess_old', status: 'solved', flag: 'flag{old}' });
  Object.assign(live, { sessionId: 'sess_live', status: 'running' });
  Object.assign(woke, { sessionId: 'sess_woke', status: 'idle' });
  const events = [], order = []; app.sseClients.add({ write(data) { events.push(JSON.parse(data.slice(6))); } });
  app.zc.desktop = {};
  app.zc.subscribe = async sid => order.push(sid);
  app.zc.req = async (method, params) => { const active = params.sessionId !== 'sess_old'; return { result: { session: { status: active ? 'running' : 'idle' }, runtime: { activeTurnId: active ? 'turn_fixture' : null } } }; };
  await app.reconcile();
  assert.equal(order[0], 'sess_live', 'a running card is recovered before finished ones');
  assert.deepEqual(events.filter(e => e.type === 'status').map(e => e.challengeId), [woke.id], 'only the card whose state changed is announced');
  assert.deepEqual([old.status, live.status, woke.status], ['solved', 'running', 'running']);
  assert.equal(app.sessions.get('sess_old')._releasable, true, 'a quiet finished session can still be released');
  assert.equal(app.sessions.get('sess_live').turnOpen, true);
});

test('native recovery persists completion of an already-finished writeup turn', async t => {
  const app = harness(t), c = app.add('recovery-writeup-persist');
  Object.assign(c, { sessionId: 'sess_writeup_persist', status: 'solved', flag: 'flag{persist}', pendingAction: {
    kind: 'writeup', sessionId: 'sess_writeup_persist', revision: 1, value: 'flag{persist}', status: 'sent', attemptedAt: Date.now() - 1000, artifactBefore: { file: null },
  }, verdictRevision: 1 });
  fs.writeFileSync(path.join(app.root, 'tasks', c.dir, 'writeup.md'), '# Recovered current report');
  app.store._save('challenges.json', app.store.challenges);
  app.store.load();
  const restored = app.store.challenges.find(item => item.id === c.id);
  let saves = 0;
  const saveSoon = app.store.saveSoon;
  app.store.saveSoon = function (name) { if (name === 'challenges') saves++; return saveSoon.call(this, name); };
  app.zc.desktop = {};
  app.zc.subscribe = async () => {};
  app.zc.req = async () => ({ result: { session: { status: 'idle' }, runtime: { activeTurnId: null } } });
  await app.reconcile();
  assert.ok(restored.pendingAction.completedAt, 'the recovered completion timestamp is recorded');
  assert.ok(saves > 0, 'the in-memory completion is scheduled for persistence');
});

test('an unparseable request target is a client error, not a logged failure', async t => {
  const app = harness(t);
  assert.equal((await api(app, 'GET', '//')).status, 400);
});

test('Linux hosts API validates assignments and injects selected machines into custom prompts', async t => {
  const app = harness(t);
  const hosts = ['webbox', 'pwnbox'].map(id => ({ id, name: id, enabled: true, source: 'ssh', alias: id, os: 'Kali Linux' }));
  const linux = { hosts, defaults: ['webbox'], byBoard: { pwn: ['pwnbox'] } };
  assert.equal((await api(app, 'PUT', '/api/config', { linux })).status, 200);
  assert.equal((await api(app, 'GET', '/api/state')).body.config.linux.hosts.length, 2);
  const created = await api(app, 'POST', '/api/challenges', { boardId: 'pwn', title: 'host-routing' });
  assert.equal(created.status, 200);
  const c = app.store.challenges.find(c => c.id === created.body.challenge.id);
  app.store.templates.global = 'custom';
  assert.match(app.renderPrompt(c), /ssh -- pwnbox/);
  assert.doesNotMatch(app.renderPrompt(c), /ssh -- webbox/);
  const url = '/api/challenges/' + c.id;
  assert.equal((await api(app, 'PUT', url, { linuxHostIds: ['webbox', 'pwnbox'] })).status, 200);
  assert.match(app.renderPrompt(c), /ssh -- webbox/);
  assert.equal((await api(app, 'PUT', url, { linuxHostIds: [] })).status, 200);
  assert.doesNotMatch(app.renderPrompt(c), /ssh --/);
  assert.equal((await api(app, 'PUT', url, { linuxHostIds: null, boardId: 'web' })).status, 200);
  assert.match(app.renderPrompt(c), /ssh -- webbox/);
  assert.equal((await api(app, 'PUT', url, { linuxHostIds: ['missing'], desc: 'must not save' })).status, 400);
  assert.notEqual(c.desc, 'must not save');
  assert.equal((await api(app, 'PUT', url, { linuxHostIds: ['pwnbox'] })).status, 200);
  assert.equal((await api(app, 'PUT', '/api/config', { linux: { hosts: hosts.slice(0, 1), defaults: [], byBoard: {} } })).status, 409);
  const discovered = await api(app, 'GET', '/api/linux/ssh-hosts');
  assert.equal(discovered.status, 200); assert.deepEqual(discovered.body.hosts, []);
  assert.equal((await api(app, 'GET', '/api/linux/ssh-hosts', undefined, 'wrong')).status, 401);
});

test('Linux host probes reject stale results and concurrent checks without contacting real SSH', async t => {
  const linuxModule = require('../linux-hosts.cjs');
  const pending = deferred();
  const app = harness(t, { linux: { ...linuxModule, probeLinuxHost: () => pending.promise } });
  const host = { id: 'lab', name: 'Lab', enabled: true, source: 'ssh', alias: 'before', os: '' };
  const config = { hosts: [host], defaults: ['lab'], byBoard: {} };
  assert.equal((await api(app, 'PUT', '/api/config', { linux: config })).status, 200);
  const probing = api(app, 'POST', '/api/linux/hosts/lab/probe');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal((await api(app, 'POST', '/api/linux/hosts/lab/probe')).status, 409);
  assert.equal((await api(app, 'PUT', '/api/config', { linux: { ...config, hosts: [{ ...host, alias: 'after' }] } })).status, 200);
  pending.resolve({ checkedAt: Date.now(), sshOk: true, systemOk: true, os: 'Linux' });
  assert.equal((await probing).status, 409);
  assert.equal(app.store.config.linux.hosts[0].health, undefined);
});

test('Linux probes survive unchanged pool saves but reject connection changes even when changed back', async t => {
  const linuxModule = require('../linux-hosts.cjs');
  let pending = deferred();
  const app = harness(t, { linux: { ...linuxModule, probeLinuxHost: () => pending.promise } });
  const host = { id: 'lab', name: 'Lab', enabled: true, source: 'ssh', alias: 'before', os: '' };
  const config = { hosts: [host], defaults: ['lab'], byBoard: {} };
  await api(app, 'PUT', '/api/config', { linux: config });
  const probing = api(app, 'POST', '/api/linux/hosts/lab/probe');
  await new Promise(resolve => setTimeout(resolve, 30));
  await api(app, 'PUT', '/api/config', { linux: { ...config, hosts: [{ ...host, name: 'Renamed' }] } });
  pending.resolve({ checkedAt: Date.now(), sshOk: true, systemOk: false });
  assert.equal((await probing).status, 200);
  assert.equal(app.store.config.linux.hosts[0].health.sshOk, true);
  pending = deferred();
  const again = api(app, 'POST', '/api/linux/hosts/lab/probe');
  await new Promise(resolve => setTimeout(resolve, 30));
  await api(app, 'PUT', '/api/config', { linux: { ...config, hosts: [{ ...host, alias: 'after' }] } });
  await api(app, 'PUT', '/api/config', { linux: config });
  pending.resolve({ checkedAt: Date.now(), sshOk: true, systemOk: false });
  assert.equal((await again).status, 409);
});


test('failed turn recovery rejects stale identities and never stops a newer turn', async t => {
  const app = harness(t), c = app.add('resume-guard');
  await app.dispatchChallenge(c, true);
  app.turnFailed(c, { message: 'Model request failed.' });
  const body = { sessionId: c.sessionId, alertAt: c.alert.t, text: 'resume' };
  const send = data => api(app, 'POST', `/api/challenges/${c.id}/message`, data);
  assert.equal((await send({ ...body, sessionId: 'old' })).status, 409);
  assert.equal((await send({ ...body, alertAt: 0 })).status, 409);
  assert.equal((await send(body)).status, 200);
  assert.equal((await send(body)).status, 409);
  assert.equal(c.status, 'running');
});

test('connection recovery is opt-in, bounded and cancelled by desktop takeover', async t => {
  const retries = [];
  const app = harness(t, { setTimeout(fn, ms) {
    if (fn.name === 'retryConnection') { retries.push(fn); return null; }
    return setTimeout(fn, ms);
  } });
  const c = app.add('connection-guard');
  await app.dispatchChallenge(c, true);
  const fail = () => app.turnFailed(c, { message: 'Cannot connect to API:' });
  fail(); assert.equal(retries.length, 0);
  app.store.config.retryConnection = true;
  app.turnStarted(c); fail(); assert.equal(retries.length, 1);
  app.turnStarted(c); await retries.shift()(); assert.equal(c.timeline.filter(e => e.event === 'manual-message').length, 0);
  fail(); assert.equal(retries.length, 1);
  await retries.shift()(); assert.equal(c.status, 'running');
  fail(); assert.equal(retries.length, 0);
});

// Audit regressions: reproducible failures from the all-branch review.
test('audit: distinct writeups must survive a filename collision',t=>{
 const {root}=harness(t),{exportWriteups}=require('../wp-export.cjs');
 const cs=[{id:'c_a',dir:'C',title:'one',contest:'Cup',board:'A-B'},{id:'c_b',dir:'B-C',title:'two',contest:'Cup',board:'A'}];
 for(const c of cs){fs.mkdirSync(path.join(root,c.dir));fs.writeFileSync(path.join(root,c.dir,'writeup.md'),'content-'+c.id);}
 const out=path.join(root,'exports','Cup-wp');const r=exportWriteups({challenges:cs,outDir:out,dirOf:c=>path.join(root,c.dir),boardName:c=>c.board,history:{},batch:true});
 const files=fs.readdirSync(r.dir||out);console.log('EVIDENCE collision',JSON.stringify({exported:r.exported.length,missing:r.missing.length,files,content:fs.readFileSync(path.join(r.dir||out,files[0]),'utf8')}));assert.equal(files.length,2);
});
test('audit: an old writeup cannot confirm the current writeup action',t=>{
 const app=harness(t),c=app.add('stale-writeup');c.sessionId='sess_audit';c.flag='audit-value';c.verdictRevision=1;
 const action=c.pendingAction={kind:'writeup',status:'sent',sessionId:c.sessionId,revision:1,value:c.flag,attemptedAt:Date.now(),completedAt:Date.now()};
 const file=path.join(app.root,'tasks',c.dir,'writeup.md');fs.writeFileSync(file,'PREVIOUS ROUND DOCUMENT');fs.utimesSync(file,1,1);
 app.verifyWriteupArtifact(c,action,'No writeup was produced in this turn.');
 console.log('EVIDENCE stale-writeup',JSON.stringify({status:action.status,completed:!!action.completedAt,file:fs.readFileSync(file,'utf8')}));assert.equal(action.status,'failed');
});
test('audit: native recovery must verify missing writeup before marking complete',async t=>{
 const app=harness(t),c=app.add('recover-writeup');c.sessionId='sess_audit';c.flag='audit-value';c.verdictRevision=1;c.status='solved';c.wpFed=true;
 const action=c.pendingAction={kind:'writeup',status:'sent',sessionId:c.sessionId,revision:1,value:c.flag,attemptedAt:Date.now()};
 app.zc.desktop={subscribed:new Set()};app.zc.subscribe=async()=>{};app.zc.req=async()=>({result:{session:{status:'idle'},projection:{},messages:[]}});
 await app.reconcile();
 console.log('EVIDENCE recovered-writeup',JSON.stringify({status:action.status,completed:!!action.completedAt,fileExists:fs.existsSync(path.join(app.root,'tasks',c.dir,'writeup.md'))}));assert.equal(action.status,'failed');
});

test('audit: token reset must reject an incomplete old-token stop request',{timeout:15000},async t=>{
 const app=harness(t),c=app.add('token-revocation');c.sessionId='sess_audit';c.status='idle';let stops=0;
 app.zc.req=async method=>{if(method==='session/stop')stops++;return {result:{}};};
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));const port=app.server.address().port,old=app.store.config.token;
 let start;const started=new Promise(resolve=>start=resolve);app.server.prependListener('request',req=>{if(req.url.endsWith('/stop'))start();});
 let req;const completion=new Promise((resolve,reject)=>{req=http.request({host:'127.0.0.1',port,path:'/api/challenges/'+c.id+'/stop',method:'POST',headers:{Authorization:'Bearer '+old,'Content-Type':'application/json','Content-Length':2}},res=>{const parts=[];res.on('data',d=>parts.push(d));res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(parts).toString()}));});req.on('error',reject);req.flushHeaders();});
 await started;await new Promise(resolve=>setImmediate(resolve));
 const reset=await fetch('http://127.0.0.1:'+port+'/api/config/reset-token',{method:'POST',headers:{Authorization:'Bearer '+old}});assert.equal(reset.status,200);await reset.json();
 req.end('{}');const result=await completion;console.log('EVIDENCE token-stop',JSON.stringify({result,stops,status:c.status}));assert.equal(result.status,401);assert.equal(stops,0);
});

test('audit: two MCP clients must not duplicate a platform challenge',{timeout:15000},async t=>{
 const {spawn}=require('node:child_process'),readline=require('node:readline');const app=harness(t);await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));const upstream='http://127.0.0.1:'+app.server.address().port;const pending=[];
 const proxy=http.createServer(async(req,res)=>{try{const chunks=[];for await(const chunk of req)chunks.push(chunk);const response=await fetch(upstream+req.url,{method:req.method,headers:{Authorization:req.headers.authorization,'Content-Type':'application/json'},...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})});const body=await response.text();const finish=()=>{res.writeHead(response.status,{'Content-Type':'application/json'});res.end(body);};if(req.url.startsWith('/api/state')){pending.push(finish);if(pending.length===2)for(const send of pending.splice(0))send();}else finish();}catch(e){res.writeHead(500);res.end(JSON.stringify({error:e.message}));}});
 await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));t.after(()=>{proxy.close();proxy.closeAllConnections();});
 const clients=Array.from({length:2},()=>{const child=spawn(process.execPath,[path.join(__dirname,'..','mcp-server.cjs')],{env:{...process.env,CTF_OPS_URL:'http://127.0.0.1:'+proxy.address().port,CTF_OPS_TOKEN:app.store.config.token},windowsHide:true});t.after(()=>child.kill());child.stderr.resume();const waiting=new Map();readline.createInterface({input:child.stdout}).on('line',line=>{const m=JSON.parse(line);waiting.get(m.id)?.(m);waiting.delete(m.id);});let serial=0;return (method,params)=>new Promise(resolve=>{const id=++serial;waiting.set(id,resolve);child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+String.fromCharCode(10));});});
 const results=await Promise.all(clients.map(rpc=>rpc('tools/call',{name:'push_challenge',arguments:{board:'web',title:'Audit concurrent import',contest:'Audit Cup',platformId:'audit-platform-42'}})));
 for(const result of results)assert.equal(!!result.result?.isError,false,JSON.stringify(result));
 const duplicates=app.store.challenges.filter(c=>c.platformId==='audit-platform-42');console.log('EVIDENCE multi-mcp',JSON.stringify({count:duplicates.length,titles:duplicates.map(c=>c.title)}));assert.equal(duplicates.length,1);
});

test('audit: approval retries a definitely rejected send',{timeout:15000},async t=>{
 if (!fs.existsSync(path.join(__dirname,'../challenge-preparation.cjs'))) {t.skip('This branch has no preparation approval feature');return;} const app=harness(t),c=app.add('approval-send-rejection');c.preparation={materials:'none',target:{kind:'none',state:'unknown'},allowPartial:false};
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 const approve=async start=>{const r=await fetch('http://127.0.0.1:'+app.server.address().port+'/api/challenges/'+c.id+'/approve',{method:'POST',headers:{Authorization:'Bearer '+app.store.config.token},body:JSON.stringify({phase:'full',start})});return {status:r.status,body:await r.json()};};
 assert.equal((await approve(false)).status,200);let sends=0;
 app.zc.subscribe=async()=>{};app.zc.req=async method=>method==='session/create'?{result:{session:{sessionId:'sess_audit'}}}:method==='session/send'?(++sends,{error:{code:-32602,message:'Fixture rejects before admission'}}):{result:{}};
 await assert.rejects(app.dispatchChallenge(c,true));
 const retry=await approve(true);console.log('EVIDENCE approval',JSON.stringify({retry,sends,sessionId:c.sessionId,status:c.status,sentAt:!!c.approval?.sentAt}));assert.equal(retry.body.alreadyStarted,undefined);
});

for (const batch of [false, true]) test('audit: export identity survives separate calls and sanitized board collisions, batch=' + batch, t => {
  const app = harness(t), { exportWriteups } = require('../wp-export.cjs');
  const cards = [{ id: 'c_a', dir: 'one', title: 'one', contest: 'Cup', board: 'A/B' }, { id: 'c_b', dir: 'one', title: 'two', contest: 'Cup', board: 'A:B' }];
  const outDir = path.join(app.root, 'exports', 'Cup-wp');
  for (const c of cards) {
    const dir = path.join(app.root, c.id); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'writeup.md'), c.id);
  }
  const options = { outDir, dirOf: c => path.join(app.root, c.id), boardName: c => c.board, batch, history: {} };
  const first = exportWriteups({ ...options, challenges: [cards[0]] });
  const second = exportWriteups({ ...options, challenges: [cards[1]] });
  assert.equal(first.exported.length, 1); assert.equal(second.exported.length, 1);
  const firstFile = path.join(first.dir || outDir, first.exported[0].file);
  const secondFile = path.join(second.dir || outDir, second.exported[0].file);
  assert.notEqual(firstFile, secondFile);
  assert.equal(fs.readFileSync(firstFile, 'utf8'), 'c_a'); assert.equal(fs.readFileSync(secondFile, 'utf8'), 'c_b');
});

test('audit: writeup persistence errors leave a retryable action', t => {
  const app = harness(t, { fs: { ...fs, writeFileSync(file, ...args) { if (String(file).endsWith('writeup.md')) throw new Error('fixture disk full'); return fs.writeFileSync(file, ...args); } } });
  const c = app.add('writeup-disk-failure'); Object.assign(c, { sessionId: 'sess_audit', flag: 'accepted-value', verdictRevision: 1 });
  const action = c.pendingAction = { kind: 'writeup', status: 'sent', sessionId: c.sessionId, revision: 1, value: c.flag, completedAt: Date.now(), attemptedAt: Date.now() };
  const fence = String.fromCharCode(96).repeat(4);
  app.verifyWriteupArtifact(c, action, fence + 'writeup\n# Current report\n' + fence + '\n');
  assert.equal(action.status, 'failed'); assert.equal(action.completedAt, undefined); assert.match(action.error, /fixture disk full/);
});

for (const kind of ['fresh-file', 'current-reply', 'old-reply', 'changed-action', 'changed-turn', 'remote-pull']) test('audit: recovered writeup verifies ' + kind, async t => {
  const app = harness(t), c = app.add('recovered-' + kind), dir = path.join(app.root, 'tasks', c.dir);
  Object.assign(c, { sessionId: 'sess_audit', flag: 'accepted-value', verdictRevision: 1, status: 'solved', wpFed: true });
  const action = c.pendingAction = { kind: 'writeup', status: 'sent', sessionId: c.sessionId, revision: 1, value: c.flag, attemptedAt: Date.now(), prompt: 'current unique action', inputId: 'current-action' };
  const file = path.join(dir, 'writeup.md');
  app.zc.desktop = { subscribed: new Set() }; app.zc.subscribe = async () => {};
  const marker = String.fromCharCode(96).repeat(4), fence = marker + 'writeup\n# Current report\n' + marker + '\n';
  app.zc.req = async method => {
    if (method !== 'session/messages') return { result: { session: { status: 'idle' }, projection: {}, messages: [] } };
    if (kind === 'changed-action') c.pendingAction = { ...action, inputId: 'next-action' };
    if (kind === 'changed-turn') app.turnStarted(c);
    return { result: { messages: [
      { info: { id: 'old-user', role: 'user' }, parts: [{ type: 'text', text: 'previous action' }] },
      { info: { id: 'old-reply', role: 'assistant', parentID: 'old-user' }, parts: [{ type: 'text', text: fence.replace('Current', 'Previous') }] },
      { info: { id: 'current-user', role: 'user' }, parts: [{ type: 'text', text: action.prompt }] },
      { info: { id: 'current-reply', role: 'assistant', parentID: 'current-user' }, parts: [{ type: 'text', text: kind === 'old-reply' ? 'No report this turn' : fence }] },
    ] } };
  };
  if (kind === 'fresh-file') fs.writeFileSync(file, '# Fresh report\n');
  let pulled = false;
  if (kind === 'remote-pull') {
    const ex = { id: 'audit_remote', cfg: { remoteRoot: '/ctf' }, engineOf: () => 'zcode', remoteDir: () => '/ctf/recovered',
      async pullArtifacts() { await new Promise(resolve => setTimeout(resolve, 10)); fs.writeFileSync(file, '# Pulled report\n'); pulled = true; return {}; } };
    c.executor = ex.id; c.remoteSession = { native: true, id: c.sessionId, engine: 'zcode', executor: ex.id, root: '/ctf', dir: c.dir };
    app.remoteExecutors.set(ex.id, ex);
  }
  await app.reconcile();
  if (kind.startsWith('changed-')) { assert.equal(action.completedAt, undefined); assert.equal(fs.existsSync(file), false); }
  else if (kind === 'old-reply') { assert.equal(action.status, 'failed'); assert.equal(action.completedAt, undefined); assert.equal(fs.existsSync(file), false); }
  else { assert.equal(action.status, 'sent'); assert.ok(action.completedAt); assert.ok(fs.existsSync(file)); if (kind === 'remote-pull') assert.ok(pulled); }
});



test('audit: server platform identity deduplicates while manual duplicates remain allowed', async t => {
  const app = harness(t);
  const create = body => api(app, 'POST', '/api/challenges', { boardId: 'web', title: 'Same title', ...body });
  const one = await create({ contest: 'Cup', platformId: 'platform-one' });
  const again = await create({ contest: 'Cup', platformId: 'platform-one' });
  assert.equal(again.body.existed, true); assert.equal(one.body.challenge.id, again.body.challenge.id);
  const other = await create({ contest: 'Other', platformId: 'platform-one' });
  assert.notEqual(one.body.challenge.id, other.body.challenge.id);
  const manualOne = await create({ contest: 'Cup' }), manualTwo = await create({ contest: 'Cup' });
  assert.notEqual(manualOne.body.challenge.id, manualTwo.body.challenge.id);
});

test('audit: SSE stream caps concurrent clients at 64 and token reset drops them', async t => {
  const app = harness(t);
  const fake = () => {
    let ended = false, destroyed = false;
    const handlers = {};
    return {
      headersSent: false, writableEnded: false, destroyed: false,
      writeHead() { this.headersSent = true; },
      write() { return true; },
      end() { ended = this.writableEnded = true; handlers.close?.(); },
      destroy() { destroyed = this.destroyed = true; handlers.close?.(); },
      on(ev, fn) { handlers[ev] = fn; },
      get isDropped() { return ended || destroyed; },
    };
  };
  const clients = [];
  for (let i = 0; i < 64; i++) { const r = fake(); app.sseClients.add(r); clients.push(r); }
  const blocked = await api(app, 'GET', '/api/stream');
  assert.equal(blocked.status, 503);
  const reset = await api(app, 'POST', '/api/config/reset-token', {});
  assert.equal(reset.status, 200);
  assert.equal(app.sseClients.size, 0);
  assert.ok(clients.every(c => c.isDropped));
});

test('audit: output endpoint rejects symlinks outside task directory even past EOF', async t => {
  const app = harness(t), c = app.add('symlink-output');
  const outside = path.join(app.root, 'outside-secret.txt');
  fs.writeFileSync(outside, 'secret-bytes-12345');
  const logPath = path.join(app.root, 'tasks', c.dir, 'session.log');
  try { fs.symlinkSync(outside, logPath); } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') { t.skip('symlinks require elevated privileges'); return; }
    throw e;
  }
  const response = await api(app, 'GET', `/api/challenges/${c.id}/output?offset=999999`);
  assert.equal(response.status, 403);
});
