'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async page => {
  const context = await page.context().browser().newContext();
  const html = require('../web/page.cjs').renderPage(path.join(__dirname, '..'));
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
    await linked.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'previous-valid'); window.EventSource = class { close() {} }; });
    await linked.goto('http://fixture.local/?token=invalid-link');
    await linked.locator('#boot.show').waitFor();
    check(await linked.evaluate(() => localStorage.getItem('ops-token')) === 'previous-valid', 'a rejected URL token must preserve the previously accepted token');
    check(await linked.evaluate(() => !location.search), 'the URL token must be removed from the address bar');
    await linked.close();

    const current = await context.newPage();
    await current.addInitScript(() => {
      sessionStorage.setItem('ops-contest-asked', '1'); localStorage.removeItem('ops-token'); window.fixtureStreams = [];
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

    await current.evaluate(() => { document.querySelector('#composer [name=title]').value = 'Created after schema change'; document.querySelector('#composer [name=qf_target]').focus(); });
    state.boards[0].fields.push({ key: 'added', label: 'Added' });
    const schemaRefresh = await current.evaluate(async () => {
      await fetchState(true);
      const kept = document.querySelector('#composer [name=title]').value === 'Created after schema change'
        && document.activeElement === document.querySelector('#composer [name=qf_target]') && !!document.querySelector('#composer [name=qf_added]');
      await qSubmit(document.querySelector('#composer'));
      return kept;
    });
    check(schemaRefresh, 'a board field change must add the field to the open composer while keeping its text and focus');
    check(posts === 1, 'the composer must still submit after a board gains an optional field');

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
        const quick = document.querySelector('#composer'); renderQuickFields(quick, board);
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
        return JSON.stringify({ empty, quick: created[0]?.extra, retry: updated[0]?.extra, prompts, transferred });
      } finally {
        window.fetch = original; window.prompt = originalPrompt; board.fields = previousFields;
        destination.fields = destinationFields; Object.assign(challenge, previousChallenge);
        const quick = document.querySelector('#composer'); delete quick._createdChallenge; delete quick._submittedFields;
        quick._fieldValues?.clear(); syncBoards(); syncCards();
      }
    }));
    check(specialFields.empty, 'missing custom fields must display empty values instead of inherited prototype properties');
    check(specialFields.quick?.constructor === 'quick-constructor' && specialFields.quick?.['__proto__'] === 'quick-__proto__', 'the composer must submit prototype-named fields as ordinary own properties');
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

    const removalOrder = await current.evaluate(async () => {
      const c = ST.challenges[0], original = window.fetch, originalRefresh = fetchStateSoon;
      const files = ['first.zip', 'second.zip', 'keep.zip'].map(name => new File(['fixture'], name));
      const releases = new Map();
      files.forEach((file, i) => fileUploadSessions.set(file, String(i + 1).repeat(64)));
      window.fetch = (url, options) => options?.method === 'DELETE' && url.includes('/uploads/')
        ? new Promise(resolve => releases.set(url.split('/').pop(), resolve)) : original(url, options);
      fetchStateSoon = () => {};
      try {
        const results = [];
        for (const order of [[0, 1], [1, 0]]) {
          failedUploads.set(c.id, [...files]); refreshCardShell(c);
          const removes = els.get(c.id).querySelectorAll('.upload-state .x');
          const pending = [removes[0].onclick(), removes[1].onclick()];
          for (const i of order) {
            releases.get(String(i + 1).repeat(64))(new Response('{"ok":true}'));
            await pending[i];
          }
          results.push((failedUploads.get(c.id) || []).map(file => file.name));
        }
        return results;
      } finally { window.fetch = original; fetchStateSoon = originalRefresh; failedUploads.delete(c.id); refreshCardShell(c); }
    });
    check(removalOrder.every(files => files.join() === 'keep.zip'),
      'concurrent failed-upload removal must preserve unrelated files in either response order: ' + JSON.stringify(removalOrder));

    const dropped = await current.evaluate(async () => {
      const c = ST.challenges[0], card = els.get(c.id), quick = document.querySelector('#composer');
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
        const quickFile = qfiles.get(quick)?.[0]?.name;
        const outside = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer });
        document.querySelector('#boards').dispatchEvent(outside);
        await new Promise(resolve => setTimeout(resolve, 20));
        return { textPreserved: !text.defaultPrevented && !quickText.defaultPrevented, rejected,
          quickFile, uploaded, hint: document.querySelector('#toasts').textContent.includes('ZIP'),
          outsideRouted: outside.defaultPrevented && qfiles.get(quick)?.length === 2 && uploaded.length === 1 };
      } finally { window.fetch = original; qfiles.set(quick, []); renderQAtts(quick); }
    });
    check(dropped.textPreserved, 'dragging text into task descriptions must retain native text drop behavior');
    check(dropped.rejected && dropped.hint, 'folder drops must explain ZIP preparation without queueing or uploading a fake file');
    check(dropped.quickFile === '附件.zip' && dropped.uploaded.join() === '附件.zip', 'actual file drops must target the selected quick-entry or existing task card');
    check(dropped.outsideRouted, 'dropping files outside any task card must prevent navigation and attach them to the composer');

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
      const previousVisible = board.visible;
      const form = document.querySelector('#composer');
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
        board.visible = false; syncBoards(); refreshCardShell(c);
        const hiddenBlocked = attachmentsPending(c) && els.get(c.id).querySelector('[name=go]').disabled && form.dataset.bid === board.id;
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
        return { activeBlocked, failedBlocked, hiddenBlocked, retryAccessible, removedUnblocks, addedBlocks };
      } finally {
        window.fetch = original; board.visible = previousVisible;
        const resetComposer = form => { delete form._createdChallenge; delete form._submittedFields; qfiles.set(form, []); renderQAtts(form);
        form.querySelectorAll('[name=title],[name=desc],[name=hint],[name^=qf_]').forEach(input => input.value = ''); };
        resetComposer(form); syncBoards(); refreshCardShell(c);
      }
    });
    check(quickAttachmentGuard.activeBlocked && quickAttachmentGuard.failedBlocked, 'quick-created cards must not dispatch while their entry form has active or failed attachments');
    check(quickAttachmentGuard.hiddenBlocked && quickAttachmentGuard.retryAccessible, 'hiding the composer board must keep its category, active or failed attachments and retry access');
    check(quickAttachmentGuard.removedUnblocks, 'removing the final failed quick attachment must immediately restore task dispatch');
    check(quickAttachmentGuard.addedBlocks, 'adding files to an already-created quick form must restore its attachment guard');

    const removedBoards = await current.evaluate(async () => {
      const c = ST.challenges[0], previousBoards = ST.boards, previousBoardId = c.boardId, original = window.fetch;
      const results = [];
      try {
        for (const duringUpload of [false, true]) {
          ST.boards = previousBoards; const board = ST.boards[0];
          c.boardId = board.id; syncBoards(); syncCards();
          const form = document.querySelector('#composer');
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
          const retained = qfiles.get(form)?.[0]?.name === 'board.zip' && !!form.querySelector('.attrow .x') && form.dataset.bid === 'misc';
          form.querySelector('.attrow .x')?.click();
          results.push({ guarded, retained, unblocked: !attachmentsPending(c) && !els.get(c.id).querySelector('[name=go]').disabled });
          const resetComposer = form => { delete form._createdChallenge; delete form._submittedFields; qfiles.set(form, []); renderQAtts(form);
        form.querySelectorAll('[name=title],[name=desc],[name=hint],[name^=qf_]').forEach(input => input.value = ''); };
          resetComposer(form);
        }
      } finally { window.fetch = original; ST.boards = previousBoards; c.boardId = previousBoardId; failedUploads.delete(c.id); syncBoards(); syncCards(); }
      return results;
    });
    check(removedBoards.every(r => r.guarded && r.retained && r.unblocked), 'deleting the composer\'s board must keep its failed attachments guarding the surviving task until removed');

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
        window.confirm = () => true; // 夹具题没有题面:派发前的「题面为空」确认不在本用例范围内,不放行会永远等不到 PUT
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

    await current.evaluate(() => fetchState(true));
    const remoteControls = await current.evaluate(async () => {
      const c = ST.challenges[0], previous = { ...c }, previousExecutors = ST.config.executors, previousSaved = ST.config.savedExecutors, original = window.fetch;
      const executor = { id: 'srv1', type: 'ssh', host: '192.0.2.10', user: 'ctf', keyPath: 'fixture-key', engines: ['zcode'], maxSlots: 1, remoteRoot: '/opt/ctf' };
      let payload;
      window.fetch = (url, options) => {
        if (url === '/api/config' && options.method === 'PUT') { payload = JSON.parse(options.body); return Promise.resolve(new Response('{"ok":true}')); }
        return original(url, options);
      };
      try {
        ST.config.executors = [executor];
        ST.config.savedExecutors = [{ ...executor, host: '192.0.2.20' }];
        const body = document.createElement('div'); renderConnTab(body);
        await body._saveExecutors();
        const savedHost = payload?.executors?.[0]?.host;
        const pendingRestart = body.querySelector('[name=hth]').title.includes('重启');
        Object.assign(c, { status: 'interrupted', executor: executor.id, engine: 'zcode', sessionId: 'r_fixture', turnActive: false,
          remoteSession: { id: 'sess_fixture', executor: executor.id, engine: 'zcode', dir: c.dir } });
        refreshCardShell(c);
        const card = els.get(c.id), input = card.querySelector('.feedrow input'), send = card.querySelector('[name=send]');
        const canResume = !input.disabled && !send.disabled;
        c.remoteSession = null; refreshCardShell(c);
        const missingBlocked = input.disabled && send.disabled;
        c.executor = 'local'; c.remoteSession = { id: 'engine-fixture' }; refreshCardShell(c);
        return { type: payload?.executors?.[0]?.type, savedHost, pendingRestart, canResume, missingBlocked, localBlocked: input.disabled && send.disabled };
      } finally {
        window.fetch = original; ST.config.executors = previousExecutors; ST.config.savedExecutors = previousSaved;
        for (const key of Object.keys(c)) if (!Object.hasOwn(previous, key)) delete c[key];
        Object.assign(c, previous); refreshCardShell(c);
      }
    });
    check(remoteControls.type === 'ssh', 'remote executor settings must include the required ssh type in the saved payload');
    check(remoteControls.savedHost === '192.0.2.20' && remoteControls.pendingRestart,
      'settings must retain pending executor changes and distinguish them from the running connection');
    check(remoteControls.canResume, 'an interrupted remote session with a saved engine id must permit continuation');
    check(remoteControls.missingBlocked && remoteControls.localBlocked, 'interrupted sessions without a reusable remote id must still require redispatch');

    await current.evaluate(() => fetchState(true));
    const sshSettings = await current.evaluate(async () => {
      const original = window.fetch, previousConfig = ST.config, previousHealth = ST.executors;
      const executor = { id: 'probe-fixture', type: 'ssh', host: '192.0.2.10', user: 'fixture', port: 22, keyPath: '', engines: ['zcode'], maxSlots: 1, remoteRoot: '/opt/ctf' };
      let health = { id: executor.id, ok: false, sshOk: true, readiness: { ok: false, msg: 'Fixture model is unavailable' }, slots: 1, engineStatus: { zcode: 'unknown' } };
      let saved, releaseProbe, probes = 0, probePath;
      const body = document.createElement('div'); body.style.width = '340px'; document.body.append(body);
      window.fetch = (url, options) => {
        if (url === '/api/config' && options.method === 'PUT') { saved = JSON.parse(options.body); return Promise.resolve(new Response('{"ok":true}')); }
        if (/^\/api\/executors\/[^/]+\/probe$/.test(url) && options.method === 'POST') {
          probes++; probePath = url; return new Promise(resolve => releaseProbe = resolve);
        }
        if (url === '/api/state') return Promise.resolve(new Response(JSON.stringify({ ...ST, executors: [health] })));
        return original(url, options);
      };
      try {
        ST.config = { ...ST.config, executors: [executor], savedExecutors: [{ ...executor, port: undefined }] }; ST.executors = [health];
        renderConnTab(body);
        const row = body.querySelector('.exrow'), port = row.querySelector('[name=port]');
        const defaultPort = port?.value === '22' && port.type === 'number' && port.min === '1' && port.max === '65535';
        const legacyPort = !row.querySelector('[name=hth]').title.includes('重启');
        const text = row.textContent;
        const independentStatus = /SSH.*可达/.test(text) && /zcode.*检查失败/i.test(text)
          && body.textContent.includes('SSH 文件同步')
          && row.querySelector('[name=probeHint]').textContent.includes('不发送测试提示词');
        const fits = row.scrollWidth <= row.clientWidth + 1;
        if (port) port.value = '2222';
        row.querySelector('[name=keyPath]').value = '';
        await body._saveExecutors();
        const numericPort = saved?.executors?.[0]?.port === 2222 && saved.executors[0].keyPath === '';
        let invalidPorts = !!port;
        if (port) {
          for (const value of ['', '0', '65536', '22.5']) {
            port.value = value; saved = undefined;
            await body._saveExecutors();
            invalidPorts &&= saved === undefined;
          }
          port.value = '2222';
        }
        row.querySelector('[name=host]').value = 'unsaved-host.example';
        row.querySelector('[name=id]').value = 'unsaved-id';
        const probe = row.querySelector('[name=probe]');
        let rechecked = false;
        if (probe) {
          const pending = probe.onclick(); probe.onclick();
          const busy = probe.disabled && probes === 1;
          health = { ...health, ok: true, readiness: { ok: true }, engineStatus: { zcode: 'ready' } };
          releaseProbe(new Response(JSON.stringify({ ok: true, engineStatus: health.engineStatus }))); await pending;
          rechecked = busy && probePath === '/api/executors/probe-fixture/probe' && !probe.disabled
            && row.querySelector('[name=host]').value === 'unsaved-host.example' && row.querySelector('[name=id]').value === 'unsaved-id'
            && /zcode.*已核对/i.test(row.textContent);
        }
        ST.config.savedExecutors = [{ ...executor, port: 2200 }];
        body.replaceChildren(); renderConnTab(body);
        const changedPort = body.querySelector('[name=hth]').title.includes('重启');
        health = { ...health, ok: false, sshOk: false, readiness: { ok: false }, error: 'Fixture SSH failure', engineStatus: { zcode: 'unknown' } }; ST.executors = [health];
        body.replaceChildren(); renderConnTab(body);
        const failedStatus = /zcode.*检查失败/i.test(body.textContent) && body.textContent.includes('Fixture SSH failure');
        health.error = '<img src="/invalid-image" onerror="window.healthErrorExecuted = true">';
        body.replaceChildren(); renderConnTab(body);
        await new Promise(resolve => setTimeout(resolve, 0));
        const escapedError = body.textContent.includes(health.error) && !body.querySelector('[name=status] img') && !window.healthErrorExecuted;
        delete window.healthErrorExecuted;
        return { defaultPort, legacyPort, independentStatus, fits, numericPort, invalidPorts, rechecked, changedPort, failedStatus, escapedError };
      } finally { window.fetch = original; ST.config = previousConfig; ST.executors = previousHealth; body.remove(); }
    });
    check(sshSettings.defaultPort && sshSettings.numericPort && sshSettings.invalidPorts, 'SSH settings must default to numeric port 22, constrain its range, and save a custom port with an optional key');
    check(sshSettings.legacyPort && sshSettings.changedPort, 'pending restart comparison must normalize omitted port to 22 and detect custom port changes');
    check(sshSettings.independentStatus && sshSettings.failedStatus, 'SSH reachability and native project readiness must be readable independently without claiming model generation was tested');
    check(sshSettings.rechecked, 'executor recheck must run once, await refreshed health, and preserve unsaved settings');
    check(sshSettings.fits, 'executor settings must fit a narrow settings panel without horizontal overflow');
    check(sshSettings.escapedError, 'remote health errors must render as literal text without creating executable HTML');

    await current.evaluate(() => fetchState(true));
    const detachedSession = await current.evaluate(async () => {
      const c = ST.challenges[0], previous = { ...c }, original = window.fetch;
      Object.assign(c, { status: 'idle', executor: 'srv1', engine: 'claude', sessionId: 'r_previous', turnActive: false, flag: 'previous-result',
        remoteSession: { id: 'engine-previous', executor: 'srv1', engine: 'claude', dir: c.dir } });
      const snapshot = JSON.stringify(ST);
      let releaseSnapshot;
      window.fetch = (url, options) => {
        if (url === '/api/state') return new Promise(resolve => releaseSnapshot = resolve);
        if (url === '/api/challenges/' + c.id && options.method === 'PUT') return Promise.resolve(new Response(JSON.stringify({ challenge: {
          ...c, ...JSON.parse(options.body), status: 'draft', sessionId: null, remoteSession: null, flag: null, wpFed: false,
        } })));
        return original(url, options);
      };
      try {
        const stale = fetchState(true);
        while (!releaseSnapshot) await new Promise(resolve => setTimeout(resolve, 0));
        await saveField(c, { executor: 'srv2' });
        const applied = c.status === 'draft' && c.sessionId === null && c.flag === null && c.remoteSession === null;
        releaseSnapshot(new Response(snapshot)); await stale;
        return { applied, retained: c.status === 'draft' && c.sessionId === null && c.flag === null && c.remoteSession === null };
      } finally {
        window.fetch = original; savedEdits.delete(c.id);
        for (const key of Object.keys(c)) if (!Object.hasOwn(previous, key)) delete c[key];
        Object.assign(c, previous); refreshCardShell(c);
      }
    });
    check(detachedSession.applied, 'changing executors must apply the server response that detaches the previous session');
    check(detachedSession.retained, 'an older state snapshot must not restore the session detached by a completed edit');

    const missingDefaultProvider = await current.evaluate(async () => {
      const original = window.fetch, previousModels = MODELS, results = [];
      let providers, saved;
      window.fetch = (url, options) => url === '/api/models' ? Promise.resolve(new Response(JSON.stringify({ providers })))
        : url === '/api/config' && options.method === 'PUT' ? (saved = JSON.parse(options.body), Promise.resolve(new Response('{"ok":true}')))
          : original(url, options);
      try {
        for (providers of [[], [{ providerId: 'other-provider', models: ['other-model'] }]]) {
          MODELS = providers;
          const body = document.createElement('div'); await renderDispTab(body);
          results.push(JSON.parse(body.querySelector('[name=dm]').value).providerId === ST.config.defaultModel.providerId && saved === undefined);
        }
        return results.every(Boolean);
      } finally { window.fetch = original; MODELS = previousModels; }
    });
    check(missingDefaultProvider, 'settings must keep showing the saved default model, unsaved, when discovery is empty or omits it');

    await current.evaluate(() => fetchState(true));
    const feedEdits = await current.evaluate(async () => {
      const c = ST.challenges[0], previous = { ...c }, original = window.fetch;
      const input = els.get(c.id).querySelector('.feedrow input');
      let release, messages = 0;
      window.fetch = (url, options) => url === '/api/challenges/' + c.id && options.method === 'PUT' ? new Promise(resolve => release = resolve)
        : url === '/api/challenges/' + c.id + '/message' ? (messages++, Promise.resolve(new Response('{"ok":true}')))
          : url === '/api/state' ? Promise.resolve(new Response(JSON.stringify(ST))) : original(url, options);
      const idle = () => { Object.assign(c, { status: 'idle', executor: 'local', engine: null, sessionId: 'sess_feed_fixture', turnActive: false }); refreshCardShell(c); input.value = 'keep this continuation'; };
      try {
        idle();
        const selection = saveField(c, { executor: 'srv1' }), feed = doFeed(c);
        await new Promise(resolve => setTimeout(resolve, 0));
        const waits = messages === 0;
        release(new Response(JSON.stringify({ challenge: { ...c, executor: 'srv1', status: 'draft', sessionId: null, remoteSession: null } })));
        await Promise.all([selection, feed]);
        const detachedBlocked = messages === 0 && input.value === 'keep this continuation';
        idle();
        const edit = saveField(c, { desc: 'saved clue' }), continued = doFeed(c);
        await new Promise(resolve => setTimeout(resolve, 0));
        const waitsForClue = messages === 0;
        release(new Response(JSON.stringify({ challenge: { ...c, desc: 'saved clue' } })));
        await Promise.all([edit, continued]);
        const savedContinues = messages === 1 && input.value === '';
        idle(); pendingUploads.set(c.id, Promise.resolve()); await doFeed(c);
        const uploadBlocked = messages === 1 && input.value === 'keep this continuation';
        pendingUploads.delete(c.id); failedUploads.set(c.id, [new File(['pending'], 'pending.txt')]); await doFeed(c);
        return { waits, detachedBlocked, waitsForClue, savedContinues, uploadBlocked, failedUploadBlocked: messages === 1 && input.value === 'keep this continuation' };
      } finally {
        window.fetch = original; pendingUploads.delete(c.id); failedUploads.delete(c.id); savedEdits.delete(c.id); unsavedEdits.delete(c.id);
        for (const key of Object.keys(c)) if (!Object.hasOwn(previous, key)) delete c[key];
        Object.assign(c, previous); refreshCardShell(c);
      }
    });
    check(feedEdits.waits && feedEdits.detachedBlocked, 'continuation must wait for an executor edit and preserve text when it detaches the session');
    check(feedEdits.waitsForClue && feedEdits.savedContinues, 'continuation must send once an ordinary pending edit is saved');
    check(feedEdits.uploadBlocked && feedEdits.failedUploadBlocked, 'pending or failed attachments must block continuation without losing its text');

    const addedField = await current.evaluate(async () => {
      await openDrawer(); await renderDrawer('board');
      const original = window.fetch, board = ST.boards[0], previousFields = JSON.parse(JSON.stringify(board.fields));
      let saved = JSON.parse(JSON.stringify(board.fields));
      window.fetch = (url, options) => {
        if (url === '/api/boards/' + board.id && options.method === 'PUT') {
          saved = JSON.parse(options.body).fields;
          return Promise.resolve(new Response(JSON.stringify({ board: { ...board, fields: saved } })));
        }
        if (url === '/api/state') {
          const snapshot = JSON.parse(JSON.stringify(ST)); snapshot.boards.find(b => b.id === board.id).fields = saved;
          return Promise.resolve(new Response(JSON.stringify(snapshot)));
        }
        return original(url, options);
      };
      try {
        const before = document.querySelectorAll('#d-body .tab-intro + .sec .fieldrow').length;
        await [...document.querySelectorAll('#d-body button')].find(button => button.textContent === '+ 字段').onclick();
        await fetchState(true);
        const visible = document.querySelectorAll('#d-body .tab-intro + .sec .fieldrow').length === before + 1;
        const label = document.querySelector('#d-body [aria-label="字段标签"]'); label.value = 'Updated target label'; label.onchange();
        while (pendingBoardFields.has(board.id)) await pendingBoardFields.get(board.id);
        await fetchState(true);
        return { visible, retained: saved.length === previousFields.length + 1 && saved[0].label === 'Updated target label' };
      } finally { window.fetch = original; board.fields = previousFields; closeDrawer(); }
    });
    check(addedField.visible && addedField.retained, 'adding a board field must render it and preserve it when another field is edited');

    const orderedFields = await current.evaluate(async () => {
      await openDrawer(); await renderDrawer('board');
      const original = window.fetch, board = ST.boards[0], previousFields = JSON.parse(JSON.stringify(board.fields));
      let saved = previousFields, writes = 0, releaseFirst, released = false, overlapped = false;
      window.fetch = (url, options) => {
        if (url === '/api/boards/' + board.id && options.method === 'PUT') {
          const fields = JSON.parse(options.body).fields;
          const apply = () => { saved = fields; return new Response(JSON.stringify({ board: { ...board, fields } })); };
          if (++writes === 1) return new Promise(resolve => releaseFirst = () => { released = true; resolve(apply()); });
          overlapped ||= !released;
          return Promise.resolve(apply());
        }
        if (url === '/api/state') {
          const snapshot = JSON.parse(JSON.stringify(ST)); snapshot.boards.find(b => b.id === board.id).fields = saved;
          return Promise.resolve(new Response(JSON.stringify(snapshot)));
        }
        return original(url, options);
      };
      try {
        const label = document.querySelector('#d-body [aria-label="字段标签"]');
        label.value = 'Ordered label'; label.onchange();
        const placeholder = document.querySelector('#d-body [aria-label="字段占位提示"]');
        placeholder.value = 'Ordered placeholder'; placeholder.onchange();
        const adding = [...document.querySelectorAll('#d-body button')].find(button => button.textContent === '+ 字段').onclick();
        await new Promise(resolve => setTimeout(resolve, 0));
        releaseFirst(); await adding; await fetchState(true);
        return { ordered: !overlapped, retained: saved[0].label === 'Ordered label' && saved[0].placeholder === 'Ordered placeholder'
          && saved.length === previousFields.length + 1 };
      } finally { window.fetch = original; board.fields = previousFields; closeDrawer(); }
    });
    check(orderedFields.ordered && orderedFields.retained, 'rapid board field edits and additions must save in order without losing newer values');

    const reopenedFields = await current.evaluate(async () => {
      await openDrawer(); await renderDrawer('board');
      const original = window.fetch, board = ST.boards[0], previousFields = JSON.parse(JSON.stringify(board.fields));
      let saved = previousFields, writes = 0, releaseFirst;
      window.fetch = (url, options) => {
        if (url === '/api/boards/' + board.id && options.method === 'PUT') {
          const fields = JSON.parse(options.body).fields;
          const apply = () => { saved = fields; return new Response(JSON.stringify({ board: { ...board, fields } })); };
          if (++writes === 1) return new Promise(resolve => releaseFirst = () => resolve(apply()));
          return Promise.resolve(apply());
        }
        if (url === '/api/state') {
          const snapshot = JSON.parse(JSON.stringify(ST)); snapshot.boards.find(b => b.id === board.id).fields = saved;
          return Promise.resolve(new Response(JSON.stringify(snapshot)));
        }
        return original(url, options);
      };
      try {
        const label = document.querySelector('#d-body [aria-label="字段标签"]'); label.value = 'Saved across reopen'; label.onchange();
        await fetchState(true); closeDrawer(); await openDrawer();
        const retainedDraft = document.querySelector('#d-body [aria-label="字段标签"]').value === 'Saved across reopen';
        const placeholder = document.querySelector('#d-body [aria-label="字段占位提示"]'); placeholder.value = 'Edited after reopen'; placeholder.onchange();
        releaseFirst();
        while (pendingBoardFields.has(board.id)) await pendingBoardFields.get(board.id);
        await fetchState(true);
        return { retainedDraft, label: saved[0].label, placeholder: saved[0].placeholder };
      } finally { window.fetch = original; board.fields = previousFields; closeDrawer(); }
    });
    check(reopenedFields.retainedDraft && reopenedFields.label === 'Saved across reopen' && reopenedFields.placeholder === 'Edited after reopen',
      'reopening board settings during an outstanding save must preserve the pending fields before the next full-schema save: ' + JSON.stringify(reopenedFields));

    const failedReopenedFields = await current.evaluate(async () => {
      await openDrawer(); await renderDrawer('board');
      const original = window.fetch, board = ST.boards[0], previousFields = JSON.parse(JSON.stringify(board.fields));
      let saved = previousFields, releaseFirst, writes = 0;
      window.fetch = (url, options) => {
        if (url === '/api/boards/' + board.id && options.method === 'PUT') {
          if (++writes === 1) return new Promise(resolve => releaseFirst = () => resolve(new Response('{"error":"fixture schema rejected"}', { status: 400 })));
          saved = JSON.parse(options.body).fields;
          return Promise.resolve(new Response(JSON.stringify({ board: { ...board, fields: saved } })));
        }
        if (url === '/api/state') {
          const snapshot = JSON.parse(JSON.stringify(ST)); snapshot.boards.find(b => b.id === board.id).fields = saved;
          return Promise.resolve(new Response(JSON.stringify(snapshot)));
        }
        return original(url, options);
      };
      try {
        const label = document.querySelector('#d-body [aria-label="字段标签"]'); label.value = 'Rejected after reopen'; label.onchange();
        closeDrawer(); await openDrawer(); releaseFirst();
        while (pendingBoardFields.has(board.id)) await pendingBoardFields.get(board.id).catch(() => {});
        await fetchState(true);
        const rolledBack = document.querySelector('#d-body [aria-label="字段标签"]').value === previousFields[0].label;
        const placeholder = document.querySelector('#d-body [aria-label="字段占位提示"]'); placeholder.value = 'After rejected schema'; placeholder.onchange();
        while (pendingBoardFields.has(board.id)) await pendingBoardFields.get(board.id);
        await fetchState(true);
        return { rolledBack, label: saved[0].label, expected: previousFields[0].label };
      } finally { window.fetch = original; board.fields = previousFields; closeDrawer(); }
    });
    check(failedReopenedFields.rolledBack && failedReopenedFields.label === failedReopenedFields.expected,
      'a rejected schema save must roll back a reopened board editor before its next save: ' + JSON.stringify(failedReopenedFields));

    const staleBoardSnapshot = await current.evaluate(async () => {
      await openDrawer(); await renderDrawer('board');
      const original = window.fetch, board = ST.boards[0], previousFields = JSON.parse(JSON.stringify(board.fields));
      let saved = previousFields, releaseState, holdState = true;
      window.fetch = (url, options) => {
        if (url === '/api/boards/' + board.id && options.method === 'PUT') {
          saved = JSON.parse(options.body).fields;
          return Promise.resolve(new Response(JSON.stringify({ board: { ...board, fields: saved } })));
        }
        if (url === '/api/state') {
          const snapshot = JSON.parse(JSON.stringify(ST)); snapshot.boards.find(b => b.id === board.id).fields = saved;
          const serialized = JSON.stringify(snapshot);
          if (holdState) { holdState = false; return new Promise(resolve => releaseState = () => resolve(new Response(serialized))); }
          return Promise.resolve(new Response(serialized));
        }
        return original(url, options);
      };
      try {
        const stale = fetchState(true);
        const label = document.querySelector('#d-body [aria-label="字段标签"]'); label.value = 'Newer than snapshot'; label.onchange();
        while (pendingBoardFields.has(board.id)) await pendingBoardFields.get(board.id);
        releaseState(); await stale; closeDrawer(); await openDrawer();
        const retained = document.querySelector('#d-body [aria-label="字段标签"]').value === 'Newer than snapshot';
        await fetchState(true);
        saved = saved.map((field, i) => i === 0 ? { ...field, label: 'Later external change' } : field);
        await fetchState(true); closeDrawer(); await openDrawer();
        return { retained, external: document.querySelector('#d-body [aria-label="字段标签"]').value };
      } finally { window.fetch = original; board.fields = previousFields; closeDrawer(); }
    });
    check(staleBoardSnapshot.retained, 'an older state response arriving after schema save must not restore the old schema on reopen');
    check(staleBoardSnapshot.external === 'Later external change', 'settled board drafts must yield to a later authoritative external schema change');

    const addingFields = await current.evaluate(async () => {
      await openDrawer(); await renderDrawer('board');
      const original = window.fetch, board = ST.boards[0], previousFields = JSON.parse(JSON.stringify(board.fields));
      let saved = previousFields, writes = 0, failNext = false;
      const releases = [];
      window.fetch = (url, options) => {
        if (url === '/api/boards/' + board.id && options.method === 'PUT') {
          const fields = JSON.parse(options.body).fields;
          if (failNext) { failNext = false; return Promise.resolve(new Response('{"error":"fixture field failure"}', { status: 400 })); }
          const apply = () => { saved = fields; return new Response(JSON.stringify({ board: { ...board, fields } })); };
          if (++writes <= 2) return new Promise(resolve => releases.push(() => resolve(apply())));
          return Promise.resolve(apply());
        }
        if (url === '/api/state') {
          const snapshot = JSON.parse(JSON.stringify(ST)); snapshot.boards.find(b => b.id === board.id).fields = saved;
          return Promise.resolve(new Response(JSON.stringify(snapshot)));
        }
        return original(url, options);
      };
      const add = () => [...document.querySelectorAll('#d-body button')].find(button => button.textContent === '+ 字段').onclick();
      try {
        const adding = add();
        const label = document.querySelector('#d-body [aria-label="字段标签"]'); label.value = 'Edited during addition'; label.onchange();
        releases.shift()(); await new Promise(resolve => setTimeout(resolve, 0));
        await fetchState(true);
        const keptDraft = document.querySelector('#d-body [aria-label="字段标签"]').value === 'Edited during addition';
        releases.shift()(); await adding;
        while (pendingBoardFields.has(board.id)) await pendingBoardFields.get(board.id);
        await fetchState(true);
        const retained = saved.length === previousFields.length + 1 && saved[0].label === 'Edited during addition';
        failNext = true; await add(); await fetchState(true);
        const rolledBack = document.querySelectorAll('#d-body .tab-intro + .sec .fieldrow').length === saved.length;
        const repaired = document.querySelector('#d-body [aria-label="字段标签"]'); repaired.value = 'Edited after failure'; repaired.onchange();
        while (pendingBoardFields.has(board.id)) await pendingBoardFields.get(board.id);
        await fetchState(true);
        return { keptDraft, retained, rolledBack, recovered: saved.length === previousFields.length + 1 && saved[0].label === 'Edited after failure' };
      } finally { window.fetch = original; board.fields = previousFields; closeDrawer(); }
    });
    check(addingFields.keptDraft && addingFields.retained, 'editing during a pending field addition must retain the added field and resist intermediate state refreshes');
    check(addingFields.rolledBack && addingFields.recovered, 'a failed field addition must remove its optimistic row and leave later edits usable');

    const generatedFields = await current.evaluate(async () => {
      await openDrawer();
      const original = window.fetch, board = ST.boards[0], previousFields = board.fields;
      board.fields = ['target', 'field2', 'field3'].map(key => ({ key, label: key }));
      let saved = JSON.parse(JSON.stringify(board.fields));
      window.fetch = (url, options) => {
        if (url === '/api/boards/' + board.id && options.method === 'PUT') {
          const fields = JSON.parse(options.body).fields;
          if (new Set(fields.map(f => f.key)).size !== fields.length) return Promise.resolve(new Response('{"error":"duplicate field"}', { status: 400 }));
          saved = fields;
          return Promise.resolve(new Response(JSON.stringify({ board: { ...board, fields } })));
        }
        if (url === '/api/state') {
          const snapshot = JSON.parse(JSON.stringify(ST)); snapshot.boards.find(b => b.id === board.id).fields = saved;
          return Promise.resolve(new Response(JSON.stringify(snapshot)));
        }
        return original(url, options);
      };
      const add = () => [...document.querySelectorAll('#d-body button')].find(button => button.textContent === '+ 字段').onclick();
      try {
        await renderDrawer('board');
        const row = [...document.querySelectorAll('#d-body .fieldrow')].find(row => row.querySelector('input').value === 'field2');
        row.querySelector('[aria-label="删除字段"]').onclick(); await fetchState(true); await add();
        const afterDelete = saved.length === 3 && !saved.some(f => f.key === 'field2');
        await fetchState(true);
        const key = [...document.querySelectorAll('#d-body [aria-label="字段标识"]')].find(input => input.value === 'field3');
        key.value = 'field5'; key.onchange(); await add();
        await fetchState(true);
        return { afterDelete, afterRename: saved.length === 4 && saved.some(f => f.key === 'field5') && !saved.some(f => f.key === 'field3') };
      } finally { window.fetch = original; board.fields = previousFields; closeDrawer(); }
    });
    check(generatedFields.afterDelete, 'adding a field after deleting a generated key must choose an unused key');
    check(generatedFields.afterRename, 'adding a field immediately after renaming a key must preserve that current edit');

    const deletedBoardDraft = await current.evaluate(async () => {
      await openDrawer(); await renderDrawer('board');
      const original = window.fetch, previousBoards = [...ST.boards], board = ST.boards.find(b => b.id === 'misc'), previousFields = board.fields;
      let releaseSave, deleted = false;
      window.fetch = (url, options) => {
        if (url === '/api/boards/' + board.id && options.method === 'PUT') {
          const fields = JSON.parse(options.body).fields;
          return new Promise(resolve => releaseSave = () => resolve(new Response(JSON.stringify({ board: { ...board, fields } }))));
        }
        if (url === '/api/state') {
          const snapshot = JSON.parse(JSON.stringify(ST));
          if (deleted) snapshot.boards = snapshot.boards.filter(b => b.id !== board.id);
          return Promise.resolve(new Response(JSON.stringify(snapshot)));
        }
        return original(url, options);
      };
      try {
        const section = [...document.querySelectorAll('#d-body .sec')].find(element => element.querySelector('[aria-label="板块名称"]')?.value === board.name);
        const pending = [...section.querySelectorAll('button')].find(button => button.textContent === '+ 字段').onclick();
        deleted = true; await fetchState(true); releaseSave(); await pending; await fetchState(true);
        closeDrawer(); await openDrawer();
        return !ST.boards.some(b => b.id === board.id) && !pendingBoardFields.has(board.id) && !boardFieldDrafts.has(board.id)
          && ![...document.querySelectorAll('#d-body [aria-label="板块名称"]')].some(input => input.value === board.name);
      } finally { window.fetch = original; board.fields = previousFields; ST.boards = previousBoards; closeDrawer(); await fetchState(true); }
    });
    check(deletedBoardDraft, 'deleting a board during a pending schema response must release its draft without restoring the deleted board');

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
          for (const works of [true, false]) {
            let copied = null;
            // LAN http 页面没有 clipboard API:先走 execCommand,仍失败才选中文本让用户 Ctrl+C
            document.execCommand = command => {
              const area = document.activeElement;
              if (command === 'copy' && works) copied = area.value.slice(area.selectionStart, area.selectionEnd);
              return works;
            };
            const input = document.querySelector('#d-body [name=tk]');
            input.value = 'masked';
            let error = '';
            try { await document.querySelector('#d-body [name=copy]').onclick(); } catch (e) { error = e.message; }
            results.push(!error && (works ? copied === TOKEN && input.value === 'masked'
              : input.value === TOKEN && input.selectionStart === 0 && input.selectionEnd === TOKEN.length));
          }
        }
      } finally { delete document.execCommand; if (saved) Object.defineProperty(navigator, 'clipboard', saved); else delete navigator.clipboard; }
      return results;
    });
    check(clipboard.every(Boolean), 'copying a token must fall back to execCommand, then to selected text, when the clipboard API is absent or denied');

    const resetAuthorization = await current.evaluate(async () => {
      await openDrawer(); await renderDrawer('sys');
      const original = window.fetch, originalConfirm = window.confirm, previousToken = TOKEN;
      let releaseReset;
      window.confirm = () => true;
      window.fetch = (url, options) => url === '/api/config/reset-token'
        ? new Promise(resolve => releaseReset = resolve)
        : url === '/api/models' ? Promise.resolve(new Response('{"error":"old token expired during reset"}', { status: 401 }))
          : original(url, options);
      try {
        const pending = document.querySelector('#d-body [name=reset]').onclick();
        await api('GET', '/api/models').catch(() => {});
        releaseReset(new Response('{"token":"rotated-fixture-token"}'));
        await pending;
        return { token: TOKEN, persisted: localStorage.getItem('ops-token'), loginOpen: document.querySelector('#boot').classList.contains('show') };
      } finally {
        window.fetch = original; window.confirm = originalConfirm; TOKEN = previousToken; localStorage.setItem('ops-token', previousToken);
        document.querySelector('#boot').classList.remove('show'); closeDrawer();
      }
    });
    check(resetAuthorization.token === 'rotated-fixture-token' && resetAuthorization.persisted === 'rotated-fixture-token' && !resetAuthorization.loginOpen,
      'a successful token reset must finish automatic login when an old request returns unauthorized before the reset response: ' + JSON.stringify(resetAuthorization));

    const resetNewerLogin = await current.evaluate(async () => {
      await openDrawer(); await renderDrawer('sys');
      const original = window.fetch, originalConfirm = window.confirm, previousToken = TOKEN;
      let releaseReset;
      window.confirm = () => true;
      window.fetch = (url, options) => url === '/api/config/reset-token' ? new Promise(resolve => releaseReset = resolve) : original(url, options);
      try {
        const pending = document.querySelector('#d-body [name=reset]').onclick();
        showBoot(); document.querySelector('#boot-token').value = 'newer-manual-login';
        await document.querySelector('#boot-go').onclick({ type: 'click' });
        releaseReset(new Response('{"token":"older-reset-result"}')); await pending;
        return { token: TOKEN, persisted: localStorage.getItem('ops-token'), loginOpen: document.querySelector('#boot').classList.contains('show') };
      } finally {
        window.fetch = original; window.confirm = originalConfirm; TOKEN = previousToken; localStorage.setItem('ops-token', previousToken);
        document.querySelector('#boot').classList.remove('show'); closeDrawer();
      }
    });
    check(resetNewerLogin.token === 'newer-manual-login' && resetNewerLogin.persisted === 'newer-manual-login' && !resetNewerLogin.loginOpen,
      'a delayed reset response must not replace a newer manually validated login: ' + JSON.stringify(resetNewerLogin));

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
        const burst = { created, rows: box.querySelectorAll('.ln').length, tail: box.querySelector('.message-content').lastElementChild.textContent };
        termAppend(c, '-continued'); renderTermInc(t, box);
        const continued = box.querySelector('.message-content').lastElementChild.textContent === 'tail-continued';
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
    await current.evaluate(async () => { await fetchState(true); setWorkspace('work'); document.querySelector('#task-search').value = 'Fixture challenge'; applyTaskFilters(); });
    check(await current.locator('.card:visible').count() === 0, 'hidden boards must remain hidden while filtering');
    check(await current.locator('#filter-empty').isVisible() && (await current.locator('#filter-count').textContent()).startsWith('显示 0 /'), 'hidden-board matches must not inflate the visible result count');

    const startup = await context.newPage();
    await startup.addInitScript(() => {
      sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'initial-valid'); window.fixtureStreams = [];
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
