'use strict';
// ZcClient:桌面原生桥接 / app-server 协议客户端
// ---------------------------------------------------------------------------
// zcclient:app-server 协议客户端(stdio 行 JSON)
// 事件形状实测结论(2026-10-28, 见 probe/capture-*.jsonl):
//  · 文本增量:须 session/subscribe{sessionId,deliveryKind:"desktop-continuous"} 后,
//    由 session/event 通知携带 type=model.streaming payload{kind:"text_delta",delta}
//  · 回合边界:type=turn.started / turn.completed;备用信号 state.updated(reason=
//    prompt_started/prompt_completed) 与 operation-event(kind=turn-started/turn-completed)
// ---------------------------------------------------------------------------
const RPC_MAX_LINE_CHARS = 8 * 1024 * 1024;
function appServerEnv(cli) {
  const env = { ...process.env };
  if (env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
    || env.ZCODE_BASE_URL || env.ZCODE_ENDPOINT_ORIGIN || env.ZCODE_PRODUCTION_BASE_URL || env.ZCODE_TEST_BASE_URL
    || env.ZCODE_ENV?.trim().toLowerCase() === 'test') return env;
  const entry = path.dirname(path.resolve(cli));
  if ([path.join(entry, 'provider/zcode-builtin.json'), path.resolve(entry, '../../../../../config/provider/zcode-builtin.json')].some(file => fs.existsSync(file))) return env;
  const cache = path.join(PROFILE_HOME, '.zcode/v2/runtime/provider/windows-x86_64');
  try {
    const files = fs.readdirSync(cache, { recursive: true }).filter(file => /(?:^|[\\/])endpoint-[^\\/]+[\\/]zcode-builtin\.json$/.test(file));
    if (new Set(files.map(file => path.basename(path.dirname(file)))).size !== 1) return env;
    const candidates = files.map(file => path.join(cache, file)).filter(file => {
      try { const config = JSON.parse(fs.readFileSync(file, 'utf8')); return config?.config && typeof config.config === 'object' && !Array.isArray(config.config); }
      catch { return false; }
    }).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (candidates.length) {
      // Some desktop bundles omit provider/; reuse their cached config without changing global settings.
      env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = candidates[0];
      env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = PROVIDER_CONFIG;
      log('[zc] 使用已有桌面 provider 缓存:', candidates[0]);
    }
  } catch (e) { if (e.code !== 'ENOENT') console.error('[zc] provider 缓存不可读:', e.message); }
  return env;
}
class ZcClient {
  constructor(kind = 'zcode') {
    this.kind = kind;
    this.proc = null; this.pending = new Map(); this.nextId = 1;
    this.notifyHandler = null; this.down = true; this.wantUp = false;
    this._backoff = 2000; this._buf = '';
  }
  start() {
    this.wantUp = true;
    this._spawn();
  }
  async _spawn() {
    // A stale retry timer must not attach a second client next to a live one: both would deliver every event.
    if (!this.wantUp || (this.desktop && !this.down)) return;
    // An attempt still finishing (e.g. reconciling a connection that just dropped) must not swallow the retry.
    if (this.connecting) return this._retryDesktop();
    this.connecting = true;
    let desktop;
    try {
      const clientFile = this.kind === 'antigravity' ? 'antigravity-client.cjs'
        : this.kind === 'codex' ? 'codex-client.cjs' : 'desktop-client.cjs';
      const { DesktopClient } = require(path.join(ROOT, clientFile));
      desktop = new DesktopClient({
        onNotification: event => this.notifyHandler?.(event),
        onClose: () => {
          if (this.desktop !== desktop) return;
          this.desktop = null; this.down = true;
          pauseNativeSessions(this);
          this.error = `${this.kind} 桌面连接已断开；原生会话没有被终止`;
          sseSend({ type: 'refresh' }); this._retryDesktop();
        },
      });
      await desktop.connect();
      if (!this.wantUp) { desktop.close(); return; }
      this.desktop = desktop; this.down = false; this.error = null; this._backoff = 2000;
      log(`[${this.kind}] 已连接 ${this.kind} 桌面原生会话服务`);
      if (this.kind === 'zcode') await checkNativeReadiness();
      else await checkNativeReadiness({ executor: this.kind });
      if (this.desktop !== desktop) return; // Closed meanwhile: onClose has scheduled the retry; reconciling now would mark live sessions lost.
      if (this.kind === 'zcode') for (const ex of remoteExecutors.values()) ex.probeAlive();
      for (const c of store.challenges) if (c.sessionId && ownsNativeSession(this, c)) {
        try { desktop.workspaces.set(c.sessionId, nativeWorkspace(c)); }
        catch (error) { log(`[${this.kind}] 原生项目待恢复:`, c.id, error.message); }
      }
      sseSend({ type: 'refresh' });
      await reconcile(this); pump();
    } catch (error) {
      desktop?.close(); this.down = true;
      const hint = this.kind === 'antigravity'
        ? '请确认 Antigravity 已打开并登录（使用桌面版正常启动即可），稍后将自动重连。'
        : this.kind === 'codex'
        ? '请确认已安装并登录 Codex App / codex CLI，稍后将自动重连。'
        : '请完成当前工作并正常退出 zcode，再双击「启动CTF控制台-测试版.cmd」。';
      const message = `无法连接 ${this.kind} 桌面：${hint}原始原因：` + String(error.message).split(/\r?\n/)[0].slice(0, 240);
      // A repeated identical failure changes nothing the page shows: log and broadcast only a new reason.
      if (this.error !== message) {
        logFailure(`${this.kind} 桌面接入失败（详情见 data/console-errors.log）`, error);
        this.error = message; sseSend({ type: 'refresh' });
      }
      this._retryDesktop();
    } finally { this.connecting = false; if (!this.down) pump(); }
  }
  // A refused local attempt costs about a millisecond, so the desktop is polled at a flat interval and
  // attached within seconds of (re)starting; the growing backoff below only suits respawning a process.
  _retryDesktop() { clearTimeout(this._retryTimer); this._retryTimer = setTimeout(() => this._spawn(), 2000); }
  _spawnProc() {
    if (!this.wantUp) return;
    const cli = store.config.zcodeCli;
    log('[zc] 启动 app-server:', cli);
    let p;
    try {
      p = spawn(process.execPath, [cli, 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: ROOT, env: appServerEnv(cli) });
    } catch (e) {
      log('[zc] spawn 失败:', e.message); this._scheduleRestart(); return;
    }
    // reconcile 依赖 app-server 已拉起:改为成功 spawn 后安排一次,替代 listen 里的固定 3s 定时器
    if (!ZcClient._reconcileScheduled) {
      ZcClient._reconcileScheduled = true;
      setTimeout(() => { reconcile().catch(e => console.error('[reconcile]', e)); }, 3000);
    }
    try { fs.writeFileSync(path.join(DATA_DIR, 'appserver.pid'), String(p.pid)); } catch {}
    this.proc = p; this.down = false; this._buf = '';
    // 只有稳定存活 30s 才把退避重置回 2s:否则起来就死时每次都重置,指数退避永远不生效
    setTimeout(() => { if (this.proc === p) this._backoff = 2000; }, 30000);
    const disconnect = (error, code, sig) => {
      if (this.proc !== p) return;
      log('[zc] app-server 断开:', error ? error.message : 'code=' + code, sig || '');
      try { fs.unlinkSync(path.join(DATA_DIR, 'appserver.pid')); } catch {}
      this.down = true; this.proc = null; this._buf = '';
      sseSend({ type: 'refresh' });
      for (const ent of this.pending.values()) { clearTimeout(ent.timer); ent.reject({ code: 'PROC_DEAD', message: error?.message || 'app-server 进程退出' }); }
      this.pending.clear();
      if (this.wantUp && this.onDeath) this.onDeath();
      this._scheduleRestart();
    };
    const streamFailed = error => { disconnect(error); try { p.kill(); } catch {} };
    p.on('error', error => disconnect(error));
    p.on('exit', (code, sig) => disconnect(null, code, sig));
    p.stdin.on('error', streamFailed);
    p.stdout.on('error', streamFailed);
    p.stderr.on('error', streamFailed);
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', d => {
      if (this.proc !== p) return;
      this._buf += d;
      // 行分割只扫一次 offset,循环后整体 slice 一次:逐行 slice 把剩余缓冲反复拷贝,
      // 高流量(多会话并发流式输出)时是 O(n²) 的 CPU/GC 放大
      let pos = 0, i;
      while ((i = this._buf.indexOf('\n', pos)) >= 0) {
        if (i - pos > RPC_MAX_LINE_CHARS) { streamFailed(new Error('app-server 协议行超过 8M 字符')); return; }
        const line = this._buf.slice(pos, i); pos = i + 1;
        if (line.trim()) this._handleLine(line);
      }
      this._buf = pos && pos < this._buf.length ? copyText(this._buf.slice(pos)) : pos ? '' : this._buf;
      if (this._buf.length > RPC_MAX_LINE_CHARS) streamFailed(new Error('app-server 协议行超过 8M 字符'));
    });
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', d => { const s = String(d).trim(); if (s) console.error('[zc:stderr]', s.slice(0, 500)); });
    sseSend({ type: 'refresh' });
    pump();
  }
  _scheduleRestart() {
    if (!this.wantUp) return;
    setTimeout(() => { if (this.wantUp) this._spawn(); }, this._backoff);
    this._backoff = Math.min(this._backoff * 2, 60000);
  }
  stop() { this.wantUp = false; this.desktop?.close(); if (this.proc) try { this.proc.kill(); } catch {} }
  _handleLine(line) {
    let j; try { j = JSON.parse(line); } catch { return; }
    if (!j || typeof j !== 'object' || Array.isArray(j)) return;
    if (j.id !== undefined && j.method) { this._autoAnswer(j); return; }   // 反向请求
    if (j.id !== undefined) {                                             // 响应
      const ent = this.pending.get(j.id);
      if (ent) { this.pending.delete(j.id); clearTimeout(ent.timer); ent.resolve(j); }
      return;
    }
    if (j.method && this.notifyHandler) this.notifyHandler(j);            // 通知
  }
  _autoAnswer(j) {
    let result = {};
    if (j.method === 'session/requestRuntimePreferences') result = { nativeSearchEnhancementsEnabled: false };
    else log('[zc] 反向请求(自动应答空对象):', j.method);
    try { this.proc.stdin.write(JSON.stringify({ id: j.id, result }) + '\n'); } catch {}
  }
  // async:原生项目解析失败(nativeWorkspace 抛 409)也只变成 rejection,
  // 不会以同步异常打断 setStatus / PUT 这类先改内存、后落盘的调用方
  async req(method, params, timeoutMs = 20000) {
    if (this.desktop && !this.down) {
      const c = params?.sessionId && challengeBySession(params.sessionId);
      const workspace = params?.workspace || this.desktop.workspaces.get(params?.sessionId)
        || (c ? nativeWorkspace(c) : { workspacePath: store.config.workspace });
      if (this.kind === 'antigravity' && method === 'session/stop' && c) {
        const sid = c.sessionId, awaiting = c.nativeCursor?.awaiting;
        const result = await this.desktop.request(method, params, workspace, timeoutMs);
        if (!result.error && c.sessionId === sid && c.nativeCursor?.awaiting === awaiting) {
          c.nativeCursor = { ...c.nativeCursor, awaiting: null, active: false }; saveChallenges();
        }
        return result;
      }
      if (this.kind !== 'antigravity' || method !== 'session/send' || !c)
        return this.desktop.request(method, params, workspace, timeoutMs);
      if (c.nativeCursor?.awaiting) throw httpError(409, '上一条输入尚未确认，请先核对桌面或停止回合', { code: -32010 });
      flushLogBuf(c);
      if (sessions.get(c.sessionId)?.logBuf) throw httpError(507, '无法保存已有输出，本次输入尚未发送');
      const previous = c.nativeCursor, inputId = params.inputId || crypto.randomUUID();
      c.nativeCursor = { ...(previous || { offset: 0, steps: {} }), awaiting: inputId, active: true };
      if (!store._save('challenges.json', store.challenges)) {
        c.nativeCursor = previous;
        throw httpError(507, '无法保存待发送输入身份，本次请求尚未发送');
      }
      try {
        const result = await this.desktop.request(method, { ...params, inputId }, workspace, timeoutMs);
        if (result.error) throw Object.assign(new Error(result.error.message), result.error);
        return result;
      } catch (error) {
        if (!['TIMEOUT', 'PROC_DOWN', 'CDP_ERROR', 'WRITE'].includes(error.code) && c.nativeCursor?.awaiting === inputId) {
          c.nativeCursor = { ...c.nativeCursor, awaiting: null }; saveChallenges();
        }
        throw error;
      }
    }
    if (this.kind !== 'zcode') return Promise.reject({ code: 'PROC_DOWN', message: `${this.kind} 桌面未连接` });
    return new Promise((resolve, reject) => {
      if (this.down || !this.proc) return reject({ code: 'PROC_DOWN', message: 'app-server 未运行' });
      const id = this.nextId++;
      const timer = setTimeout(() => { this.pending.delete(id); reject({ code: 'TIMEOUT', message: `${method} ${timeoutMs}ms 超时` }); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.proc.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => {
        if (!error || !this.pending.has(id)) return;
        clearTimeout(timer); this.pending.delete(id); reject({ code: 'WRITE', message: error.message });
      }); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject({ code: 'WRITE', message: e.message }); }
    });
  }
  async subscribe(sessionId, refresh = false) {
    // refresh: a resumed runtime lost its event delivery, so the desktop listener must be recreated.
    const cursor = this.kind === 'antigravity' ? challengeBySession(sessionId)?.nativeCursor : undefined;
    const r = await this.req('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous', ...(cursor ? { cursor } : {}), ...(refresh && this.desktop ? { refresh: true } : {}) }, 15000);
    if (r.error) throw Object.assign(new Error(r.error.message || '会话订阅失败'), { code: r.error.code });
    return r;
  }
}

const zc = new ZcClient('zcode');
const ag = new ZcClient('antigravity');
const cx = new ZcClient('codex');
const desktopClients = [zc, ag, cx];
const desktopClientFor = c => c?.executor === 'antigravity' ? ag : c?.executor === 'codex' ? cx : zc;
const isLocalExecutor = c => !c?.executor || ['local', 'antigravity', 'codex'].includes(c.executor);
const isLocalExecutorId = id => !id || ['local', 'antigravity', 'codex'].includes(id);
const ownsNativeSession = (client, c) => desktopClientFor(c) === client && (isLocalExecutor(c) || c.remoteSession?.native);

// 上一个 console.js 被强杀时,app-server 子进程会沦为孤儿(Windows 不随父死):
// 启动前按 pid 文件清理,且校验目标命令行确属 zcode.cjs 才杀,防 PID 复用误伤。
// powershell 查询走异步 exec(查询可能秒级,同步版会卡住整个事件循环),查完回调继续
function killOrphanAppServer(done) {
  const pidFile = path.join(DATA_DIR, 'appserver.pid');
  const finish = () => { try { fs.unlinkSync(pidFile); } catch {} if (done) done(); };
  let old;
  try { old = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch { if (done) done(); return; }
  if (!Number.isSafeInteger(old) || old <= 0 || old === process.pid) { finish(); return; }
  require('child_process').exec(
    `powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${old}').CommandLine"`,
    { encoding: 'utf8', timeout: 8000 }, (err, stdout) => {
      const out = String(stdout || '').trim();
      const args = (out.match(/"[^"]*"|\S+/g) || []).map(value => value.replace(/^"([^"]*)"$/, '$1'));
      const samePath = (a, b) => path.resolve(ROOT, a).toLowerCase() === path.resolve(ROOT, b).toLowerCase();
      if (!err && args.length === 3 && samePath(args[0], process.execPath)
        && samePath(args[1], store.config.zcodeCli) && args[2] === 'app-server') {
        try { process.kill(old); log('[zc] 已清理孤儿 app-server pid=' + old); } catch {}
      }
      finish();
    });
}
