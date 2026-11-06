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

    const specialFields = JSON.parse(await current.evaluate(async () => {
      const board = ST.boards[0], previousFields = board.fields, original = window.fetch;
      const keys = ['constructor', '__proto__'], created = [], updated = [];
      const challenge = ST.challenges[0], previousChallenge = { ...challenge }, destination = ST.boards[1];
      const destinationFields = destination.fields, originalPrompt = window.prompt;
      let transferred, prompts = 0;
      board.fields = keys.map(key => ({ key, label: key }));
      let uploads = 0;
      window.fetch = (url, options) => {
        if (url === '/api/challenges' && options.method === 'POST') {
          created.push(JSON.parse(options.body));
          return Promise.resolve(new Response(JSON.stringify({ challenge: { id: 'c_ffffff' } })));
        }
        if (url === '/api/challenges/c_ffffff' && options.method === 'PUT') {
          updated.push(JSON.parse(options.body));
          return Promise.resolve(new Response('{"ok":true}'));
        }
        if (url === '/api/challenges/c_ffffff/attachments') {
          return Promise.resolve(new Response('{"error":"fixture upload failure"}', { status: ++uploads === 1 ? 500 : 200 }));
        }
        if (url === '/api/challenges/' + challenge.id && options.method === 'PUT') {
          transferred = JSON.parse(options.body);
          return Promise.resolve(new Response(JSON.stringify({ challenge: { ...challenge, ...transferred } })));
        }
        return original(url, options);
      };
      try {
        syncCards();
        const empty = keys.every(key => els.get(ST.challenges[0].id).querySelector(`[name="x_${key}"]`).value === '');
        const single = document.createElement('div'); renderSingleForm(single, board.id, board);
        single.querySelector('[name=title]').value = 'Single special fields';
        for (const key of keys) single.querySelector(`[name="x_${key}"]`).value = 'single-' + key;
        await single.querySelector('[name=ok]').onclick();
        const quick = buildQuickCard(board);
        quick.querySelector('[name=title]').value = 'Quick special fields';
        for (const key of keys) quick.querySelector(`[name="qf_${key}"]`).value = 'quick-' + key;
        qAddFiles(quick, [new File(['fixture'], 'source.txt')]);
        await qSubmit(quick, board);
        quick.querySelector('[name="qf___proto__"]').value = 'retry-proto';
        await qSubmit(quick, board);
        destination.fields = keys.map(key => ({ key, label: key, required: true }));
        window.prompt = () => { prompts++; return 'transfer-value'; };
        const select = els.get(challenge.id).querySelector('.detail [name=board]'); select.value = destination.id;
        await select.onchange({ target: select });
        return JSON.stringify({ empty, single: created[0]?.extra, quick: created[1]?.extra, retry: updated[0]?.extra, prompts, transferred });
      } finally {
        window.fetch = original; window.prompt = originalPrompt; board.fields = previousFields;
        destination.fields = destinationFields; Object.assign(challenge, previousChallenge); syncCards();
      }
    }));
    check(specialFields.empty, 'missing custom fields must display empty values instead of inherited prototype properties');
    check(specialFields.single?.constructor === 'single-constructor' && specialFields.single?.['__proto__'] === 'single-__proto__', 'single entry must submit prototype-named fields as ordinary own properties');
    check(specialFields.quick?.constructor === 'quick-constructor' && specialFields.quick?.['__proto__'] === 'quick-__proto__', 'quick entry must submit prototype-named fields as ordinary own properties');
    check(specialFields.retry?.['__proto__'] === 'retry-proto', 'retrying an upload must preserve edits to prototype-named fields');
    check(specialFields.prompts === 2 && specialFields.transferred?.extra?.['__proto__'] === 'transfer-value', 'board transfers must collect missing required prototype-named fields');

    const attachmentFlow = await current.evaluate(async () => {
      const c = ST.challenges[0], card = els.get(c.id), original = window.fetch;
      const calls = [], releases = [];
      const response = (status = 200) => new Response(JSON.stringify(status === 200 ? { ok: true } : { error: 'fixture upload failed' }), { status });
      window.fetch = (url, options) => {
        if (url === '/api/challenges/' + c.id + '/attachments') {
          calls.push(decodeURIComponent(options.headers['X-File-Name']));
          return new Promise(resolve => releases.push(resolve));
        }
        return original(url, options);
      };
      try {
        const task = uploadFiles(c, [new File(['first'], 'one.zip'), new File(['second'], 'two.zip')]);
        const blocked = card.querySelector('[name=go]').disabled;
        let guarded = false;
        try { await waitForEdits(c); } catch { guarded = true; }
        releases.shift()(response());
        while (calls.length < 2) await new Promise(resolve => setTimeout(resolve, 0));
        await fetchState(true);
        const stillBlocked = card.querySelector('[name=go]').disabled;
        releases.shift()(response(503)); await task;
        const retry = card.querySelector('[name=retry-upload]');
        const failedVisible = card.textContent.includes('two.zip') && !!retry;
        if (retry) retry.focus();
        await fetchState(true);
        const retryFocus = !!retry && document.activeElement === retry && retry.isConnected;
        let failedGuarded = false;
        try { await waitForEdits(c); } catch { failedGuarded = true; }
        if (retry) {
          const pending = retry.onclick();
          while (calls.length < 3) await new Promise(resolve => setTimeout(resolve, 0));
          releases.shift()(response()); await pending;
        }
        return { blocked, guarded, stillBlocked, failedVisible, failedGuarded, retryFocus,
          retried: calls.join() === 'one.zip,two.zip,two.zip', enabled: !card.querySelector('[name=go]').disabled };
      } finally { window.fetch = original; }
    });
    check(attachmentFlow.blocked && attachmentFlow.guarded && attachmentFlow.stillBlocked, 'an entire attachment batch must block individual and board-wide dispatch across state refreshes');
    check(attachmentFlow.failedVisible && attachmentFlow.failedGuarded, 'failed card uploads must retain files for retry and prevent dispatch with missing attachments');
    check(attachmentFlow.retried && attachmentFlow.enabled, 'attachment retry must resend only failed files and restore dispatch after success');
    check(attachmentFlow.retryFocus, 'background state refreshes must preserve keyboard focus on attachment retry controls');

    const dropped = await current.evaluate(async () => {
      const c = ST.challenges[0], card = els.get(c.id), board = ST.boards[0], quick = buildQuickCard(board);
      const original = window.fetch, uploaded = [];
      window.fetch = (url, options) => {
        if (url === '/api/challenges/' + c.id + '/attachments') {
          uploaded.push(decodeURIComponent(options.headers['X-File-Name']));
          return Promise.resolve(new Response('{"ok":true}'));
        }
        return original(url, options);
      };
      const event = (types, files = [], items = []) => {
        const drop = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(drop, 'dataTransfer', { value: { types, files, items } });
        return drop;
      };
      try {
        const text = event(['text/plain']); card.querySelector('[name=desc]').dispatchEvent(text);
        const quickText = event(['text/plain']); quick.querySelector('[name=desc]').dispatchEvent(quickText);
        const directory = { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) };
        const folder = new File([''], 'folder');
        quick.dispatchEvent(event(['Files'], [folder], [directory]));
        card.dispatchEvent(event(['Files'], [folder], [directory]));
        await new Promise(resolve => setTimeout(resolve, 0));
        const rejected = !(qfiles.get(quick) || []).length && !uploaded.length;
        const transfer = new DataTransfer(); transfer.items.add(new File(['binary payload'], '附件.zip'));
        quick.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
        card.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
        const outside = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer });
        document.querySelector('h1').dispatchEvent(outside);
        await new Promise(resolve => setTimeout(resolve, 20));
        return { textPreserved: !text.defaultPrevented && !quickText.defaultPrevented, rejected,
          quickFile: qfiles.get(quick)?.[0]?.name, uploaded, hint: document.querySelector('#toasts').textContent.includes('ZIP'),
          outsideBlocked: outside.defaultPrevented && document.querySelector('#toasts').textContent.includes('对应题目卡片') };
      } finally { window.fetch = original; }
    });
    check(dropped.textPreserved, 'dragging text into task descriptions must retain native text drop behavior');
    check(dropped.rejected && dropped.hint, 'folder drops must explain ZIP preparation without queueing or uploading a fake file');
    check(dropped.quickFile === '附件.zip' && dropped.uploaded.join() === '附件.zip', 'actual file drops must target the selected quick-entry or existing task card');
    check(dropped.outsideBlocked, 'dropping files outside a task card must prevent navigation and explain where to drop them');

    const attachmentQueues = await current.evaluate(async () => {
      const c = ST.challenges[0], card = els.get(c.id), original = window.fetch;
      const releases = [], calls = [];
      window.fetch = (url, options) => url === '/api/challenges/' + c.id + '/attachments'
        ? (calls.push(options.body.name), new Promise(resolve => releases.push(resolve))) : original(url, options);
      try {
        const first = uploadFiles(c, [new File(['a'], 'first.zip')]);
        const second = uploadFiles(c, [new File(['b'], 'next-drop.zip')]);
        const serialized = calls.join() === 'first.zip';
        releases.shift()(new Response('{"ok":true}')); await first;
        while (calls.length < 2) await new Promise(resolve => setTimeout(resolve, 0));
        const stillBlocked = card.querySelector('[name=go]').disabled;
        releases.shift()(new Response('{"error":"fixture failure"}', { status: 503 })); await second;
        const remove = card.querySelector('.upload-state .x');
        if (remove) remove.click();
        let unblocked = !card.querySelector('[name=go]').disabled;
        try { await waitForEdits(c); } catch { unblocked = false; }
        const third = uploadFiles(c, [new File(['c'], 'retained.zip')]);
        releases.shift()(new Response('{"error":"fixture failure"}', { status: 503 })); await third;
        const retained = !!failedUploads.get(c.id)?.length;
        ST.challenges = []; syncCards();
        const released = !failedUploads.has(c.id);
        ST.challenges = [c]; syncCards();
        return { serialized, stillBlocked, unblocked, released: retained && released };
      } finally { window.fetch = original; }
    });
    check(attachmentQueues.serialized && attachmentQueues.stillBlocked, 'consecutive drops must upload in order and hold the dispatch guard until the final batch ends');
    check(attachmentQueues.unblocked, 'explicitly removing a failed pending file must restore dispatch');
    check(attachmentQueues.released, 'deleting a task must release retained attachment files from browser memory');

    const quickAttachmentGuard = await current.evaluate(async () => {
      const c = ST.challenges[0], board = ST.boards[0], original = window.fetch;
      const previousSlots = board.slots, previousVisible = board.visible;
      board.slots = 1; syncBoards();
      const form = document.querySelector('.col[data-bid="web"] .qcard');
      form.querySelector('[name=title]').value = 'quick attachment guard';
      qAddFiles(form, [new File(['q'], 'quick.zip')]);
      let release;
      window.fetch = (url, options) => url === '/api/challenges' ? Promise.resolve(new Response(JSON.stringify({ challenge: { id: c.id } })))
        : url === '/api/challenges/' + c.id + '/attachments' ? new Promise(resolve => release = resolve) : original(url, options);
      try {
        const pending = qSubmit(form, board);
        while (!release) await new Promise(resolve => setTimeout(resolve, 0));
        refreshCardShell(c);
        const activeBlocked = els.get(c.id).querySelector('[name=go]').disabled;
        board.slots = 0; syncBoards(); refreshCardShell(c);
        const reducedBlocked = form.isConnected && attachmentsPending(c) && els.get(c.id).querySelector('[name=go]').disabled;
        board.visible = false; syncBoards(); refreshCardShell(c);
        const hiddenBlocked = attachmentsPending(c) && els.get(c.id).querySelector('[name=go]').disabled;
        release(new Response('{"error":"fixture failure"}', { status: 503 })); await pending;
        board.visible = true; syncBoards(); refreshCardShell(c);
        const retryAccessible = form.isConnected && !!form.querySelector('.attrow .x');
        refreshCardShell(c);
        let guarded = false;
        try { await waitForEdits(c); } catch { guarded = true; }
        const failedBlocked = els.get(c.id).querySelector('[name=go]').disabled && guarded;
        form.querySelector('.attrow .x').click();
        const removedUnblocks = !attachmentsPending(c) && !els.get(c.id).querySelector('[name=go]').disabled;
        qAddFiles(form, [new File(['later'], 'later.zip')]);
        const addedBlocks = attachmentsPending(c) && els.get(c.id).querySelector('[name=go]').disabled;
        form.querySelector('.attrow .x').click();
        return { activeBlocked, failedBlocked, reducedBlocked, hiddenBlocked, retryAccessible, removedUnblocks, addedBlocks };
      } finally { window.fetch = original; form.remove(); board.slots = previousSlots; board.visible = previousVisible; syncBoards(); refreshCardShell(c); }
    });
    check(quickAttachmentGuard.activeBlocked && quickAttachmentGuard.failedBlocked, 'quick-created cards must not dispatch while their entry form has active or failed attachments');
    check(quickAttachmentGuard.reducedBlocked && quickAttachmentGuard.hiddenBlocked && quickAttachmentGuard.retryAccessible, 'reducing slots or hiding boards must retain active or failed quick attachments and their retry access');
    check(quickAttachmentGuard.removedUnblocks, 'removing the final failed quick attachment must immediately restore task dispatch');
    check(quickAttachmentGuard.addedBlocks, 'adding files to an already-created quick form must restore its attachment guard');

    const removedBoards = await current.evaluate(async () => {
      const c = ST.challenges[0], previousBoards = ST.boards, previousBoardId = c.boardId, original = window.fetch;
      const results = [];
      try {
        for (const duringUpload of [false, true]) {
          ST.boards = previousBoards; const board = ST.boards[0], previousSlots = board.slots;
          c.boardId = board.id; board.slots = 1; syncBoards(); syncCards();
          const form = document.querySelector('.col[data-bid="web"] .qcard');
          form.querySelector('[name=title]').value = 'removed board upload'; qAddFiles(form, [new File(['q'], 'board.zip')]);
          let release, releaseCard;
          window.fetch = (url, options) => url === '/api/challenges' ? Promise.resolve(new Response(JSON.stringify({ challenge: { id: c.id } })))
            : url === '/api/challenges/' + c.id + '/attachments' ? new Promise(resolve => {
              if (options.body.name === 'overlap.zip') releaseCard = resolve; else release = resolve;
            }) : original(url, options);
          const pending = qSubmit(form, board);
          while (!release) await new Promise(resolve => setTimeout(resolve, 0));
          if (!duringUpload) { release(new Response('{"error":"fixture failure"}', { status: 503 })); await pending; }
          const cardUpload = duringUpload ? uploadFiles(c, [new File(['card'], 'overlap.zip')]) : null;
          c.boardId = 'misc'; ST.boards = previousBoards.filter(b => b !== board); syncBoards(); syncCards();
          const guarded = attachmentsPending(c) && els.get(c.id).querySelector('[name=go]').disabled;
          if (duringUpload) { release(new Response('{"error":"fixture failure"}', { status: 503 })); await pending; }
          if (cardUpload) { releaseCard(new Response('{"ok":true}')); await cardUpload; }
          const retry = els.get(c.id).querySelector('[name=retry-upload]');
          const retained = failedUploads.get(c.id)?.[0]?.name === 'board.zip' && !!retry;
          els.get(c.id).querySelector('.upload-state .x')?.click();
          results.push({ guarded, retained, unblocked: !attachmentsPending(c) && !els.get(c.id).querySelector('[name=go]').disabled });
          board.slots = previousSlots;
        }
      } finally { window.fetch = original; ST.boards = previousBoards; c.boardId = previousBoardId; failedUploads.delete(c.id); syncBoards(); syncCards(); }
      return results;
    });
    check(removedBoards.every(r => r.guarded && r.retained && r.unblocked), 'deleting a transferred task\'s original board must preserve active and failed quick attachments on the surviving task');

    const lateAttachments = await current.evaluate(async () => {
      const c = ST.challenges[0], original = window.fetch, originalConfirm = window.confirm, card = els.get(c.id);
      const select = card.querySelector('.vsel'), previousValue = select.value;
      select.append(new Option('Late attachment variant', 'late-variant')); select.value = 'late-variant';
      let releaseVariant, releasePrecheck, dispatches = 0, phase = 'variant';
      window.fetch = (url, options) => {
        if (url === '/api/challenges/' + c.id && options.method === 'PUT') return new Promise(resolve => releaseVariant = resolve);
        if (url === '/api/challenges/' + c.id + '/attachments') return Promise.resolve(new Response('{"error":"fixture failure"}', { status: 503 }));
        if (url === '/api/challenges/' + c.id + '/dispatch') {
          dispatches++;
          if (phase === 'variant' || dispatches > 1) return Promise.resolve(new Response('{"ok":true}'));
          return new Promise(resolve => releasePrecheck = resolve);
        }
        return original(url, options);
      };
      const clearFailure = () => { failedUploads.delete(c.id); refreshCardShell(c); };
      try {
        const pending = doDispatch(c);
        while (!releaseVariant) await new Promise(resolve => setTimeout(resolve, 0));
        await uploadFiles(c, [new File(['late'], 'late.zip')]);
        releaseVariant(new Response('{"ok":true}'));
        await pending;
        const variantGuarded = dispatches === 0;
        clearFailure(); select.value = c.variantId || ''; dispatches = 0; phase = 'force';
        window.confirm = () => true;
        const forced = doDispatch(c);
        while (!releasePrecheck) await new Promise(resolve => setTimeout(resolve, 0));
        await uploadFiles(c, [new File(['late'], 'late-force.zip')]);
        releasePrecheck(new Response('{"error":"fixture precheck","precheck":true}', { status: 409 }));
        await forced;
        return { variantGuarded, forceGuarded: dispatches === 1 };
      } finally { window.fetch = original; window.confirm = originalConfirm; select.querySelector('option[value="late-variant"]')?.remove(); select.value = previousValue; clearFailure(); }
    });
    check(lateAttachments.variantGuarded, 'an attachment arriving while a variant is saved must block the subsequent dispatch');
    check(lateAttachments.forceGuarded, 'an attachment arriving during precheck must block forced dispatch too');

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

    const clipboard = await current.evaluate(async () => {
      const saved = Object.getOwnPropertyDescriptor(navigator, 'clipboard'), results = [];
      try {
        for (const value of [undefined, { writeText: async () => { throw new Error('clipboard denied'); } }]) {
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value });
          const input = document.querySelector('#d-body [name=tk]');
          input.value = 'masked';
          let error = '';
          try { await document.querySelector('#d-body [name=copy]').onclick(); } catch (e) { error = e.message; }
          results.push(!error && input.value === TOKEN && input.selectionStart === 0 && input.selectionEnd === TOKEN.length);
        }
      } finally { if (saved) Object.defineProperty(navigator, 'clipboard', saved); else delete navigator.clipboard; }
      return results;
    });
    check(clipboard.every(Boolean), 'copying a token must offer selected text when the clipboard API is absent or denied');

    const cdp = await context.newCDPSession(current);
    await cdp.send('HeapProfiler.collectGarbage');
    const heapBefore = (await cdp.send('Runtime.getHeapUsage')).usedSize;
    const compactTail = await current.evaluate(() => {
      const c = ST.challenges[0], t = ensureTerm(c);
      t.items = []; t.inited = false; t.open = false;
      termAppend(c, 'x'.repeat(16 * 1024 * 1024) + '\ud83d');
      return { length: t.items[0].s.length, surrogate: t.items[0].s.endsWith('\ud83d') };
    });
    await cdp.send('HeapProfiler.collectGarbage');
    const terminalHeapGrowth = (await cdp.send('Runtime.getHeapUsage')).usedSize - heapBefore;
    await cdp.detach();
    check(compactTail.length <= 256 * 1024 && compactTail.surrogate && terminalHeapGrowth < 2 * 1024 * 1024,
      `trimmed browser text must release its large backing string and preserve UTF-16 (${terminalHeapGrowth} retained bytes)`);

    const terminalBounds = await current.evaluate(() => {
      const c = ST.challenges[0], t = ensureTerm(c), box = els.get(c.id).querySelector('.term-body');
      const originalMakeLn = makeLn;
      let created = 0;
      makeLn = text => { created++; return originalMakeLn(text); };
      try {
        t.items = [{ k: 'text', s: 'row\n'.repeat(12000) + 'tail' }]; t.inited = false;
        renderTermInc(t, box);
        const burst = { created, rows: box.children.length, tail: box.lastElementChild.textContent };
        termAppend(c, '-continued'); renderTermInc(t, box);
        const continued = box.lastElementChild.textContent === 'tail-continued';
        t.items = Array.from({ length: 5000 }, (_, i) => ({ k: 'mark', kind: 'sus', value: String(i) })); t.inited = false;
        renderTermInc(t, box);
        return { burst, continued, marks: box.children.length, lastMark: box.lastElementChild.textContent };
      } finally { makeLn = originalMakeLn; }
    });
    check(terminalBounds.burst.created <= 4000 && terminalBounds.burst.rows === 4000 && terminalBounds.burst.tail === 'tail',
      'large terminal batches must avoid creating rows that the display limit immediately discards');
    check(terminalBounds.continued, 'terminal batching must preserve partial-line continuation');
    check(terminalBounds.marks === 4000 && terminalBounds.lastMark.endsWith('4999'), 'short marker rows must obey the terminal DOM limit too');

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
