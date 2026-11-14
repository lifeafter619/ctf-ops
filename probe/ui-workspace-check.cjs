'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async page => {
  const context = await page.context().browser().newContext();
  const html = require('../web/page.cjs').renderPage(path.join(__dirname, '..'));
  const failures = [], errors = [], requests = [];
  let checks = 0, failUpload = false, failDispatch = false, queue = false, precheckFail = false, uploadGate = null;
  const check = (value, message) => { checks++; if (!value) failures.push(message); };
  const state = {
    boards: [{ id: 'web', name: 'Web', fields: [{ key: 'target', label: 'Target' }], order: 1 },
      { id: 'crypto', name: 'Crypto', fields: [], order: 2 }],
    challenges: [], variants: { web: [{ id: 'default', name: 'Default' }, { id: 'offline', name: 'Offline' }], crypto: [] },
    config: { workspace: 'fixture', defaultModel: { providerId: 'fixture', modelId: 'model', reasoningLevel: 'high' },
      defaultMode: 'yolo', maxConcurrent: 4, flagRegex: '', executors: [] }, serverOk: true,
  };
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    let result = { ok: true }, status = 200;
    if (url.pathname === '/api/state') result = state;
    else if (url.pathname === '/api/models') result = { providers: [{ providerId: 'fixture', providerName: 'Fixture provider', models: ['model', 'second'] }] };
    else if (url.pathname === '/api/challenges' && req.method() === 'POST') {
      const fields = req.postDataJSON();
      const c = { ...fields, id: 'c_' + (state.challenges.length + 100).toString(16).padStart(6, '0'),
        dir: fields.title, attachments: [], status: 'draft', mode: 'yolo', timeline: [], logTail: '' };
      state.challenges.push(c); result.challenge = c; requests.push('create');
    } else if (url.pathname.startsWith('/api/challenges/')) {
      const c = state.challenges.find(c => c.id === url.pathname.split('/')[3]);
      if (url.pathname.endsWith('/action')) {
        const body = req.postDataJSON(); requests.push(body);
        if (body.action === 'retry') c.pendingAction.status = 'sent';
        result = { ok: true, delivered: false, challenge: c };
      } else if (url.pathname.endsWith('/attachments')) {
        requests.push('upload');
        if (uploadGate) await uploadGate;
        if (failUpload) { status = 500; result = { error: 'fixture upload failed' }; }
        else { c.attachments.push({ origName: 'fixture.txt', diskPath: 'fixture.txt', size: 5 }); result.attachments = c.attachments; }
      } else if (url.pathname.endsWith('/dispatch')) {
        const force = !!req.postDataJSON()?.force;
        requests.push(force ? 'force-dispatch' : 'dispatch');
        if (precheckFail && !force) { status = 400; result = { error: 'fixture precheck failed', precheck: true }; }
        else if (failDispatch) { status = 503; result = { error: 'fixture dispatch failed' }; }
        else { c.status = queue ? 'queued' : 'running'; c.turnActive = !queue; c.sessionId = 'sess_fixture'; result.queued = queue; }
      } else if (req.method() === 'PUT') { Object.assign(c, req.postDataJSON()); result.challenge = c; }
    }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(result) });
  });
  try {
    const current = await context.newPage(); current.setDefaultTimeout(5000);
    current.on('pageerror', error => errors.push(error.message));
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.setViewportSize({ width: 1440, height: 900 });
    await current.goto('http://workspace.fixture/');
    await current.waitForFunction(() => !!ST);
    const entry = current.locator('#workspace-new'), work = current.locator('#workspace-work');
    const composer = current.locator('#composer'), idle = () => current.waitForFunction(() => !document.querySelector('#composer')._submitting);
    check(await composer.isVisible() && await current.locator('#task-tools').isVisible() && !await entry.isVisible(),
      'wide layout must show the composer and the task list together without switching tabs');
    check(await composer.locator('[name=title]').evaluate(input => input.placeholder.includes('题名')), 'the composer must start with the title field');

    // 复制顺序:粘贴进空栏后自动跳到下一个空栏,回车跳到紧邻下一栏
    const advanced = await current.evaluate(async () => {
      const form = document.querySelector('#composer'), paste = (target, text) => {
        target.focus();
        target.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: new DataTransfer() }));
        target.value += text; // 合成事件不会执行浏览器默认插入,这里代替它并补发同一任务内的 input
        target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
      };
      const at = name => document.activeElement === form.querySelector(`[name=${name}]`);
      const enter = target => target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
      paste(form.querySelector('[name=title]'), 'pasted title'); const toDesc = at('desc');
      paste(form.querySelector('[name=desc]'), 'pasted description'); const toHint = at('hint');
      const hintEnter = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
      form.querySelector('[name=hint]').dispatchEvent(hintEnter);
      const emptySkips = hintEnter.defaultPrevented && at('qf_target');
      form.querySelector('[name=desc]').focus();
      const descEnter = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
      form.querySelector('[name=desc]').dispatchEvent(descEnter);
      const newlineKept = !descEnter.defaultPrevented && at('desc');
      paste(form.querySelector('[name=qf_target]'), 'nc 127.0.0.1 9999');
      const toDrop = document.activeElement === form.querySelector('.dropzone');
      paste(form.querySelector('[name=title]'), ' again');
      const appendStays = at('title'); // 非空栏粘贴是追加,不跳走
      enter(form.querySelector('[name=title]'));
      const enterNext = at('desc');
      form.querySelectorAll('[name=title],[name=desc],[name=hint],[name^=qf_]').forEach(input => input.value = '');
      document.activeElement.blur();
      const transfer = new DataTransfer(); transfer.setData('text/plain', '  routed title  ');
      document.body.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
      const routed = form.querySelector('[name=title]').value === 'routed title' && at('desc');
      form.querySelector('[name=title]').value = '';
      return { toDesc, toHint, emptySkips, newlineKept, toDrop, appendStays, enterNext, routed };
    });
    check(advanced.toDesc && advanced.toHint && advanced.toDrop, 'pasting into an empty field must advance title → description → hint → target → attachments');
    check(advanced.emptySkips && advanced.newlineKept, 'Ctrl+Enter advances fields and Shift+Enter preserves newlines');
    check(advanced.appendStays, 'pasting into a field that already has text must not move focus');
    check(advanced.enterNext, 'Ctrl+Enter in a composer field must move to the next field');
    check(advanced.routed, 'pasting while no field is focused must fill the first empty composer field');

    await composer.locator('[name=title]').fill('first');
    await composer.locator('[name=desc]').fill('kept description');
    await composer.locator('[name=hint]').fill('look at robots.txt');
    await current.evaluate(() => qAddFiles(document.querySelector('#composer'), [new File(['hello'], 'fixture.txt')]));
    await composer.locator('[name=variant]').selectOption('offline');
    await current.waitForFunction(() => MODELS.length > 0);
    await composer.locator('[name=qmodel]').selectOption({ label: 'Fixture provider · second' });
    failUpload = true;
    await composer.locator('[name=start]').click();
    await idle();
    check(state.challenges.length === 1 && !requests.includes('dispatch'), 'failed attachment upload must prevent dispatch');
    check(await composer.locator('[name=title]').inputValue() === 'first' && (await composer.locator('.attrow').innerText()).includes('fixture.txt'),
      'failed upload must keep the composer draft and its files for retry');
    check(state.challenges[0].desc === 'kept description\n\n提示：look at robots.txt', 'the hint must be merged into the saved description');
    await composer.locator('[name=title]').focus();
    await current.keyboard.press('Alt+2');
    await composer.getByRole('radio', { name: /Crypto/ }).click();
    check(await composer.evaluate(form => form.dataset.bid) === 'web' && (await current.locator('#toasts').innerText()).includes('切换题型'),
      'a created task waiting for retry must keep its category against Alt+digit and chip clicks');
    failUpload = false; failDispatch = true;
    await composer.locator('[name=start]').click();
    await current.waitForFunction(() => document.querySelector('#toasts').textContent.includes('fixture dispatch failed'));
    check(state.challenges.length === 1 && state.challenges[0].attachments.length === 1, 'retry must reuse the created task and upload once');
    check(await composer.locator('[name=title]').inputValue() === '' && await composer.locator('[name=start]').isEnabled(),
      'the composer must be cleared and usable as soon as the task and files are saved, before dispatch completes');
    check(state.challenges[0].model?.modelId === 'second' && state.challenges[0].variantId === 'offline', 'composer configuration must reach the created task before dispatch');
    const firstCard = current.locator('.card').first();
    check(await firstCard.isVisible() && await firstCard.locator('[name=go]').isEnabled(), 'a failed background dispatch must leave a retryable draft card');
    failDispatch = false; queue = true;
    await firstCard.locator('[name=go]').click();
    await current.waitForFunction(() => ST.challenges[0].status === 'queued');
    check(state.challenges.length === 1 && requests.filter(x => x === 'upload').length === 2, 'dispatch retry must not recreate tasks or upload completed files again');
    check(await composer.locator('[name=variant]').inputValue() === 'offline' && await composer.locator('[name=qmodel]').inputValue() !== '',
      'project, variant and model must stay ready for the next challenge');

    const beforeSave = requests.length;
    await composer.locator('[name=title]').fill('save-only');
    await composer.locator('[name=title]').press('Control+s');
    await idle();
    await current.waitForFunction(() => ST.challenges.length === 2);
    check(state.challenges[1].status === 'draft' && !requests.slice(beforeSave).includes('dispatch'), 'Ctrl+S must save a draft without starting it');
    await current.locator('#task-search').fill('no match');
    check(await composer.isVisible(), 'task filters must not hide the composer');
    await current.locator('#filter-clear').click();
    queue = false;
    await composer.locator('[name=title]').fill('start-now');
    await composer.locator('[name=title]').press('Enter');
    await current.waitForFunction(() => ST.challenges[2]?.status === 'running');
    check(await composer.locator('[name=title]').evaluate(input => input === document.activeElement && !input.value), 'focus must return to an empty title for the next challenge');
    check(await current.locator('.card').last().isVisible(), 'a started task must appear in the task list without leaving the composer');

    await current.evaluate(() => { document.querySelector('#toasts').replaceChildren(); document.querySelector('#boards').scrollTop = 0; });
    fs.mkdirSync(path.join(__dirname, '..', 'output/playwright'), { recursive: true });
    await current.screenshot({ path: path.join(__dirname, '..', 'output/playwright/workspace-split.png') });
    for (const width of [320, 390, 768, 1440]) {
      await current.setViewportSize({ width, height: 900 });
      const narrow = width < 1000;
      check(await entry.isVisible() === narrow, 'workspace tabs must appear only on narrow screens at ' + width);
      for (const tab of narrow ? [entry, work] : []) {
        await tab.click();
        check(await composer.isVisible() === (tab === entry) && await current.locator('#task-tools').isVisible() === (tab === work), 'tabs must switch panes at ' + width);
      }
      check(await current.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'workspace must fit width ' + width);
    }
    await current.setViewportSize({ width: 390, height: 844 }); await entry.click();
    await current.screenshot({ path: path.join(__dirname, '..', 'output/playwright/workspace-mobile.png') });
    await current.setViewportSize({ width: 1440, height: 900 });

    const task = state.challenges[2]; task.verdictRevision = 2;
    task.pendingAction = { status: 'uncertain', kind: 'writeup', sessionId: task.sessionId, revision: 2 };
    await current.evaluate(() => fetchState(true));
    const action = current.locator('.card').last().locator('.action-status');
    await action.getByRole('button', { name: '核对送达', exact: true }).click();
    await current.waitForFunction(() => !els.get(ST.challenges[2].id)._verdictSaving);
    check(requests.at(-1)?.action === 'reconcile' && requests.at(-1).revision === 2, 'delivery check must be bound to the current verdict revision');
    await current.evaluate(() => window.confirm = () => false);
    await action.getByRole('button', { name: '确认未送达并重试' }).click();
    check(requests.at(-1)?.action === 'reconcile', 'cancelled uncertain retry must not send a request');
    await current.evaluate(() => window.confirm = () => true);
    await action.getByRole('button', { name: '确认未送达并重试' }).click();
    await current.waitForFunction(() => ST.challenges[2].pendingAction.status === 'sent');
    check(requests.at(-1)?.action === 'retry' && await action.locator('button').count() === 0, 'explicit retry must update delivery state and remove duplicate actions');
    for (const kind of ['verdict', 'action']) {
      for (const update of ['redispatch', 'live-status']) {
        const delayed = await current.evaluate(async ({ kind, update }) => {
          await fetchState(true);
          const original = window.fetch, c = ST.challenges[2], card = els.get(c.id);
          const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
          Object.assign(c, { sessionId: 'sess_before_response', verdictRevision: 3, status: 'idle', turnActive: false, flag: null,
            candidates: [{ sessionId: 'sess_before_response', value: 'fixture candidate', verdict: 'pending' }],
            pendingAction: { sessionId: 'sess_before_response', revision: 3, kind: 'writeup', status: 'uncertain' } });
          refreshCardShell(c);
          const stale = structuredClone(c);
          if (kind === 'verdict') { stale.status = 'solved'; stale.flag = 'fixture accepted'; stale.candidates[0].verdict = 'correct'; }
          stale.pendingAction.status = 'sent';
          let snapshot = structuredClone(ST), release, request, observe = false;
          const observations = [];
          const relevant = () => JSON.stringify({ sessionId: c.sessionId, status: c.status, turnActive: c.turnActive,
            flag: c.flag, candidates: c.candidates, pendingAction: c.pendingAction });
          window.fetch = (url, options) => {
            if (url === `/api/challenges/${c.id}/${kind}`) {
              request = JSON.parse(options.body);
              return new Promise(resolve => release = resolve);
            }
            if (url === '/api/state') {
              if (observe) observations.push(relevant());
              return Promise.resolve(json(snapshot));
            }
            return original(url, options);
          };
          try {
            const pending = kind === 'verdict' ? submitVerdict(c, c.candidates[0], true, card) : submitFollowupAction(c, 'reconcile', card);
            if (update === 'redispatch') {
              Object.assign(snapshot.challenges[2], { sessionId: 'sess_after_response', verdictRevision: 0, status: 'running', turnActive: true,
                flag: null, candidates: [{ sessionId: 'sess_after_response', value: 'new fixture candidate', verdict: 'pending' }], pendingAction: null });
              await fetchState(true);
            } else {
              handleSSE({ type: 'status', challengeId: c.id, sessionId: c.sessionId, data: 'running', active: true });
              snapshot = structuredClone(ST);
            }
            const expected = relevant(); observe = true;
            release(json({ ok: true, delivered: true, challenge: stale }));
            await pending;
            return { request, refreshed: observations.length > 0, preserved: observations.every(value => value === expected),
              current: relevant() === expected, ready: !card._verdictSaving && !card.querySelector('.candidate-list [name=correct]').disabled };
          } finally { window.fetch = original; await fetchState(true); }
        }, { kind, update });
        check(delayed.request.sessionId === 'sess_before_response' && (kind !== 'action' || delayed.request.revision === 3), kind + ' request must remain bound to its submitted session and verdict revision');
        check(delayed.refreshed && delayed.preserved && delayed.current, 'delayed ' + kind + ' response must not overwrite newer ' + update + ' state before refreshing');
        check(delayed.ready, kind + ' controls must recover after ignoring a stale ' + update + ' response');
      }
    }
    const copied = await current.evaluate(async () => {
      const c = ST.challenges[2], card = els.get(c.id), saved = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      let text = null;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => { text = value; } } });
      try {
        Object.assign(c, { status: 'review', candidates: [{ sessionId: c.sessionId, value: 'flag{copy_me}', verdict: 'pending', confidence: 0.8 }] });
        refreshCardShell(c); updateStats();
        await card.querySelector('.candidate-list [name=copy]').onclick();
        return { text, title: document.title };
      } finally { if (saved) Object.defineProperty(navigator, 'clipboard', saved); else delete navigator.clipboard; await fetchState(true); }
    });
    check(copied.text === 'flag{copy_me}', 'a flag candidate must copy to the clipboard with one click');
    check(copied.title.startsWith('(1)'), 'pending reviews must be counted in the browser tab title');
    const toastText = () => current.locator('#toasts').innerText();
    const clearToasts = () => current.evaluate(() => document.querySelector('#toasts').replaceChildren());

    // P2: a background start must never open confirm(); the operator is already typing the next task
    await clearToasts(); precheckFail = true;
    await current.evaluate(() => { window.__confirms = 0; window.confirm = () => { window.__confirms++; return true; }; });
    await composer.locator('[name=title]').fill('precheck-bg');
    // fill desc so the empty-briefing dispatch confirm does not fire; this section tests the precheck force prompt only
    await composer.locator('[name=desc]').fill('fixture briefing');
    await composer.locator('[name=title]').press('Enter');
    await current.waitForFunction(() => document.querySelector('#toasts').textContent.includes('fixture precheck failed'));
    const precheck = state.challenges.find(c => c.title === 'precheck-bg');
    check(await current.evaluate(() => window.__confirms) === 0 && !requests.includes('force-dispatch'),
      'a failed precheck during a background start must not prompt or force-dispatch');
    check(precheck?.status === 'draft' && (await toastText()).includes('派发'), 'a failed background precheck must leave a draft and say how to start it');
    await current.locator(`.card[data-cid="${precheck.id}"] [name=go]`).click();
    await current.waitForFunction(() => ST.challenges.find(c => c.title === 'precheck-bg')?.status === 'running');
    check(await current.evaluate(() => window.__confirms) === 1 && requests.includes('force-dispatch'), 'the card button must still offer the explicit forced start');
    precheckFail = false;

    // Unrelated controls retain their native keyboard behavior.
    await composer.locator('[name=title]').fill('dropzone-submit');
    await composer.locator('.dropzone').focus();
    const chooser = current.waitForEvent('filechooser', { timeout: 600 }).then(() => true, () => false);
    await current.keyboard.press('Control+Enter');
    check(!await chooser, 'Ctrl+Enter on the attachment dropzone must not open the file picker');
    check(!state.challenges.some(c => c.title === 'dropzone-submit'), 'field shortcuts must not submit from the attachment control');
    await composer.locator('[name=start]').click();
    await current.waitForFunction(() => ST.challenges.find(c => c.title === 'dropzone-submit')?.status === 'running');

    // P3: finishing a slow submission must not steal focus from where the operator is now typing
    let releaseUpload; uploadGate = new Promise(resolve => releaseUpload = resolve);
    await composer.locator('[name=title]').fill('focus-keep');
    await current.evaluate(() => qAddFiles(document.querySelector('#composer'), [new File(['slow'], 'slow.bin')]));
    await composer.locator('[name=start]').click();
    await current.waitForFunction(() => document.querySelector('#composer')._submitting);
    await current.locator('#task-search').click();
    await current.keyboard.type('abc');
    releaseUpload(); uploadGate = null;
    await current.waitForFunction(() => ST.challenges.find(c => c.title === 'focus-keep')?.status === 'running');
    check(await current.locator('#task-search').evaluate(input => input === document.activeElement && input.value === 'abc'),
      'a finished submission must leave focus and keystrokes where the operator moved them');
    await current.locator('#filter-clear').click();

    // gap: a background start under an active filter reveals the new task
    await current.locator('#task-search').fill('zzz-no-match');
    await composer.locator('[name=title]').fill('filtered-start');
    await composer.locator('[name=title]').press('Enter');
    await current.waitForFunction(() => ST.challenges.find(c => c.title === 'filtered-start')?.status === 'running');
    const filteredId = state.challenges.find(c => c.title === 'filtered-start').id;
    check(await current.locator('#task-search').inputValue() === '' && await current.locator(`.card[data-cid="${filteredId}"]`).isVisible(),
      'starting a task must clear filters that would hide it');

    // P4: a blocked background start reports instead of silently leaving a draft
    await clearToasts();
    const blocked = await current.evaluate(async () => {
      const c = ST.challenges.find(task => task.title === 'save-only');
      failedUploads.set(c.id, [new File(['x'], 'pending.zip')]);
      try { await startInBackground(c.id, c.title); return c.status; }
      finally { failedUploads.delete(c.id); refreshCardShell(c); }
    });
    check(blocked === 'draft' && (await toastText()).includes('save-only'), 'a background start blocked by pending attachments must tell the operator');

    // P3: paste with a chip focused fills the first empty field
    await composer.getByRole('radio', { name: /Web/ }).focus();
    await current.evaluate(() => {
      const data = new DataTransfer(); data.setData('text/plain', 'chip paste');
      document.activeElement.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    });
    check(await composer.locator('[name=title]').inputValue() === 'chip paste', 'pasting while a composer chip has focus must fill the first empty field');
    await composer.locator('[name=title]').fill('');

    // P4: drops on the login overlay never reach the hidden composer
    const bootDrop = await current.evaluate(() => {
      document.querySelector('#boot').classList.add('show');
      const data = new DataTransfer(); data.items.add(new File(['x'], 'boot.zip'));
      const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data });
      document.querySelector('#boot').dispatchEvent(drop);
      document.querySelector('#boot').classList.remove('show');
      return drop.defaultPrevented && !(qfiles.get(document.querySelector('#composer')) || []).length;
    });
    check(bootDrop, 'a file dropped on the login overlay must be ignored without navigating away');

    // gaps: narrow tabs keep drafts and files; drops outside cards on the task tab explain where to drop
    await current.setViewportSize({ width: 390, height: 844 });
    await entry.click();
    await composer.locator('[name=title]').fill('narrow draft');
    await current.evaluate(() => qAddFiles(document.querySelector('#composer'), [new File(['n'], 'narrow.zip')]));
    await work.click();
    await clearToasts();
    const narrowDrop = await current.evaluate(() => {
      const data = new DataTransfer(); data.items.add(new File(['x'], 'stray.zip'));
      document.querySelector('#boards').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
      return qfiles.get(document.querySelector('#composer')).map(file => file.name).join();
    });
    check(narrowDrop === 'narrow.zip' && (await toastText()).includes('对应题目卡片'), 'with the composer hidden, stray drops must explain where to drop instead of attaching silently');
    await entry.click();
    check(await composer.locator('[name=title]').inputValue() === 'narrow draft' && (await composer.locator('.attrow').innerText()).includes('narrow.zip'),
      'switching narrow tabs must preserve composer text and files');
    await current.evaluate(() => { const form = document.querySelector('#composer'); qfiles.set(form, []); renderQAtts(form); form.querySelector('[name=title]').value = ''; });
    await current.setViewportSize({ width: 1440, height: 900 });

    const beforeBulk = state.challenges.length;
    await composer.locator('details.bulk summary').click();
    await composer.locator('[name=bulk]').fill('bulk target | legacy description | http://example.test:8000/\nbulk description | optional target\nbulk title');
    await composer.locator('[name=bulk-go]').click();
    await current.waitForFunction(count => ST.challenges.length === count, beforeBulk + 3);
    const imported = state.challenges.slice(-3);
    check(imported[0].extra?.target === 'http://example.test:8000/' && !Object.hasOwn(imported[0], 'url'), 'legacy bulk third column must populate the existing target field instead of an invisible URL field');
    check(imported[0].title === 'bulk target' && imported[0].desc === 'legacy description', 'bulk import must retain existing three-column title and description parsing');
    check(imported[1].desc === 'optional target' && imported[2].title === 'bulk title' && imported[2].desc === '', 'bulk import must continue accepting one-column and two-column input');
    check(await composer.locator('[name=bulk]').inputValue() === '', 'a fully imported batch must clear the bulk box');
    check(errors.length === 0, 'workspace fixture must have no page errors: ' + errors.join('; '));
  } finally { await context.close(); }
  return { checks, failures };
};
