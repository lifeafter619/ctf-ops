'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const source = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
const harness = new Function('require', '__dirname', source.slice(0, source.indexOf("test('operator candidates")) + '\nreturn harness;')(require, __dirname);
const playwright = require(process.env.PLAYWRIGHT_MODULE || path.join(os.homedir(), 'Tools/playwright-mcp/node_modules/playwright'));
(async () => {
  const cleanup = [], temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-linker-ui-'));
  const app = harness({ after: fn => cleanup.push(fn) }); let context;
  const fixture = http.createServer((req, res) => {
    if (req.url === '/file.bin') { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); return res.end(Buffer.from('browser attachment bytes')); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/plain') return res.end('<h1>Plain fixture</h1><main>Text only.</main>');
    const id = req.url.match(/^\/challenge\/(\d+)$/)?.[1] || '1';
    res.end(`<h1>Browser fixture ${id}</h1><main>Analyze the file. <a download="source.bin" href="/file.bin">source.bin</a></main><button id="start" onclick="document.body.dataset.clicked='yes'">Create container</button><a class="challenge" href="/challenge/2">Second</a><a class="challenge" href="/challenge/3">Third</a>`);
  });
  try {
    await new Promise(r => app.server.listen(0, '127.0.0.1', r)); await new Promise(r => fixture.listen(0, '127.0.0.1', r));
    const endpoint = 'http://127.0.0.1:' + app.server.address().port, origin = 'http://127.0.0.1:' + fixture.address().port;
    const api = async (method, route, body) => { const r = await fetch(endpoint + route, { method, headers: { Authorization: 'Bearer ' + app.store.config.token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); const data = await r.json(); assert.equal(r.status, 200, JSON.stringify(data)); return data; };
    const pair = { ...await api('POST', '/api/browser/pair', { origin, contest: 'browser fixture' }), console: endpoint };
    const extension = path.join(temporary, 'extension'); fs.cpSync(path.join(__dirname, '../browser-linker'), extension, { recursive: true });
    const manifestPath = path.join(extension, 'manifest.json'), manifest = JSON.parse(fs.readFileSync(manifestPath));
    // Fixture grants replace browser chrome permission prompts; production still requests the selected origins.
    manifest.host_permissions = ['http://127.0.0.1/*']; fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    context = await playwright.chromium.launchPersistentContext(path.join(temporary, 'profile'), { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const extensionId = new URL(worker.url()).host, platform = await context.newPage(); await platform.goto(origin + '/challenge/1');
    const tab = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url), platform.url());
    const panel = await context.newPage(); panel.setDefaultTimeout(10000); const errors = []; panel.on('pageerror', e => errors.push(e.message));
    await panel.goto(`chrome-extension://${extensionId}/panel.html?tab=${tab.id}`);
    await panel.locator('#pairing').fill(JSON.stringify(pair)); await panel.locator('#connect').click();
    await panel.locator('#controls').waitFor({ state: 'visible' });
    await panel.locator('#collect').click(); await panel.waitForFunction(() => document.getElementById('preview').value.includes('Browser fixture'));
    await panel.locator('#board').selectOption('web'); await panel.locator('#materials').selectOption('required');
    await panel.locator('#targetKind').selectOption('dynamic'); await panel.locator('#targetState').selectOption('stopped');
    await panel.locator('#downloads').check(); await panel.locator('#import').click();
    await panel.waitForFunction(() => document.getElementById('status').textContent.includes('草稿已保存'));
    const c = app.store.challenges[0]; assert.ok(c); assert.equal(c.attachments.length, 1, await panel.locator('#status').textContent());
    assert.equal(fs.readFileSync(path.resolve(app.root, c.attachments[0].diskPath), 'utf8'), 'browser attachment bytes');
    assert.equal(c.status, 'draft'); assert.equal(c.sessionId, null); assert.equal(c.preparation.target.kind, 'dynamic');
    assert.deepEqual(await panel.evaluate(async () => { const d = await navigator.storage.getDirectory(); const names = []; for await (const [n] of d) names.push(n); return names; }), []);
    assert.equal(await platform.evaluate(token => document.documentElement.outerHTML.includes(token), pair.token), false);
    await api('PUT', `/api/challenges/${c.id}`, { preparation: { materials: 'ready', target: { kind: 'dynamic', state: 'stopped' } }, confirmMaterials: true });
    await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'analysis', start: true }); const sid = c.sessionId; app.turnCompleted(c);
    await api('PUT', `/api/challenges/${c.id}`, { extra: { target: '127.0.0.1:31337' }, preparation: { materials: 'ready', target: { kind: 'dynamic', state: 'running' } } });
    await api('POST', `/api/challenges/${c.id}/approve`, { phase: 'full', start: true }); assert.equal(c.sessionId, sid);
    await panel.locator('#agent').check();
    const command = await api('POST', `/api/browser/links/${pair.id}/commands`, { action: 'read', url: platform.url() });
    await panel.waitForFunction(() => document.getElementById('command').textContent.startsWith('read:'));
    const result = await api('GET', `/api/browser/links/${pair.id}/commands/${command.id}`); assert.equal(result.status, 'done'); assert.match(result.result, /Browser fixture/);
    const browserCommand = async body => {
      const job = await api('POST', `/api/browser/links/${pair.id}/commands`, body);
      for (let n = 0; n < 60; n++) {
        await new Promise(r => setTimeout(r, 100));
        const result = await api('GET', `/api/browser/links/${pair.id}/commands/${job.id}`);
        if (result.status === 'done') return result.result;
      }
      assert.fail('browser command did not finish');
    };
    panel.once('dialog', dialog => dialog.dismiss());
    assert.match(await browserCommand({ action: 'click', url: platform.url(), selector: '#start' }), /拒绝/);
    assert.equal(await platform.evaluate(() => document.body.dataset.clicked), undefined);
    panel.once('dialog', dialog => dialog.accept());
    assert.equal(await browserCommand({ action: 'click', url: platform.url(), selector: '#start' }), 'Clicked');
    assert.equal(await platform.evaluate(() => document.body.dataset.clicked), 'yes');
    await panel.locator('#agent').uncheck(); await panel.locator('#downloads').uncheck();
    await panel.locator('#listSelector').fill('a.challenge');
    panel.once('dialog', dialog => dialog.accept()); await panel.locator('#batch').click();
    await panel.waitForFunction(() => document.getElementById('status').textContent.includes('已导入 2/2 题'));
    assert.equal(app.store.challenges.length, 3);
    for (const imported of app.store.challenges.slice(1)) { assert.equal(imported.attachments.length, 0); assert.equal(imported.status, 'draft'); assert.equal(imported.preparation.materials, 'required'); }
    await panel.locator('#agent').check();
    assert.match(await browserCommand({ action: 'read', url: origin + '/challenge/1' }), /页面已变化/);
    assert.match(await browserCommand({ action: 'open', url: origin + '/challenge/2' }), /Navigation requested/);
    await platform.waitForURL(origin + '/challenge/2');
    await panel.locator('#agent').uncheck();
    await platform.goto(origin + '/plain');
    await panel.locator('#collect').click();
    await panel.waitForFunction(() => document.getElementById('preview').value.includes('Plain fixture'));
    for (const id of ['materials', 'targetKind', 'targetState']) assert.equal(await panel.locator('#' + id).inputValue(), 'unknown', id);
    await panel.locator('#materials').selectOption('none');
    await panel.locator('#collect').click();
    await panel.waitForFunction(() => !document.getElementById('collect').disabled);
    assert.equal(await panel.locator('#materials').inputValue(), 'none', 'rereading the same page preserves manual choices');
    assert.deepEqual(errors, []);
    console.log('Browser extension E2E passed: MV3 extraction, prefill batch, binary upload, cleanup, analysis/full continuation, scoped read/open, click consent and stale-page rejection.');
  } finally {
    await context?.close(); fixture.close(); fixture.closeAllConnections(); for (const fn of cleanup.reverse()) await fn();
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
