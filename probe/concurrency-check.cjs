'use strict';
// 并发稳定性探针(维护用,不进 run-tests 套件):
//  A. ZcClient stdout 行分割:基线(HEAD)与工作区版本对比。两个场景:16 路小行事件流、
//     小行流中混入一条 6MB 大行(模拟 session/read 大响应,旧行为下未完成大行的重复扫描/拷贝在此放大)。
//     断言行数与行序完全一致。
//  B. 真实服务端(隔离临时数据目录):16 路并发状态读取(服务端 stateReaders 闸的上限,超额另测 503 优雅降级)
//     + 混合写入 + 8 路 SSE + 16 路流式增量。断言全部成功、p95/p99 延迟与 RSS 走势。
//     用法: node probe/concurrency-check.cjs
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { PassThrough } = require('node:stream');
const { performance } = require('node:perf_hooks');

const root = path.resolve(__dirname, '..');
const rssMB = () => process.memoryUsage().rss / 1048576;
const percentile = (samples, p) => [...samples].sort((a, b) => a - b)[Math.min(samples.length - 1, Math.floor(samples.length * p))];

// 与 regression-test 相同的 harness,外加:分片内容可替换(git 基线对比)、child_process.spawn 可注入
function harness(t, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-console-test-'));
  fs.cpSync(path.join(root, 'remote'), path.join(tmp, 'remote'), { recursive: true, filter: s => !s.endsWith('__pycache__') });
  fs.copyFileSync(path.join(root, 'upload-hash.js'), path.join(tmp, 'upload-hash.js'));
  fs.copyFileSync(path.join(root, 'console.html'), path.join(tmp, 'console.html'));
  fs.cpSync(path.join(root, 'web'), path.join(tmp, 'web'), { recursive: true });
  const timers = new Set(), intervals = new Map(), output = [], handlers = new Map();
  const proc = Object.create(process);
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv))
    if (/^ZCODE_(BUILTIN_PROVIDER_CONFIG_FILE|PERSONAL_PROVIDER_CONFIG_FILE|BASE_URL|ENDPOINT_ORIGIN|PRODUCTION_BASE_URL|TEST_BASE_URL|DATA_BASE_DIR|ENV)$/.test(key)) delete cleanEnv[key];
  Object.defineProperty(proc, 'env', { value: cleanEnv, writable: true, enumerable: true, configurable: true });
  proc.on = (name, fn) => { handlers.set(name, fn); return proc; };
  proc.exit = () => {};
  const { PARTS, partFile } = require('../server/parts.cjs');
  const readPart = name => options.partOverride?.[name] ?? fs.readFileSync(partFile(root, name), 'utf8');
  const source = readPart(PARTS.at(-1));
  const boundary = source.lastIndexOf('\nstore.load();');
  assert.ok(boundary > 0);
  const context = vm.createContext({
    __dirname: tmp, Buffer, URL, fetch, AbortSignal,
    console: { log: (...a) => output.push(['log', ...a]), error: (...a) => output.push(['error', ...a]) },
    process: proc,
    require: name => name.startsWith('./') ? require(path.join(root, name)) : name === 'os' ? { ...os, homedir: () => tmp }
      : name === 'child_process' && options.spawn ? { ...require('node:child_process'), spawn: options.spawn } : require(name),
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout, setInterval: (fn, ms) => { intervals.set(ms, fn); return 0; }, clearInterval,
  });
  const exported = 'store zc ZcClient RingBuf sessions pump indexer server appendDelta sseClients sseSend flushAllLogs sidIndex challengeBySession newChallenge mirrorMeta makeFlagWindow challengeById'.split(' ');
  for (const name of PARTS.slice(0, -1)) vm.runInContext(readPart(name), context, { filename: partFile(root, name) });
  const app = vm.runInContext(source.slice(0, boundary)
    + `\n({${exported.map(name => `${name}: typeof ${name} === 'undefined' ? undefined : ${name}`).join(', ')}})`, context);
  app.store.load();
  app.indexer.ok = false;
  app.zc.down = false;
  app.output = output;
  app.root = tmp;
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    app.server.closeAllConnections();
    if (app.server.listening) await new Promise(resolve => app.server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return app;
}

// ---------------------------------------------------------------------------
// A. ZcClient stdout 行分割:HEAD 基线对比
// ---------------------------------------------------------------------------
async function runLineSplitBench(label, zcclientSource, t, { bigLine = false } = {}) {
  const notifications = [];
  const proc = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 424242, killed: false,
    on(event, fn) { (this._h ||= {})[event] = fn; }, kill() { this.killed = true; } };
  const app = harness(t, { spawn: () => proc, partOverride: { 'zcclient.js': zcclientSource } });
  const client = new app.ZcClient();
  client.notifyHandler = event => notifications.push(event.params?.sessionId + '|' + (event.params?.payload?.delta ?? event.params?.type ?? event.method));
  client.wantUp = true;
  client._spawnProc();
  assert.equal(client.proc, proc, '注入的假进程应被 _spawnProc 采用');

  const SESSIONS = 16, LINES = 120000, BIG = 6 * 1024 * 1024;
  const rssBefore = rssMB();
  const payload = 'x'.repeat(60);
  const started = performance.now();
  for (let i = 0; i < LINES; i++) {
    const sid = 'sess_s' + (i % SESSIONS);
    proc.stdout.write(JSON.stringify({ method: 'session/event',
      params: { sessionId: sid, type: 'model.streaming', payload: { kind: 'text_delta', delta: payload } } }) + '\n');
  }
  if (bigLine) proc.stdout.write(JSON.stringify({ method: 'session/event',
    params: { sessionId: 'sess_big', type: 'model.streaming', payload: { kind: 'text_delta', delta: 'B'.repeat(BIG) } } }) + '\n');
  await new Promise(resolve => proc.stdout.end(resolve));
  const elapsed = performance.now() - started;
  await new Promise(resolve => setImmediate(resolve));
  const rssAfter = rssMB();
  assert.equal(notifications.length, LINES + (bigLine ? 1 : 0), `${label}: 通知行数`);
  for (let i = 0; i < LINES; i++) assert.ok(notifications[i].startsWith('sess_s' + (i % SESSIONS) + '|'), `${label}: 第 ${i} 行行序`);
  console.log(`  [A] ${label}${bigLine ? '(含 6MB 大行)' : ''}: ${LINES / 1000}K 小行 × ${SESSIONS} 会话 → ${Math.round(elapsed)}ms,RSS 增量 ${(rssAfter - rssBefore).toFixed(1)}MB`);
  return { elapsed, rss: rssAfter - rssBefore };
}

// ---------------------------------------------------------------------------
// B. 服务端并发压测:16 路状态读(服务端闸上限)+ 8 路超额探测 + 混合写 + 8 路 SSE + 16 路流式增量
// ---------------------------------------------------------------------------
async function httpJson(port, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: {
      ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } },
      res => {
        const chunks = [];
        res.on('data', d => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function serverLoad(t) {
  const app = harness(t, {});
  const auth = { Authorization: 'Bearer ' + app.store.config.token };
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  console.log(`  [B] 服务端 :${port},预建 48 张卡片…`);
  for (let i = 0; i < 48; i++) {
    const c = app.newChallenge('web', '压测题 ' + i);
    fs.mkdirSync(path.join(app.root, 'tasks', c.dir), { recursive: true });
    app.store.challenges.push(c);
    app.mirrorMeta(c);
  }
  // 8 路 SSE 持续接收(事件广播的真实成本)
  const sse = [];
  for (let i = 0; i < 8; i++) {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/api/stream', headers: auth }, res => {
      res.setEncoding('utf8'); res.on('data', () => {});
    });
    req.on('error', () => {});
    req.end();
    sse.push(req);
  }
  const failures = [];
  // 16 路并发会话流式增量(模拟多会话 token 流,走真实 appendDelta/环形缓冲/日志缓冲路径)
  const streamers = [];
  for (let s = 0; s < 16; s++) {
    const c = app.store.challenges[s];
    c.sessionId = 'sess_load_' + s;
    app.sidIndex.set(c.sessionId, c);
    app.sessions.set(c.sessionId, { challengeId: c.id, rb: new app.RingBuf(128 * 1024),
      flagwin: app.makeFlagWindow(app.store.config.flagRegex, app.store.config.flagFormats, app.store.config.flagAuto),
      turnOpen: true, seenEventAt: Date.now(), streamId: 'load-' + s });
    streamers.push(new Promise(resolve => {
      let n = 0;
      const timer = setInterval(() => {
        try { app.appendDelta(c, `流式输出 ${s}/${n} ` + 'z'.repeat(120) + '\n', 'msg-' + s); }
        catch (e) { clearInterval(timer); failures.push('appendDelta: ' + e.message); return resolve(); }
        if (++n >= 400) { clearInterval(timer); resolve(); }
      }, 2);
    }));
  }
  const rssBefore = rssMB();
  const started = performance.now();
  const latencies = [];
  let done = 0, throttled = 0;
  // 16 路并发(= stateReaders 闸):每路 20 次状态读取(带 have)+ 4 次混合写入。
  // workers 与超额探测竞争 16 个 slot,worker 撞闸拿到 503 同样是优雅限流,计入 throttled
  const workers = Array.from({ length: 16 }, async (_, w) => {
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const have = app.store.challenges.map(c => `${c.id}~${app.sessions.get(c.sessionId)?.streamId || ''}~${app.sessions.get(c.sessionId)?.rb.total || 0}`).join(',');
      const r = i % 4 === 3
        ? await httpJson(port, 'GET', '/api/state?logs=0', undefined, auth)
        : await httpJson(port, 'POST', '/api/state', { have }, auth);
      latencies.push(performance.now() - t0);
      if (r.status === 503) throttled++;
      else if (r.status !== 200) failures.push(`state ${r.status}`);
      if (i % 5 === 0) {
        const c = app.store.challenges[(w * 7 + i * 3) % 48];
        const body = i % 10 === 0 ? { desc: '并发写入 ' + w + '/' + i + ' ' + 'y'.repeat(200) } : { url: 'http://127.0.0.1:' + (9000 + i) + '/' };
        const wr = await httpJson(port, 'PUT', `/api/challenges/${c.id}`, body, auth);
        if (wr.status !== 200) failures.push(`put ${wr.status} ${wr.body.slice(0, 120)}`);
      }
    }
    done += 20;
  });
  // 8 路超额并发:闸外请求应拿到 503 JSON(优雅降级),不应崩溃或挂死
  const overloads = Array.from({ length: 8 }, async () => {
    for (let i = 0; i < 8; i++) {
      const r = await httpJson(port, 'GET', '/api/state?logs=0', undefined, auth);
      if (r.status === 503) { throttled++; assert.match(r.body, /状态读取繁忙/, '503 响应应为 JSON 错误'); }
      else if (r.status !== 200) failures.push(`overload ${r.status}`);
    }
  });
  await Promise.all([...workers, ...overloads, ...streamers]);
  const elapsed = performance.now() - started;
  const rssAfter = rssMB();
  assert.equal(failures.length, 0, '失败请求: ' + failures.slice(0, 5).join('; '));
  assert.equal(done, 320, '状态请求总数');
  const r = await httpJson(port, 'GET', '/api/state?logs=0', undefined, auth);
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).challenges.length, 48, '卡片数');
  for (const req of sse) req.destroy();
  console.log(`  [B] 320 状态请求 + 64 写入 + 64 超额探测(${throttled} 次 503 优雅限流) + 6400 增量事件 → p50 ${percentile(latencies, 0.5).toFixed(1)}ms, p95 ${percentile(latencies, 0.95).toFixed(1)}ms, p99 ${percentile(latencies, 0.99).toFixed(1)}ms, 总耗时 ${Math.round(elapsed)}ms`);
  console.log(`  [B] RSS ${rssBefore.toFixed(1)}MB → ${rssAfter.toFixed(1)}MB(压测净增 ${(rssAfter - rssBefore).toFixed(1)}MB,含 48 卡片与 16 会话缓冲)`);
}

(async () => {
  console.log('并发稳定性探针');
  const cleanups = [];
  const t = { after: fn => cleanups.push(fn) };
  try {
    const head = execFileSync('git', ['show', 'HEAD:server/zcclient.js'], { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    const working = fs.readFileSync(path.join(root, 'server', 'zcclient.js'), 'utf8');
    if (head !== working) {
      await runLineSplitBench('基线 HEAD(逐行 slice)', head, t);
      await runLineSplitBench('工作区(offset 扫描)', working, t);
      await runLineSplitBench('基线 HEAD(逐行 slice)', head, t, { bigLine: true });
      await runLineSplitBench('工作区(offset 扫描)', working, t, { bigLine: true });
    } else {
      await runLineSplitBench('工作区', working, t);
      console.log('  [A] 与 HEAD 相同,跳过基线对比');
    }
    await serverLoad(t);
  } finally {
    for (const fn of cleanups.reverse()) await fn();
  }
  console.log('全部通过');
})().catch(e => { console.error('FAIL:', e); process.exit(1); });
