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
    boards: [{ id: 'web', name: 'Web', fields: [{ key: 'target', label: 'Target' }], slots: 2, order: 1 }],
    challenges: [], variants: { web: [] }, serverOk: true,
    config: { workspace: 'fixture', defaultModel: { providerId: 'fixture', modelId: 'model' },
      defaultMode: 'yolo', maxConcurrent: 4, flagRegex: '', executors: [] },
  };
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    let status = 200, result = { ok: true };
    if (url.pathname === '/api/state') result = state;
    else if (url.pathname === '/api/models') result = { providers: [] };
    else if (url.pathname === '/api/challenges' && request.method() === 'POST') {
      const body = request.postDataJSON(); created.push(body);
      const missing = state.boards[0].fields.find(field => field.required && !body.extra?.[field.key]);
      if (missing) { status = 400; result = { error: 'Required field: ' + missing.label }; }
      else result = { challenge: { id: 'c_aaaaaa' } };
    }
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(result) });
  });
  try {
    const current = await context.newPage();
    current.on('pageerror', error => errors.push(error.message));
    await current.addInitScript(() => { localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.goto('http://maintenance.fixture/');
    await current.waitForFunction(() => !!ST);

    for (const name of ['title', 'desc', 'url', 'qf_target']) {
      state.boards[0].slots = 2;
      await current.evaluate(() => fetchState(true));
      await current.locator('.qcard').last().locator(`[name=${name}]`).fill('unsaved ' + name);
      state.boards[0].slots = 1;
      await current.evaluate(() => fetchState(true));
      const values = await current.locator(`.qcard [name=${name}]`).evaluateAll(nodes => nodes.map(node => node.value));
      check(values.includes('unsaved ' + name), 'reducing quick slots must preserve a text-only ' + name + ' draft');
      await current.locator(`.qcard [name=${name}]`).evaluateAll(nodes => nodes.forEach(node => node.value = ''));
      await current.evaluate(() => fetchState(true));
      check(await current.locator('.qcard').count() === 1, 'an emptied extra quick draft must yield to the configured slot count');
    }

    await current.locator('.addbtn').click();
    const form = current.locator('.newform');
    await form.locator('[name=title]').fill('preserved title');
    await form.locator('[name=desc]').fill('preserved description');
    await form.locator('[name=x_target]').fill('preserved target');
    await form.locator('[name=x_target]').focus();
    state.boards[0].fields.push({ key: 'required_target', label: 'Required Target', required: true });
    await current.evaluate(() => fetchState(true));
    const required = form.locator('[name=x_required_target]');
    check(await required.count() === 1, 'an open single-entry form must show a newly required board field');
    check(await form.locator('[name=title]').inputValue() === 'preserved title'
      && await form.locator('[name=desc]').inputValue() === 'preserved description'
      && await form.locator('[name=x_target]').inputValue() === 'preserved target',
    'refreshing single-entry fields must retain the existing draft');
    check(await form.locator('[name=x_target]').evaluate(node => document.activeElement === node),
      'adding a single-entry field must preserve focus on an existing field');
    if (await required.count()) await required.fill('new required value');
    await current.evaluate(() => document.querySelector('.newform [name=ok]').onclick());
    check(created.at(-1)?.extra?.required_target === 'new required value'
      && await form.locator('[name=title]').inputValue() === '', 'the updated single-entry form must submit its required value successfully');

    await form.locator('[name=bulk]').click();
    await form.locator('[name=bulk]').fill('bulk-one\nbulk-two');
    await current.evaluate(() => document.querySelectorAll('#toasts .toast').forEach(node => node.remove()));
    await current.evaluate(() => document.querySelector('.newform [name=go]').onclick());
    const feedback = await current.locator('#toasts').innerText();
    check(feedback.includes('2') && feedback.includes('Required Target'), 'an entirely failed bulk import must report the failure count and actual server reason');
    check(await form.locator('[name=bulk]').inputValue() === 'bulk-one\nbulk-two', 'failed bulk rows must remain editable for retry');
    check(errors.length === 0, 'maintenance fixtures must have no page errors: ' + errors.join('; '));
  } finally { await context.close(); }
  return { checks, failures };
};
