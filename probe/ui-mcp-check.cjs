'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async page => {
  const context = await page.context().browser().newContext();
  const failures = [], errors = []; let checks = 0;
  const check = (ok, message) => { checks++; if (!ok) failures.push(message); };
  const installs = []; let installReply = null;
  const state = { boards: [{ id: 'web', name: 'Web', fields: [] }], challenges: [], variants: { web: [] }, serverOk: true,
    executors: [{ id: 'local', ok: true, readiness: { ok: true, msg: 'ok' } }],
    config: { workspace: 'fixture', defaultModel: { providerId: 'fixture', modelId: 'model', reasoningLevel: 'high' }, executors: [], maxConcurrent: 4,
      mcp: { node: 'C:/node/node.exe', server: 'C:/repo/mcp-server.cjs' } } };
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: require('../web/page.cjs').renderPage(path.join(__dirname, '..')) });
    if (url.pathname === '/api/mcp/install') {
      const body = req.postDataJSON(); installs.push(body);
      const reply = installReply || { status: 200, body: { ok: true, client: body.client } };
      return route.fulfill({ status: reply.status, contentType: 'application/json', body: JSON.stringify(reply.body) });
    }
    let result = { ok: true };
    if (url.pathname === '/api/state') result = state;
    else if (url.pathname === '/api/models') result = { providers: [] };
    else if (url.pathname === '/api/templates') result = { global: '', byBoard: { web: [] } };
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(result) });
  });
  try {
    const current = await context.newPage();
    current.on('pageerror', error => errors.push(error.message));
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.goto('http://mcp.fixture/'); await current.waitForFunction(() => !!ST);
    await current.evaluate(async () => { await openDrawer(); await renderDrawer('mcp'); });
    check(await current.locator('#tab-mcp').count() === 1, 'settings must offer the MCP access tab');
    check(await current.locator('#d-body [name=claude]').isVisible() && await current.locator('#d-body [name=codex]').isVisible() && await current.locator('#d-body [name=ccswitch]').isVisible(),
      'the access tab must offer Claude Code, Codex and cc-switch imports');
    const snippet = await current.locator('#d-body textarea[aria-label="mcpServers 配置"]').inputValue();
    check(JSON.parse(snippet).mcpServers['ctf-ops'].args[0] === 'C:/repo/mcp-server.cjs', 'manual snippet must carry the server script path');
    const commands = await current.locator('#d-body textarea[aria-label="CLI 接入命令"]').inputValue();
    check(commands.includes('claude mcp add -s user ctf-ops -- C:/node/node.exe C:/repo/mcp-server.cjs')
      && commands.includes('codex mcp add ctf-ops -- C:/node/node.exe C:/repo/mcp-server.cjs'), 'manual section must show both CLI commands with the real paths');
    check(await current.locator('#d-body input[aria-label="Node 路径"]').inputValue() === 'C:/node/node.exe', 'manual section must show the node binary');
    await current.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      document.execCommand = () => { window.copiedSnippet = document.activeElement?.value ?? null; return !!window.copiedSnippet; };
    });
    await current.locator('#d-body [name=cp]').click();
    check(await current.evaluate(() => window.copiedSnippet) === snippet, 'copy button must copy the full snippet through the non-secure fallback');
    await current.locator('#d-body [name=cp-cmd]').click();
    check(await current.evaluate(() => window.copiedSnippet) === commands, 'the command copy button must copy both CLI commands');
    await current.locator('#d-body [name=ccswitch]').click();
    await current.waitForFunction(() => document.querySelector('#d-body [name=result]').textContent.includes('cc-switch 的导入确认框'));
    check(installs.length === 1 && installs[0].client === 'cc-switch', 'the cc-switch button must call the install endpoint');
    check((await current.locator('#d-body [name=result]').innerText()).includes('运行控制台的机器'), 'success must explain where the confirmation dialog appears');
    installReply = { status: 503, body: { error: '没有找到 cc-switch：请先安装并启动一次，或改用 Claude Code / Codex 导入。' } };
    await current.locator('#d-body [name=codex]').click();
    await current.waitForFunction(() => document.querySelector('#d-body [name=result]').textContent.includes('没有找到 cc-switch'));
    check(installs.some(item => item.client === 'codex'), 'the codex button must call the install endpoint');
    check(await current.locator('#d-body [name=codex]').isEnabled(), 'a failed import must unlock the button for retry');
    check(errors.length === 0, 'browser errors: ' + errors.join('; '));
    return { checks, failures };
  } finally { await context.close(); }
};
