'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async page => {
  const context = await page.context().browser().newContext();
  const html = require('../web/page.cjs').renderPage(path.join(__dirname, '..'));
  const failures = [], errors = [], created = [];
  let checks = 0;
  const check = (value, message) => { checks++; if (!value) failures.push(message); };
  const state = {
    boards: [{ id: 'web', name: 'Web', fields: [], slots: 1 }], challenges: [], variants: { web: [] },
    config: { workspace: 'C:\\local-ctf', defaultModel: { providerId: 'fixture', modelId: 'model' },
      defaultMode: 'yolo', maxConcurrent: 4, flagRegex: '', executors: [{ id: 'remote-ctf', user: 'ctf', host: 'fixture', engines: ['zcode'], remoteRoot: '/opt/remote-ctf' }] },
    serverOk: true,
  };
  const configuredExecutors = state.config.executors;
  state.config.executors = [];
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    let result = { ok: true };
    if (url.pathname === '/api/state') result = state;
    else if (url.pathname === '/api/models') result = { providers: [] };
    else if (url.pathname === '/api/challenges' && req.method() === 'POST') {
      const fields = req.postDataJSON(); created.push(fields);
      const c = { ...fields, id: 'c_' + (created.length + 100).toString(16).padStart(6, '0'), dir: fields.title,
        attachments: [], status: 'draft', mode: 'yolo', timeline: [], logTail: '', projectPath: (fields.executor === 'local' ? 'C:\\local-ctf\\tasks\\' : '/opt/remote-ctf/tasks/') + fields.title };
      state.challenges.push(c); result.challenge = c;
    } else if (url.pathname.startsWith('/api/challenges/') && req.method() === 'PUT') {
      const c = state.challenges.find(c => c.id === url.pathname.split('/').pop());
      Object.assign(c, req.postDataJSON()); result.challenge = c;
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(result) });
  });
  try {
    const current = await context.newPage();
    current.on('pageerror', error => errors.push(error.message));
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.goto('http://projects.fixture/');
    const quick = current.locator('#composer');
    await current.waitForFunction(() => !!ST);
    state.config.executors = configuredExecutors;
    await current.evaluate(() => fetchState(true));
    check(await quick.locator('[name=executor] option[value="remote-ctf"]').count() === 1, 'the composer refreshes projects after a server restart');
    await quick.locator('[name=executor]').selectOption('remote-ctf');
    await quick.locator('[name=title]').fill('remote-quick');
    await quick.locator('[name=go]').click();
    await current.waitForFunction(() => ST.challenges.length === 1);
    check(created[0].executor === 'remote-ctf', 'quick entry sends the chosen remote project');
    const first = current.locator('.card').first();
    check(await first.locator('[name=ex]').inputValue() === 'remote-ctf', 'remote project survives card creation');
    check((await first.locator('.project-path').innerText()).includes('/opt/remote-ctf/tasks/'), 'card displays its remote task directory');
    check(await first.locator('[name=ex]').isVisible() && !await first.locator('.detail').isVisible(), 'project selection remains visible with details collapsed');
    await first.getByRole('button', { name: '展开或收起题目详情' }).click();
    check(await first.locator('.detail [name=board]').isVisible(), 'the details toggle reveals the task details');
    await first.getByRole('button', { name: '展开或收起题目详情' }).click();
    await first.locator('[name=ex]').selectOption('local');
    await current.waitForFunction(() => ST.challenges[0].executor === 'local');
    await current.evaluate(() => fetchState(true));
    check(await first.locator('[name=ex]').inputValue() === 'local', 'manual per-card change persists after refresh');
    check(await quick.locator('[name=executor]').inputValue() === 'remote-ctf', 'the composer keeps its project for the next challenge');
    await quick.locator('[name=title]').fill('remote-single');
    await quick.locator('[name=go]').click();
    await current.waitForFunction(() => ST.challenges.length === 2);
    check(created[1].executor === 'remote-ctf', 'consecutive entries reuse the chosen remote project');
    const form = quick;
    await quick.locator('details.bulk summary').click();
    state.config.executors = [...configuredExecutors, { ...configuredExecutors[0], id: 'remote-extra' }];
    await current.evaluate(() => fetchState(true));
    check(await form.locator('[name=executor] option[value="remote-extra"]').count() === 1, 'the open composer refreshes project choices');
    await form.locator('[name=executor]').selectOption('remote-ctf');
    await current.evaluate(() => fetchState(true));
    check(await form.locator('[name=executor]').inputValue() === 'remote-ctf', 'project refresh preserves a valid manual choice');
    await form.locator('[name=bulk]').fill('remote-bulk-a\nremote-bulk-b');
    await form.locator('[name=bulk-go]').click();
    await current.waitForFunction(() => ST.challenges.length === 4);
    check(created.slice(2).every(c => c.executor === 'remote-ctf'), 'bulk import applies the composer project selection');
    state.challenges[0].status = 'running'; state.challenges[0].turnActive = true;
    await current.evaluate(() => fetchState(true));
    check(await first.locator('[name=ex]').isDisabled(), 'running task cannot switch project');
    await current.setViewportSize({ width: 390, height: 844 });
    check(await current.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'project controls fit mobile width');
    const paused = await current.evaluate(async () => {
      const old = { ...ST.challenges[0] }, config = ST.config, original = window.fetch;
      const legacy = { id: 'legacy', type: 'ssh', host: 'fixture', user: 'ctf', engines: ['claude', 'codex'], maxSlots: 1, remoteRoot: '~/ctf' };
      const mixed = { ...config.executors[0], engines: ['claude', 'zcode'], port: 22, maxSlots: 1 };
      let saved;
      window.fetch = (url, options) => {
        if (url === '/api/config' && options?.method === 'PUT') { saved = JSON.parse(options.body); return Promise.resolve(new Response('{"ok":true}')); }
        if (url === '/api/challenges/' + ST.challenges[0].id && options?.method === 'PUT') return Promise.resolve(new Response(JSON.stringify({
          challenge: { ...ST.challenges[0], executor: 'local', engine: null, executionPaused: '', projectPath: 'C:\\local-ctf\\tasks\\history', status: 'draft', sessionId: null, remoteSession: null },
        })));
        return original(url, options);
      };
      const body = document.createElement('div');
      try {
        ST.config = { ...config, executors: [{ ...mixed, engines: ['zcode'] }], savedExecutors: [legacy, mixed] };
        const c = ST.challenges[0];
        Object.assign(c, { executor: 'legacy', engine: 'claude', executionPaused: '自建 SSH Claude/Codex 已暂停', status: 'idle', sessionId: 'r_history', turnActive: false });
        refreshCardShell(c);
        const card = els.get(c.id), select = card.querySelector('[name=ex]');
        const history = select.value === 'legacy' && select.selectedOptions[0].disabled && select.selectedOptions[0].textContent.includes('legacy');
        const blocked = card.querySelector('[name=go]').disabled && card.querySelector('.feedrow input').disabled;
        renderConnTab(body);
        const zcodeOnly = [...body.querySelectorAll('[name=engines] option')].every(o => o.value === 'zcode') && body.querySelectorAll('.exrow').length === 1;
        const noLegacyChoice = !projectOptions().includes('value="legacy"');
        await body._saveExecutors();
        const preserved = JSON.stringify(saved.executors.find(e => e.id === legacy.id)) === JSON.stringify(legacy)
          && JSON.stringify(saved.executors.find(e => e.id === mixed.id).engines) === JSON.stringify(mixed.engines);
        await saveField(c, { executor: 'local' });
        const switched = !card.querySelector('[name=go]').disabled && card.querySelector('[name=ex]').value === 'local'
          && card.querySelector('.project-path').textContent.includes('C:\\local-ctf');
        Object.assign(c, { status: 'idle', sessionId: 'sess_renamed', sessionDir: 'previous-dir' }); refreshCardShell(c);
        const renamed = card.querySelector('.feedrow input').disabled && card.querySelector('.project-path').textContent.includes('重新派发');
        return { history, blocked, zcodeOnly, noLegacyChoice, preserved, switched, renamed };
      } finally {
        window.fetch = original; ST.config = config;
        const c = ST.challenges[0]; for (const key of Object.keys(c)) if (!(key in old)) delete c[key];
        Object.assign(c, old); refreshCardShell(c);
      }
    });
    check(paused.history && paused.blocked, 'paused history keeps its executor label and disables dispatch and continuation');
    check(paused.zcodeOnly && paused.noLegacyChoice, 'entry and settings expose only active zcode projects');
    check(paused.preserved, 'saving active settings preserves dormant hosts and mixed engine configuration');
    check(paused.switched, 'switching paused history to local immediately unlocks dispatch and refreshes its directory');
    check(paused.renamed, 'a renamed local session requires redispatch before continuation');
    const antigravity = await current.evaluate(() => {
      const c = ST.challenges[1]; Object.assign(c, { executor: 'antigravity', model: null, status: 'draft' });
      refreshCardShell(c);
      const card = els.get(c.id), mode = card.querySelector('[name=mode]');
      MODELS = [{ providerId: 'fixture', models: ['zc-model'] }, { providerId: 'antigravity', models: ['default', 'ag-model'] }]; modelsVersion++;
      fillModelSelect(card.querySelector('[name=cmodel]'), null, 'antigravity');
      composer.querySelector('[name=executor]').value = 'antigravity';
      composer.querySelector('[name=executor]').dispatchEvent(new Event('change'));
      return { selected: card.querySelector('[name=ex]').value, mode: mode.value, disabled: mode.disabled,
        models: card.querySelector('[name=cmodel]').textContent, entryModels: composer.querySelector('[name=qmodel]').textContent };
    });
    check(antigravity.selected === 'antigravity', 'Antigravity remains a selectable local desktop');
    check(antigravity.mode === 'desktop' && antigravity.disabled, 'Antigravity permissions explicitly follow the desktop');
    check(antigravity.models.includes('ag-model') && !antigravity.models.includes('zc-model'), 'Antigravity card models exclude ZCode providers');
    check(antigravity.entryModels.includes('ag-model') && !antigravity.entryModels.includes('zc-model'), 'entry model selection follows its desktop');
    const demoAg = await current.evaluate(async () => {
      ST.config.demo = { enabled: true, models: ['Demo model'] }; modelsVersion++;
      const c = ST.challenges[1]; c.model = { providerId: 'antigravity', modelId: 'ag-model' };
      const card = els.get(c.id); fillModelControls(c, card);
      fillModelSelect(card.querySelector('[name=cmodel]'), c.model, 'antigravity');
      syncQuickConfig(composer, composerBoard());
      return { value: card.querySelector('[name=cmodel]').value, options: card.querySelector('[name=cmodel]').textContent };
    });
    check(demoAg.value.includes('ag-model') && demoAg.options.includes('ag-model') && !demoAg.options.includes('Demo model'), 'demo presentation never replaces an Antigravity model');
    await quick.locator('[name=title]').fill('ag-demo-explicit');
    await quick.locator('[name=qmodel]').selectOption({ label: 'antigravity · ag-model' });
    await quick.locator('[name=go]').click();
    await current.waitForFunction(() => ST.challenges.length === 5);
    check(created.at(-1).executor === 'antigravity' && created.at(-1).model?.modelId === 'ag-model', 'demo mode submits the selected Antigravity model unchanged');
    const switched = state.challenges.at(-1);
    switched.executor = 'local';
    await current.evaluate(() => fetchState(true));
    const switchedMode = current.locator('.card[data-cid="' + switched.id + '"] [name=mode]');
    check(await switchedMode.isEnabled() && await switchedMode.inputValue() === 'yolo' && await switchedMode.locator('option[value=desktop]').count() === 0,
      'a card switched back to ZCode offers only its supported modes');
    check(errors.length === 0, 'project flow has no page errors: ' + errors.join('; '));
  } finally { await context.close(); }
  return { checks, failures };
};
