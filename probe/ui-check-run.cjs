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
const KNOWN_PLAYWRIGHT = 'C:/Users/lenovo/Tools/playwright-mcp/node_modules/playwright';

function resolvePlaywright() {
  for (const target of [process.env.PLAYWRIGHT_MODULE, 'playwright', KNOWN_PLAYWRIGHT].filter(Boolean)) {
    try { return require(target); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
  }
  return null;
}

const playwright = resolvePlaywright();
if (!playwright) {
  console.error('未找到 Playwright。请通过环境变量指向其安装路径后重试：');
  console.error('  PLAYWRIGHT_MODULE=<playwright 模块路径> node probe/ui-check-run.cjs');
  console.error(`例如：PLAYWRIGHT_MODULE=${KNOWN_PLAYWRIGHT} node probe/ui-check-run.cjs`);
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

async function run() {
  let browser;
  try { browser = await playwright.chromium.launch(); }
  catch (error) {
    console.error('无法启动 Chromium：' + error.message);
    console.error(`请确认浏览器可用，或用 PLAYWRIGHT_MODULE 指向正确的 Playwright 安装（如 ${KNOWN_PLAYWRIGHT}）。`);
    server.close();
    process.exit(2);
  }
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  const source = fs.readFileSync(path.join(__dirname, 'ui-check.js'), 'utf8').replaceAll('127.0.0.1:7891', `127.0.0.1:${server.address().port}`);
  const runChecks = new Function('return (' + source + ')')();

  let result = null, thrown = null;
  try {
    if (process.argv.includes('--contest-only')) {
      result = await require('./ui-contest-check.cjs')(page);
    } else if (process.argv.includes('--archive-only')) {
      result = await require('./ui-archive-check.cjs')(page);
    } else if (process.argv.includes('--layout-only')) {
      result = await require('./ui-layout-check.cjs')(page);
    } else if (process.argv.includes('--output-only')) {
      result = await require('./ui-output-check.cjs')(page);
    } else if (process.argv.includes('--dispatch-only')) {
      result = await require('./ui-dispatch-check.cjs')(page);
    } else if (process.argv.includes('--settings-only')) {
      result = await require('./ui-settings-check.cjs')(page);
    } else if (process.argv.includes('--mcp-only')) {
      result = await require('./ui-mcp-check.cjs')(page);
    } else if (process.argv.includes('--quiz-only')) {
      result = await require('./ui-quiz-check.cjs')(page);
    } else if (process.argv.includes('--workspace-only')) {
      result = await require('./ui-workspace-check.cjs')(page);
    } else {
      result = await runChecks(page);
      const audit = await require('./ui-audit-check.cjs')(page);
      result.checks += audit.checks; result.failures.push(...audit.failures);
      const projects = await require('./ui-project-check.cjs')(page);
      result.checks += projects.checks; result.failures.push(...projects.failures);
      const maintenance = await require('./ui-maintenance-check.cjs')(page);
      result.checks += maintenance.checks; result.failures.push(...maintenance.failures);
      const dispatch = await require('./ui-dispatch-check.cjs')(page);
      result.checks += dispatch.checks; result.failures.push(...dispatch.failures);
      const mcp = await require('./ui-mcp-check.cjs')(page);
      result.checks += mcp.checks; result.failures.push(...mcp.failures);
      const quiz = await require('./ui-quiz-check.cjs')(page);
      result.checks += quiz.checks; result.failures.push(...quiz.failures);
      const settings = await require('./ui-settings-check.cjs')(page);
      result.checks += settings.checks; result.failures.push(...settings.failures);
      const regex = await require('./ui-regex-check.cjs')(page);
      result.checks += regex.checks; result.failures.push(...regex.failures);
      const workspace = await require('./ui-workspace-check.cjs')(page);
      result.checks += workspace.checks; result.failures.push(...workspace.failures);
      const alerts = await require('./ui-alert-check.cjs')(page);
      result.checks += alerts.checks; result.failures.push(...alerts.failures);
      const output = await require('./ui-output-check.cjs')(page);
      result.checks += output.checks; result.failures.push(...output.failures);
      const layout = await require('./ui-layout-check.cjs')(page);
      result.checks += layout.checks; result.failures.push(...layout.failures);
      const archive = await require('./ui-archive-check.cjs')(page);
      result.checks += archive.checks; result.failures.push(...archive.failures);
      const contest = await require('./ui-contest-check.cjs')(page);
      result.checks += contest.checks; result.failures.push(...contest.failures);
    }
  }
  catch (error) { thrown = error; }
  await browser.close();
  server.close();

  const failures = thrown ? [thrown.stack || thrown.message] : (result && result.failures) || [];
  if (result && typeof result.checks === 'number') console.log(`断言数: ${result.checks}`);
  console.log(failures.length ? '断言失败:\n' + failures.join('\n') : '断言失败: 无');
  console.log(pageErrors.length ? '未捕获页面异常:\n' + pageErrors.join('\n') : '未捕获页面异常: 无');
  process.exit(failures.length === 0 && pageErrors.length === 0 ? 0 : 1);
}
