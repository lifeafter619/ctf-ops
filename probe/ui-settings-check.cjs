'use strict';
const fs = require('node:fs');
const path = require('node:path');

// 统一下拉(#combo-pop)、「设置 → 常用」的 Flag 格式标签,以及所有设置页的自动保存(没有保存按钮)。
module.exports = async page => {
  const context = await page.context().browser().newContext();
  const failures = [], errors = []; let checks = 0;
  const check = (ok, message) => { checks++; if (!ok) failures.push(message); };
  const puts = [], tplPuts = [], dialogs = [];
  const models = Array.from({ length: 10 }, (_, i) => 'm' + i);
  const state = { boards: [{ id: 'web', name: 'Web', fields: [] }], challenges: [], contests: ['Alpha Cup', 'Beta Open'], serverOk: true,
    variants: { web: [{ id: 'default', name: 'Default' }, { id: 'local', name: 'Local only' }] },
    executors: [{ id: 'local', ok: true, readiness: { ok: true, msg: 'ok' } }],
    config: { workspace: 'fixture', defaultModel: { providerId: 'fixture', modelId: 'm0', reasoningLevel: 'high' }, executors: [], maxConcurrent: 4,
      flagRegex: 'flag\\{[^}\\s]{1,64}\\}', flagFormats: ['zzuctf{...}'], flagAuto: true, autoWriteup: true, defaultMode: 'yolo' } };
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: require('../web/page.cjs').renderPage(path.join(__dirname, '..')) });
    let result = { ok: true };
    if (url.pathname === '/api/state') result = state;
    else if (url.pathname === '/api/models') result = { providers: [{ providerId: 'fixture', providerName: 'Fixture', models }] };
    else if (url.pathname === '/api/templates') { if (req.method() === 'PUT') tplPuts.push(req.postDataJSON()); else result = { global: '', byBoard: { web: [] } }; }
    else if (url.pathname === '/api/config' && req.method() === 'PUT') {
      const body = req.postDataJSON();
      if (body.workspace === 'missing') return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'workspace 必须是已存在的本地绝对目录' }) });
      puts.push(body); Object.assign(state.config, body);
    }
    else if (url.pathname === '/api/flags/test') {
      const text = req.postDataJSON().text, prefix = text.split('{')[0];
      result = { hits: state.config.flagAuto || state.config.flagFormats.includes(prefix + '{...}') ? [text] : [] };
    }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(result) });
  });
  try {
    const current = await context.newPage();
    current.on('pageerror', error => errors.push(error.message));
    current.on('dialog', dialog => { dialogs.push(dialog.message()); dialog.accept(); });
    const until = async test => { for (let i = 0; i < 60 && !test(); i++) await current.waitForTimeout(50); return !!test(); };
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.goto('http://settings.fixture/'); await current.waitForFunction(() => !!ST && MODELS.length);
    const pop = current.locator('#combo-pop'), options = pop.locator('.combo-opt');

    // ---- 统一下拉 ----
    const looks = await current.evaluate(() => [...document.querySelectorAll('#composer .q-config select, #composer .q-config input, #task-tools select')].map(control => {
      const style = getComputedStyle(control);
      return [style.appearance, style.backgroundImage.includes('svg'), style.borderRadius, style.fontSize].join('|');
    }));
    check(looks.length === 7 && new Set(looks).size === 1 && looks[0].startsWith('none|true'), 'competition, model, project, variant and filter dropdowns must share one look: ' + [...new Set(looks)].join(' / '));
    const model = current.locator('#composer [name=qmodel]');
    await model.click();
    check(await pop.isVisible() && await pop.locator('.combo-q').count() === 1, 'a long dropdown must open the shared list with a filter box');
    check(await options.count() === 11 && await pop.locator('[data-on=true]').innerText() === await model.evaluate(select => select.selectedOptions[0].textContent), 'the list must show every choice and mark the current one');
    await pop.locator('.combo-q').fill('m7');
    check(await options.count() === 1, 'typing must filter the choices');
    await current.keyboard.press('Enter');
    check(JSON.parse(await model.inputValue()).modelId === 'm7' && !await pop.isVisible() && await model.evaluate(select => select === document.activeElement),
      'Enter must pick the filtered choice, close the list and return focus');
    const variant = current.locator('#composer [name=variant]');
    await variant.click();
    check(await pop.locator('.combo-q').count() === 0 && await options.count() === 2, 'a short dropdown must not show a filter box');
    await current.keyboard.press('ArrowDown'); await current.keyboard.press('Enter');
    check(await variant.inputValue() === 'local', 'arrow keys and Enter must choose from the list');
    await variant.focus(); await current.keyboard.press('ArrowDown');
    check(await pop.isVisible(), 'the keyboard must open the same list');
    await current.keyboard.press('Escape');
    check(!await pop.isVisible() && await variant.inputValue() === 'local', 'Escape must close the list without changing the value');
    await current.locator('#task-status').click();
    await options.filter({ hasText: '已解出' }).click();
    check(await current.locator('#task-status').inputValue() === 'solved' && await current.locator('#filter-clear').isEnabled(), 'a pick must fire the change the page listens for');
    await current.locator('#filter-clear').click();

    // ---- 比赛输入框:同一个列表,且仍可直接输入新名称 ----
    const contest = current.locator('#composer [name=contest]');
    await contest.click();
    check((await options.allInnerTexts()).join() === '未分组,Alpha Cup,Beta Open', 'the competition field must list existing competitions in the shared list');
    await options.filter({ hasText: 'Beta Open' }).click();
    check(await contest.inputValue() === 'Beta Open' && (await current.locator('#btn-contest').innerText()).includes('Beta Open'), 'picking a competition must apply it like typing it');
    await contest.click(); await contest.press('Control+a'); await current.keyboard.type('Gam');
    check((await pop.locator('.combo-note').innerText()).includes('Gam') && await options.count() === 0, 'an unknown name must be offered as a new competition');
    await current.keyboard.press('Escape'); await contest.fill('');
    await current.locator('#composer [name=title]').click();
    check(!await pop.isVisible(), 'the list must close when focus moves elsewhere');

    // ---- 设置 → 常用:Flag 格式标签 ----
    await current.locator('#btn-set').click();
    await current.locator('#d-body .flag-chips').waitFor();
    const chips = () => current.locator('#d-body .flag-chip code').allInnerTexts();
    check(await current.locator('#tab-disp').getAttribute('aria-selected') === 'true' && (await chips()).join() === '任意前缀{...},FLAG: 行,flag{...},zzuctf{...}',
      'settings must open on the common tab and list every supported flag format up front: ' + (await chips()).join());
    const input = current.locator('#d-body [name=flag-new]'), status = current.locator('#d-body [name=flag-check]');
    await input.fill('DASCTF{abc_123}');
    await current.waitForFunction(() => document.querySelector('#d-body [name=flag-check]').textContent.startsWith('✓'));
    check((await status.innerText()).includes('DASCTF{...}'), 'a sample must be checked immediately against the live rules');
    await current.locator('#d-body .flag-chip').first().locator('.chip-x').click();
    await current.waitForFunction(() => document.querySelector('#d-body .flag-chip').classList.contains('off'));
    check(state.config.flagAuto === false && puts.at(-1).flagAuto === false, 'the generic shape can be switched off, saved at once');
    await input.fill('XCTF');
    await current.waitForFunction(() => document.querySelector('#d-body [name=flag-check]').textContent.startsWith('✗'));
    await input.press('Enter');
    await current.waitForFunction(() => [...document.querySelectorAll('#d-body .flag-chip code')].some(code => code.textContent === 'XCTF{...}'));
    check(JSON.stringify(state.config.flagFormats) === '["zzuctf{...}","XCTF{...}"]' && await input.inputValue() === '', 'entering a format must add its chip and save immediately');
    const saves = puts.length;
    await input.fill('XCTF{...}'); await input.press('Enter');
    check(puts.length === saves && (await chips()).filter(text => text === 'XCTF{...}').length === 1, 'a format already listed must not be saved twice');
    await current.locator('#d-body .flag-chip', { hasText: 'zzuctf{...}' }).locator('.chip-x').click();
    await current.waitForFunction(() => ![...document.querySelectorAll('#d-body .flag-chip code')].some(code => code.textContent === 'zzuctf{...}'));
    check(JSON.stringify(state.config.flagFormats) === '["XCTF{...}"]', 'removing a chip must save the shorter list');
    await input.fill('ticket-[0-9]{4}'); await input.press('Enter');
    await current.waitForFunction(() => [...document.querySelectorAll('#d-body .flag-chip code')].some(code => code.textContent === 'ticket-[0-9]{4}'));
    check(state.config.flagFormats.includes('ticket-[0-9]{4}'), 'a full regular expression is kept as written');

    // ---- 常用页其余项即改即存;每页有一句说明 ----
    await current.locator('#d-body [name=mc]').fill('6'); await current.locator('#d-body [name=mc]').blur();
    await current.locator('#d-body [name=aw]').uncheck();
    await current.waitForFunction(() => ST.config.autoWriteup === false);
    check(state.config.maxConcurrent === 6 && state.config.autoWriteup === false, 'common settings must save as soon as they change');

    // ---- 其余各页同样改完即存:提示词 / 远程机器 / 系统 ----
    await current.locator('[data-tab="tpl"]').click();
    await current.locator('#d-body textarea[aria-label="全局提示词"]').fill('global v2');
    await current.locator('#d-body').getByRole('button', { name: '+ 添加变体' }).click();
    check(await until(() => tplPuts.at(-1)?.byBoard.web.length === 1) && tplPuts.at(-1).global === 'global v2' && tplPuts.at(-1).byBoard.web[0].name === '新变体',
      'template edits must save by themselves');
    await current.locator('#d-body [aria-label="删除变体"]').click();
    check(await until(() => tplPuts.at(-1)?.byBoard.web.length === 0) && dialogs.some(message => message.includes('新变体')), 'removing a template variant must ask first, then save');

    await current.locator('[data-tab="conn"]').click();
    await current.locator('#d-body [name=addex]').click();
    const machine = current.locator('#d-body .exrow');
    await machine.locator('[name=id]').fill('srv1'); await machine.locator('[name=id]').blur();
    check(!puts.some(put => put.executors) && (await current.locator('#d-body [name=exnote]').innerText()).includes('没填完'), 'a half-filled remote machine must wait instead of saving');
    await machine.locator('[name=user]').fill('ctf'); await machine.locator('[name=host]').fill('10.0.0.8'); await machine.locator('[name=host]').blur();
    const saved = await until(() => puts.at(-1)?.executors?.length === 1) ? puts.at(-1).executors[0] : {};
    check(saved.id === 'srv1' && saved.user === 'ctf' && saved.host === '10.0.0.8' && saved.port === 22 && String(saved.engines) === 'zcode', 'a completed remote machine must save by itself: ' + JSON.stringify(saved));
    check((await current.locator('#d-body [name=exnote]').innerText()) === '', 'the unfinished note must clear once the machine is saved');
    await machine.locator('[name=del]').click();
    check(await until(() => puts.at(-1)?.executors?.length === 0) && dialogs.some(message => message.includes('srv1')), 'removing a saved remote machine must ask first, then save');

    await current.locator('[data-tab="sys"]').click();
    await current.locator('#d-body [name=rb]').fill('128'); await current.locator('#d-body [name=rb]').blur();
    check(await until(() => puts.at(-1)?.ringBufferKB === 128) && Object.keys(puts.at(-1)).join() === 'ringBufferKB', 'a system field must save alone as soon as it changes');
    await current.locator('#d-body [name=ws]').fill('missing'); await current.locator('#d-body [name=ws]').blur();
    await current.waitForFunction(() => document.querySelector('#d-body [name=ws]').value === 'fixture');
    check(state.config.workspace === 'fixture', 'a value the console rejects must fall back to the saved one');
    await current.locator('#d-body [name=shortcut-search]').click(); await current.keyboard.press('Control+Shift+f');
    check(await until(() => puts.at(-1)?.shortcuts?.search === 'Ctrl+Shift+F'), 'a recorded shortcut must save at once');

    const overlapping = await current.evaluate(async () => {
      const original = window.fetch, before = { ...ST.config };
      let active = 0, maxActive = 0;
      window.fetch = async (url, options) => {
        if (url === '/api/state') return new Response(JSON.stringify(ST));
        if (url !== '/api/config' || options?.method !== 'PUT') return original(url, options);
        active++; maxActive = Math.max(maxActive, active);
        const patch = JSON.parse(options.body);
        await new Promise(resolve => setTimeout(resolve, patch.maxConcurrent === 7 ? 40 : 5));
        active--;
        return new Response('{"ok":true}');
      };
      try {
        await Promise.all([saveSetting({ maxConcurrent: 7 }), saveSetting({ maxConcurrent: 8 })]);
        const finalValue = ST.config.maxConcurrent;
        ST.config.flagFormats = ['AAA{...}', 'BBB{...}'];
        const section = renderFlagSection();
        section.querySelector('[aria-label="删除格式 AAA{...}"]').click();
        section.querySelector('[aria-label="删除格式 BBB{...}"]').click();
        await new Promise(resolve => setTimeout(resolve, 80));
        return { finalValue, maxActive, formats: ST.config.flagFormats };
      } finally { window.fetch = original; ST.config = before; }
    });
    check(overlapping.maxActive === 1 && overlapping.finalValue === 8, 'overlapping setting saves must retain edit order');
    check(overlapping.formats.length === 0, 'overlapping flag deletions must not restore a deleted format: ' + JSON.stringify(overlapping.formats));
    await current.evaluate(() => fetchState(true));

    const failedDelete = await current.evaluate(async () => {
      const original = window.fetch, before = ST.config, confirmBefore = window.confirm;
      const machine = { id: 'keep', host: 'fixture', user: 'ctf', engines: ['zcode'], remoteRoot: '/ctf', port: 22, maxSlots: 1 };
      const body = document.createElement('div');
      window.confirm = () => true;
      window.fetch = (url, options) => url === '/api/config' && options?.method === 'PUT'
        ? Promise.resolve(new Response('{"error":"disk full"}', { status: 507 })) : original(url, options);
      try {
        ST.config = { ...before, executors: [machine, { ...machine, id: 'second' }] };
        renderConnTab(body);
        body.querySelector('[name=del]').click();
        await new Promise(resolve => setTimeout(resolve, 30));
        return [...body.querySelectorAll('.exrow [name=id]')].map(input => input.value);
      } finally { window.fetch = original; window.confirm = confirmBefore; ST.config = before; }
    });
    check(JSON.stringify(failedDelete) === '["keep","second"]', 'failed remote deletion must restore its row in place');
    const deletionEdges = await current.evaluate(async () => {
      const original = window.fetch, refresh = fetchState, before = ST.config, ask = window.confirm;
      const body = document.createElement('div');
      let committed = false, release;
      const gate = new Promise(resolve => { release = resolve; });
      window.confirm = () => true;
      try {
        ST.config = { ...before, executors: [] };
        renderConnTab(body);
        body.querySelector('[name=addex]').click(); body.querySelector('[name=addex]').click();
        body.querySelector('[name=del]').click();
        await new Promise(resolve => setTimeout(resolve, 20));
        const blankRows = body.querySelectorAll('.exrow').length;
        const machine = { id: 'saved', host: 'fixture', user: 'ctf', engines: ['zcode'], remoteRoot: '/ctf', port: 22, maxSlots: 1 };
        ST.config = { ...before, executors: [machine, { ...machine, id: 'remaining' }] };
        body.replaceChildren(); renderConnTab(body);
        let invalidSaves = 0;
        window.fetch = (url, options) => {
          if (url !== '/api/config' || options?.method !== 'PUT') return original(url, options);
          invalidSaves++; return Promise.resolve(new Response('{"error":"invalid port"}', { status: 400 }));
        };
        body.querySelectorAll('[name=port]')[1].value = '';
        body.querySelector('[name=del]').click();
        await new Promise(resolve => setTimeout(resolve, 20));
        const invalidBlocked = invalidSaves === 0 && body.querySelector('[name=exnote]').textContent.includes('没填完');
        body.querySelectorAll('[name=port]')[1].value = '22';
        window.fetch = async (url, options) => {
          if (url !== '/api/config' || options?.method !== 'PUT') return original(url, options);
          await gate; committed = true; return new Response('{"ok":true}');
        };
        fetchState = async () => { throw new Error('refresh unavailable'); };
        body.querySelector('[name=del]').click();
        await new Promise(resolve => setTimeout(resolve, 10));
        const locked = [...body.querySelectorAll('.exrow input')].every(input => input.disabled);
        release(); await new Promise(resolve => setTimeout(resolve, 20));
        return { blankRows, invalidBlocked, locked, committed, remaining: [...body.querySelectorAll('.exrow [name=id]')].map(input => input.value) };
      } finally { release(); window.fetch = original; fetchState = refresh; ST.config = before; window.confirm = ask; }
    });
    check(deletionEdges.blankRows === 1, 'an unsaved blank remote row can be removed while another is incomplete');
    check(deletionEdges.invalidBlocked, 'remote deletion must validate the remaining ports while controls are disabled');
    check(deletionEdges.locked, 'remote controls pause during deletion so a later save cannot bypass rollback');
    check(deletionEdges.committed && JSON.stringify(deletionEdges.remaining) === '["remaining"]', 'refresh failure must not reverse a committed remote deletion');

    // ---- 每页一句说明,且没有任何保存按钮 ----
    const out = path.join(__dirname, '..', 'output', 'playwright'); fs.mkdirSync(out, { recursive: true });
    const intros = [], saveButtons = [];
    for (const tab of ['disp', 'board', 'tpl', 'conn', 'mcp', 'sys']) {
      await current.locator(`[data-tab="${tab}"]`).click(); await current.locator('#d-body .tab-intro').waitFor();
      intros.push((await current.locator('#d-body .tab-intro').innerText()).length > 10);
      saveButtons.push(await current.locator('#d-body button').filter({ hasText: /^保存/ }).count());
      await current.screenshot({ path: path.join(out, `settings-${tab}.png`) });
    }
    check(intros.every(Boolean), 'every settings tab must open with a plain-language explanation');
    check(saveButtons.every(count => count === 0), 'no settings tab may need a save button: ' + saveButtons.join());
    check(errors.length === 0, 'settings and dropdowns must not raise page errors: ' + errors.join(', '));
  } catch (error) { failures.push('settings check aborted: ' + (error.stack || error.message)); }
  finally { await context.close(); }
  return { checks, failures };
};
