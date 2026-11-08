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
    boards: [{ id: 'web', name: 'Web', fields: [{ key: 'target', label: 'Target' }, { key: 'bonus', label: 'Bonus' }], order: 1 },
      { id: 'misc', name: 'Misc', fields: [{ key: 'target', label: 'Target' }], order: 2 }],
    challenges: [], variants: { web: [], misc: [] }, serverOk: true,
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
      const board = state.boards.find(b => b.id === body.boardId);
      const missing = board.fields.find(field => field.required && !body.extra?.[field.key]);
      if (missing) { status = 400; result = { error: 'Required field: ' + missing.label }; }
      else result = { challenge: { id: 'c_' + (0xaaaa00 + created.length).toString(16) } };
    }
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(result) });
  });
  try {
    const current = await context.newPage();
    current.on('pageerror', error => errors.push(error.message));
    await current.addInitScript(() => { localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.goto('http://maintenance.fixture/');
    await current.waitForFunction(() => !!ST);
    const form = current.locator('#composer');

    await form.locator('[name=title]').fill('kept title');
    await form.locator('[name=desc]').fill('kept description');
    await form.locator('[name=qf_target]').fill('kept target');
    await form.locator('[name=qf_bonus]').fill('kept bonus');
    await form.getByRole('radio', { name: /Misc/ }).click();
    check(await form.locator('[name=title]').inputValue() === 'kept title' && await form.locator('[name=desc]').inputValue() === 'kept description'
      && await form.locator('[name=qf_target]').inputValue() === 'kept target' && await form.locator('[name=qf_bonus]').count() === 0,
    'switching category must keep shared fields and drop fields the new board lacks');
    await current.keyboard.press('Alt+1');
    check(await form.getByRole('radio', { name: /Web/ }).getAttribute('aria-checked') === 'true'
      && await form.locator('[name=qf_bonus]').inputValue() === 'kept bonus', 'Alt+digit must switch back and restore a stashed field value');
    await form.locator('[name=title]').fill('');
    await form.locator('[name=desc]').fill('');
    await form.locator('[name=qf_target]').fill('');
    await form.locator('[name=qf_bonus]').fill('');

    await form.locator('[name=title]').fill('preserved title');
    await form.locator('[name=desc]').fill('preserved description');
    await form.locator('[name=qf_target]').fill('preserved target');
    await form.locator('[name=qf_target]').focus();
    state.boards[0].fields.push({ key: 'required_target', label: 'Required Target', required: true });
    await current.evaluate(() => fetchState(true));
    const required = form.locator('[name=qf_required_target]');
    check(await required.count() === 1 && (await form.locator('label[for="' + await required.getAttribute('id') + '"]').innerText()).includes('*'),
      'the composer must show a newly required board field with its required marker');
    check(await form.locator('[name=title]').inputValue() === 'preserved title'
      && await form.locator('[name=desc]').inputValue() === 'preserved description'
      && await form.locator('[name=qf_target]').inputValue() === 'preserved target',
    'refreshing composer fields must retain the existing draft');
    check(await form.locator('[name=qf_target]').evaluate(node => document.activeElement === node),
      'adding a composer field must preserve focus on an existing field');
    if (await required.count()) await required.fill('new required value');
    await current.evaluate(() => qSubmit(document.querySelector('#composer')));
    check(created.at(-1)?.extra?.required_target === 'new required value'
      && await form.locator('[name=title]').inputValue() === '', 'the updated composer must submit its required value successfully');

    await form.locator('details.bulk summary').click();
    await form.locator('[name=bulk]').fill('bulk-one\nbulk-two');
    await current.evaluate(() => document.querySelectorAll('#toasts .toast').forEach(node => node.remove()));
    await current.evaluate(() => document.querySelector('#composer [name=bulk-go]').onclick());
    const feedback = await current.locator('#toasts').innerText();
    check(feedback.includes('2') && feedback.includes('Required Target'), 'an entirely failed bulk import must report the failure count and actual server reason');
    check(await form.locator('[name=bulk]').inputValue() === 'bulk-one\nbulk-two', 'failed bulk rows must remain editable for retry');
    check(errors.length === 0, 'maintenance fixtures must have no page errors: ' + errors.join('; '));
  } finally { await context.close(); }
  return { checks, failures };
};
