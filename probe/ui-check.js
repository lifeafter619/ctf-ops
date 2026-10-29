// Invoke with the existing Playwright page; all API traffic stays in this fixture.
async (page) => {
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
      attachments: [], mode: 'yolo', model: null, variantId: null, status: states[i], flag: states[i] === 'solved' ? 'flag{fixture_ok}' : null,
      turnActive: states[i] === 'running', timeline: [{ t: Date.now(), event: 'created', note: '' }], logTail: i === 1 ? 'Existing output\n' : '' })),
    variants: Object.fromEntries(boards.map(b => [b.id, [{ id: 'default', name: 'Default analysis' }, { id: 'local', name: 'Local analysis with a long label' }]])),
    config: { defaultModel: { providerId: 'fixture', modelId: 'fixture-model', reasoningLevel: 'high' }, defaultMode: 'yolo', maxConcurrent: 4,
      flagRegex: 'flag\\{[^}]+\\}', ringBufferKB: 128, port: 7891, zcodeCli: 'fixture', workspace: 'fixture', tokenMasked: 'test…test' },
    stats: { total: 6, running: 2, solved: 1 }, serverOk: true,
  };
  await page.unrouteAll({ behavior: 'wait' });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    let result = { ok: true };
    if (url.pathname === '/api/state') result = state;
    else if (url.pathname === '/api/models') result = { providers: [{ providerId: 'fixture', models: ['fixture-model'] }] };
    else if (url.pathname === '/api/templates') result = { global: 'Analyze {{title}}', byBoard: Object.fromEntries(boards.map(b => [b.id, [{ id: 'default', name: 'Default', body: '{{target}}' }]])) };
    else if (url.pathname.startsWith('/api/boards/') && request.method() === 'PUT') {
      const b = boards.find(x => x.id === url.pathname.split('/').pop()); Object.assign(b, request.postDataJSON()); result = { ok: true, board: b };
    } else if (/\/api\/challenges\/c_[a-f0-9]+$/.test(url.pathname) && request.method() === 'PUT') {
      const c = state.challenges.find(x => x.id === url.pathname.split('/').pop()); Object.assign(c, request.postDataJSON()); result = { ok: true, challenge: c };
    }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(result) });
    if (request.method() === 'PUT') await page.evaluate(() => handleSSE({ type: 'refresh' }));
  });
  await page.addInitScript(() => {
    localStorage.setItem('ops-token', 'fixture-token');
    localStorage.setItem('ops-theme', 'light');
    window.EventSource = class { close() {} };
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('http://127.0.0.1:7891/');
  await page.waitForSelector('.card');
  const identity = await page.evaluate(async () => { const c = ST.challenges[0]; await fetchState(); return ST.challenges[0] === c; });
  check(identity, 'state refresh must retain objects captured by card handlers');
  const focus = await page.evaluate(async () => {
    const input = document.querySelector('.card .ttl input'); input.focus();
    await fetchState(); return document.activeElement === input;
  });
  check(focus, 'state refresh must preserve the focused input');
  check(await page.locator('.qcard [name^="qf_"]').count() === 3, 'quick entry must render every custom field');
  const terminal = await page.evaluate(() => {
    const c = ST.challenges[1], t = ensureTerm(c); c.logTail = ''; t.items = []; t.inited = false;
    toggleTerm(c); termAppend(c, 'alpha'); termAppend(c, 'beta\nsecond'); termAppend(c, ' line');
    return [...els.get(c.id).querySelectorAll('.term-body .ln')].map(e => e.textContent).join('\n');
  });
  check(terminal === 'alphabeta\nsecond line', 'terminal must append every chunk to the correct line');
  const highlighted = await page.evaluate(() => {
    const line = makeLn('flag{<img src=x onerror=alert(1)>}');
    return line.textContent === 'flag{<img src=x onerror=alert(1)>}' && line.querySelectorAll('img').length === 0 && line.querySelectorAll('mark').length === 1;
  });
  check(highlighted, 'flag highlighting must escape markup without changing the text');
  await page.evaluate(() => handleSSE({ type: 'status', challengeId: ST.challenges[0].id, data: 'running', active: true }));
  check(await page.locator('#st-run').textContent() === '3', 'SSE status must update running statistics');
  await page.evaluate(() => handleSSE({ type: 'status', challengeId: ST.challenges[0].id, data: 'draft', active: false }));
  await page.locator('#btn-set').click();
  await page.locator('[data-tab="board"]').click();
  const visibility = page.locator('.boardrow .tbtn').first();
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
  check(pageErrors.length === 0, 'browser must have no uncaught errors: ' + pageErrors.join(', '));
  page.off('pageerror', onPageError);
  if (failures.length) throw new Error(failures.join('\n'));
  return { checks, failures };
}
