#!/usr/bin/env node
'use strict';
/*
 * 浏览器回归驱动（零依赖）：
 *   1. 在 127.0.0.1:7891 上仅提供仓库根目录的 console.html（与 ui-check.js 中 page.goto 的地址一致）；
 *   2. 解析 Playwright：PLAYWRIGHT_MODULE → require.resolve('playwright') → 本机已知安装路径；
 *   3. 加载 probe/ui-check.js 并作为函数执行；
 *   4. 打印失败与页面异常，仅在无失败且无页面异常时以 0 退出。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOST = '127.0.0.1';
const PORT = 0;
const KNOWN_PLAYWRIGHT = require('node:path').join(require('node:os').homedir(), 'Tools/playwright-mcp/node_modules/playwright');

function resolvePlaywright() {
  for (const target of [process.env.PLAYWRIGHT_MODULE, 'playwright', KNOWN_PLAYWRIGHT].filter(Boolean)) {
    try { return require(target); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
  }
  return null;
}

const playwright = resolvePlaywright();
if (!playwright) {
  console.error('未找到 Playwright。请通过环境变量指向其安装路径后重试：');
  console.error("  $env:PLAYWRIGHT_MODULE = 'C:\\Tools\\playwright\\node_modules\\playwright'");
  console.error('  node probe/ui-check-run.cjs');
  process.exit(2);
}

const html = require('../web/page.cjs').renderPage(ROOT);
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
});
server.on('error', error => {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用，浏览器回归服务无法启动；请释放该端口后重试。`);
    process.exit(1);
  }
  console.error('浏览器回归服务启动失败：' + error.message);
  process.exit(1);
});
server.listen(PORT, HOST, run);

// 各专项互不依赖(各自的夹具页面与上下文),默认一起并行跑;`--<名字>-only` 只跑一项。
// 单项超过 2 分钟按失败处理:页面里等不到的条件(如无头浏览器自动取消的 confirm)否则会让整轮无限挂起。
const CHECKS = ['main', 'audit', 'project', 'maintenance', 'dispatch', 'mcp', 'quiz', 'settings', 'regex', 'workspace', 'alert', 'output', 'layout', 'archive', 'contest', 'linux', 'preparation', 'observation'];
const CHECK_TIMEOUT_MS = 120000;

async function run() {
  let browser;
  // 端口由系统分配,Chromium 会拒绝其中一些(1720、2049、6000 等,ERR_UNSAFE_PORT):放行拿到的这一个
  try { browser = await playwright.chromium.launch({ args: ['--explicitly-allowed-ports=' + server.address().port] }); }
  catch (error) {
    console.error('无法启动 Chromium：' + error.message);
    console.error(`请确认浏览器可用，或用 PLAYWRIGHT_MODULE 指向正确的 Playwright 安装（如 ${KNOWN_PLAYWRIGHT}）。`);
    server.close();
    process.exit(2);
  }
  const only = CHECKS.filter(name => process.argv.includes(`--${name}-only`));
  const failures = [], pageErrors = [];
  let checks = 0;
  await Promise.all((only.length ? only : CHECKS).map(async name => {
    const page = await browser.newPage(), started = Date.now();
    page.on('pageerror', error => pageErrors.push(`[${name}] ${error.message}`));
    let timer;
    try {
      const work = name === 'main'
        ? new Function('return (' + fs.readFileSync(path.join(__dirname, 'ui-check.js'), 'utf8').replaceAll('127.0.0.1:7891', `127.0.0.1:${server.address().port}`) + ')')()(page)
        : require(`./ui-${name}-check.cjs`)(page);
      const result = await Promise.race([work, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`超过 ${CHECK_TIMEOUT_MS / 1000} 秒未结束`)), CHECK_TIMEOUT_MS);
      })]);
      checks += result.checks || 0;
      failures.push(...(result.failures || []).map(failure => `[${name}] ${failure}`));
    } catch (error) { failures.push(`[${name}] ${error.stack || error.message}`); }
    finally { clearTimeout(timer); console.log(`${name.padEnd(12)} ${((Date.now() - started) / 1000).toFixed(1)}s`); }
  }));
  await browser.close().catch(() => {});
  server.close();
  console.log(`断言数: ${checks}`);
  console.log(failures.length ? '断言失败:\n' + failures.join('\n') : '断言失败: 无');
  console.log(pageErrors.length ? '未捕获页面异常:\n' + pageErrors.join('\n') : '未捕获页面异常: 无');
  process.exit(failures.length === 0 && pageErrors.length === 0 ? 0 : 1);
}
