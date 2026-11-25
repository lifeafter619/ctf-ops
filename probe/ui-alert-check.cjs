'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async page => {
  const context = await page.context().browser().newContext();
  const html = require('../web/page.cjs').renderPage(path.join(__dirname, '..'));
  const failures = [], errors = [];
  let checks = 0;
  const check = (value, message) => { checks++; if (!value) failures.push(message); };
  const fixture = { id: 'c_000001', title: 'Alert fixture', boardId: 'web', dir: 'alert-fixture',
    desc: '', url: '', extra: {}, attachments: [], timeline: [], status: 'running', turnActive: true,
    mode: 'yolo', model: null, sessionId: 'sess_fixture', alert: null, stall: null, candidates: [], logTail: '' };
  const state = {
    boards: [{ id: 'web', name: 'Web', fields: [], order: 1 }], challenges: [fixture], variants: { web: [] },
    config: { workspace: 'fixture', defaultModel: null, defaultMode: 'yolo', executors: [] }, serverOk: true,
  };
  await context.route('**/*', route => {
    const pathname = new URL(route.request().url()).pathname;
    return route.fulfill({ contentType: pathname === '/' ? 'text/html' : 'application/json',
      body: pathname === '/' ? html : JSON.stringify(pathname === '/api/state' ? state : { providers: [], ok: true }) });
  });
  try {
    const current = await context.newPage();
    current.on('pageerror', error => errors.push(error.message));
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.goto('http://alert.fixture/');
    await current.waitForFunction(() => !!ST && !!els.get('c_000001'));
    const alerts = await current.evaluate(async () => {
      const savedApi = api, savedSoon = fetchStateSoon, savedNotify = notify;
      fetchStateSoon = () => {};
      const c = challengesById.get('c_000001'), card = els.get(c.id), results = {};
      const frame = () => new Promise(requestAnimationFrame);
      const status = (value, active, alert = null, sessionId = c.sessionId) =>
        handleSSE({ type: 'status', challengeId: c.id, sessionId, data: value, active, alert });
      const stalled = data => handleSSE({ type: 'stall', challengeId: c.id, data });
      const permission = () => ({ kind: 'permission', since: Date.now() - 180000 });
      try {
        $('#task-status').value = 'attention'; applyTaskFilters();
        results.initiallyHidden = card.hidden;
        stalled(permission()); await frame();
        results.permissionVisible = !card.hidden && $('#filter-count').textContent === '显示 1 / 1';
        stalled(null); await frame();
        results.clearedHidden = card.hidden && $('#filter-count').textContent === '显示 0 / 1';

        $('#task-status').value = ''; applyTaskFilters(); delete c._stallNotified;
        let notices = 0; notify = () => { notices++; };
        stalled(permission()); stalled(null); stalled(permission());
        results.withinTurn = notices;
        status('idle', false); status('running', true); stalled(permission());
        results.nextTurn = notices;
        status('running', true, null, 'sess_replacement'); stalled(permission());
        results.newSession = notices;
        api = async () => {
          const snapshot = structuredClone(ST);
          Object.assign(snapshot.challenges[0], { status: 'idle', turnActive: false, stall: null });
          return snapshot;
        };
        await loadState(liveRevision);
        status('running', true); stalled(permission()); results.recoveredTurn = notices;

        for (const kind of ['alert', 'stall']) {
          status('running', true); c.alert = null; c.stall = null;
          let reply;
          const stale = structuredClone(c), pendingReply = new Promise(resolve => { reply = resolve; });
          api = async method => method === 'PUT' ? pendingReply : structuredClone(ST);
          const pending = writeField(c, { desc: 'edited text' }, new Map());
          if (kind === 'alert') status('failed', false, { event: 'turn-failed', note: 'fixture failure', t: 10 });
          else stalled(permission());
          await loadState(liveRevision);
          reply({ challenge: { ...stale, desc: 'edited text' } }); await pending;
          results[kind + 'Preserved'] = kind === 'alert' ? c.alert?.t === 10 : c.stall?.kind === 'permission';
        }

        status('failed', false, { event: 'turn-failed', note: 'dismiss fixture', t: 20 });
        $('#task-status').value = 'attention'; applyTaskFilters();
        let reply, requestBody, snapshotReply;
        api = async (method, path, body) => method === 'PUT'
          ? new Promise(resolve => { requestBody = body; reply = resolve; })
          : new Promise(resolve => { snapshotReply = resolve; });
        const stale = structuredClone(ST), pendingDismiss = dismissAlert(c);
        await frame(); results.dismissHidden = card.hidden;
        const pendingSnapshot = loadState(liveRevision);
        reply({ ok: true }); await pendingDismiss;
        snapshotReply(stale); await pendingSnapshot;
        results.dismissIdentity = requestBody.alert === null && requestBody.alertAt === 20;
        results.dismissSnapshotSafe = c.alert === null;

        status('failed', false, { event: 'turn-failed', note: 'older failure', t: 30 });
        const earlier = dismissAlert(c);
        status('failed', false, { event: 'turn-failed', note: 'newer failure', t: 31 });
        reply({ ok: true }); await earlier;
        results.newerAlertPreserved = c.alert?.t === 31;

        api = async method => method === 'PUT' ? new Promise(resolve => { reply = resolve; }) : {
          ...structuredClone(ST), challenges: [{ ...structuredClone(c), alert: { event: 'turn-failed', note: 'snapshot failure', t: 32 } }],
        };
        const snapshotDismiss = dismissAlert(c);
        await loadState(liveRevision); reply({ ok: true }); await snapshotDismiss;
        results.newerSnapshotAlertPreserved = c.alert?.t === 32;

        status('failed', false, { event: 'turn-failed', note: 'failed dismiss fixture', t: 34 });
        let reject;
        api = async () => new Promise((resolve, failure) => { reject = failure; });
        const failedDismiss = dismissAlert(c);
        status('running', true);
        reject(new Error('fixture request failed')); await failedDismiss;
        results.newTurnNotRestored = c.alert === null;

        status('failed', false, { event: 'turn-failed', note: 'snapshot turn fixture', t: 35 });
        api = async method => method === 'PUT' ? new Promise((resolve, failure) => { reject = failure; }) : {
          ...structuredClone(ST), challenges: [{ ...structuredClone(c), status: 'running', turnActive: true, alert: null }],
        };
        const snapshotTurn = dismissAlert(c);
        await loadState(liveRevision); reject(new Error('fixture request failed')); await snapshotTurn;
        results.snapshotTurnNotRestored = c.alert === null;

        status('failed', false, { event: 'turn-failed', note: 'retry failure', t: 40 });
        const restore = dismissAlert(c);
        reject(new Error('fixture request failed')); await restore; await frame();
        results.failedDismissRestored = c.alert?.t === 40 && !card.hidden;
      } finally { api = savedApi; fetchStateSoon = savedSoon; notify = savedNotify; }
      return results;
    });
    check(alerts.initiallyHidden, 'the attention filter must initially hide a running task without a stall');
    check(alerts.permissionVisible, 'a permission stall must immediately enter the attention filter');
    check(alerts.clearedHidden, 'clearing a permission stall must remove it from the attention filter');
    check(alerts.withinTurn === 1, 'repeated permission stalls in one turn must notify only once');
    check(alerts.nextTurn === 2, 'a later turn in the same session must notify on its first permission stall');
    check(alerts.newSession === 3, 'a replacement session must notify on its first permission stall');
    check(alerts.recoveredTurn === 4, 'a completed turn recovered by a state snapshot must reset stall notification deduplication');
    check(alerts.alertPreserved, 'a late edit response must preserve a newer stop alert');
    check(alerts.stallPreserved, 'a late edit response must preserve a newer permission stall');
    check(alerts.dismissHidden, 'dismissing an alert must remove the card from the attention filter');
    check(alerts.dismissIdentity, 'dismissal must send the timestamp of the alert the operator acknowledged');
    check(alerts.dismissSnapshotSafe, 'a state read begun during dismissal must not resurrect the acknowledged alert');
    check(alerts.newerAlertPreserved, 'an older dismissal response must preserve a newer alert');
    check(alerts.newerSnapshotAlertPreserved, 'an older dismissal response must preserve a newer alert recovered from a snapshot');
    check(alerts.newTurnNotRestored, 'a failed dismissal must not restore an old alert after a new turn starts');
    check(alerts.snapshotTurnNotRestored, 'a failed dismissal must not restore an old alert after a snapshot recovers a new turn');
    check(alerts.failedDismissRestored, 'a failed dismissal without newer activity must restore the alert and filtered card');

    state.challenges = Array.from({ length: 200 }, (_, i) => ({ ...fixture,
      id: 'c_' + (i + 1).toString(16).padStart(6, '0'), sessionId: 'sess_profile_' + i, status: 'idle', turnActive: false }));
    await current.evaluate(async () => { $('#task-status').value = ''; await fetchState(true); });
    const profile = await current.evaluate(async () => {
      const savedStats = updateStats, savedFilters = applyTaskFilters, savedSoon = fetchStateSoon;
      let statsCalls = 0, filterCalls = 0, statsMs = 0, filterMs = 0, controlsImmediate = true, countImmediate = true;
      updateStats = () => { statsCalls++; const start = performance.now(); savedStats(); statsMs += performance.now() - start; };
      applyTaskFilters = () => { filterCalls++; const start = performance.now(); savedFilters(); filterMs += performance.now() - start; };
      fetchStateSoon = () => {};
      try {
        const start = performance.now();
        for (const c of ST.challenges.slice(0, 64)) {
          handleSSE({ type: 'status', challengeId: c.id, sessionId: c.sessionId, data: 'running', active: true, alert: null });
          controlsImmediate &&= els.get(c.id).querySelector('[name=stop]').style.display !== 'none';
          if (c.id === ST.challenges[0].id) countImmediate &&= $('#st-run').textContent === '1';
        }
        const burstMs = performance.now() - start;
        await new Promise(requestAnimationFrame);
        return { statsCalls, filterCalls, statsMs, filterMs, burstMs, controlsImmediate, countImmediate,
          countCorrect: $('#st-run').textContent === '64' };
      } finally { updateStats = savedStats; applyTaskFilters = savedFilters; fetchStateSoon = savedSoon; }
    });
    check(profile.controlsImmediate, 'status events must update card buttons before the next animation frame');
    check(profile.countImmediate, 'the first status event must update running statistics synchronously');
    check(profile.countCorrect, 'the next frame must show the final running count for the whole event burst');
    check(profile.statsCalls === 2 && profile.filterCalls === 1, 'a status burst must refresh counters at most twice and filters once per frame');
    const background = await current.evaluate(() => {
      const savedSoon = fetchStateSoon; fetchStateSoon = () => {};
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      try {
        const c = ST.challenges[0];
        handleSSE({ type: 'status', challengeId: c.id, data: 'failed', active: false,
          alert: { event: 'turn-failed', note: 'background fixture', t: 50 } });
        return document.title.startsWith('(1)');
      } finally { delete document.hidden; fetchStateSoon = savedSoon; }
    });
    check(background, 'background tabs must update their attention title without waiting for an animation frame');
    const logs = await current.evaluate(async () => {
      const c = ST.challenges[0], t = ensureTerm(c), originalApi = api, originalSoon = fetchStateSoon;
      const result = {};
      fetchStateSoon = () => {};
      try {
        Object.assign(c, { streamId: 'disk-one', logOffset: 6, logTail: 'first\n' }); syncTermSnapshot(c);
        Object.assign(c, { logTail: '' }); syncTermSnapshot(c);
        result.unchanged = t.items.map(item => item.s || '').join('') === 'first\n';
        Object.assign(c, { streamId: 'disk-two', logOffset: 7, logTail: 'second\n' }); syncTermSnapshot(c);
        result.changed = t.items.map(item => item.s || '').join('') === 'second\n';
        Object.assign(c, { streamId: 'disk-missing', logOffset: 0, logTail: '' }); syncTermSnapshot(c);
        result.missing = t.items.length === 0;
        receiveDelta(c, { streamId: 'live-one', offset: 0, data: 'live\n', sessionId: c.sessionId });
        result.live = t.streamId === 'live-one' && t.offset === 5 && t.items[0].s === 'live\n';
        const added = [];
        for (let i = 0; i < 1000; i++) {
          const id = 'c_known_' + i; added.push(id);
          challengesById.set(id, { id }); terms.set(id, { items: [{ k: 'text', s: 'tail' }], streamId: 'disk-known', offset: 4 });
        }
        result.knownCount = knownLogs().split(',').length;
        api = async (method, url, body) => {
          result.request = method === 'POST' && url === '/api/state' && body.have.includes('c_known_999~disk-known~4');
          return JSON.parse(JSON.stringify(ST));
        };
        await loadState(liveRevision);
        for (const id of added) { challengesById.delete(id); terms.delete(id); }
      } finally { api = originalApi; fetchStateSoon = originalSoon; }
      return result;
    });
    check(logs.unchanged && logs.changed && logs.missing && logs.live, 'disk revision changes and subsequent live streams must preserve the correct terminal text');
    check(logs.knownCount >= 1000 && logs.request, 'large known-log lists must use a POST body instead of overflowing headers');
    // 运行中的卡片要能区分「没出文字但在干活」和「什么事件都没有」:奇安信杯决赛-ColdChain 盯了 16 分钟看不出死活
    const beatLabels = await current.evaluate(async () => {
      const c = ST.challenges[0], card = els.get(c.id), node = card.querySelector('.card-h .beat');
      const originalApi = api, originalSoon = fetchStateSoon;
      fetchStateSoon = () => {};
      const label = () => { updateBeat(c, card); return node.textContent + (node.classList.contains('quiet') ? '!' : ''); };
      const result = {};
      try {
        handleSSE({ type: 'status', challengeId: c.id, sessionId: c.sessionId, data: 'running', active: true, alert: null });
        handleSSE({ type: 'delta', challengeId: c.id, sessionId: c.sessionId, streamId: 'live-one', offset: 5, data: 'x' });
        result.streaming = label();                                      // 文字在出:不需要提示
        beats.get(c.id).textAt = Date.now() - 9000;
        handleSSE({ type: 'alive', challengeId: c.id });
        result.working = label();                                        // 有工具/推理事件但没文字
        beats.get(c.id).at = Date.now() - 35000; result.silent = label();
        beats.get(c.id).at = Date.now() - 185000; result.long = label();
        // 整页刷新后以服务端给的「已安静多久」为准,而且不把它留在卡片对象上(否则每次刷新都触发卡片重绘)
        beats.delete(c.id);
        api = async () => { const next = JSON.parse(JSON.stringify(ST)); next.challenges[0].quietMs = 125000; return next; };
        await loadState(liveRevision);
        result.restored = label(); result.kept = 'quietMs' in ST.challenges[0];
        handleSSE({ type: 'alive', challengeId: c.id }); result.revived = label() !== result.restored;
        // 最后一条事件是文字、之后再无动静:状态刷新给出的时刻略晚于页面记下的(请求比 SSE 慢),不能因此显示「处理中」
        const lastText = Date.now() - 10000;
        Object.assign(beats.get(c.id), { at: lastText, textAt: lastText });
        api = async () => { const next = JSON.parse(JSON.stringify(ST)); next.challenges[0].quietMs = 9500; return next; };
        await loadState(liveRevision);
        result.afterText = label();
        handleSSE({ type: 'status', challengeId: c.id, sessionId: c.sessionId, data: 'idle', active: false, alert: null });
        result.stopped = label();
      } finally { api = originalApi; fetchStateSoon = originalSoon; }
      return result;
    });
    check(beatLabels.streaming === '' && beatLabels.working === '处理中' && beatLabels.silent === '静默 30 秒' && beatLabels.long === '静默 3 分钟!',
      'a running card must tell working-without-text from total silence: ' + JSON.stringify(beatLabels));
    check(beatLabels.restored === '静默 2 分钟!' && beatLabels.kept === false && beatLabels.revived && beatLabels.stopped === '' && beatLabels.afterText === '',
      'the quiet time must survive a page refresh, reset on the next event and disappear when the turn ends: ' + JSON.stringify(beatLabels));
    check(errors.length === 0, 'alert checks must not cause uncaught page errors: ' + errors.join('; '));
    return { checks, failures, profile };
  } finally { await context.close(); }
};
