'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async page => {
  const context = await page.context().browser().newContext();
  const html = fs.readFileSync(path.join(__dirname, '..', 'console.html'), 'utf8');
  const failures = [], errors = [], requests = [];
  let checks = 0, failUpload = false, failDispatch = false, queue = false;
  const check = (value, message) => { checks++; if (!value) failures.push(message); };
  const state = {
    boards: [{ id: 'web', name: 'Web', fields: [{ key: 'target', label: 'Target' }], slots: 1, order: 1 },
      { id: 'crypto', name: 'Crypto', fields: [], slots: 0, order: 2 }],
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
        if (failUpload) { status = 500; result = { error: 'fixture upload failed' }; }
        else { c.attachments.push({ origName: 'fixture.txt', diskPath: 'fixture.txt', size: 5 }); result.attachments = c.attachments; }
      } else if (url.pathname.endsWith('/dispatch')) {
        requests.push('dispatch');
        if (failDispatch) { status = 503; result = { error: 'fixture dispatch failed' }; }
        else { c.status = queue ? 'queued' : 'running'; c.turnActive = !queue; c.sessionId = 'sess_fixture'; result.queued = queue; }
      } else if (req.method() === 'PUT') { Object.assign(c, req.postDataJSON()); result.challenge = c; }
    }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(result) });
  });
  try {
    const current = await context.newPage(); current.setDefaultTimeout(5000);
    current.on('pageerror', error => errors.push(error.message));
    await current.addInitScript(() => { localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.goto('http://workspace.fixture/');
    await current.waitForFunction(() => !!ST);
    const entry = current.locator('#workspace-new'), work = current.locator('#workspace-work');
    check(await entry.count() === 1 && await work.count() === 1, 'both workspace buttons must exist');
    if (!await entry.count()) return { checks, failures };
    check(await entry.getAttribute('aria-selected') === 'true', 'initial workspace must be fast entry');
    check(!await current.locator('#task-tools').isVisible(), 'search must not displace new-entry forms');
    const quick = current.locator('.col[data-bid="web"] .qcard');
    await quick.locator('[name=title]').fill('first');
    await quick.locator('[name=desc]').fill('kept description');
    await current.evaluate(() => qAddFiles(document.querySelector('.qcard'), [new File(['hello'], 'fixture.txt')]));
    await work.click();
    check(!await quick.isVisible(), 'working workspace must hide entry forms');
    await entry.click();
    check(await quick.locator('[name=title]').inputValue() === 'first' && (await quick.locator('.attrow').innerText()).includes('fixture.txt'), 'switching must preserve text and files');
    await quick.locator('[name=variant]').selectOption('offline');
    await current.waitForFunction(() => MODELS.length > 0);
    await quick.locator('[name=qmodel]').selectOption({ label: 'Fixture provider · second' });
    failUpload = true;
    await quick.locator('[name=start]').click();
    await current.waitForFunction(() => !document.querySelector('.qcard')._submitting);
    check(state.challenges.length === 1 && !requests.includes('dispatch'), 'failed attachment upload must prevent dispatch');
    check(await entry.getAttribute('aria-selected') === 'true' && await quick.locator('[name=title]').inputValue() === 'first', 'failed upload must retain the entry workspace and draft');
    failUpload = false; failDispatch = true;
    await quick.locator('[name=start]').click();
    await current.waitForFunction(() => !document.querySelector('.qcard')._submitting);
    check(state.challenges.length === 1 && state.challenges[0].attachments.length === 1, 'retry must reuse the created task and upload once');
    check(await quick.locator('[name=title]').inputValue() === 'first' && await entry.getAttribute('aria-selected') === 'true', 'failed dispatch must keep a retryable form');
    failDispatch = false; queue = true;
    await quick.locator('[name=start]').click();
    await current.waitForFunction(() => document.querySelector('#workspace-work').getAttribute('aria-selected') === 'true');
    check(state.challenges.length === 1 && requests.filter(x => x === 'upload').length === 2, 'dispatch retry must not recreate tasks or upload completed files again');
    check(state.challenges[0].model?.modelId === 'second' && state.challenges[0].variantId === 'offline', 'quick-entry configuration must reach the created task before dispatch');
    check(await current.locator('.card').first().isVisible(), 'queued task must be visible after automatic switch');
    await entry.click();
    check(await quick.locator('[name=title]').inputValue() === '' && await quick.locator('[name=variant]').inputValue() === 'offline', 'successful entry clears content and preserves configuration');
    check(await quick.locator('[name=qmodel]').inputValue() !== '', 'model selection must stay ready for the next challenge');
    await quick.locator('[name=title]').fill('save-only');
    await quick.locator('[name=go]').click();
    await current.waitForFunction(() => !document.querySelector('.qcard')._submitting);
    check(await entry.getAttribute('aria-selected') === 'true' && state.challenges[1].status === 'draft', 'save-only must keep fast entry selected');
    await work.click();
    await current.locator('#task-search').fill('no match');
    await entry.click();
    check(await quick.isVisible(), 'working filters must not hide entry forms');
    await quick.locator('[name=title]').fill('start-now'); queue = false;
    await quick.locator('[name=start]').click();
    await current.waitForFunction(() => document.querySelector('#workspace-work').getAttribute('aria-selected') === 'true');
    check(await current.locator('.card').last().isVisible(), 'automatic switch clears filters that would hide the newly started task');
    await current.evaluate(() => { document.querySelector('#toasts').replaceChildren(); document.querySelector('#boards').scrollTop = 0; document.querySelectorAll('.col-b').forEach(col => col.scrollTop = 0); });
    await current.setViewportSize({ width: 1440, height: 900 });
    fs.mkdirSync(path.join(__dirname, '..', 'output/playwright'), { recursive: true });
    await current.screenshot({ path: path.join(__dirname, '..', 'output/playwright/workspace-work.png') });
    await entry.click();
    await current.screenshot({ path: path.join(__dirname, '..', 'output/playwright/workspace-new.png') });
    for (const width of [320, 390, 768, 1440]) {
      await current.setViewportSize({ width, height: 900 });
      for (const tab of [entry, work]) {
        await tab.click();
        check(await current.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'workspace must fit width ' + width);
      }
    }
    await current.setViewportSize({ width: 390, height: 844 }); await entry.click();
    await current.screenshot({ path: path.join(__dirname, '..', 'output/playwright/workspace-mobile.png') });
    const task = state.challenges[2]; task.verdictRevision = 2;
    task.pendingAction = { status: 'uncertain', kind: 'writeup', sessionId: task.sessionId, revision: 2 };
    await current.evaluate(() => fetchState(true)); await work.click();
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
              current: relevant() === expected, ready: !card._verdictSaving && !card.querySelector('.candidate-list button').disabled };
          } finally { window.fetch = original; await fetchState(true); }
        }, { kind, update });
        check(delayed.request.sessionId === 'sess_before_response' && (kind !== 'action' || delayed.request.revision === 3), kind + ' request must remain bound to its submitted session and verdict revision');
        check(delayed.refreshed && delayed.preserved && delayed.current, 'delayed ' + kind + ' response must not overwrite newer ' + update + ' state before refreshing');
        check(delayed.ready, kind + ' controls must recover after ignoring a stale ' + update + ' response');
      }
    }
    await entry.click();
    await current.evaluate(() => {
      showNewForm('web');
      renderBulkForm(document.querySelector('.col[data-bid="web"] .newform'), 'web', ST.boards.find(board => board.id === 'web'));
    });
    const bulk = current.locator('.col[data-bid="web"] .newform');
    await bulk.locator('[name=bulk]').fill('bulk target | legacy description | http://example.test:8000/\nbulk description | optional target\nbulk title');
    await bulk.locator('[name=go]').click();
    await bulk.waitFor({ state: 'detached' });
    const imported = state.challenges.slice(-3);
    check(imported[0].extra?.target === 'http://example.test:8000/' && !Object.hasOwn(imported[0], 'url'), 'legacy bulk third column must populate the existing target field instead of an invisible URL field');
    check(imported[0].title === 'bulk target' && imported[0].desc === 'legacy description', 'bulk import must retain existing three-column title and description parsing');
    check(imported[1].desc === 'optional target' && imported[2].title === 'bulk title' && imported[2].desc === '', 'bulk import must continue accepting one-column and two-column input');
    check(errors.length === 0, 'workspace fixture must have no page errors: ' + errors.join('; '));
  } finally { await context.close(); }
  return { checks, failures };
};
