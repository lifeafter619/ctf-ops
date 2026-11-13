'use strict';
const fs = require('node:fs');
const path = require('node:path');
module.exports = async page => {
  const context = await page.context().browser().newContext(), failures = [];
  let checks = 0;
  const check = (value, text) => { checks++; if (!value) failures.push(text); };
  const state = { boards: [{ id: 'web', name: 'Web', fields: [] }], challenges: [], variants: { web: [] }, serverOk: true,
    config: { workspace: 'fixture', executors: [], maxConcurrent: 4 } };
  await context.route('**/*', route => route.fulfill({ contentType: route.request().url().endsWith('/') ? 'text/html' : 'application/json',
    body: route.request().url().endsWith('/') ? require('../web/page.cjs').renderPage(path.join(__dirname, '..')) : JSON.stringify(state) }));
  try {
    const current = await context.newPage();
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.setViewportSize({ width: 1440, height: 900 }); await current.goto('http://layout.fixture/');
    await current.waitForFunction(() => !!ST);
    await current.evaluate(() => toast('SSH 同步失败：<img src=x onerror=alert(1)>连接中断，请重试。', 'err'));
    const notice = current.locator('.toast'), bounds = await notice.boundingBox();
    check(bounds.y < 120 && Math.abs(bounds.x + bounds.width / 2 - 720) < 5, 'notifications must appear at the top center');
    check(await notice.locator('img').count() === 0, 'notification content must remain plain text');
    check(await notice.getByRole('button', { name: '关闭通知' }).count() === 1, 'notifications must have an accessible dismissal button');
    const splitter = current.getByRole('separator', { name: '调整新建题目区域宽度' });
    check(await splitter.count() === 1, 'desktop panels need a keyboard accessible splitter');
    if (!await splitter.count()) return { checks, failures };
    const before = (await current.locator('#entry').boundingBox()).width, handle = await splitter.boundingBox();
    await current.mouse.move(handle.x + handle.width / 2, handle.y + 150); await current.mouse.down();
    await current.mouse.move(handle.x + 210, handle.y + 150, { steps: 8 }); await current.mouse.up();
    const resized = (await current.locator('#entry').boundingBox()).width;
    check(resized > before + 150, 'dragging must widen the composer');
    await current.reload(); await current.waitForFunction(() => !!ST);
    check(Math.abs((await current.locator('#entry').boundingBox()).width - resized) < 2, 'panel width must survive reload');
    await splitter.focus(); await current.keyboard.press('ArrowLeft');
    check((await current.locator('#entry').boundingBox()).width < resized, 'keyboard must resize panels');
    await current.setViewportSize({ width: 390, height: 740 });
    check(!await splitter.isVisible(), 'splitter must be hidden in the mobile tab layout');
    check(await current.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'saved desktop size must not overflow mobile');
    await current.setViewportSize({ width: 1440, height: 900 });
    await current.evaluate(() => toast('远程附件同步失败\n本机副本已保留，可以安全重试。', 'err'));
    const directory = path.join(__dirname, '../output/playwright/upload-layout'); fs.mkdirSync(directory, { recursive: true });
    await current.screenshot({ path: path.join(directory, 'layout-notice.png'), animations: 'disabled' });
    state.config.maxUploadMB = 4096;
    state.challenges.push({ id: 'c_123456', boardId: 'web', title: 'large upload', executor: 'remote-ctf',
      attachments: [], status: 'draft', timeline: [], logTail: '', extra: {} });
    await current.evaluate(() => fetchState(true));
    await current.evaluate(() => {
      composer._createdChallenge = 'c_123456'; composer._submitting = true;
      handleSSE({ type: 'upload', challengeId: 'c_123456', data: { name: 'disk.img', stage: 'sending', loaded: 2147483648, total: 4294967296 } });
    });
    const progress = current.locator('#composer .upload-progress');
    check(await progress.count() === 1 && /50%/.test(await progress.textContent()), '4 GiB uploads must display numeric progress without integer overflow');
    check((await current.locator('.card[data-cid="c_123456"] .upload-state').textContent()).includes('50%'), 'card uploads must show the same progress');
    await current.evaluate(() => handleSSE({ type: 'upload', challengeId: 'c_123456', data: { name: 'disk.img', stage: 'verifying', loaded: 0, total: 0 } }));
    check(await progress.count() === 1 && /远端校验/.test(await progress.textContent()) && !/100%/.test(await progress.textContent()), 'finishing transmission must show verification rather than success');
    await current.evaluate(() => { handleSSE({ type: 'upload', challengeId: 'c_123456', data: null }); composer._submitting = false; delete composer._createdChallenge; });
    check(await progress.count() === 1 && !await progress.isVisible(), 'settled uploads must clear composer progress');
    const rejected = await current.evaluate(async () => {
      let calls = 0; const original = fetch; window.fetch = async () => { calls++; return { ok: true, json: async () => ({}) }; };
      try { await uploadAttachment('c_123456', { name: 'oversized.img', size: 4294967297 }); return { calls }; }
      catch (error) { return { calls, message: error.message }; }
      finally { window.fetch = original; }
    });
    check(rejected.calls === 0 && /上限/.test(rejected.message || ''), 'oversized files must fail before the browser sends their bytes');
    return { checks, failures };
  } finally { await context.close(); }
};
