'use strict';
const path = require('node:path');
module.exports = async page => {
  const context = await page.context().browser().newContext({ timezoneId: 'America/New_York' }), failures = [], errors = [], approvals = [];
  let checks = 0; const check = (ok, message) => { checks++; if (!ok) failures.push(message); };
  const expiresAt = Date.parse('2026-11-01T06:30:37.421Z');
  const p = { materials: 'ready', target: { kind: 'dynamic', state: 'stopped', expiresAt } };
  const card = (id, title, attachments, phases) => ({ id, title, boardId: 'web', desc: '', extra: {}, dir: title, attachments, status: 'draft', timeline: [], preparation: p, preparationState: { phases, reasons: ['等待靶机'] } });
  const state = { boards: [{ id: 'web', name: 'Web', fields: [{ key: 'target', label: '靶机' }] }], variants: { web: [] }, contests: [], serverOk: true,
    config: { workspace: 'fixture', executors: [], maxConcurrent: 2, defaultMode: 'yolo', dispatchRouting: { default: 'local', byBoard: {}, contests: {} } },
    challenges: [card('c_01', 'attachment fixture', [{ origName: 'a.zip', diskPath: 'a.zip', size: 1 }], ['analysis']), card('c_02', 'black box', [], [])] };
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()); let data = { ok: true };
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: require('../web/page.cjs').renderPage(path.join(__dirname, '..')) });
    if (url.pathname === '/api/state') data = state;
    if (url.pathname === '/api/models') data = { providers: [] };
    if (url.pathname.endsWith('/approve') && req.method() === 'POST') { approvals.push(req.postDataJSON()); const c = state.challenges.find(c => url.pathname.includes(c.id)); c.status = 'running'; c.turnActive = true; }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(data) });
  });
  try {
    const current = await context.newPage(); current.on('pageerror', e => errors.push(e.message)); current.setDefaultTimeout(5000);
    await current.addInitScript(() => { localStorage.setItem('ops-token', 'fixture'); sessionStorage.setItem('ops-contest-asked', '1'); window.EventSource = class { close() {} }; });
    await current.goto('http://preparation.fixture/'); await current.waitForFunction(() => !!ST);
    const one = current.locator('[data-cid="c_01"]'), two = current.locator('[data-cid="c_02"]');
    await one.locator('.preparation summary').click(); await two.locator('.preparation summary').click();
    check(await one.locator('[name=approve-analysis]').isEnabled(), 'attachment phase available');
    check(await one.locator('[name=approve-full]').isDisabled(), 'full phase waits for target');
    check(await two.locator('[name=approve-analysis]').isDisabled() && await two.locator('[name=approve-full]').isDisabled(), 'black box consumes no solver');
    check(await one.locator('[name=go]').isHidden(), 'managed card uses phase approval');
    const save = current.waitForRequest(req => req.method() === 'PUT' && req.url().endsWith('/api/challenges/c_01'));
    await one.locator('[name=save-preparation]').click();
    check((await save).postDataJSON().preparation.target.expiresAt === expiresAt, 'saving other fields preserves the exact imported expiry');
    await one.locator('[name=approve-analysis]').click(); await current.waitForFunction(() => ST.challenges[0].status === 'running');
    check(approvals.length === 1 && approvals[0].phase === 'analysis' && approvals[0].start, 'approval sends selected phase exactly once');
    check(await one.locator('[name=approve-full]').isDisabled(), 'running task cannot approve another phase');
    await current.evaluate(() => {
      const card = challengesById.get('c_02');
      card.preparation.target.expiresAt = Number.MAX_SAFE_INTEGER;
      refreshCardShell(card);
    });
    check(await two.locator('[name=expires]').inputValue() === '', 'old out-of-range expiry can be corrected in the form');
    check(errors.length === 0, errors.join('; ')); return { checks, failures };
  } finally { await context.close(); }
};
