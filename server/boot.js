'use strict';
// 启动:HTTP 服务、监听、退出与崩溃落盘
// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
const saveChallenges = () => store.saveSoon('challenges');
const saveBoards = () => store.saveSoon('boards');
const saveTemplates = () => store.saveSoon('templates');
const saveConfig = () => store.saveSoon('config');

const server = http.createServer(async (req, res) => {
  let pathname = req.url;
  try {
    // `GET //` 之类解析不了的地址是请求方的错:回 400,不当成内部错误写进错误日志
    let urlObj;
    try { urlObj = new URL(req.url, 'http://x'); pathname = decodeURIComponent(urlObj.pathname); }
    catch { throw httpError(400, 'URL 编码非法'); }
    for (const r of routes) {
      const m = pathname.match(r.pattern);
      if (m && (r.method === req.method || (r.method === 'GET' && req.method === 'HEAD'))) {
        const isPublic = pathname === '/' || pathname === '/favicon.ico' || pathname === '/upload-hash.js';
        // Close unauthenticated connections instead of reading an unsent body indefinitely (requestTimeout is off for uploads).
        if (!isPublic && !checkToken(req, urlObj)) { res.setHeader('Connection', 'close'); return json(res, 401, { error: '未授权：token 缺失或错误' }); }
        await r.handler(req, res, m, urlObj);
        return;
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500 || /\/dispatch$/.test(pathname)) {
      logFailure(`请求失败 (${status}) ${pathname}`, e);
    }
    if (!res.headersSent) json(res, status, { error: e.message || String(e), precheck: e.precheck || undefined });
    else try { res.end(); } catch {}
  }
});

// 附件上限 4GB:Node 默认 300s 的整请求时限会在局域网慢速上传大镜像时中途断开;头部时限(60s)仍防慢速攻击
server.requestTimeout = 0;
store.load();
startupRemoteExecutors(); // config.executors → RemoteCliExecutor 实例(含首次 ssh 探活)
// 监听失败(端口占用等)不能裸抛 uncaughtException:给出可操作的提示并安全落盘退出
server.on('error', e => {
  console.error('[fatal] 监听失败:', e.message);
  if (e.code === 'EADDRINUSE') console.error(`端口 ${store.config.port} 已被占用 —— 可能已有一份控制台在运行;改 data/config.json 的 port 或结束占用进程后重启`);
  // 端口被占说明已有一份控制台在运行、data/ 归它所有:这里不落盘,否则会用刚读入的旧状态盖掉它刚保存的内容
  try { stopExecutors(); if (e.code !== 'EADDRINUSE') flushState(); } catch {}
  process.exit(1);
});
server.listen(store.config.port, '0.0.0.0', () => {
  log(`CTF 控制台已启动: http://localhost:${store.config.port}/?token=${store.config.token}`);
  log('在页面「设置 → 连接」检查连接；错误详情保存在 data/console-errors.log。关闭此窗口将停止控制台。');
  zc.start();
});
function flushState() {
  for (const c of managedChallenges()) pauseSolve(c);
  store._save('challenges.json', store.challenges);
  store._save('boards.json', store.boards);
  store._save('templates.json', store.templates);
  store._save('config.json', store.config);
}
function stopExecutors() {
  for (const id of bgIntervals) clearInterval(id);
  for (const ex of remoteExecutors.values()) ex.stop();
  return zc.stop();
}
// SIGTERM:systemd/容器/进程管理器;SIGHUP:Windows 上直接关闭「启动控制台」窗口。都要先落盘再退出
let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`收到 ${signal}，退出中...`);
  const closing = stopExecutors();
  flushAllLogs(true);
  flushState();
  if (closing && typeof closing.then === 'function') {
    let timer;
    Promise.race([
      closing.catch(() => {}),
      new Promise(resolve => { timer = setTimeout(resolve, 1200); timer?.unref?.(); }),
    ]).finally(() => { clearTimeout(timer); process.exit(0); });
  } else process.exit(0);
});
// 崩溃兜底:未捕获异常先同步落盘状态再退出(防丢最后 500ms 的防抖数据);
// 未处理的 rejection 只记录不退出——单点失败不该带走整场 CTF 的控制台
// 两种情况都写进 data/console-errors.log:窗口关掉或自动重启之后,仍然查得到当时出了什么事
const asError = e => e && e.stack ? e : new Error(String(e && e.message || e));
process.on('uncaughtException', e => {
  console.error('[fatal] 未捕获异常:', e && e.stack || e);
  try { logFailure('控制台异常退出（未捕获异常）', asError(e)); } catch {}
  try { stopExecutors(); flushAllLogs(true); flushState(); } catch {}
  process.exit(1); // 非零退出码:启动脚本据此自动重启(start-console.ps1)
});
let rejectionLoggedAt = 0;
process.on('unhandledRejection', e => {
  console.error('[warn] 未处理的 rejection:', e && (e.stack || e.message) || e);
  // 每 10 秒最多记一条:同一个缺陷反复触发时不让同步写盘拖慢事件循环
  if (now() - rejectionLoggedAt < 10000) return;
  rejectionLoggedAt = now();
  try { logFailure('未处理的 rejection（控制台继续运行）', asError(e)); } catch {}
});
