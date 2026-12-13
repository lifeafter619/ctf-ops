'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async page => {
  const context = await page.context().browser().newContext();
  const html = require('../web/page.cjs').renderPage(path.join(__dirname, '..'));
  const failures = [], errors = [], archives = [], dispatched = [];
  let checks = 0, archiveFailure = false, archiveGate = null, putGate = null, putCaptured = null;
  const check = (value, message) => { checks++; if (!value) failures.push(message); };
  const challenge = (id, title, contest, boardId = 'web', archived = false) => ({ id, title, contest, boardId, archived,
    dir: title, desc: '', extra: {}, attachments: [], status: 'draft', mode: 'yolo', timeline: [], logTail: '' });
  const state = {
    boards: [{ id: 'web', name: 'Web', fields: [], order: 1 }, { id: 'crypto', name: 'Crypto', fields: [], order: 2 }],
    challenges: [challenge('c_01', 'Alpha', 'Winter'), challenge('c_02', 'Beta', 'Winter', 'crypto'),
      challenge('c_03', 'Other', 'Summer', 'crypto'), challenge('c_04', 'Earlier', 'Winter', 'crypto', true),
      challenge('c_05', 'Legacy', undefined)],
    variants: { web: [], crypto: [] }, config: { workspace: 'fixture', defaultMode: 'yolo', maxConcurrent: 4, executors: [] }, serverOk: true,
  };
  Object.assign(state.challenges[0], { status: 'idle', sessionId: 'sess_alpha' });
  delete state.challenges[4].archived;
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    let result = { ok: true }, status = 200;
    if (url.pathname === '/api/state') result = state;
    else if (url.pathname === '/api/models') result = { providers: [] };
    else if (url.pathname === '/api/challenges/archive') {
      const body = req.postDataJSON(); archives.push(body);
      if (archiveGate) await archiveGate;
      if (archiveFailure) { status = 409; result = { error: 'fixture archive blocked' }; }
      else {
        const changed = state.challenges.filter(c => (body.id ? c.id === body.id : c.contest === body.contest) && !!c.archived !== body.archived);
        for (const c of changed) c.archived = body.archived;
        result.changed = changed.length;
      }
    } else if (url.pathname === '/api/challenges' && req.method() === 'POST') {
      const fields = req.postDataJSON(), c = { ...challenge('c_' + (state.challenges.length + 10).toString(16), fields.title, fields.contest), ...fields };
      state.challenges.push(c); result.challenge = c;
    } else if (url.pathname.startsWith('/api/challenges/')) {
      const c = state.challenges.find(c => c.id === url.pathname.split('/')[3]);
      if (url.pathname.endsWith('/dispatch')) { dispatched.push(c.id); c.status = 'running'; c.turnActive = true; }
      else if (req.method() === 'PUT') {
        Object.assign(c, req.postDataJSON()); result.challenge = structuredClone(c);
        if (putGate) { putCaptured?.(); await putGate; }
      }
    }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(result) });
  });
  try {
    const current = await context.newPage(); current.setDefaultTimeout(5000);
    current.on('pageerror', error => errors.push(error.message));
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.setViewportSize({ width: 1440, height: 1000 });
    await current.goto('http://archive.fixture/');
    await current.waitForFunction(() => !!ST);
    const card = id => current.locator(`.card[data-cid="${id}"]`);
    const visible = () => current.locator('.card:visible').count();
    const refresh = () => current.evaluate(() => fetchState(true));
    const waitArchive = (id, archived) => current.waitForFunction(({ id, archived }) => challengesById.get(id)?.archived === archived, { id, archived });
    check(await visible() === 4 && !await card('c_04').isVisible(), 'home hides archived tasks, including on initial load');
    check(await current.locator('#st-total').innerText() === '4', 'home statistics exclude archived tasks');
    check(await card('c_05').isVisible(), 'legacy records remain active and unassigned');
    await current.locator('#composer [name=title]').fill('unsaved composer');
    await card('c_01').locator('.feedrow input').fill('unsent follow-up');
    await card('c_01').locator('[name=archive]').click();
    await waitArchive('c_01', true);
    check(!await card('c_01').isVisible() && state.challenges[0].sessionId === 'sess_alpha', 'single archive hides the card and preserves its session');
    await current.locator('#task-view').selectOption('archived');
    check(await visible() === 2 && await card('c_01').isVisible(), 'archive view exposes archived tasks');
    check(await card('c_01').locator('[name=go]').isDisabled() && await card('c_01').locator('[name=send]').isDisabled(), 'archived tasks disable dispatch and feed');
    await card('c_01').locator('[name=archive]').click();
    await waitArchive('c_01', false);
    check(!await card('c_01').isVisible(), 'restored task leaves the archive view');
    await current.locator('#task-view').selectOption('active');
    check(await card('c_01').locator('.feedrow input').inputValue() === 'unsent follow-up', 'archive/restore retains unsent follow-up');
    check(await current.locator('#composer [name=title]').inputValue() === 'unsaved composer', 'archive/restore retains the composer draft');

    state.challenges[0].archived = true;
    state.challenges[0].pendingUploads = [{ id: 'u_pending', name: 'pending.bin', size: 10, offset: 0 }];
    await refresh(); await current.locator('#task-view').selectOption('archived');
    await card('c_01').locator('[name=archive]').click();
    await current.waitForFunction(() => !document.querySelector('.card[data-cid="c_01"] [name=archive]').hasAttribute('aria-busy'));
    check(!state.challenges[0].archived, 'pending attachments do not block restoring an archived card');
    state.challenges[0].archived = false; state.challenges[0].pendingUploads = [];
    await refresh(); await current.locator('#task-view').selectOption('active');

    let releaseArchive, releasePut;
    archiveGate = new Promise(resolve => releaseArchive = resolve);
    putGate = new Promise(resolve => releasePut = resolve);
    const captured = new Promise(resolve => putCaptured = resolve);
    await card('c_01').locator('[name=archive]').click();
    await card('c_01').locator('.det').click();
    await card('c_01').locator('[name=desc]').fill('edited during archive');
    await card('c_01').locator('[name=desc]').press('Tab');
    await captured;
    releaseArchive(); archiveGate = null; await waitArchive('c_01', true);
    releasePut(); putGate = null; putCaptured = null;
    await current.waitForFunction(() => !pendingEdits.has('c_01'));
    check(!await card('c_01').isVisible() && await card('c_01').locator('[name=go]').isDisabled(), 'late editing response cannot undo successful archive or enable dispatch');
    check(await current.evaluate(() => challengesById.get('c_01').archived) === true, 'latest archive state wins over stale edit response');
    state.challenges[0].archived = false; await refresh();

    state.challenges[3].pendingUploads = [{ id: 'u_existing', name: 'existing.bin', size: 10, offset: 0 }];
    await refresh();
    await current.locator('#task-contest').selectOption('contest:Winter');
    check(await visible() === 2, 'competition filter spans category boards');
    await current.locator('#task-search').fill('Alpha');
    check(await visible() === 1, 'search combines with competition filter');
    await current.locator('#contest-archive').click();
    await waitArchive('c_02', true);
    check(archives.at(-1).contest === 'Winter' && state.challenges.slice(0, 2).every(c => c.archived), 'whole competition archive includes tasks hidden by search');
    check(!state.challenges[2].archived, 'whole competition archive preserves other competitions');
    await current.locator('#task-view').selectOption('archived');
    await current.locator('#task-search').fill('');
    check(await visible() === 3, 'archive view filters by competition');
    await current.locator('#contest-archive').click();
    await waitArchive('c_02', false);
    check(state.challenges.filter(c => c.contest === 'Winter').every(c => !c.archived), 'whole competition restore includes previously individually archived tasks');
    state.challenges[3].pendingUploads = []; await refresh();
    check(await current.locator('#contest-archive').isDisabled(), 'empty group action is disabled after restore');
    await current.locator('#task-view').selectOption('active');
    archiveFailure = true;
    await current.locator('#contest-archive').click();
    await current.waitForFunction(() => document.querySelector('#toasts').textContent.includes('fixture archive blocked'));
    check(await visible() === 3 && !state.challenges[0].archived, 'failed group archive leaves all cards visible');
    check(await current.locator('#contest-archive').isEnabled(), 'failed archive can be retried'); archiveFailure = false;

    await current.locator('#filter-clear').click();
    await current.locator('#task-contest').selectOption('unassigned');
    check(await visible() === 1 && await card('c_05').isVisible(), 'unassigned filter finds legacy records');
    check(!await current.locator('#contest-archive').isVisible(), 'unassigned is not treated as a named competition');
    await current.locator('#filter-clear').click();
    check(await visible() === 1, 'clearing search preserves unassigned scope');
    await current.locator('#task-contest').selectOption('');
    await card('c_03').locator('.det').click();
    const hostileName = 'Final <A> & "B"';
    await card('c_03').locator('[name=contest]').fill(hostileName);
    await card('c_03').locator('[name=contest]').press('Tab');
    await current.waitForFunction(name => challengesById.get('c_03').contest === name, hostileName);
    check(await card('c_03').locator('.contest-label').innerText() === hostileName, 'settings save and display competition name literally');
    check(await current.locator('#contest-names option').evaluateAll(options => options.some(o => o.value === 'Final <A> & "B"')), 'new competition becomes reusable without HTML injection');
    await current.locator('#composer [name=contest]').fill('New event');
    await current.locator('#composer [name=title]').fill('Created');
    await current.locator('#composer [name=go]').click();
    await current.waitForFunction(() => ST.challenges.some(c => c.title === 'Created'));
    check(state.challenges.find(c => c.title === 'Created')?.contest === 'New event', 'creation saves selected competition');
    check(await current.locator('#composer [name=contest]').inputValue() === 'New event', 'competition stays selected for the next task');
    await current.locator('#composer .bulk summary').click();
    await current.locator('#composer [name=bulk]').fill('Imported one\nImported two');
    await current.locator('#composer [name=bulk-go]').click();
    await current.waitForFunction(() => !document.querySelector('#composer')._submitting);
    check(state.challenges.filter(c => c.title.startsWith('Imported')).every(c => c.contest === 'New event') && state.challenges.filter(c => c.title.startsWith('Imported')).length === 2, 'bulk import applies competition to every task');

    state.challenges[3].archived = true; await refresh();
    await current.locator('#task-contest').selectOption('contest:Winter');
    await current.locator('.col[data-bid="crypto"] .col-h .tbtn').click();
    await current.waitForFunction(() => challengesById.get('c_02').status === 'running');
    check(dispatched.join(',') === 'c_02', 'bulk dispatch excludes archived tasks and other competitions');
    check(await card('c_02').locator('[name=archive]').isDisabled(), 'running tasks cannot be archived from the card');

    await current.locator('#filter-clear').click();
    await card('c_01').locator('.tg').click();
    state.challenges[0].archived = true; await refresh();
    check(!await card('c_01').locator('dialog').evaluate(d => d.open) && !await card('c_01').isVisible(), 'external archive closes a stale output dialog and hides the card');
    await current.locator('#task-view').selectOption('archived');
    await current.locator('#task-contest').selectOption('contest:Winter');
    await current.evaluate(() => { document.querySelector('#toasts').replaceChildren(); document.querySelector('#entry').scrollTop = 0; document.querySelector('#boards').scrollTop = 0; });
    const out = path.join(__dirname, '..', 'output', 'maintenance-20261111-archive-contests'); fs.mkdirSync(out, { recursive: true });
    await current.screenshot({ path: path.join(out, 'archive-desktop.png') });
    await current.setViewportSize({ width: 390, height: 844 });
    await current.locator('#workspace-work').click();
    check(await current.locator('#task-view').isVisible() && await current.locator('#contest-archive').isVisible(), 'archive and group controls are available on mobile');
    check(await current.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'archive controls do not cause horizontal overflow');
    await current.screenshot({ path: path.join(out, 'archive-mobile.png') });
    await current.reload(); await current.waitForFunction(() => !!ST);
    check(await current.locator('#task-view').inputValue() === 'active' && !await card('c_01').isVisible(), 'page reload returns to home without exposing archived records');
    check(errors.length === 0, 'archive UI has no uncaught errors: ' + errors.join('; '));
  } finally { await context.close(); }
  return { checks, failures };
};
