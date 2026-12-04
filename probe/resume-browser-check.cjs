'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const source = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
const harness = new Function('require', '__dirname', source.slice(0, source.indexOf("test('operator candidates")) + '\nreturn harness;')(require, __dirname);
const cleanup = [], app = harness({ after: fn => cleanup.push(fn) });
const playwright = require([process.env.PLAYWRIGHT_MODULE, 'playwright', require('node:path').join(require('node:os').homedir(), 'Tools/playwright-mcp/node_modules/playwright')].filter(Boolean).find(target => { try { require(target); return true; } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; return false; } }));
(async () => {
  let browser;
  try {
    fs.copyFileSync(path.join(__dirname, '../console.html'), path.join(app.root, 'console.html'));
    const c = app.add('resume-browser'), data = Buffer.alloc(8 * 1048576 + 31, 19);
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + app.server.address().port;
    browser = await playwright.chromium.launch(); const page = await browser.newPage();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(token => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', token); }, app.store.config.token);
    await page.goto(base); await page.waitForFunction(() => !!ST);
    let lost = false, peak = 0, active = 0;
    const offsets = [];
    await page.route('**/uploads/**', async route => {
      const req = route.request(), url = new URL(req.url());
      if (req.method() !== 'PUT') return route.continue();
      peak = Math.max(peak, ++active); offsets.push(Number(url.searchParams.get('offset')));
      try {
        const response = await route.fetch();
        if (!lost) { lost = true; return await route.abort('failed'); }
        await route.fulfill({ response });
      } finally { active--; }
    });
    await page.evaluate(async ({ id, size }) => {
      const bytes = new Uint8Array(size).fill(19);
      await uploadFiles(challengesById.get(id), [new File([bytes], 'one.bin'), new File([bytes], 'two.bin')]);
    }, { id: c.id, size: data.length });
    assert.ok(lost, 'browser must use the resumable protocol');
    assert.ok(peak >= 2 && peak <= 4, 'same-card files must transfer concurrently within the limit');
    assert.equal(c.attachments.length, 2);
    for (const item of c.attachments) assert.deepEqual(fs.readFileSync(path.resolve(app.root, item.diskPath)), data);
    await page.unroute('**/uploads/**');
    const chunks = [data.subarray(0, 8 * 1048576), data.subarray(8 * 1048576)];
    const headers = { Authorization: 'Bearer ' + app.store.config.token, 'Content-Type': 'application/json' };
    const init = await (await fetch(base + '/api/challenges/' + c.id + '/uploads', { method: 'POST', headers,
      body: JSON.stringify({ name: 'reload.bin', size: data.length, hashes: chunks.map(b => crypto.createHash('sha256').update(b).digest('hex')) }) })).json();
    await fetch(base + '/api/challenges/' + c.id + '/uploads/' + init.upload.id + '?offset=0', { method: 'PUT', headers, body: chunks[0] });
    await page.reload(); await page.waitForFunction(() => !!ST);
    assert.ok(await page.locator('.upload-state').textContent().then(s => /续传/.test(s)), 'reload must expose resumable pending files');
    const resumedOffsets = [];
    page.on('request', req => { if (req.method() === 'PUT' && req.url().includes('/uploads/')) resumedOffsets.push(Number(new URL(req.url()).searchParams.get('offset'))); });
    await page.evaluate(async ({ id, size }) => {
      await uploadFiles(challengesById.get(id), [new File([new Uint8Array(size).fill(19)], 'reload.bin')]);
    }, { id: c.id, size: data.length });
    assert.deepEqual(resumedOffsets, [8 * 1048576]);

    await page.route('**/uploads/**', route => route.request().method() === 'PUT'
      ? route.fulfill({ status: 422, contentType: 'application/json', body: '{"error":"fixture rejected chunk"}' }) : route.continue());
    const composerId = await page.evaluate(async () => {
      composer.querySelector('[name=title]').value = 'composer-cancel-fixture';
      qAddFiles(composer, [new File(['retryable bytes'], 'remove-me.bin')]);
      await qSubmit(composer);
      return composer._createdChallenge;
    });
    assert.ok(composerId, 'failed upload must retain its original challenge');
    const pendingFor = async id => {
      const state = await (await fetch(base + '/api/state', { headers })).json();
      return state.challenges.find(card => card.id === id).pendingUploads;
    };
    assert.equal((await pendingFor(composerId)).length, 1);
    await page.locator('#composer .attrow .x').click();
    await page.waitForFunction(() => !(qfiles.get(composer) || []).length);
    assert.equal((await pendingFor(composerId)).length, 0,
      'removing a failed composer attachment must cancel its server receipt rather than leave dispatch blocked');

    await page.evaluate(async () => {
      qAddFiles(composer, [new File(['keep on error'], 'keep-me.bin')]);
      await qSubmit(composer);
    });
    let rejectCancellation;
    await page.route('**/uploads/**', async route => {
      if (route.request().method() !== 'DELETE') return route.fallback();
      await new Promise(resolve => rejectCancellation = resolve);
      await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"fixture cancellation unavailable"}' });
    });
    await page.locator('#composer .attrow .x').click();
    await page.waitForFunction(() => composer._submitting);
    const challengeCount = app.store.challenges.length;
    const removalGuard = await page.evaluate(async () => {
      const disabled = composer.querySelector('[name=go]').disabled && composer.querySelector('[name=start]').disabled;
      await qSubmit(composer, undefined, true);
      return disabled && qfiles.get(composer)?.[0]?.name === 'keep-me.bin';
    });
    assert.ok(removalGuard, 'composer submission must remain blocked until cancellation settles');
    assert.equal(app.store.challenges.length, challengeCount);
    rejectCancellation();
    await page.waitForFunction(() => !composer._submitting);
    assert.equal(await page.locator('#composer .attrow .x').count(), 1, 'failed cancellation must retain the selected file');
    assert.equal((await pendingFor(composerId)).length, 1);
    await page.unroute('**/uploads/**');
    const [pendingRemoval] = await pendingFor(composerId);
    const cancelled = await fetch(`${base}/api/challenges/${composerId}/uploads/${pendingRemoval.id}`, { method: 'DELETE', headers });
    assert.equal(cancelled.status, 200);
    await page.locator('#composer .attrow .x').click();
    await page.waitForFunction(() => !(qfiles.get(composer) || []).length);
    assert.equal((await pendingFor(composerId)).length, 0, 'an already-cancelled receipt must not trap the composer file');

    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ files: c.attachments.length, lostAcknowledgementRecovered: true, parallelPeak: peak,
      reloadResentBytes: 31, composerCancellation: true, errors }));
  } finally { await browser?.close(); for (const fn of cleanup.reverse()) await fn(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
