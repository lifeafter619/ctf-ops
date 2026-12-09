'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async page => {
  const context = await page.context().browser().newContext();
  const failures = [], errors = []; let checks = 0;
  const check = (ok, message) => { checks++; if (!ok) failures.push(message); };
  const state = { boards: [{ id: 'web', name: 'Web', fields: [] }, { id: 'misc', name: 'Misc', fields: [] }], challenges: [], variants: { web: [], misc: [] }, serverOk: true,
    executors: [{ id: 'local', readiness: { ok: false, msg: 'Fixture model is unavailable' } }],
    config: { workspace: 'fixture', defaultModel: { providerId: 'fixture', modelId: 'model', reasoningLevel: 'high' }, executors: [], maxConcurrent: 4 } };
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: require('../web/page.cjs').renderPage(path.join(__dirname, '..')) });
    let result = { ok: true };
    if (url.pathname === '/api/state') result = state;
    else if (url.pathname === '/api/models') result = { providers: [{ providerId: 'fixture', models: ['model'], reasoningLevels: { model: ['medium', 'high', 'xhigh'] } },
      { providerId: 'other', providerName: 'Other', models: ['alt'], reasoningLevels: { alt: ['low', 'medium'] } }] };
    else if (url.pathname === '/api/templates') result = { global: '', byBoard: { web: [] } };
    else if (url.pathname === '/api/config' && req.method() === 'PUT') Object.assign(state.config, req.postDataJSON());
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(result) });
  });
  try {
    const current = await context.newPage();
    current.on('pageerror', error => errors.push(error.message));
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.goto('http://dispatch.fixture/'); await current.waitForFunction(() => !!ST);
    await current.evaluate(() => { window.submitted = []; qSubmit = (_form, _board, start) => window.submitted.push(!!start); });
    const title = current.locator('#composer [name=title]');
    await title.fill('fixture'); await title.press('Enter');
    check(await current.evaluate(() => submitted.length === 1 && submitted[0]), 'Enter must dispatch by default');
    await current.evaluate(() => {
      const target = document.querySelector('#composer [name=title]');
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true }));
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', repeat: true, bubbles: true }));
    });
    check(await current.evaluate(() => submitted.length === 1), 'IME confirmation and repeated Enter must not dispatch');
    const desc = current.locator('#composer [name=desc]'); await desc.fill('line'); await desc.press('Shift+Enter');
    check((await desc.inputValue()).includes('\n'), 'Shift+Enter must keep multiline editing');
    await title.press('Control+Enter');
    check(await desc.evaluate(node => node === document.activeElement), 'Ctrl+Enter must advance fields');
    await title.press('Control+s');
    check(await current.evaluate(() => submitted.length === 2 && submitted[1] === false), 'save shortcut must save without dispatch');
    check(await current.locator('#health').innerText().then(s => s.includes('Fixture model is unavailable')), 'failed readiness must stay visible in the health banner');
    await current.evaluate(async () => { await openDrawer(); await renderDrawer('conn'); });
    state.executors[0].readiness = { ok: true, msg: 'Fixture verified' }; state.executors[0].ok = true;
    await current.evaluate(() => fetchState(true));
    check((await current.locator('#d-body [name=checks]').innerText()).includes('设置已核对'), 'open diagnostics must refresh after live state changes');
    state.executors[0].readiness = null; state.executors[0].ok = false;
    await current.evaluate(() => fetchState(true));
    check((await current.locator('#d-body [name=checks]').innerText()).includes('尚未检查'), 'invalidated checks must stop showing the previous success');
    state.config.defaultModel.reasoningLevel = 'medium';
    await current.evaluate(async () => { await fetchState(true); await renderDrawer('disp'); });
    check(await current.locator('#d-body [name=dr]').inputValue() === 'medium', 'saved reasoning values outside the old fixed list must not be cleared');
    check((await current.locator('#d-body [name=dr] option').allTextContents()).includes('xhigh'), 'reasoning choices must include model-supported values');
    await current.locator('#d-body [name=dr]').selectOption('high');
    await current.waitForFunction(() => ST.config.defaultModel.reasoningLevel === 'high');
    await current.locator('#d-body [name=dm]').selectOption(JSON.stringify({ providerId: 'other', modelId: 'alt' }));
    await current.waitForFunction(() => ST.config.defaultModel?.providerId === 'other');
    check(state.config.defaultModel.providerId === 'other' && state.config.defaultModel.modelId === 'alt', 'changing the default model must save immediately (no save button)');
    check(['low', 'medium'].includes(state.config.defaultModel.reasoningLevel), 'changing the default model must replace an unsupported reasoning level');
    check((await current.locator('#d-body [name=dr] option').allTextContents()).join() === 'low,medium', 'reasoning choices must follow the newly picked model');
    await current.evaluate(async () => { await renderDrawer('sys'); });
    const recorder = current.locator('[name=shortcut-dispatch]');
    check(await recorder.count() === 1, 'system settings must expose a key recorder');
    if (await recorder.count()) {
      await recorder.click(); await current.keyboard.press('Control+Shift+d');
      check(await recorder.inputValue() === 'Ctrl+Shift+D', 'recorder must display the pressed combination');
      await current.waitForFunction(() => ST.config.shortcuts?.dispatch === 'Ctrl+Shift+D');
      check(state.config.defaultModel.modelId === 'alt' && state.config.shortcuts?.dispatch === 'Ctrl+Shift+D', 'a recorded shortcut must save at once without changing the model');
      await current.evaluate(() => closeDrawer()); await title.focus(); await title.press('Enter');
      check(await current.evaluate(() => submitted.length === 2), 'old dispatch binding must stop dispatching after customization');
      await title.press('Control+Shift+d');
      check(await current.evaluate(() => submitted.length === 3 && submitted[2]), 'saved custom shortcut must dispatch');
      await current.reload(); await current.waitForFunction(() => !!ST);
      check(await current.locator('#composer [name=start]').getAttribute('title') === 'Ctrl+Shift+D', 'saved binding and button hint must survive reload');
    }
    await current.evaluate(async () => { await openDrawer(); await renderDrawer('conn'); });
    state.serverOk = false; state.serverError = 'Fixture disconnected';
    state.executors[0] = { id: 'local', ok: false, readiness: { ok: true, msg: 'Old success' } };
    await current.evaluate(() => fetchState(true));
    check(!(await current.locator('#d-body [name=checks]').innerText()).includes('设置已核对'), 'a disconnected desktop must not show old success even with a stale check');
    state.serverOk = true; state.executors[0] = { id: 'local', ok: false, restartRequired: true, readiness: { ok: true, msg: 'Old configuration' } };
    await current.evaluate(() => fetchState(true));
    check((await current.locator('#d-body [name=checks]').innerText()).includes('重启'), 'pending configuration must be named instead of passing old checks');
    await current.evaluate(() => closeDrawer());
    const searchOnly = await current.evaluate(() => {
      ST.config.shortcuts.search = 'Alt+Shift+1'; selectComposerBoard('misc');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '!', code: 'Digit1', altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      return composerBoard().id === 'misc' && document.activeElement === document.querySelector('#task-search');
    });
    check(searchOnly, 'a custom search chord must not also switch the selected category');
    const errorEscaped = await current.evaluate(async () => {
      const payload = '<img src=x onerror="window.diagnosticExecuted=true">';
      ST.executors[0] = { id: 'local', ok: false, readiness: { ok: false, msg: payload } };
      const body = document.createElement('div'); document.body.append(body); renderConnTab(body);
      const card = document.createElement('div'); card.innerHTML = '<div class="alertbar"></div>'; document.body.append(card);
      renderAlert({ id: 'fixture', title: 'fixture', alert: { event: 'dispatch-failed', note: payload, t: Date.now() } }, card);
      card.querySelector('[name=error-details]')?.click();
      const dialog = document.querySelector('#error-dialog');
      const ok = body.textContent.includes(payload) && dialog?.open && dialog.querySelector('pre').textContent === payload
        && !body.querySelector('img') && !dialog.querySelector('img') && !window.diagnosticExecuted;
      dialog?.close();
      body.remove(); card.remove(); return ok;
    });
    check(errorEscaped, 'diagnostic and raw errors must render untrusted strings as text');
    check(await current.evaluate(() => readableError('Unexpected failure\n' + 'stack frame '.repeat(200)).length <= 240), 'unknown errors must keep the summary short');
    const note = 'session/create: project.remote-project-required\n' + 'long stack frame '.repeat(300) + '\n' + 'stack frame\n'.repeat(200);
    state.challenges = [{ id: 'c_000001', title: 'Error fixture', boardId: 'web', dir: 'fixture', attachments: [],
      timeline: [], candidates: [], status: 'failed', logTail: '', alert: { event: 'dispatch-failed', note, t: 1000 } }];
    await current.evaluate(async () => { await fetchState(true); setWorkspace('work', 'c_000001'); });
    const trigger = current.locator('.card [name=error-details]');
    check(await trigger.count() === 1, 'error details must open from a button rather than expand inside the card');
    if (await trigger.count()) {
      const dialog = current.locator('#error-dialog'), card = current.locator('.card');
      for (const width of [1280, 390]) {
        await current.setViewportSize({ width, height: 720 });
        const before = await card.boundingBox(); await trigger.click();
        check(await dialog.isVisible(), 'error dialog must be visible');
        check((await card.boundingBox()).height === before.height, 'opening details must not change card height');
        const box = await dialog.boundingBox();
        check(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= 720, 'long errors must fit the viewport');
        check(await dialog.locator('pre').evaluate(node => node.scrollHeight > node.clientHeight), 'long errors must scroll within the dialog');
        check(await dialog.locator('pre').textContent() === note, 'dialog must retain the entire error');
        await current.keyboard.press('Escape');
        check(!(await dialog.isVisible()) && await trigger.evaluate(node => node === document.activeElement), 'Escape must close the dialog and restore focus');
      }
      state.challenges[0].alert = { event: 'dispatch-failed', note: note + 'new detail', t: 2000 };
      await current.evaluate(() => fetchState(true)); await trigger.click();
      check(await dialog.locator('pre').textContent() === note + 'new detail', 'a newer error with the same summary must show the latest details');
      await current.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
        document.execCommand = () => { window.copiedError = document.activeElement.closest('dialog') ? document.activeElement.value : null; return !!window.copiedError; };
      });
      await dialog.getByRole('button', { name: '复制错误', exact: true }).click();
      check(await current.evaluate(() => window.copiedError) === 'Error fixture\n1970-01-01T00:00:02.000Z\n' + note + 'new detail', 'HTTP clipboard fallback must copy full details from inside the modal');
      await current.keyboard.press('Alt+Shift+1');
      check(await dialog.evaluate(node => node.contains(document.activeElement)), 'background shortcuts must not move focus out of the modal');
      await dialog.getByRole('button', { name: '关闭错误详情', exact: true }).click();
      check(!(await dialog.isVisible()), 'close button must dismiss error details');
    }
    check(errors.length === 0, 'browser errors: ' + errors.join('; '));
    return { checks, failures };
  } finally { await context.close(); }
};
