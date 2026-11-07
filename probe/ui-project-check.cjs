'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async page => {
  const context = await page.context().browser().newContext();
  const html = fs.readFileSync(path.join(__dirname, '..', 'console.html'), 'utf8');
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
    await current.addInitScript(() => { localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.goto('http://projects.fixture/');
    const quick = current.locator('.qcard');
    await current.locator('.addbtn').click();
    state.config.executors = configuredExecutors;
    await current.evaluate(() => fetchState(true));
    check(await quick.locator('[name=executor] option[value="remote-ctf"]').count() === 1, 'quick entry refreshes projects after a server restart');
    check(await current.locator('.newform [name=executor] option[value="remote-ctf"]').count() === 1, 'open single entry refreshes projects after a server restart');
    await current.locator('.newform [name=c]').click();
    await quick.locator('[name=executor]').selectOption('remote-ctf');
    await quick.locator('[name=title]').fill('remote-quick');
    await quick.locator('[name=go]').click();
    await current.waitForFunction(() => ST.challenges.length === 1);
    check(created[0].executor === 'remote-ctf', 'quick entry sends the chosen remote project');
    const first = current.locator('.card').first();
    check(await first.locator('[name=ex]').inputValue() === 'remote-ctf', 'remote project survives card creation');
    check((await first.locator('.project-path').innerText()).includes('/opt/remote-ctf/tasks/'), 'card displays its remote task directory');
    await first.getByRole('button', { name: '展开或收起题目详情' }).click();
    check(await first.locator('[name=ex]').isVisible(), 'project selection remains visible with details collapsed');
    await first.locator('[name=ex]').selectOption('local');
    await current.waitForFunction(() => ST.challenges[0].executor === 'local');
    await current.evaluate(() => fetchState(true));
    check(await first.locator('[name=ex]').inputValue() === 'local', 'manual per-card change persists after refresh');
    await current.locator('.addbtn').click();
    const form = current.locator('.newform');
    await form.locator('[name=executor]').selectOption('remote-ctf');
    await form.locator('[name=title]').fill('remote-single');
    await form.locator('[name=ok]').click();
    await current.waitForFunction(() => ST.challenges.length === 2);
    check(created[1].executor === 'remote-ctf', 'single entry sends the chosen remote project');
    await form.locator('[name=bulk]').click();
    state.config.executors = [...configuredExecutors, { ...configuredExecutors[0], id: 'remote-extra' }];
    await current.evaluate(() => fetchState(true));
    check(await form.locator('[name=executor] option[value="remote-extra"]').count() === 1, 'open bulk entry refreshes project choices');
    await form.locator('[name=executor]').selectOption('remote-ctf');
    await current.evaluate(() => fetchState(true));
    check(await form.locator('[name=executor]').inputValue() === 'remote-ctf', 'project refresh preserves a valid manual choice');
    await form.locator('[name=bulk]').fill('remote-bulk-a\nremote-bulk-b');
    await form.locator('[name=go]').click();
    await current.waitForFunction(() => ST.challenges.length === 4);
    check(created.slice(2).every(c => c.executor === 'remote-ctf'), 'bulk import applies its explicit project selection');
    state.challenges[0].status = 'running'; state.challenges[0].turnActive = true;
    await current.evaluate(() => fetchState(true));
    check(await first.locator('[name=ex]').isDisabled(), 'running task cannot switch project');
    await current.setViewportSize({ width: 390, height: 844 });
    check(await current.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'project controls fit mobile width');
    check(errors.length === 0, 'project flow has no page errors: ' + errors.join('; '));
  } finally { await context.close(); }
  return { checks, failures };
};
