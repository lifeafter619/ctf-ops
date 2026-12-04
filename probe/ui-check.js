// Invoke with the existing Playwright page; all API traffic stays in this fixture.
async (page) => {
  page.setDefaultTimeout(10000);
  const prefix = 'check';
  const failures = [];
  const pageErrors = [];
  const onPageError = error => pageErrors.push(error.message);
  page.on('pageerror', onPageError);
  let checks = 0;
  const check = (value, message) => { checks++; if (!value) failures.push(message); };
  const fields = ['target', 'hint', 'third'].map(key => ({ key, label: key, required: false, placeholder: key }));
  const boards = ['web', 'misc', 'pwn', 'crypto', 'reverse', 'forensics'].map((id, i) => ({ id, name: id.toUpperCase(), order: i + 1, fields, slots: id === 'web' ? 1 : 0 }));
  const states = ['draft', 'idle', 'running', 'solved', 'queued', 'interrupted'];
  const state = {
    boards,
    challenges: boards.map((b, i) => ({ id: 'c_00000' + i, boardId: b.id, title: i === 0 ? 'A long challenge title to verify input width and action alignment' : b.name + ' challenge',
      dir: b.id, desc: 'Review the source and continue in the same session.', url: 'http://127.0.0.1:8080/', extra: {},
      attachments: i === 1 ? [{ origName: 'source.zip', diskPath: 'tasks/misc/source.zip', size: 5 }] : [], mode: 'yolo', model: null, variantId: null, status: states[i], flag: states[i] === 'solved' ? 'flag{fixture_ok}' : null,
      turnActive: states[i] === 'running', timeline: [{ t: Date.now(), event: 'created', note: '' }], logTail: i === 1 ? 'Existing output\n' : '' })),
    variants: Object.fromEntries(boards.map(b => [b.id, [{ id: 'default', name: 'Default analysis' }, { id: 'local', name: 'Local analysis with a long label' }]])),
    config: { defaultModel: { providerId: 'fixture', modelId: 'fixture-model', reasoningLevel: 'high' }, defaultMode: 'yolo', maxConcurrent: 4,
      flagRegex: 'flag\\{[^}]+\\}', ringBufferKB: 128, port: 7891, zcodeCli: 'fixture', workspace: 'fixture', tokenMasked: 'test…test' },
    stats: { total: 6, running: 2, solved: 1 }, serverOk: true,
  };
  state.challenges[0].model = { providerId: 'saved-provider', modelId: 'saved-model', reasoningLevel: 'high' };
  await page.unrouteAll({ behavior: 'wait' });
  let releaseModels;
  let failInitialState = true;
  const reorderRequests = [];
  let reorderGate = null;
  const modelGate = new Promise(resolve => releaseModels = resolve);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (/\/log$|\/attachments\/0$/.test(url.pathname) && request.method() === 'GET') {
      return route.fulfill({ contentType: 'application/octet-stream', headers: { 'Content-Disposition': 'attachment; filename="fixture.log"' }, body: 'file content' });
    }
    let result = { ok: true };
    if (url.pathname === '/api/challenges/reorder') {
      const ids = request.postDataJSON().ids; reorderRequests.push(ids);
      await reorderGate;
      const picked = ids.map(id => state.challenges.find(c => c.id === id)); let next = 0;
      state.challenges = state.challenges.map(c => ids.includes(c.id) ? picked[next++] : c);
    }
    else if (url.pathname === '/api/state') {
      if (failInitialState) { failInitialState = false; return route.abort('failed'); }
      result = state;
    }
    else if (url.pathname === '/api/models') { await modelGate; result = { providers: [{ providerId: 'fixture', models: ['fixture-model'] }] }; }
    else if (url.pathname === '/api/templates') result = { global: 'Analyze {{title}}', byBoard: Object.fromEntries(boards.map(b => [b.id, [{ id: 'default', name: 'Default', body: '{{target}}' }]])) };
    else if (url.pathname.startsWith('/api/boards/') && request.method() === 'PUT') {
      const b = boards.find(x => x.id === url.pathname.split('/').pop()); const patch = request.postDataJSON();
      Object.assign(b, patch);
      if (patch.order) { const others = boards.filter(x => x !== b).sort((a,b) => a.order - b.order); others.splice(patch.order - 1, 0, b); boards.splice(0, boards.length, ...others); boards.forEach((x,i) => x.order = i + 1); }
      result = { ok: true, board: b };
    } else if (/\/api\/challenges\/c_[a-f0-9]+$/.test(url.pathname) && request.method() === 'PUT') {
      const c = state.challenges.find(x => x.id === url.pathname.split('/').pop()), patch = request.postDataJSON();
      if (patch.extra) patch.extra = { ...c.extra, ...patch.extra };
      Object.assign(c, patch); result = { ok: true, challenge: c };
    }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(result) });
    if (request.method() === 'PUT') await page.evaluate(() => handleSSE({ type: 'refresh' }));
  });
  await page.addInitScript(() => {
    sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture-token');
    localStorage.setItem('ops-theme', 'light');
    window.EventSource = class { close() {} };
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('http://127.0.0.1:7891/');
  await page.locator('#toasts .toast').first().waitFor();
  check(await page.locator('#health').isVisible(), 'initial state failure must leave a persistent, actionable recovery message');
  await page.evaluate(() => document.querySelector('#health-retry').click());
  check(await page.locator('#composer').isVisible() && await page.locator('#task-tools').isVisible(), 'wide layout must keep entry and tasks visible side by side');
  await page.evaluate(() => setWorkspace('work')); // narrow viewports later in this run start on the task pane
  const paintedBeforeModels = await page.locator('.card').first().waitFor({ state: 'visible', timeout: 1000 }).then(() => true, () => false);
  check(paintedBeforeModels, 'initial task rendering must not wait for model discovery');
  if (paintedBeforeModels) {
    const preserved = await page.evaluate(async () => {
      const c = ST.challenges[0], detail = els.get(c.id);
      detail.querySelector('[name=mr]').value = 'low';
      saveModelOverride(c, detail);
      await new Promise(resolve => setTimeout(resolve, 50));
      return c.model;
    });
    check(preserved?.providerId === 'saved-provider' && preserved?.modelId === 'saved-model' && preserved?.reasoningLevel === 'low', 'slow model discovery must preserve an existing override when changing reasoning');
    await page.evaluate(() => els.get(ST.challenges[0].id).querySelector('[name=cmodel]').focus());
  }
  releaseModels();
  if (paintedBeforeModels) {
    await page.waitForFunction(() => MODELS.length > 0);
    check(JSON.parse(await page.locator('.card[data-cid="c_000000"] [name=cmodel]').inputValue() || 'null')?.modelId === 'saved-model', 'loading model options must preserve a focused card model selection');
    const modelDom = await page.evaluate(() => {
      document.activeElement.blur(); syncCards();
      const selects = [...document.querySelectorAll('.card [name=cmodel]')];
      return { idle: selects.every(select => select.options.length === 1), first: selects[0].value };
    });
    check(modelDom.idle && JSON.parse(modelDom.first).modelId === 'saved-model', 'idle card model selects must hold only the current option to keep the DOM small');
  }
  await page.waitForSelector('.card');
  const identity = await page.evaluate(async () => { const c = ST.challenges[0]; await fetchState(); return ST.challenges[0] === c; });
  check(identity, 'state refresh must retain objects captured by card handlers');
  const focus = await page.evaluate(async () => {
    const input = document.querySelector('.card .ttl input'); input.focus();
    await fetchState(); return document.activeElement === input;
  });
  check(focus, 'state refresh must preserve the focused input');
  check(await page.evaluate(async () => { ST.challenges[1].logError = 'previous read failure'; await fetchState(); return !ST.challenges[1].logError; }), 'successful refresh must clear an old log error');
  const repairedTerminal = await page.evaluate(async () => {
    const c = ST.challenges[1], t = ensureTerm(c); t.items = []; t.inited = false; t.open = false;
    c.logTail = ''; c.logError = 'unreadable'; toggleTerm(c);
    await fetchState();
    const hasOutput = els.get(c.id).querySelector('.term-body').textContent.includes('Existing output');
    toggleTerm(c); return hasOutput;
  });
  check(repairedTerminal, 'an empty open terminal must display logs restored after a read failure');
  check(await page.locator('.qcard [name^="qf_"]').count() === 3, 'quick entry must render every custom field');
  const terminal = await page.evaluate(async () => {
    const c = ST.challenges[1], t = ensureTerm(c); c.logTail = ''; t.items = []; t.inited = false;
    toggleTerm(c); termAppend(c, 'alpha'); termAppend(c, 'beta\nsecond'); termAppend(c, ' line');
    await new Promise(r => requestAnimationFrame(() => r())); // 终端渲染按帧合批
    return [...els.get(c.id).querySelectorAll('.term-body .ln')].map(e => e.textContent).join('\n');
  });
  check(terminal === 'alphabeta\nsecond line', 'terminal must append every chunk to the correct line');
  const previewBurst = await page.evaluate(async () => {
    const c = ST.challenges[1], t = ensureTerm(c), live = els.get(c.id).querySelector('.term-h .live');
    t.open = false; t.items = []; t.inited = false;
    await new Promise(requestAnimationFrame);
    let delivered = 0; // records already handed to the callback no longer show up in takeRecords()
    const observer = new MutationObserver(records => { delivered += records.length; });
    observer.observe(live, { childList: true, characterData: true, subtree: true });
    for (let i = 0; i < 200; i++) termAppend(c, 'preview-' + i + '\n');
    const immediateWrites = observer.takeRecords().length;
    // 等到这一批真的写完(负载高时定时器可能晚到),而不是固定睡一段时间
    for (const deadline = performance.now() + 5000; previewTimer && performance.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
    await new Promise(resolve => setTimeout(resolve, 0)); // let the observer deliver
    const batchedWrites = delivered + observer.takeRecords().length;
    observer.disconnect();
    return { immediateWrites, batchedWrites, preview: live.textContent, text: t.items.map(item => item.s || '').join('') };
  });
  check(previewBurst.immediateWrites === 0 && previewBurst.batchedWrites === 1, 'closed terminal previews must batch a stream burst into one write per interval: ' + JSON.stringify([previewBurst.immediateWrites, previewBurst.batchedWrites, previewBurst.preview]));
  check(previewBurst.preview === 'preview-199' && previewBurst.text.includes('preview-0\n'), 'batched previews must keep the latest line and every buffered delta');
  const bounded = await page.evaluate(async () => {
    const c = ST.challenges[1], t = ensureTerm(c); c.logTail = ''; t.items = []; t.inited = false; t.open = false;
    toggleTerm(c);
    termAppend(c, 'x'.repeat(150000) + '\n');
    termAppend(c, 'y'.repeat(150000) + '\n');
    termAppend(c, 'z'.repeat(150000) + '\n');
    termAppend(c, 'tail line\n');
    const total = t.items.reduce((n, i) => n + (i.s ? i.s.length : 0), 0);
    const body = els.get(c.id).querySelector('.term-body');
    await new Promise(r => requestAnimationFrame(() => r()));
    const kept = body.textContent.includes('tail line');
    termAppend(c, ' after\n');
    await new Promise(r => requestAnimationFrame(() => r()));
    return { total, kept, resumed: body.textContent.includes('after') };
  });
  check(bounded.total <= 300000 && bounded.kept && bounded.resumed, 'terminal buffer must stay bounded and keep appending after trimming');
  const highlighted = await page.evaluate(async () => {
    const line = makeLn('flag{<img src=x onerror=alert(1)>}');
    const deadline = performance.now() + 3000;
    while (!line.querySelector('mark') && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    return line.textContent === 'flag{<img src=x onerror=alert(1)>}' && line.querySelectorAll('img').length === 0 && line.querySelectorAll('mark').length === 1;
  });
  check(highlighted, 'flag highlighting must escape markup without changing the text');
  const boundedTerminalDOM = await page.evaluate(() => {
    const c = ST.challenges[1], t = ensureTerm(c), body = els.get(c.id).querySelector('.term-body');
    t.items = []; t.inited = false;
    for (let i = 0; i < 1800; i++) {
      termMark(c, 'sus', i + ':' + 'x'.repeat(512));
      renderTermInc(t, body);
    }
    return body.textContent.length <= TERM_CAP_CHARS && !body.textContent.includes('疑似 0:xxx') && body.textContent.includes('1799:xxx');
  });
  check(boundedTerminalDOM, 'terminal trimming must remove old DOM as well as stored markers');
  await page.evaluate(() => { const c = ST.challenges[1]; if (ensureTerm(c).open) toggleTerm(c); });
  const hasFilters = await page.locator('#task-search').count();
  check(hasFilters === 1, 'task search and status controls must exist');
  if (hasFilters) {
    await page.locator('#task-search').fill('SOURCE.ZIP');
    check(await page.locator('.card:visible').count() === 1, 'search must match attachment names case-insensitively');
    await page.locator('#task-status').selectOption('running');
    check(await page.locator('.card:visible').count() === 0, 'search and status filters must combine');
    check(await page.locator('#filter-empty').isVisible(), 'empty search must explain there are no matches');
    await page.evaluate(() => handleSSE({ type: 'delta', challengeId: 'c_000001', data: '\nfiltered output' }));
    await page.locator('#filter-clear').click();
    check(await page.locator('.card:visible').count() === 6, 'clear must restore all task cards');
    check(await page.evaluate(() => ensureTerm(ST.challenges[1]).items.some(item => item.s?.includes('filtered output'))), 'hidden cards must retain live output');
    await page.locator('#task-status').selectOption('solved');
    check(await page.locator('.card:visible').count() === 1, 'status filter must select solved tasks');
    await page.locator('#filter-clear').click();
  }
  const hasMove = await page.locator('.card [name=board]').count();
  check(hasMove === 6, 'every task must have a destination board control');
  if (hasMove) {
    const card = page.locator('.card[data-cid="c_000001"]');
    await card.getByRole('button', { name: '展开或收起题目详情' }).click();
    await page.evaluate(() => { window.originalCard = els.get('c_000001'); window.originalTerm = terms.get('c_000001'); });
    await card.locator('[name=board]').selectOption('pwn');
    await page.waitForFunction(() => document.querySelector('.col[data-bid="pwn"] .card[data-cid="c_000001"]'));
    check(await page.evaluate(() => els.get('c_000001') === window.originalCard && terms.get('c_000001') === window.originalTerm), 'transferring must preserve card and terminal objects');
    await card.locator('[name=board]').selectOption('misc');
    await page.waitForFunction(() => document.querySelector('.col[data-bid="misc"] .card[data-cid="c_000001"]'));
    await page.evaluate(async () => { await api('PUT', '/api/boards/crypto', { visible: false }); await fetchState(); });
    await card.locator('[name=board]').selectOption('crypto');
    await page.waitForFunction(() => ST.challenges.find(c => c.id === 'c_000001').boardId === 'crypto');
    check(!await card.isVisible(), 'moving into a hidden board must remove the card from its old column');
    await page.evaluate(async () => { await api('PUT', '/api/boards/crypto', { visible: true }); await fetchState(); });
    await page.waitForFunction(() => document.querySelector('.col[data-bid="crypto"] .card[data-cid="c_000001"]'));
    check(await page.evaluate(() => terms.get('c_000001') === window.originalTerm), 'showing the destination board must preserve the moved terminal');
    await card.locator('[name=board]').selectOption('misc');
    await page.waitForFunction(() => document.querySelector('.col[data-bid="misc"] .card[data-cid="c_000001"]'));
    check(await page.locator('.card[data-cid="c_000002"] [name=board]').isDisabled(), 'active tasks must disable the board selector');
    const logLink = card.locator('[name=download-log]');
    check(await logLink.count() === 1 && await logLink.getAttribute('href').then(x => x.includes('token=fixture-token')), 'log download must carry current authorization');
    if (await logLink.count()) {
      const download = page.waitForEvent('download').then(() => true, () => false);
      await logLink.click();
      check(await download, 'log link must start a browser download');
    }
    const attachmentLink = card.locator('.att a');
    if (await attachmentLink.count()) {
      const download = page.waitForEvent('download').then(() => true, () => false);
      await attachmentLink.click();
      check(await download, 'attachment link must start a browser download');
    }
    else check(false, 'attachment names must provide download links');
    await card.getByRole('button', { name: '展开或收起题目详情' }).click();
  }
  await page.evaluate(() => handleSSE({ type: 'status', challengeId: ST.challenges[0].id, data: 'running', active: true }));
  check(await page.locator('#st-run').textContent() === '3', 'SSE status must update running statistics');
  await page.evaluate(() => handleSSE({ type: 'status', challengeId: ST.challenges[0].id, data: 'draft', active: false }));
  await page.locator('#btn-set').click();
  await page.locator('[data-tab="board"]').click();
  const visibility = page.locator('.boardrow .tbtn:not([name])').first();
  await visibility.click(); await page.waitForFunction(() => ST.boards[0].visible === false);
  await visibility.click();
  await page.waitForTimeout(400);
  check(boards[0].visible === true, 'board visibility button must toggle repeatedly');
  await page.locator('.fieldrow .x').first().click();
  await page.waitForTimeout(350);
  check(boards[0].fields[0].required === true, 'required-field toggle must be saved');
  const drawerColor = await page.evaluate(() => {
    const probe = document.createElement('div'); probe.style.backgroundColor = 'var(--bg1)'; document.body.append(probe);
    const matches = getComputedStyle(probe).backgroundColor === getComputedStyle(document.querySelector('#drawer')).backgroundColor;
    probe.remove(); return matches;
  });
  check(drawerColor, 'light drawer must use the active theme background');
  const hasOrder = await page.locator('[name=board-down]').count();
  check(hasOrder === 6, 'board settings must provide reorder buttons');
  if (hasOrder) {
    await page.locator('[name=board-down]').first().click();
    await page.waitForFunction(() => document.querySelector('#boards .col').dataset.bid === 'misc');
    check(boards[0].id === 'misc', 'moving a board down must update its persisted order');
    await page.locator('[name=board-up]').nth(1).click();
    await page.waitForFunction(() => document.querySelector('#boards .col').dataset.bid === 'web');
  }
  await page.locator('#drawer-x').click();
  await page.locator('#drawer').waitFor({ state: 'hidden' });
  for (const width of [320, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await page.evaluate(() => {
      const rect = e => e.getBoundingClientRect();
      const visible = e => rect(e).width > 0 && rect(e).height > 0;
      const top = [...document.querySelectorAll('#top button')].filter(visible);
      const boards = document.querySelector('#boards');
      const columns = [...boards.querySelectorAll('.col')].map(rect);
      const overlap = columns.some((a, i) => columns.slice(i + 1).some(b => a.left < b.right && a.right > b.left && a.top < b.bottom - 1 && a.bottom > b.top + 1));
      const overflow = [...document.querySelectorAll('.card input,.card select,.card button,.qcard input,.qcard button')].filter(visible).some(e => {
        const card = e.closest('.card,.qcard'); return rect(e).right > rect(card).right + 1 || rect(e).left < rect(card).left - 1;
      });
      return { topFits: top.every(e => rect(e).right <= innerWidth && rect(e).left >= 0), boardsFit: boards.scrollWidth <= boards.clientWidth + 1, overflow, overlap };
    });
    check(layout.topFits, `toolbar must fit at ${width}px`);
    check(layout.boardsFit, `boards must fit at ${width}px`);
    check(!layout.overflow, `card controls must fit at ${width}px`);
    check(!layout.overlap, `board rows must not overlap at ${width}px`);
  }
  const output = 'output/playwright/';
  const contrast = () => page.evaluate(() => {
    const luminance = color => {
      const c = color.match(/[\d.]+/g).slice(0, 3).map(v => Number(v) / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
      return c[0] * .2126 + c[1] * .7152 + c[2] * .0722;
    };
    const ratio = (a, b) => (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    const term = getComputedStyle(document.querySelector('.term-h'));
    const background = getComputedStyle(document.querySelector('.term'));
    const button = getComputedStyle(document.querySelector('.btn.acc'));
    return { terminal: ratio(luminance(term.color), luminance(background.backgroundColor)), button: ratio(luminance(button.color), luminance(button.backgroundColor)) };
  });
  for (const mode of ['light', 'dark']) {
    await page.evaluate(mode => { theme = mode; applyTheme(); }, mode);
    const ratios = await contrast();
    check(ratios.terminal >= 4.5 && ratios.button >= 4.5, `${mode} theme must keep terminal and primary-button text legible`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => { theme = 'light'; applyTheme(); });
  await page.screenshot({ path: output + prefix + '-desktop-light.png' });
  await page.evaluate(() => { theme = 'dark'; applyTheme(); });
  await page.screenshot({ path: output + prefix + '-desktop-dark.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => { theme = 'light'; applyTheme(); });
  await page.screenshot({ path: output + prefix + '-mobile.png' });
  const refreshRace = await page.evaluate(async () => {
    const original = window.fetch, snapshot = JSON.stringify(ST), responses = [];
    let calls = 0;
    window.fetch = (url, options) => url === '/api/state' ? new Promise(resolve => { calls++; responses.push(resolve); }) : original(url, options);
    try {
      const requests = [fetchState(), fetchState()];
      const id = ST.challenges[0].id;
      handleSSE({ type: 'status', challengeId: id, data: 'running', active: true });
      responses.forEach(resolve => resolve(new Response(snapshot, { headers: { 'Content-Type': 'application/json' } })));
      await Promise.all(requests);
      return { calls, status: ST.challenges.find(c => c.id === id).status };
    } finally { window.fetch = original; }
  });
  check(refreshRace.calls === 1, 'simultaneous state refreshes must share one request');
  check(refreshRace.status === 'running', 'an older snapshot must not replace a newer SSE status');
  await page.evaluate(() => fetchState());
  const freshRead = await page.evaluate(async () => {
    await fetchState();
    const original = window.fetch, replies = [], oldState = JSON.parse(JSON.stringify(ST)), newState = JSON.parse(JSON.stringify(ST));
    newState.boards.reverse();
    let calls = 0;
    window.fetch = (url, options) => url === '/api/state' ? new Promise(resolve => { calls++; replies.push(resolve); }) : original(url, options);
    try {
      const oldRead = fetchState(), afterWrite = fetchState(true);
      let done = false; afterWrite.then(() => done = true);
      replies.shift()(new Response(JSON.stringify(oldState), { headers: { 'Content-Type': 'application/json' } }));
      await oldRead; await new Promise(resolve => setTimeout(resolve, 10));
      const waited = !done && calls === 2;
      for (const reply of replies) reply(new Response(JSON.stringify(newState), { headers: { 'Content-Type': 'application/json' } }));
      await afterWrite;
      return waited && ST.boards[0].id === newState.boards[0].id;
    } finally { window.fetch = original; }
  });
  check(freshRead, 'post-write refreshes must await a fresh snapshot when an older request is pending');
  await page.evaluate(() => fetchState());
  const streamTask = state.challenges[1], originalStream = { ...streamTask };
  Object.assign(streamTask, { streamId: 'fixture-stream', logOffset: 9, logTail: 'alphabeta' });
  const streamRecovery = await page.evaluate(async () => {
    const c = ST.challenges[1], t = ensureTerm(c);
    if (t.open) toggleTerm(c);
    c.logTail = ''; c.streamId = 'fixture-stream'; c.logOffset = 0;
    t.items = []; t.inited = false; t.streamId = c.streamId; t.offset = 0;
    toggleTerm(c);
    const message = { type: 'delta', challengeId: c.id, sessionId: c.sessionId, streamId: c.streamId, offset: 0, data: 'alpha' };
    handleSSE(message); handleSSE(message);
    await fetchState(); await fetchState();
    await new Promise(resolve => requestAnimationFrame(resolve));
    return { text: [...els.get(c.id).querySelectorAll('.message-content')].map(n => n.textContent).join(''), offset: t.offset };
  });
  check(streamRecovery.text === 'alphabeta' && streamRecovery.offset === 9, 'snapshot recovery must fill a nonempty terminal without duplicate chunks');
  Object.assign(streamTask, { logOffset: 18, logTail: 'alphabeta-gap-tail' });
  const gapRecovery = await page.evaluate(async () => {
    const c = ST.challenges[1];
    handleSSE({ type: 'delta', challengeId: c.id, streamId: 'fixture-stream', offset: 14, data: 'tail' });
    await fetchState();
    await new Promise(resolve => requestAnimationFrame(resolve));
    return [...els.get(c.id).querySelectorAll('.message-content')].map(n => n.textContent).join('');
  });
  check(gapRecovery === 'alphabeta-gap-tail', 'a stream gap must recover missed output from the snapshot');
  const continuousRecovery = await page.evaluate(async () => {
    const original = window.fetch, c = ST.challenges[1], t = ensureTerm(c);
    try {
      for (let iteration = 0; iteration < 3; iteration++) {
        let release;
        window.fetch = (url, options) => url === '/api/state' ? new Promise(resolve => release = resolve) : original(url, options);
        const snapshot = JSON.parse(JSON.stringify(ST));
        const target = snapshot.challenges.find(task => task.id === c.id);
        target.streamId = 'fixture-stream'; target.logOffset = 19 + iteration; target.logTail = 'x'.repeat(target.logOffset);
        const pending = fetchState();
        handleSSE({ type: 'delta', challengeId: c.id, streamId: 'fixture-stream', offset: target.logOffset + 2, data: 'future' });
        release(new Response(JSON.stringify(snapshot), { headers: { 'Content-Type': 'application/json' } }));
        await pending;
        if (t.offset !== target.logOffset) return false;
      }
      return true;
    } finally { window.fetch = original; }
  });
  check(continuousRecovery, 'fresh snapshots must heal gaps while further output continues arriving');
  await page.evaluate(() => { const c = ST.challenges[1]; if (ensureTerm(c).open) toggleTerm(c); });
  delete streamTask.streamId; delete streamTask.logOffset; Object.assign(streamTask, originalStream);
  state.persistenceErrors = ['fixture state write failed']; streamTask.logWriteError = 'fixture log write failed';
  await page.evaluate(() => fetchState());
  check(await page.locator('#health').isVisible(), 'state-save failures must be visible outside transient toasts');
  check(await page.locator('.card[data-cid="c_000001"] .log-warning').isVisible(), 'log write failures must be visible on the affected task');
  state.persistenceErrors = []; delete streamTask.logWriteError;
  await page.evaluate(() => fetchState());
  check(!await page.locator('#health').isVisible(), 'recovered state writes must clear the persistent warning');
  const unlabeled = await page.evaluate(() => [...document.querySelectorAll('input,textarea,select')].filter(e =>
    e.getBoundingClientRect().width && !e.hasAttribute('aria-label') && !e.hasAttribute('aria-labelledby') && !e.labels?.length).length);
  check(unlabeled === 0, 'every visible form control must have an accessible name');
  await page.locator('#btn-set').click();
  check(await page.locator('#drawer').getAttribute('role') === 'dialog', 'settings must expose dialog semantics');
  check(await page.locator('#drawer-x').evaluate(e => e === document.activeElement), 'opening settings must place focus inside the drawer');
  await page.locator('[data-tab="disp"]').focus();
  await page.keyboard.press('ArrowRight');
  check(await page.locator('[data-tab="board"]').getAttribute('aria-selected') === 'true', 'settings tabs must support arrow-key navigation');
  await page.keyboard.press('Escape');
  check(!await page.locator('#drawer').isVisible(), 'Escape must close settings');
  check(await page.locator('#btn-set').evaluate(e => e === document.activeElement), 'closing settings must restore focus to its trigger');
  if (await page.locator('#drawer').isVisible()) await page.locator('#drawer-x').click();
  let failTemplates = true, templateWrites = 0, lastTemplateWrite = null, releaseWrite;
  const writeGate = new Promise(resolve => releaseWrite = resolve);
  await page.route('**/api/templates', async route => {
    if (route.request().method() === 'PUT') {
      templateWrites++; lastTemplateWrite = route.request().postDataJSON(); await writeGate;
      return route.fulfill({ contentType: 'application/json', body: '{"ok":true}' });
    }
    return route.fulfill({ status: failTemplates ? 503 : 200, contentType: 'application/json', body: JSON.stringify(failTemplates
      ? { error: 'fixture settings unavailable' }
      : { global: 'Analyze {{题名}}', byBoard: Object.fromEntries(boards.map(b => [b.id, [{ id: 'default', name: 'Default', body: '' }]])) }) });
  });
  await page.locator('#btn-set').click();
  await page.locator('#d-body').getByRole('button', { name: '重新读取' }).waitFor({ state: 'visible' });
  check(await page.locator('#d-body').textContent().then(text => text.includes('fixture settings unavailable')), 'settings load failures must show a readable recovery state');
  failTemplates = false;
  await page.locator('#d-body').getByRole('button', { name: '重新读取' }).click();
  await page.locator('[data-tab="tpl"]').click();
  // 自动保存:停止输入后写一次;上一份还没落地时的新改动排队,等它完成后再发——不并发、不丢最后一次改动
  const globalPrompt = page.locator('textarea[aria-label="全局提示词"]');
  await globalPrompt.fill('first edit'); await page.waitForTimeout(1000);
  check(templateWrites === 1 && lastTemplateWrite.global === 'first edit', 'a template edit must save by itself once typing pauses');
  await globalPrompt.fill('second edit'); await page.waitForTimeout(1000);
  check(templateWrites === 1, 'a later template edit must wait for the pending save instead of racing it');
  releaseWrite(); await page.waitForTimeout(150);
  check(templateWrites === 2 && lastTemplateWrite.global === 'second edit', 'the queued template edit must be saved after the pending one');
  check((await page.locator('#drawer-saved').textContent()).includes('已保存'), 'automatic saves must confirm quietly next to the drawer title');
  await globalPrompt.fill('third edit'); await page.locator('#drawer-x').focus(); await page.waitForTimeout(150);
  check(templateWrites === 3 && lastTemplateWrite.global === 'third edit', 'leaving a template field must save at once without waiting for the pause');
  check(await page.locator('#d-body').getByRole('button', { name: /^保存/ }).count() === 0, 'template settings need no save button');
  await page.locator('#drawer-x').click();
  await page.unroute('**/api/templates');
  let settingsRequests = 0, releaseOldSettings;
  const oldSettingsGate = new Promise(resolve => releaseOldSettings = resolve);
  await page.route('**/api/templates', async route => {
    const first = ++settingsRequests === 1;
    if (first) await oldSettingsGate;
    return route.fulfill({ status: first ? 503 : 200, contentType: 'application/json', body: JSON.stringify(first
      ? { error: 'stale settings failure' } : { global: 'new settings', byBoard: {} }) });
  });
  await page.locator('#btn-set').click();
  await page.waitForTimeout(30); await page.locator('#drawer-x').click();
  await page.locator('#btn-set').click(); await page.locator('[data-tab="sys"]').click();
  await page.locator('#d-body [name=pt]').fill('9002'); releaseOldSettings();
  await page.waitForTimeout(100);
  check(await page.locator('#d-body [name=pt]').inputValue() === '9002', 'a previous drawer request must not overwrite a reopened drawer with an error');
  await page.locator('#drawer-x').click(); await page.unroute('**/api/templates');
  let releaseSettings;
  const settingsGate = new Promise(resolve => releaseSettings = resolve);
  await page.route('**/api/templates', async route => {
    await settingsGate;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ global: 'fixture', byBoard: {} }) });
  });
  await page.locator('#btn-set').click();
  await page.locator('[data-tab="sys"]').click();
  const settingsPort = page.locator('#d-body [name=pt]');
  await settingsPort.fill('9001'); releaseSettings();
  await page.waitForTimeout(100);
  check(await settingsPort.inputValue() === '9001', 'a late templates response must not replace another settings tab or erase edits');
  check(await settingsPort.evaluate(input => input === document.activeElement), 'a late settings response must preserve the focused field');
  await page.locator('#drawer-x').click();
  const editRace = await page.evaluate(async () => {
    const original = window.fetch, c = ST.challenges[1], snapshot = JSON.parse(JSON.stringify(c));
    let release;
    window.fetch = (url, options) => url === '/api/challenges/' + c.id && options.method === 'PUT'
      ? new Promise(resolve => release = resolve) : original(url, options);
    try {
      const edit = saveField(c, { desc: 'new description' });
      handleSSE({ type: 'flag', challengeId: c.id, sessionId: c.sessionId, data: 'result{live_verified}' });
      snapshot.desc = 'new description';
      release(new Response(JSON.stringify({ ok: true, challenge: snapshot }), { headers: { 'Content-Type': 'application/json' } }));
      await edit;
      return { status: c.status, flag: c.flag, desc: c.desc };
    } finally { window.fetch = original; }
  });
  check(editRace.status === 'solved' && editRace.flag === 'result{live_verified}' && editRace.desc === 'new description', 'a late edit response must preserve newer live flag and status while applying the edit');
  await page.evaluate(() => fetchState());
  const savedSnapshotRace = await page.evaluate(async () => {
    await fetchState();
    const original = window.fetch, c = ST.challenges[1], snapshot = JSON.stringify(ST);
    let release;
    window.fetch = (url, options) => url === '/api/state' ? new Promise(resolve => release = resolve)
      : url === '/api/challenges/' + c.id && options.method === 'PUT'
        ? Promise.resolve(new Response(JSON.stringify({ ok: true, challenge: { ...c, ...JSON.parse(options.body) } }), { headers: { 'Content-Type': 'application/json' } })) : original(url, options);
    try {
      const stateRead = fetchState(); await saveField(c, { desc: 'saved after snapshot' });
      release(new Response(snapshot, { headers: { 'Content-Type': 'application/json' } })); await stateRead;
      return c.desc === 'saved after snapshot';
    } finally { window.fetch = original; }
  });
  check(savedSnapshotRace, 'an older state snapshot must preserve an edit successfully saved after that request started');
  await page.evaluate(() => fetchState());
  const editOrdering = await page.evaluate(async () => {
    const original = window.fetch, c = ST.challenges[1], responses = [], patches = [];
    window.fetch = (url, options) => url === '/api/challenges/' + c.id && options.method === 'PUT'
      ? new Promise(resolve => { patches.push(JSON.parse(options.body)); responses.push(resolve); }) : original(url, options);
    try {
      const first = saveField(c, { desc: 'first edit' }), second = saveField(c, { desc: 'latest edit' });
      const serialized = responses.length === 1;
      responses.shift()(new Response(JSON.stringify({ ok: true, challenge: { ...c, ...patches[0] } }), { headers: { 'Content-Type': 'application/json' } }));
      await first; await new Promise(resolve => setTimeout(resolve, 10));
      responses.shift()(new Response(JSON.stringify({ ok: true, challenge: { ...c, ...patches[1] } }), { headers: { 'Content-Type': 'application/json' } }));
      await second;
      return serialized && c.desc === 'latest edit';
    } finally { window.fetch = original; }
  });
  check(editOrdering, 'writes to the same task must preserve the user edit order');
  await page.evaluate(() => fetchState());
  const customEditOrdering = await page.evaluate(async () => {
    const original = window.fetch, c = ST.challenges[1], responses = [], patches = [];
    c.extra = { target: 'original target', hint: 'original hint' }; refreshCardShell(c);
    window.fetch = (url, options) => url === '/api/challenges/' + c.id && options.method === 'PUT'
      ? new Promise(resolve => { patches.push(JSON.parse(options.body)); responses.push(resolve); }) : original(url, options);
    try {
      const detail = els.get(c.id).querySelector('.detail');
      for (const key of ['target', 'hint']) {
        const input = detail.querySelector('[name=x_' + key + ']');
        input.value = 'new ' + key; input.dispatchEvent(new Event('change'));
      }
      let server = { ...c, extra: { ...c.extra } };
      const reply = index => {
        server = { ...server, extra: { ...server.extra, ...patches[index].extra } };
        responses.shift()(new Response(JSON.stringify({ ok: true, challenge: server }), { headers: { 'Content-Type': 'application/json' } }));
      };
      const completion = pendingEdits.get(c.id);
      reply(0); await new Promise(resolve => setTimeout(resolve, 10)); reply(1); await completion;
      return c.extra.target === 'new target' && c.extra.hint === 'new hint';
    } finally { window.fetch = original; }
  });
  check(customEditOrdering, 'overlapping custom-field edits must preserve both changed values');
  await page.evaluate(() => fetchState());
  const terminalMarkers = await page.evaluate(() => {
    const c = ST.challenges[1], t = ensureTerm(c); t.items = []; t.inited = false;
    for (let i = 0; i < 600; i++) termMark(c, 'sus', 'x'.repeat(512));
    return t.items.reduce((sum, item) => sum + (item.s?.length || item.value?.length || 0), 0) <= TERM_CAP_CHARS;
  });
  check(terminalMarkers, 'terminal marker text must count against the memory cap');
  const oversizedTerminalItems = await page.evaluate(() => {
    const c = ST.challenges[1], t = ensureTerm(c);
    t.items = []; t.inited = false; termMark(c, 'sus', 'x'.repeat(TERM_CAP_CHARS * 2));
    const markerBounded = t.items.reduce((sum, item) => sum + termItemSize(item), 0) <= TERM_CAP_CHARS;
    t.items = [{ k: 'mark', kind: 'sys', value: 'x'.repeat(TERM_CAP_CHARS * 0.75) },
      { k: 'text', s: 'x'.repeat(TERM_CAP_CHARS * 0.4) }];
    trimTerm(t);
    return markerBounded && t.items.reduce((sum, item) => sum + termItemSize(item), 0) <= TERM_CAP_CHARS;
  });
  check(oversizedTerminalItems, 'a single oversized marker and mixed large items must remain within the terminal cap');
  const failedFeedRefresh = await page.evaluate(async () => {
    await fetchState();
    const original = window.fetch, c = ST.challenges[1], card = els.get(c.id), input = card.querySelector('.feedrow input');
    c.status = 'idle'; c.turnActive = false; refreshCardShell(c); input.value = 'fixture follow-up';
    window.fetch = (url, options) => url === '/api/state' ? Promise.reject(new Error('fixture refresh failed'))
      : url.endsWith('/message') ? Promise.resolve(new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } })) : original(url, options);
    try { await doFeed(c); return !card._feeding && !input.disabled && !card.querySelector('[name=send]').disabled; }
    finally { window.fetch = original; }
  });
  check(failedFeedRefresh, 'continuation controls must recover even when the post-send state refresh fails');
  const optimisticFeed = await page.evaluate(async () => {
    const original = window.fetch, c = ST.challenges[1], card = els.get(c.id), input = card.querySelector('.feedrow input');
    c.status = 'idle'; c.turnActive = false; refreshCardShell(c);
    let release;
    window.fetch = (url, options) => url.endsWith('/message') ? new Promise(resolve => { release = resolve; }) : original(url, options);
    try {
      input.focus(); input.value = 'optimistic follow-up';
      const pending = doFeed(c);
      await new Promise(resolve => setTimeout(resolve, 0));
      const during = input.value === '' && input.readOnly && !input.disabled && document.activeElement === input
        && input.placeholder.includes('optimistic follow-up') && card.querySelector('[name=send]').disabled;
      release(new Response('{"error":"fixture refused"}', { status: 502, headers: { 'Content-Type': 'application/json' } }));
      await pending;
      return during && input.value === 'optimistic follow-up' && !input.readOnly && document.activeElement === input;
    } finally { window.fetch = original; input.value = ''; }
  });
  check(optimisticFeed, 'sending clears the input at once, keeps keyboard focus, and restores the text if the send fails');
  await page.evaluate(() => fetchState());
  const sourceAttachments = [...streamTask.attachments];
  streamTask.attachments = [{ origName: 'first.zip', diskPath: 'tasks/misc/first.zip', size: 5 },
    { origName: 'second.zip', diskPath: 'tasks/misc/second.zip', size: 5 }];
  await page.evaluate(() => fetchState());
  let deleteRequests = 0, releaseDelete;
  const deleteGate = new Promise(resolve => releaseDelete = resolve);
  await page.route('**/api/challenges/c_000001/attachments/0**', async route => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    deleteRequests++; await deleteGate;
    streamTask.attachments.splice(0, 1);
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, attachments: streamTask.attachments }) });
  });
  const detailToggle = page.locator('.card[data-cid="c_000001"]').getByRole('button', { name: '展开或收起题目详情' });
  await detailToggle.click();
  const removeAttachment = page.locator('.card[data-cid="c_000001"] .attrow .x').first();
  await removeAttachment.click(); await page.waitForTimeout(30);
  const deletionBusy = await removeAttachment.isDisabled();
  await removeAttachment.evaluate(button => button.click()); await page.waitForTimeout(30);
  const removeNextAttachment = page.locator('.card[data-cid="c_000001"] .attrow .x').nth(1);
  const nextDeletionBusy = await removeNextAttachment.isDisabled();
  await removeNextAttachment.evaluate(button => button.click()); await page.waitForTimeout(30);
  releaseDelete(); await page.waitForTimeout(100);
  check(deletionBusy && deleteRequests === 1 && streamTask.attachments.length === 1, 'a repeated attachment deletion must not remove the next indexed attachment');
  check(nextDeletionBusy, 'attachment deletions on one task must be serialized until indexes refresh');
  await page.unroute('**/api/challenges/c_000001/attachments/0**');
  streamTask.attachments = [...sourceAttachments, { origName: 'remaining.zip', diskPath: 'tasks/misc/remaining.zip', size: 9 }];
  await page.evaluate(() => fetchState());
  await page.route('**/api/state', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"fixture refresh unavailable"}' }));
  await page.route('**/api/challenges/c_000001/attachments/0**', async route => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    streamTask.attachments.splice(0, 1);
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, attachments: streamTask.attachments }) });
  });
  await page.locator('.card[data-cid="c_000001"] .attrow .x').first().click();
  await page.waitForTimeout(100);
  const shownAttachments = await page.locator('.card[data-cid="c_000001"] .attrow a').allTextContents();
  check(shownAttachments.length === 1 && shownAttachments[0] === 'remaining.zip', 'successful attachment deletion must update indexes even if the follow-up state read fails');
  await page.unroute('**/api/state'); await page.unroute('**/api/challenges/c_000001/attachments/0**');
  streamTask.attachments = sourceAttachments; await page.evaluate(() => fetchState());
  const attachmentIdentity = await page.locator('.card[data-cid="c_000001"] .attrow a').first().getAttribute('href');
  check(new URL(attachmentIdentity, 'http://127.0.0.1:7891').searchParams.get('name') === streamTask.attachments[0].origName,
    'attachment downloads must carry the expected filename as well as the index');
  const refreshedToken = await page.evaluate(() => {
    const oldToken = TOKEN, c = ST.challenges[1]; TOKEN = 'rotated-fixture-token'; refreshCardShell(c);
    const link = els.get(c.id).querySelector('.attrow a').href;
    TOKEN = oldToken; refreshCardShell(c);
    return new URL(link).searchParams.get('token') === 'rotated-fixture-token';
  });
  check(refreshedToken, 'attachment links must refresh after token rotation even when the attachment list is unchanged');
  await detailToggle.click();
  await page.locator('#workspace-new').click();
  const quickUploads = await page.evaluate(async () => {
    const original = window.fetch, form = document.querySelector('.qcard'), board = ST.boards.find(b => b.id === 'web');
    const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
    let releaseCreate, creates = 0, failUpload = true;
    const uploaded = [];
    window.fetch = (url, options) => url === '/api/challenges'
      ? new Promise(resolve => { creates++; releaseCreate = resolve; })
      : url === '/api/challenges/c_abcdef' ? Promise.resolve(json({ challenge: { id: 'c_abcdef', ...JSON.parse(options.body) } }))
      : url === '/api/challenges/c_abcdef/attachments'
        ? (uploaded.push(decodeURIComponent(options.headers['X-File-Name'])), Promise.resolve(json(
          failUpload && uploaded.at(-1) === 'failed.zip' ? { error: 'fixture upload failure' } : { ok: true },
          failUpload && uploaded.at(-1) === 'failed.zip' ? 503 : 200))) : original(url, options);
    try {
      form.querySelector('[name=title]').value = 'fixture upload';
      form.querySelector('[name=desc]').value = 'keep this description';
      qAddFiles(form, [new File(['a'], 'good.zip'), new File(['b'], 'failed.zip')]);
      const submit = qSubmit(form, board);
      const frozen = [...form.querySelectorAll('input,textarea,button')].every(control => control.disabled);
      qAddFiles(form, [new File(['late'], 'late.zip')]);
      const rejectedLateFile = qfiles.get(form).length === 2;
      releaseCreate(json({ challenge: { id: 'c_abcdef' } })); await submit;
      const retained = qfiles.get(form).map(file => file.name).join() === 'failed.zip'
        && form.querySelector('[name=desc]').value === 'keep this description';
      failUpload = false;
      const retry = qSubmit(form, board);
      await Promise.resolve();
      if (creates > 1) releaseCreate(json({ challenge: { id: 'c_abcdef' } }));
      await retry;
      return { frozen, rejectedLateFile, retained, retriedSameTask: creates === 1 && uploaded.join() === 'good.zip,failed.zip,failed.zip',
        recovered: !form.querySelector('[name=go]').disabled && !qfiles.get(form).length,
        focused: document.activeElement === form.querySelector('[name=title]') };
    } finally { window.fetch = original; qfiles.set(form, []); renderQAtts(form); form.querySelector('[name=title]').value = ''; }
  });
  check(quickUploads.frozen && quickUploads.rejectedLateFile, 'quick entry must freeze fields and reject new files while submission is pending');
  check(quickUploads.retained, 'failed quick uploads must retain their files and description for retry');
  check(quickUploads.retriedSameTask && quickUploads.recovered, 'retrying failed quick uploads must reuse the created challenge without resending successful files');
  check(quickUploads.focused, 'quick entry must return keyboard focus to the title after its controls are enabled');
  const bulkEntryFrozen = await page.evaluate(async () => {
    const original = window.fetch, form = document.querySelector('#composer'); let release;
    form.querySelector('.bulk').open = true;
    window.fetch = (url, options) => url === '/api/challenges' ? new Promise(resolve => release = resolve) : original(url, options);
    try {
      const textarea = form.querySelector('[name=bulk]'); textarea.value = 'fixture bulk entry';
      const submit = form.querySelector('[name=bulk-go]').onclick();
      const frozen = [...form.querySelectorAll('textarea,button')].every(control => control.disabled);
      release(new Response('{"error":"fixture bulk failure"}', { status: 503, headers: { 'Content-Type': 'application/json' } }));
      await submit;
      return frozen && textarea.value === 'fixture bulk entry' && [...form.querySelectorAll('textarea,button')].every(control => !control.disabled)
        && document.activeElement === textarea;
    } finally { window.fetch = original; form.querySelector('[name=bulk]').value = ''; form.querySelector('.bulk').open = false; }
  });
  check(bulkEntryFrozen, 'bulk import must freeze text and navigation while submitting, then preserve failed rows and restore focus');
  await page.locator('#workspace-work').click();
  const draftEdits = await page.evaluate(async () => {
    await fetchState();
    const original = window.fetch, c = ST.challenges[1], card = els.get(c.id), input = card.querySelector('[name=desc]');
    const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
    const snapshot = JSON.parse(JSON.stringify(ST)); snapshot.challenges.find(task => task.id === c.id).title = 'Updated server title';
    let release;
    window.fetch = (url, options) => url === '/api/state' ? Promise.resolve(json(snapshot))
      : url === '/api/challenges/' + c.id && options.method === 'PUT' ? new Promise(resolve => release = resolve) : original(url, options);
    try {
      input.value = 'unsaved description'; document.activeElement.blur();
      const save = saveField(c, { desc: input.value });
      await fetchState();
      const pendingPreserved = input.value === 'unsaved description';
      const unrelatedUpdated = card.querySelector('.ttl input').value === 'Updated server title';
      release(json({ error: 'fixture save failed' }, 503)); await save; await fetchState();
      const failurePreserved = input.value === 'unsaved description';
      window.fetch = original; await saveField(c, { desc: 'recovered description' });
      return { pendingPreserved, unrelatedUpdated, failurePreserved };
    } finally { window.fetch = original; }
  });
  check(draftEdits.pendingPreserved && draftEdits.unrelatedUpdated, 'pending edits must survive snapshots without blocking unrelated field updates');
  check(draftEdits.failurePreserved, 'failed task edits must remain visible and retryable after refresh');
  const dispatchSaves = await page.evaluate(async () => {
    await fetchState();
    const original = window.fetch, c = ST.challenges[0], card = els.get(c.id);
    const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
    let release, sends = 0, variant;
    window.fetch = (url, options) => url === '/api/challenges/' + c.id && options.method === 'PUT'
      ? (JSON.parse(options.body).variantId !== undefined ? (variant = JSON.parse(options.body).variantId, Promise.resolve(json({ challenge: { ...c, variantId: variant } })))
        : new Promise(resolve => release = resolve))
      : url.endsWith('/dispatch') ? (sends++, Promise.resolve(json({ ok: true }))) : original(url, options);
    // 派发弱确认(desc/target 全空时弹 confirm)与本测试无关,自动接受防止 headless 挂起
    const originalConfirm = window.confirm; window.confirm = () => true;
    try {
      const edit = saveField(c, { desc: 'pending dispatch clue' }), dispatch = doDispatch(c);
      await new Promise(resolve => setTimeout(resolve, 30)); const waited = sends === 0;
      release(json({ error: 'fixture save failed' }, 503)); await edit; await dispatch;
      const abortedFailed = sends === 0;
      const bulk = document.querySelector('.col[data-bid="web"] .col-h .tbtn');
      await bulk.onclick({ stopPropagation() {} }); const bulkAbortedFailed = sends === 0;
      const retry = saveField(c, { desc: 'saved dispatch clue' }), successfulDispatch = doDispatch(c);
      await new Promise(resolve => setTimeout(resolve, 30));
      release(json({ challenge: { ...c, desc: 'saved dispatch clue' } })); await retry; await successfulDispatch;
      return { waited, abortedFailed, bulkAbortedFailed, sentAfterSave: sends === 1 };
    } finally { window.fetch = original; window.confirm = originalConfirm; }
  });
  check(dispatchSaves.waited && dispatchSaves.sentAfterSave, 'dispatch must await task saves before sending the prompt');
  check(dispatchSaves.abortedFailed && dispatchSaves.bulkAbortedFailed, 'single and bulk dispatch must abort tasks whose edits failed to save');
  await page.evaluate(() => fetchState());
  const terminalScroll = await page.evaluate(async () => {
    const c = ST.challenges[1], t = ensureTerm(c), card = els.get(c.id), box = card.querySelector('.term-body');
    if (!t.open) toggleTerm(c); t.items = []; t.inited = false; t.follow = true;
    termAppend(c, ('old output\n').repeat(150)); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    box.scrollTop = 0; box.dispatchEvent(new Event('scroll')); const before = box.scrollTop;
    termAppend(c, 'new output\n'); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const preserved = box.scrollTop === before;
    box.scrollTop = box.scrollHeight; box.dispatchEvent(new Event('scroll'));
    termAppend(c, 'follow output\n'); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { preserved, resumed: box.scrollHeight - box.clientHeight - box.scrollTop < 2 };
  });
  check(terminalScroll.preserved && terminalScroll.resumed, 'terminal scrolling must preserve reading position and resume following when returned to the bottom');
  await page.evaluate(() => { const c = ST.challenges[1]; if (ensureTerm(c).open) toggleTerm(c); });
  const headerButton = await page.evaluate(() => {
    const header = document.querySelector('.col-h'), column = header.parentElement, button = header.querySelector('button');
    const before = column.classList.contains('closed'), event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    button.dispatchEvent(event);
    const preserved = column.classList.contains('closed') === before;
    if (!preserved) header.click();
    return preserved && !event.defaultPrevented;
  });
  check(headerButton, 'keyboard events on nested board buttons must preserve their default activation and not fold the board');
  const retryBoundaries = await page.evaluate(async () => {
    const original = window.fetch, form = document.querySelector('.qcard'), board = ST.boards.find(b => b.id === 'web');
    const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
    let server, creates = 0, deleted = false, failUploads = true;
    window.fetch = (url, options) => {
      if (url === '/api/challenges') {
        creates++; deleted = false; server = { id: 'c_abc' + creates, ...JSON.parse(options.body) };
        return Promise.resolve(json({ challenge: server }));
      }
      if (url.startsWith('/api/challenges/c_abc')) {
        if (deleted) return Promise.resolve(json({ error: 'fixture task deleted' }, 404));
        if (url.endsWith('/attachments')) return Promise.resolve(json(failUploads ? { error: 'fixture upload failed' } : { ok: true }, failUploads ? 503 : 200));
        const patch = JSON.parse(options.body); if (patch.extra) patch.extra = { ...server.extra, ...patch.extra };
        Object.assign(server, patch); return Promise.resolve(json({ challenge: server }));
      }
      return original(url, options);
    };
    try {
      form.querySelector('[name=title]').value = 'Original quick title'; form.querySelector('[name=desc]').value = 'Original quick facts';
      form.querySelector('[name=qf_target]').value = 'original target'; form.querySelector('[name=qf_hint]').value = 'original hint';
      qAddFiles(form, [new File(['retry'], 'boundary.zip')]); await qSubmit(form, board);
      server.title = 'Renamed card'; server.desc = 'Fresh card facts'; server.extra.hint = 'fresh card hint';
      form.querySelector('.linux-selection')._value = ['retry-host'];
      form.querySelector('[name=qf_target]').value = 'changed quick target'; await qSubmit(form, board);
      const metadataPreserved = server.title === 'Renamed card' && server.desc === 'Fresh card facts'
        && server.extra.hint === 'fresh card hint' && server.extra.target === 'changed quick target' && server.linuxHostIds?.[0] === 'retry-host';
      deleted = true; form.querySelector('[name=title]').value = 'Intentional new title'; await qSubmit(form, board);
      const deletedRecoverable = !form._createdChallenge && qfiles.get(form).length === 1 && creates === 1;
      failUploads = false; await qSubmit(form, board);
      return { metadataPreserved, deletedRecoverable: deletedRecoverable && creates === 2 && !qfiles.get(form).length };
    } finally {
      window.fetch = original; delete form._createdChallenge; delete form._submittedFields; qfiles.set(form, []); renderQAtts(form);
      form.querySelector('.linux-selection')._value = null;
      form.querySelectorAll('input,textarea').forEach(input => input.value = '');
    }
  });
  check(retryBoundaries.metadataPreserved, 'quick upload retries must preserve newer card edits and update only custom fields edited in the quick form');
  check(retryBoundaries.deletedRecoverable, 'a deleted quick-created task must retain files, clear stale retry identity, and wait for an intentional new submission');
  const orphanDrafts = await page.evaluate(async () => {
    await fetchState();
    const original = window.fetch, c = ST.challenges[0], json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
    let dispatches = 0;
    // 本测试会把 desc/target 清成空再派发,派发弱确认与本测试无关:自动接受防止 headless 挂起
    const originalConfirm = window.confirm; window.confirm = () => true;
    window.fetch = (url, options) => {
      if (url === '/api/state') return Promise.resolve(json(ST));
      if (url.endsWith('/dispatch')) { dispatches++; return Promise.resolve(json({ ok: true })); }
      if (url === '/api/challenges/' + c.id && options.method === 'PUT') {
        const patch = JSON.parse(options.body);
        if (patch.extra?.target) return Promise.resolve(new Response('{"error":"fixture draft failed"}', { status: 503, headers: { 'Content-Type': 'application/json' } }));
        return Promise.resolve(json({ challenge: { ...c, ...patch, extra: c.extra } }));
      }
      return original(url, options);
    };
    try {
      await saveField(c, { extra: { target: 'failed target draft' } });
      ST.boards.find(board => board.id === 'misc').fields = [];
      await saveField(c, { boardId: 'misc', extra: {} }); await doDispatch(c);
      const movedDispatch = dispatches === 1;
      await saveField(c, { boardId: 'web', extra: {} });
      await saveField(c, { extra: { target: 'removed target draft' } });
      ST.boards.find(board => board.id === 'web').fields = ST.boards.find(board => board.id === 'web').fields.filter(field => field.key !== 'target');
      await fetchState(); await doDispatch(c);
      return movedDispatch && dispatches === 2;
    } finally {
      window.fetch = original; window.confirm = originalConfirm; await fetchState(); await saveField(c, { extra: { target: 'restored target' } });
    }
  });
  check(orphanDrafts, 'failed custom-field drafts must stop blocking dispatch when moving to a board without the field or removing the field');
  const boardAcknowledgments = await page.evaluate(async () => {
    await fetchState();
    const original = window.fetch, c = ST.challenges[0], select = els.get(c.id).querySelector('[name=board]'), replies = [];
    window.fetch = (url, options) => url === '/api/challenges/' + c.id && options.method === 'PUT'
      ? new Promise(resolve => replies.push(resolve)) : original(url, options);
    try {
      select.value = 'misc'; const first = select.onchange({ target: select });
      select.value = 'pwn'; const later = select.onchange({ target: select });
      replies.shift()(new Response(JSON.stringify({ challenge: { ...c, boardId: 'misc' } }), { headers: { 'Content-Type': 'application/json' } }));
      await first; const pendingPreserved = select.value === 'pwn';
      await new Promise(resolve => setTimeout(resolve, 10));
      replies.shift()(new Response('{"error":"fixture move failed"}', { status: 503, headers: { 'Content-Type': 'application/json' } }));
      await later;
      return pendingPreserved && select.value === 'pwn';
    } finally { window.fetch = original; await saveField(c, { boardId: 'web', extra: {} }); await fetchState(); }
  });
  check(boardAcknowledgments, 'an earlier board-move acknowledgment must preserve a newer pending or failed destination selection');
  await page.locator('#btn-set').click();
  await page.locator('#drawer-x').click(); await page.unroute('**/api/templates');
  let requestNumber = 0, releaseOldTab;
  const oldTabGate = new Promise(resolve => releaseOldTab = resolve);
  await page.evaluate(() => TPL = null);
  await page.route('**/api/templates', async route => {
    const old = ++requestNumber <= 2;
    if (old) await oldTabGate;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ global: old ? 'stale templates' : 'current templates', byBoard: {} }) });
  });
  await page.locator('#btn-set').click(); await page.locator('[data-tab="tpl"]').click();
  await page.waitForTimeout(30); await page.locator('#drawer-x').click(); await page.locator('#btn-set').click();
  await page.locator('textarea[aria-label="全局提示词"]').waitFor(); releaseOldTab();
  await page.waitForTimeout(100);
  check(await page.evaluate(() => TPL.global === 'current templates'), 'an old Template-tab response must not replace the current template object');
  await page.locator('[data-tab="sys"]').click();
  await page.route('**/api/config', route => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"expired"}' }));
  await page.locator('#d-body [name=rb]').fill('256'); await page.locator('#d-body [name=rb]').blur();
  await page.waitForTimeout(100);
  check(await page.locator('#boot-token').evaluate(input => input === document.activeElement), 'authentication expiry must move focus to the login token field');
  await page.keyboard.press('Tab');
  check(await page.locator('#boot-go').evaluate(button => button === document.activeElement), 'authentication expiry must release the settings focus trap');
  // 启动令牌只有在 fetchState 成功后才会写入 localStorage，避免错误令牌被缓存后反复 401
  let rejectBoot = true;
  await page.route('**/api/state', route => rejectBoot
    ? route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"fixture bad token"}' })
    : route.fallback());
  const rejectedBootToken = await page.evaluate(async () => {
    localStorage.removeItem('ops-token');
    document.querySelector('#boot-token').value = 'wrong-token';
    await document.querySelector('#boot-go').onclick({ type: 'click' });
    return localStorage.getItem('ops-token');
  });
  check(rejectedBootToken === null, 'a rejected boot token must not be persisted to localStorage');
  rejectBoot = false;
  const acceptedBootToken = await page.evaluate(async () => {
    document.querySelector('#boot-token').value = 'fixture-token';
    await document.querySelector('#boot-go').onclick({ type: 'click' });
    return localStorage.getItem('ops-token');
  });
  check(acceptedBootToken === 'fixture-token', 'a successful boot token must be persisted to localStorage');
  await page.unroute('**/api/state');
  // 折叠成标题卡片(本浏览器记住);手柄方向键与拖放只在板块内排序,并把板块新顺序回传
  await page.setViewportSize({ width: 1440, height: 900 }); await page.evaluate(() => setWorkspace('work'));
  state.challenges.push({ ...state.challenges[1], id: 'c_00000a', title: 'MISC second', logTail: '', attachments: [], status: 'draft', timeline: [] });
  await page.evaluate(() => fetchState(true));
  const miscOrder = () => page.evaluate(() => [...document.querySelectorAll('.col[data-bid="misc"] .card')].map(x => x.dataset.cid).join());
  await page.locator('.card[data-cid="c_000001"] [name=fold]').click();
  await page.evaluate(() => fetchState(true));
  check(await page.evaluate(() => { const card = els.get('c_000001');
    return card.classList.contains('folded') && !card.querySelector('.card-b').checkVisibility() && JSON.parse(localStorage.getItem('ops-folded')).includes('c_000001'); }),
    'fold must collapse a card to its title row and survive a refresh');
  await page.locator('.card[data-cid="c_00000a"] .grip').focus(); await page.keyboard.press('ArrowUp');
  await page.waitForFunction(() => document.querySelector('.col[data-bid="misc"] .card').dataset.cid === 'c_00000a');
  check(reorderRequests.at(-1)?.join() === 'c_00000a,c_000001' && await page.evaluate(() => document.activeElement === els.get('c_00000a').querySelector('.grip')),
    'arrow keys on the grip must move the card within its board and keep focus');
  await page.locator('.card[data-cid="c_000001"] .grip').dragTo(page.locator('.card[data-cid="c_00000a"]'), { targetPosition: { x: 4, y: 4 } });
  await page.waitForTimeout(50);
  check(await miscOrder() === 'c_000001,c_00000a' && reorderRequests.at(-1)?.join() === 'c_000001,c_00000a', 'dragging the grip onto another card must reorder: ' + await miscOrder());
  await page.locator('.card[data-cid="c_000001"] .grip').dragTo(page.locator('.card[data-cid="c_000002"]'));
  check(reorderRequests.length === 2, 'dropping a card on another board must not reorder');
  let releaseReorder; reorderGate = new Promise(resolve => releaseReorder = resolve);
  await page.locator('.card[data-cid="c_00000a"] .grip').focus(); await page.keyboard.press('ArrowUp');
  await page.waitForFunction(() => document.querySelector('.col[data-bid="misc"] .card').dataset.cid === 'c_00000a');
  await page.evaluate(() => fetchState(true));
  check(await miscOrder() === 'c_00000a,c_000001', 'a state snapshot taken before the reorder lands must not snap the card back');
  releaseReorder(); reorderGate = null;
  await page.waitForFunction(() => !reorderPending); await page.evaluate(() => fetchState(true));
  check(await miscOrder() === 'c_00000a,c_000001', 'the saved order must hold after the reorder lands');
  await page.locator('.card[data-cid="c_000001"] [name=fold]').click();
  state.challenges = state.challenges.filter(c => c.id !== 'c_00000a'); await page.evaluate(() => fetchState(true));
  // 删除题目的第二个确认决定是否携带 purgeDir=1，且必须指向正确的题目
  const deleteUrls = [];
  await page.route('**/api/challenges/**', async route => {
    const request = route.request();
    if (request.method() === 'DELETE') { deleteUrls.push(request.url()); return route.fulfill({ contentType: 'application/json', body: '{"ok":true}' }); }
    return route.fallback();
  });
  const deleteControl = page.locator('.card[data-cid="c_000001"] button[aria-label="删除题目"]');
  await page.evaluate(() => { window.__confirms = [true, true]; window.confirm = () => window.__confirms.shift() ?? false; });
  let deleteRequest = page.waitForRequest(request => request.method() === 'DELETE');
  await deleteControl.click();
  await deleteRequest; await page.waitForTimeout(50);
  check(deleteUrls.length === 1 && deleteUrls[0].includes('/api/challenges/c_000001') && deleteUrls[0].includes('purgeDir=1'),
    'accepting the disk-directory confirm must delete the right task with purgeDir=1');
  await page.evaluate(() => { window.__confirms = [true, false]; });
  deleteRequest = page.waitForRequest(request => request.method() === 'DELETE');
  await deleteControl.click();
  await deleteRequest; await page.waitForTimeout(50);
  check(deleteUrls.length === 2 && deleteUrls[1].includes('/api/challenges/c_000001') && !deleteUrls[1].includes('purgeDir'),
    'declining the disk-directory confirm must delete the right task without purgeDir');
  await page.unroute('**/api/challenges/**');
  check(pageErrors.length === 0, 'browser must have no uncaught errors: ' + pageErrors.join(', '));
  page.off('pageerror', onPageError);
  if (failures.length) throw new Error(failures.join('\n'));
  return { checks, failures };
}
