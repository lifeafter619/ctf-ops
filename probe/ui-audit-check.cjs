'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async page => {
  const context = await page.context().browser().newContext();
  const html = fs.readFileSync(path.join(__dirname, '..', 'console.html'), 'utf8');
  const failures = [], errors = [];
  let checks = 0, posts = 0;
  const check = (value, message) => { checks++; if (!value) failures.push(message); };
  const state = {
    boards: [{ id: 'web', name: 'WEB', fields: [{ key: 'target', label: 'Target' }], order: 1, slots: 0 },
      { id: 'misc', name: 'MISC', fields: [], order: 2, slots: 0 }],
    challenges: [{ id: 'c_aaaaaa', boardId: 'web', title: 'Fixture challenge', desc: '', url: '', extra: {},
      attachments: [], status: 'draft', mode: 'yolo', timeline: [], logTail: '' }],
    variants: { web: [{ id: 'default', name: 'Default' }], misc: [] },
    config: { defaultModel: { providerId: 'fixture', modelId: 'model', reasoningLevel: 'high' }, defaultMode: 'yolo',
      maxConcurrent: 4, flagRegex: '', ringBufferKB: 128, port: 7891, zcodeCli: 'fixture', workspace: 'fixture', tokenMasked: 'fix' },
    serverOk: true,
  };
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (request.headers().authorization === 'Bearer invalid-link') return route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"bad token"}' });
    if (url.pathname === '/api/challenges' && request.method() === 'POST') posts++;
    const result = url.pathname === '/api/state' ? state : url.pathname === '/api/models'
      ? { providers: [{ providerId: 'fixture', models: ['model'] }] } : url.pathname === '/api/templates'
        ? { global: 'fixture', byBoard: { web: [], misc: [] } } : { ok: true, challenge: state.challenges[0] };
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(result) });
  });
  context.on('page', current => current.on('pageerror', error => errors.push(error.message)));
  try {
    const linked = await context.newPage();
    await linked.addInitScript(() => { localStorage.setItem('ops-token', 'previous-valid'); window.EventSource = class { close() {} }; });
    await linked.goto('http://fixture.local/?token=invalid-link');
    await linked.locator('#boot.show').waitFor();
    check(await linked.evaluate(() => localStorage.getItem('ops-token')) === 'previous-valid', 'a rejected URL token must preserve the previously accepted token');
    check(await linked.evaluate(() => !location.search), 'the URL token must be removed from the address bar');
    await linked.close();

    const current = await context.newPage();
    await current.addInitScript(() => {
      localStorage.removeItem('ops-token'); window.fixtureStreams = [];
      window.EventSource = class { constructor(url) { window.fixtureStreams.push(url); } close() {} };
    });
    await current.goto('http://fixture.local/');
    const login = await current.evaluate(async fixture => {
      const original = window.fetch, requests = [];
      let release;
      window.fetch = (url, options) => url === '/api/state' ? new Promise(resolve => { requests.push(options.headers.Authorization); release = resolve; }) : original(url, options);
      try {
        const input = document.querySelector('#boot-token'), button = document.querySelector('#boot-go');
        input.value = 'valid-first'; const first = button.onclick({ type: 'click' });
        input.value = 'invalid-second'; const second = input.onkeydown({ type: 'keydown', key: 'Enter' });
        await new Promise(resolve => setTimeout(resolve, 0));
        release(new Response(JSON.stringify(fixture), { headers: { 'Content-Type': 'application/json' } }));
        await Promise.all([first, second]);
        return { requests, token: localStorage.getItem('ops-token'), streams: window.fixtureStreams, open: document.querySelector('#boot').classList.contains('show') };
      } finally { window.fetch = original; }
    }, state);
    check(login.requests.length === 1 && login.requests[0] === 'Bearer valid-first', 'concurrent login attempts must validate only the accepted submission');
    check(login.token === 'valid-first' && !login.open, 'login must persist the token that was actually validated');
    check(login.streams.length === 1 && login.streams[0].endsWith('token=valid-first'), 'login must open exactly one stream with the validated token');
    await current.waitForTimeout(100);
    check(await current.evaluate(() => MODELS.length > 0), 'first login must load available models without opening settings');

    await current.evaluate(() => fetchState(true));
    const recoveredLogin = await current.evaluate(async fixture => {
      const original = window.fetch, requests = [];
      let releaseOld;
      window.fetch = (url, options) => {
        if (url !== '/api/state') return original(url, options);
        requests.push(options.headers.Authorization);
        return requests.length === 1 ? new Promise(resolve => releaseOld = resolve)
          : Promise.resolve(new Response(JSON.stringify(fixture), { headers: { 'Content-Type': 'application/json' } }));
      };
      try {
        TOKEN = 'expired-before-login';
        const old = fetchState(true).catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 0));
        document.querySelector('#boot-token').value = 'valid-after-old-request';
        const login = document.querySelector('#boot-go').onclick({ type: 'click' });
        releaseOld(new Response('{"error":"expired"}', { status: 401, headers: { 'Content-Type': 'application/json' } }));
        await Promise.all([old, login]);
        return requests.length === 2 && requests[1] === 'Bearer valid-after-old-request'
          && localStorage.getItem('ops-token') === 'valid-after-old-request' && !document.querySelector('#boot').classList.contains('show');
      } finally { window.fetch = original; }
    }, state);
    check(recoveredLogin, 'a valid login must issue its own request after an older unauthorized state request fails');

    const oldModelResponse = await current.evaluate(async () => {
      const original = window.fetch;
      let releaseOld, held = false;
      window.fetch = (url, options) => {
        if (url === '/api/models' && !held) { held = true; return new Promise(resolve => releaseOld = resolve); }
        return original(url, options);
      };
      try {
        const old = api('GET', '/api/models').catch(() => {});
        document.querySelector('#boot-token').value = 'new-validated-token';
        await document.querySelector('#boot-go').onclick({ type: 'click' });
        releaseOld(new Response('{"error":"expired old request"}', { status: 401, headers: { 'Content-Type': 'application/json' } }));
        await old;
        return localStorage.getItem('ops-token') === 'new-validated-token' && !document.querySelector('#boot').classList.contains('show');
      } finally { window.fetch = original; }
    });
    check(oldModelResponse, 'an unauthorized response for an older token must not reopen login after a newer token was validated');

    await current.evaluate(() => { showNewForm('web'); document.querySelector('.newform [name=title]').value = 'Created after schema change'; });
    state.boards[0].fields.push({ key: 'added', label: 'Added' });
    await current.evaluate(async () => { await fetchState(true); await document.querySelector('.newform [name=ok]').onclick(); });
    check(posts === 1, 'an open entry form must still submit after a board gains an optional field');

    const drawer = await current.evaluate(async () => {
      await openDrawer(); await renderDrawer('board');
      const original = window.fetch;
      let release;
      window.fetch = (url, options) => url === '/api/boards/web' && options.method === 'PUT' ? new Promise(resolve => release = resolve) : original(url, options);
      try {
        const pending = document.querySelector('#d-body [name=board-down]').onclick();
        await renderDrawer('sys'); document.querySelector('#d-body [name=pt]').value = '9001';
        release(new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } }));
        await pending;
        return { tab: drawerTab, port: document.querySelector('#d-body [name=pt]')?.value };
      } finally { window.fetch = original; }
    });
    check(drawer.tab === 'sys' && drawer.port === '9001', 'late board changes must preserve the active settings tab and its draft');

    await current.evaluate(() => closeDrawer());
    state.boards[0].visible = false;
    await current.evaluate(async () => { await fetchState(true); document.querySelector('#task-search').value = 'Fixture challenge'; applyTaskFilters(); });
    check(await current.locator('.card:visible').count() === 0, 'hidden boards must remain hidden while filtering');
    check(await current.locator('#filter-empty').isVisible() && (await current.locator('#filter-count').textContent()).startsWith('显示 0 /'), 'hidden-board matches must not inflate the visible result count');

    const startup = await context.newPage();
    await startup.addInitScript(() => {
      localStorage.setItem('ops-token', 'initial-valid'); window.fixtureStreams = [];
      window.EventSource = class { constructor(url) { window.fixtureStreams.push(url); } close() {} };
    });
    let releaseInitial;
    const initialGate = new Promise(resolve => releaseInitial = resolve);
    await startup.route('**/api/state', async route => {
      if (route.request().headers().authorization === 'Bearer initial-valid') {
        await initialGate;
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(state) });
      }
      return route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"invalid new token"}' });
    });
    await startup.route('**/api/models', route => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"expired model request"}' }));
    await startup.goto('http://fixture.local/');
    await startup.locator('#boot.show').waitFor();
    const newLogin = startup.evaluate(async () => {
      document.querySelector('#boot-token').value = 'invalid-second';
      await document.querySelector('#boot-go').onclick({ type: 'click' });
      return { token: localStorage.getItem('ops-token'), streams: window.fixtureStreams, open: document.querySelector('#boot').classList.contains('show') };
    });
    await startup.waitForFunction(() => TOKEN === 'invalid-second');
    releaseInitial();
    const initialResult = await newLogin;
    check(initialResult.token === 'initial-valid' && initialResult.streams.length === 0 && initialResult.open,
      'a successful old initialization must not persist or connect with a newer rejected login token');
    check(errors.length === 0, 'audit browser fixtures must have no page errors: ' + errors.join(', '));
    return { checks, failures };
  } finally { await context.close(); }
};
