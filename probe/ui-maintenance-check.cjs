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
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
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
    state.challenges.push({ id: 'c_cac001', title: 'refresh fixture', boardId: 'web', dir: 'fixture', status: 'idle',
      sessionId: 'sess_fixture', extra: {}, attachments: [], timeline: [], candidates: [], logTail: '' });
    await current.evaluate(() => fetchState(true));
    const refreshChecks = await current.evaluate(async () => {
      const results = [], c = ST.challenges[0], card = els.get(c.id), title = card.querySelector('.ttl input');
      const assert = (value, message) => results.push([!!value, message]);
      syncCards();
      const observer = new MutationObserver(() => {}); observer.observe(card, { childList: true, subtree: true, characterData: true });
      syncCards();
      assert(observer.takeRecords().length === 0, 'unchanged snapshots must not rebuild text or children in each card'); observer.disconnect();
      c.title = 'updated title'; c.extra.target = 'updated target'; syncCards();
      assert(title.value === c.title && card.querySelector('[name=x_target]').value === 'updated target', 'nested and scalar snapshot edits must render');
      title.focus(); title.value = 'unsent typing'; c.title = 'new server title'; syncCards();
      assert(title.value === 'unsent typing', 'snapshot refresh must preserve focused input');
      title.blur(); syncCards();
      assert(title.value === 'new server title', 'refresh after blur must reconcile the value skipped while focused');
      unsavedEdits.set(c.id, new Map([['title', { value: 'pending title' }]])); syncCards();
      assert(title.value === 'pending title', 'local edits must render during snapshot refresh');
      unsavedEdits.delete(c.id); syncCards();
      assert(title.value === c.title, 'discarded local edits must not remain cached');
      folded.add(c.id); syncCards();
      assert(card.classList.contains('folded'), 'fold changes must render without server changes');
      folded.delete(c.id); syncCards();
      ST.boards[0].fields.push({ key: 'fresh', label: 'New Field' }); ST.variants.web.push({ id: 'new', name: 'New Variant' }); syncCards();
      assert(!!card.querySelector('[name=x_fresh]') && card.querySelector('.vsel').value === 'new', 'board fields and variants must invalidate card rendering');
      ST.config.defaultModel = { providerId: 'fixture', modelId: 'new-default' }; syncCards();
      assert(card.querySelector('[name=cmodel]').selectedOptions[0].textContent.includes('new-default'), 'the inherited model label must follow the actual default model');
      c.model = { providerId: 'fixture', modelId: 'new-default' }; syncCards();
      MODELS = [{ providerId: 'fixture', models: ['new-default'], modelNames: { 'new-default': 'Readable Model Name' } }]; modelsVersion++; syncCards();
      assert(card.querySelector('[name=cmodel]').selectedOptions[0].textContent === 'Readable Model Name', 'a loaded model name must replace its fallback id in the compact selector');
      fillModelSelect(card.querySelector('[name=cmodel]'), c.model);
      ST.config.defaultModel = { providerId: 'fixture', modelId: 'expanded-default' }; syncCards();
      assert(card.querySelector('[name=cmodel]').options[0].textContent.includes('expanded-default'), 'an expanded list must update the default option even while an explicit model is selected');
      c.model = null; syncCards();
      assert(card.querySelector('[name=cmodel]').selectedOptions[0].textContent.includes('expanded-default'), 'an expanded model list must also refresh its inherited default label');
      card._feeding = 'pending message'; syncCards();
      assert(card.querySelector('[name=send]').disabled, 'pending sends must update controls even without a server change');
      card._feeding = false; syncCards();
      assert(!card.querySelector('[name=send]').disabled, 'completed sends must release controls');
      pendingUploads.set(c.id, Promise.resolve()); syncCards();
      assert(card.querySelector('[name=go]').disabled, 'pending uploads must block dispatch');
      pendingUploads.delete(c.id); syncCards();
      assert(!card.querySelector('[name=go]').disabled, 'finished uploads must release dispatch');
      c.logTail = 'restored log'; syncCards();
      assert(card.querySelector('.term-h .live').textContent === 'restored log', 'log snapshots must update closed terminal previews');
      c.status = 'running'; c.turnActive = true; refreshCardShell(c); c.status = 'idle'; c.turnActive = false; syncCards();
      assert(card.dataset.status === 'idle', 'direct SSE rendering must invalidate snapshot cache');
      return results;
    });
    for (const [value, message] of refreshChecks) check(value, message);
    check(errors.length === 0, 'maintenance fixtures must have no page errors: ' + errors.join('; '));
  } finally { await context.close(); }
  return { checks, failures };
};
