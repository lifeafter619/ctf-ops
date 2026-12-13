'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async page => {
  const context = await page.context().browser().newContext({ timezoneId: 'Asia/Singapore' });
  const failures = [], errors = []; let checks = 0, history = [], historyOffset = 0;
  const check = (ok, message) => { checks++; if (!ok) failures.push(message); };
  const created = Date.parse('2026-11-10T17:24:00+08:00'), dispatched = Date.parse('2026-11-10T19:48:00+08:00');
  const fixture = { id: 'c_000001', title: 'Output fixture', dir: 'fixture', boardId: 'web', attachments: [],
    status: 'running', turnActive: true, sessionId: 'sess_fixture', dispatchedAt: dispatched, candidates: [],
    streamId: 'fixture-stream', logOffset: 0, logTail: '', timeline: [
      { t: created, event: 'created', note: '' },
      { t: created + 1000, event: 'dispatch-failed', note: 'session/create: project.remote-project-required' },
      { t: dispatched, event: 'dispatched', note: '' },
    ] };
  const state = { boards: [{ id: 'web', name: 'Web', fields: [] }], challenges: [fixture], variants: { web: [] },
    serverOk: true, config: { workspace: 'fixture', defaultModel: null, executors: [], maxConcurrent: 4 } };
  await context.route('**/*', route => {
    const pathname = new URL(route.request().url()).pathname;
    return route.fulfill({ contentType: pathname === '/' ? 'text/html' : 'application/json',
      body: pathname === '/' ? require('../web/page.cjs').renderPage(path.join(__dirname, '..'))
        : JSON.stringify(pathname === '/api/state' ? state : pathname.endsWith('/messages')
          ? { sessionId: fixture.sessionId, streamId: fixture.streamId, logOffset: historyOffset, messages: history } : { providers: [], ok: true }) });
  });
  try {
    const current = await context.newPage(); current.setDefaultTimeout(5000);
    current.on('pageerror', error => errors.push(error.message));
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.setViewportSize({ width: 1440, height: 900 });
    await current.goto('http://output.fixture/'); await current.waitForFunction(() => !!ST && els.size);
    const card = current.locator('.card'), trigger = card.locator('.tg');
    await card.locator('.tline summary').click();
    check((await card.locator('.tline').innerText()).includes('当前：运行中'), 'history must distinguish current running state');
    check((await card.locator('.tl-b').innerText()).includes('历史失败，后续已派发成功'), 'a later successful dispatch must explain the historical failure');
    check((await card.locator('.tl-b time').allTextContents()).every(text => text.includes('11-10')), 'history times must include dates');
    check(!await card.locator('.alertbar').isVisible(), 'a historical failure must not appear as a current alert');
    fixture.timeline[2].event = 'dispatch-uncertain';
    await current.evaluate(() => fetchState(true));
    check(!(await card.locator('.tl-b').innerText()).includes('后续已派发成功'), 'uncertain delivery must never be labeled a successful retry');
    fixture.timeline[2].event = 'dispatched';
    await current.evaluate(() => fetchState(true));
    await trigger.click();
    const dialog = card.locator('dialog.output-dialog');
    check(await dialog.count() === 1 && await dialog.isVisible(), 'live output must open a standalone modal');
    if (!await dialog.count()) return { checks, failures };
    const modalMove = await current.evaluate(() => {
      const c = ST.challenges[0];
      ST.boards.push({ id: 'misc', name: 'Misc', fields: [] }); c.boardId = 'misc'; syncBoards(); syncCards();
      const modal = els.get(c.id).querySelector('.output-dialog');
      const result = modal.open && modal.matches(':modal') && modal.contains(document.activeElement);
      c.boardId = 'web'; syncCards(); return result;
    });
    check(modalMove, 'moving a card must preserve output modality and focus');
    await current.evaluate(() => { fetchStateSoon = () => {}; });
    const messages = await current.evaluate(async () => {
      const c = ST.challenges[0]; let offset = 0;
      const send = (id, kind, data) => {
        handleSSE({ type: 'delta', challengeId: c.id, sessionId: c.sessionId, streamId: c.streamId, offset, data,
          message: { id, kind, t: Date.now() } }); offset += data.length;
      };
      send(0, 'assistant', 'First '); send(0, 'assistant', 'message\nsecond line');
      send(offset, 'user', 'Follow up');
      send(offset, 'assistant', '<img src=x onerror=alert(1)>Final message');
      await new Promise(requestAnimationFrame);
      const box = els.get(c.id).querySelector('.term-body');
      return { texts: [...box.querySelectorAll('.output-message .message-content')].map(n => n.textContent), images: box.querySelectorAll('img').length };
    });
    check(messages.texts.length === 3 && messages.texts[0] === 'First messagesecond line', 'deltas from one message must stay together and separate messages must have separate containers');
    check(messages.texts[1] === 'Follow up' && messages.texts[2].includes('Final message') && messages.images === 0, 'message kinds and untrusted text must be preserved safely');
    await current.evaluate(async () => {
      const c = ST.challenges[0], t = ensureTerm(c);
      handleSSE({ type: 'delta', challengeId: c.id, sessionId: c.sessionId, streamId: c.streamId, offset: t.offset, data: 'Research findings',
        message: { id: t.offset, kind: 'assistant', agent: { id: 'search-1', name: 'search', sessionId: 'sess_child' } } });
      await new Promise(requestAnimationFrame);
    });
    check((await dialog.locator('.message-head').allTextContents()).some(text => text.includes('子 Agent · search')), 'child public output must be labeled by its actual agent type');
    check(await dialog.locator('.output-message[data-agent="sess_child"]').count() === 1, 'child output must have its own visual container');
    await current.keyboard.press('Escape');
    await current.waitForFunction(() => !document.querySelector('.output-dialog').open && document.activeElement === document.querySelector('.tg'));
    check(!await dialog.isVisible() && await trigger.evaluate(n => n === document.activeElement), 'Escape must close output and restore button focus');
    await trigger.click();
    check(await dialog.locator('.output-message').count() === 4, 'reopening output must retain existing messages');
    await current.keyboard.press('Control+k');
    check(await dialog.evaluate(n => n.contains(document.activeElement)), 'global shortcuts must not steal focus from output');
    for (const width of [1440, 390]) {
      await current.setViewportSize({ width, height: 720 });
      const box = await dialog.boundingBox();
      check(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= 720, 'output dialog must fit desktop and mobile viewports');
    }
    await dialog.getByRole('button', { name: '关闭实时输出', exact: true }).click();
    fixture.status = 'review'; fixture.turnActive = false;
    fixture.candidates = [{ value: 'zzuctf{fixture}', sessionId: fixture.sessionId, verdict: 'pending' }];
    await current.evaluate(() => fetchState(true));
    check((await card.locator('.chip').innerText()).includes('待确认') && !(await card.innerText()).includes('未拿到 flag'), 'collected candidates must show review without claiming no flag');
    const mutations = [];
    current.on('request', r => { if (r.method() !== 'GET' && new URL(r.url()).pathname !== '/api/state') mutations.push(r.url()); });
    await card.locator('[name=ignore-candidate]').click();
    await current.evaluate(() => fetchState(true));
    check(!await card.locator('.candidate-row.pending').count() && await card.getAttribute('data-status') === 'idle', 'ignored candidate stays hidden after refresh');
    check(await current.evaluate(() => ST.challenges[0].status === 'review' && !needsAttention(ST.challenges[0]) && ST.challenges[0].candidates[0].verdict === 'pending'), 'ignoring only changes presentation');
    fixture.turnActive = true;
    await current.evaluate(() => fetchState(true));
    check(await card.getAttribute('data-status') === 'running', 'ignoring cannot stop an active turn');
    fixture.candidates.push({ ...fixture.candidates[0], value: 'zzuctf{other}' });
    await current.evaluate(() => fetchState(true));
    check(await card.locator('.candidate-row.pending').count() === 1 && await card.getAttribute('data-status') === 'review', 'new candidate still attracts attention');
    await card.locator('[name=restore-candidates]').click();
    check(await card.locator('.candidate-row.pending').count() === 2, 'restore reveals both pending candidates');
    check(!mutations.length, 'ignore and restore must not mutate server state: ' + mutations.join(', '));
    fixture.turnActive = false; fixture.candidates.pop();
    fixture.status = 'solved'; fixture.flag = fixture.candidates[0].value; fixture.candidates[0].verdict = 'correct';
    await current.evaluate(() => fetchState(true));
    await card.locator('[name=fold]').click();
    check(await card.locator('.flagbar:visible,.candidate-row.correct:visible').count() === 1, 'folded accepted results must display the flag once');
    check(await card.locator('.candidate-row.correct [name=incorrect]').isVisible(), 'the single accepted result must still allow correcting a mistaken verdict');
    await card.locator('[name=fold]').click();
    fixture.status = 'review'; fixture.flag = null; fixture.candidates[0].verdict = 'pending';
    await current.evaluate(() => fetchState(true));
    history = [{ id: 'first', text: 'Original first message' }, { id: 'last', text: 'FLAG: zzuctf{fixture}\n\nShort path' }];
    fixture.nativeSession = true;
    historyOffset = await current.evaluate(() => ensureTerm(ST.challenges[0]).offset) + 10;
    const rejectedAhead = await current.evaluate(async () => {
      const c = ST.challenges[0], t = ensureTerm(c), before = t.items;
      await loadTermHistory(c, t); return t.items === before;
    });
    check(rejectedAhead, 'history ahead of the local stream must not be installed with an older offset');
    historyOffset -= 10;
    await current.evaluate(async () => {
      await fetchState(true); const c = ST.challenges[0], t = ensureTerm(c);
      t.items = [{ k: 'text', s: 'old joined log' }]; t.inited = false;
    });
    await current.setViewportSize({ width: 1440, height: 900 });
    await trigger.click();
    await current.waitForFunction(() => !ensureTerm(ST.challenges[0]).historyLoading);
    await current.waitForFunction(() => document.querySelector('.message-content')?.textContent === 'Original first message');
    check(await dialog.locator('.output-message').count() === 2, 'opening old native logs must restore original assistant message boundaries');
    await current.screenshot({ path: path.join(__dirname, '../output/maintenance-20261110-message-view/output-desktop.png') });
    const longOutput = await current.evaluate(async () => {
      const c = ST.challenges[0], t = ensureTerm(c);
      const data = 'Retained output fixture '.repeat(8000) + '\nLatest output tail';
      receiveDelta(c, { streamId: t.streamId, offset: t.offset, data, message: { id: t.offset, kind: 'assistant' } });
      await new Promise(requestAnimationFrame);
      return { offset: t.offset, rendered: els.get(c.id).querySelector('.term-body').textContent.length };
    });
    await dialog.getByRole('button', { name: '关闭实时输出', exact: true }).click();
    await current.waitForFunction(() => !ensureTerm(ST.challenges[0]).open);
    const closedOutput = await current.evaluate(() => {
      const c = ST.challenges[0], t = ensureTerm(c);
      return { retained: t.items.reduce((n, item) => n + termItemSize(item), 0),
        rendered: els.get(c.id).querySelector('.term-body').textContent.length, cap: CLOSED_TERM_CAP, offset: t.offset };
    });
    check(longOutput.rendered > closedOutput.cap && closedOutput.retained <= closedOutput.cap,
      'closing long output must exercise the smaller closed buffer');
    check(closedOutput.rendered <= closedOutput.cap && closedOutput.offset === longOutput.offset,
      'closing long output must release discarded DOM text without changing the stream offset: ' + JSON.stringify(closedOutput));
    await trigger.click();
    const reopenedOutput = await current.evaluate(async () => {
      const c = ST.challenges[0], t = ensureTerm(c), box = els.get(c.id).querySelector('.term-body');
      const restored = box.textContent.endsWith('Latest output tail');
      receiveDelta(c, { streamId: t.streamId, offset: t.offset, data: '-continued', message: t.items.at(-1).message });
      await new Promise(requestAnimationFrame);
      return { restored, continued: box.textContent.endsWith('Latest output tail-continued'), offset: t.offset };
    });
    check(reopenedOutput.restored && reopenedOutput.continued && reopenedOutput.offset === longOutput.offset + '-continued'.length,
      'reopening trimmed output must restore the recent tail and append the next delta exactly once');
    const readingPosition = await current.evaluate(() => {
      const box = els.get(ST.challenges[0].id).querySelector('.term-body');
      box.scrollTop = 60; box.dispatchEvent(new Event('scroll'));
      return box.scrollTop;
    });
    await dialog.getByRole('button', { name: '关闭实时输出', exact: true }).click();
    await current.waitForFunction(() => !ensureTerm(ST.challenges[0]).open);
    await trigger.click();
    const resumedReading = await current.evaluate(() => ({ follow: ensureTerm(ST.challenges[0]).follow,
      scroll: els.get(ST.challenges[0].id).querySelector('.term-body').scrollTop }));
    check(readingPosition > 0 && resumedReading.scroll === readingPosition && !resumedReading.follow,
      'closing without trimming must preserve the reading position and paused follow mode');
    const replacedStream = await current.evaluate(() => {
      const c = ST.challenges[0], t = ensureTerm(c);
      const oldText = t.r.content.textContent.length;
      receiveDelta(c, { streamId: 'replacement-stream', offset: 0, data: 'New stream tail', message: { id: 0, kind: 'assistant' } });
      els.get(c.id).querySelector('[name=close-output]').click();
      return oldText;
    });
    await current.waitForFunction(() => !ensureTerm(ST.challenges[0]).open);
    const discardedRenderer = await current.evaluate(() => {
      const t = ensureTerm(ST.challenges[0]);
      return { rendered: t.r?.content?.textContent.length || 0, offset: t.offset, tail: t.items.at(-1).s };
    });
    check(replacedStream > 10000 && discardedRenderer.rendered === 0 && discardedRenderer.tail === 'New stream tail',
      'closing before the new stream renders must release the old renderer reference: ' + JSON.stringify(discardedRenderer));
    await trigger.click();
    check(await dialog.locator('.message-content').textContent() === 'New stream tail',
      'reopening after stream replacement must render only the new stream');
    fixture.status = 'draft'; fixture.turnActive = false;
    await current.evaluate(() => fetchState(true));
    check(!await dialog.isVisible() && !await dialog.evaluate(n => n.matches(':modal')), 'dispatch rollback to draft must close output before hiding the card controls');
    Object.assign(fixture, { status: 'failed', turnActive: false, flag: null, candidates: [],
      alert: { event: 'turn-failed', note: 'Model request failed.', t: 999 }, executor: 'srv', remoteSession: { native: true },
      failureCounts: { turn: 2, pull: 1 }, artifactFailure: { event: 'artifacts-pull-failed', note: 'unpack failed' } });
    state.config.executors = [{ id: 'srv', engines: ['zcode'], remoteRoot: '/srv' }];
    state.executors = [{ id: 'srv', restartRequired: true }];
    await current.evaluate(() => fetchState(true));
    check(await card.locator('[name=go]').isDisabled() && await card.locator('[name=pull-artifacts]').isDisabled(), 'restart requirement prevents dispatch and pull');
    state.executors[0] = { id: 'srv', ok: true };
    await current.evaluate(() => fetchState(true));
    await current.locator('#contest-report').click();
    check((await current.locator('#report-content').innerText()).includes('回合失败 2 次'), 'report uses retained event counts');
    await current.locator('#report-close').click();
    mutations.length = 0;
    const pull = current.waitForRequest(r => r.url().endsWith('/pull-artifacts'));
    await card.locator('[name=pull-artifacts]').click();
    check((await pull).postDataJSON().sessionId === fixture.sessionId, 'pull must specify current session');
    check(mutations.length === 1 && mutations[0].endsWith('/pull-artifacts'), 'pull does not dispatch, feed or judge');
    const request = current.waitForRequest(r => r.url().endsWith('/message'));
    await card.locator('[name=resume-turn]').click();
    const resume = (await request).postDataJSON();
    check(resume.sessionId === fixture.sessionId && resume.alertAt === 999 && !mutations.some(url => url.endsWith('/stop')), 'resume only targets failed turn');
    fixture.status = 'idle';
    await current.evaluate(() => fetchState(true)); await trigger.click();
    await current.evaluate(() => showBoot());
    await current.evaluate(() => new Promise(resolve => setTimeout(resolve, 30)));
    check(await current.locator('#boot-token').evaluate(n => n === document.activeElement), 'authentication expiry must keep focus in the token prompt after closing output');
    check(errors.length === 0, 'browser errors: ' + errors.join('; '));
    return { checks, failures };
  } finally { await context.close(); }
};
