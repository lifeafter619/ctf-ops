'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Startup competition prompt: create a competition on its own, pick an existing one, and default new tasks to it.
module.exports = async page => {
  const context = await page.context().browser().newContext();
  const html = require('../web/page.cjs').renderPage(path.join(__dirname, '..'));
  const failures = [], errors = [], created = [], exportsSeen = [];
  let checks = 0, contestFailure = false, wpMissing = false;
  const check = (value, message) => { checks++; if (!value) failures.push(message); };
  const challenge = (id, title, contest, archived = false) => ({ id, title, contest, boardId: 'web', archived,
    dir: title, desc: '', extra: {}, attachments: [], status: 'draft', mode: 'yolo', timeline: [], logTail: '' });
  const hostile = 'Final <img src=x onerror=alert(1)> & "B"';
  const state = {
    boards: [{ id: 'web', name: 'Web', fields: [], order: 1 }, { id: 'pwn', name: 'Pwn', fields: [], order: 2 }], contests: ['Empty Cup'],
    challenges: [challenge('c_01', 'Alpha', 'Winter'), challenge('c_02', 'Old', 'Retired', true), challenge('c_03', 'Odd', hostile),
      { ...challenge('c_04', 'Sqli <b>x</b>', 'Winter'), flag: 'flag{a}', status: 'solved' },
      { ...challenge('c_05', 'Heap', 'Winter'), boardId: 'pwn', flag: 'flag{b}', status: 'solved' },
      { ...challenge('c_06', 'Elsewhere', 'Retired', true), flag: 'flag{c}', status: 'solved' }],
    variants: { web: [] }, config: { workspace: 'fixture', defaultMode: 'yolo', maxConcurrent: 4, executors: [] }, serverOk: true,
  };
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    let result = { ok: true }, status = 200;
    if (url.pathname === '/api/state') result = state;
    else if (url.pathname === '/api/models') result = { providers: [] };
    else if (url.pathname === '/api/contests') {
      const name = req.postDataJSON().name.trim(); created.push(name);
      if (contestFailure) { status = 507; result = { error: 'fixture contest save failed' }; }
      else { if (!state.contests.includes(name)) state.contests.push(name); result.name = name; }
    } else if (url.pathname === '/api/wp-preview') {
      result.items = state.challenges.filter(c => c.flag && c.contest === req.postDataJSON().contest).map(c => ({
        ...c, board: c.boardId, count: c.count || 0, hash: 'fixture', state: c.wpState || 'new',
      }));
    } else if (url.pathname === '/api/wp-export') {
      const body = req.postDataJSON(); exportsSeen.push(body);
      const picked = state.challenges.filter(c => body.ids.includes(c.id)).map(c => ({ id: c.id, title: c.title }));
      Object.assign(result, { dir: 'C:\\ops\\exports\\Winter-wp', exported: wpMissing ? [] : picked,
        missing: wpMissing ? picked.map(item => ({ ...item, reason: '题目录里没有 writeup.md' })) : [] });
    } else if (url.pathname === '/api/challenges' && req.method() === 'POST') {
      const fields = req.postDataJSON(), c = { ...challenge('c_' + (state.challenges.length + 10).toString(16), fields.title, fields.contest), ...fields };
      state.challenges.push(c); result.challenge = c;
    }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(result) });
  });
  try {
    const current = await context.newPage(); current.setDefaultTimeout(5000);
    current.on('pageerror', error => errors.push(error.message));
    current.on('dialog', dialog => { errors.push('script executed from a competition name'); dialog.dismiss(); });
    await current.addInitScript(() => { localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.setViewportSize({ width: 1440, height: 1000 });
    await current.goto('http://contest.fixture/');
    const dialog = current.locator('#contest-dialog'), choices = current.locator('#contest-choices button');
    const input = current.locator('#composer [name=contest]'), badge = current.locator('#btn-contest');
    const isOpen = () => dialog.evaluate(d => d.open);
    await current.waitForFunction(() => document.querySelector('#contest-dialog').open);
    check(await isOpen(), 'opening the console asks which competition to enter');
    const offered = await choices.allInnerTexts();
    check(offered.includes('Winter') && offered.includes('Empty Cup'), 'existing and task-less competitions are offered: ' + offered.join('|'));
    check(!offered.includes('Retired'), 'a fully archived competition is not offered');
    check(offered.includes(hostile) && await dialog.locator('img').count() === 0, 'competition names render as plain text');
    check(await dialog.locator('[name=name]').evaluate(e => e === document.activeElement), 'the new competition name is focused for immediate typing');

    await choices.filter({ hasText: 'Winter' }).click();
    check(!await isOpen() && await input.inputValue() === 'Winter', 'choosing an existing competition closes the prompt and fills the composer');
    check(await badge.innerText() === '比赛：Winter', 'the header shows the current competition');
    const visible = () => current.evaluate(() => ST.challenges.filter(c => !els.get(c.id)?.hidden).map(c => c.contest));
    check((await visible()).join('|') === 'Winter|Winter|Winter', 'the board switches immediately');
    await current.locator('#task-search').fill('no results'); await current.locator('#filter-clear').click();
    check((await visible()).join('|') === 'Winter|Winter|Winter', 'clear keeps competition scope');
    await current.reload(); await current.waitForFunction(() => !!ST);
    check((await visible()).join('|') === 'Winter|Winter|Winter', 'reload restores the board, not just the header');
    await current.locator('#composer [name=title]').fill('First');
    await current.locator('#composer [name=go]').click();
    await current.waitForFunction(() => ST.challenges.some(c => c.title === 'First'));
    check(state.challenges.find(c => c.title === 'First')?.contest === 'Winter', 'a new task defaults to the chosen competition');
    check(await input.inputValue() === 'Winter', 'the competition stays selected for the next task');

    // 导出 WP:只列当前比赛里已确认 flag 的题,可按方向或逐题勾选
    const wp = current.locator('#wp-dialog'), go = current.locator('#wp-go');
    await current.locator('#btn-wp').click();
    check(await wp.evaluate(d => d.open) && (await current.locator('#wp-title').innerText()).includes('Winter'), 'the export button opens for the current competition');
    await wp.locator('.wp-item').first().waitFor();
    const listed = await wp.locator('.wp-item span').allInnerTexts();
    check(listed.join('|') === 'Sqli <b>x</b>|Heap' && await wp.locator('#wp-list b').count() === 0, 'only confirmed challenges of this competition are listed, as plain text: ' + listed.join('|'));
    check(await go.innerText() === '导出 2 篇', 'everything is selected by default');
    await wp.locator('.wp-group input').first().uncheck();
    check(await go.innerText() === '导出 1 篇' && !await wp.locator('.wp-item input').first().isChecked(), 'a whole direction can be left out');
    await current.locator('#wp-all').click();
    check(await go.innerText() === '导出 2 篇', 'select-all restores every challenge');
    await wp.locator('.wp-item input').first().uncheck();
    check(await wp.locator('.wp-group input').first().evaluate(box => !box.checked) && await go.innerText() === '导出 1 篇', 'single challenges can be left out');
    await go.click();
    await current.waitForFunction(() => !document.querySelector('#wp-dialog').open);
    check(exportsSeen.at(-1).contest === 'Winter' && exportsSeen.at(-1).ids.join() === 'c_05' && exportsSeen.at(-1).batch && exportsSeen.at(-1).open && exportsSeen.at(-1).expected.c_05.hash === 'fixture', 'the picked challenges are exported: ' + JSON.stringify(exportsSeen.at(-1)));
    check((await current.locator('#toasts').innerText()).includes('Winter-wp'), 'the result names the export folder');
    state.challenges[4].wpState = 'exported'; state.challenges[3].wpState = 'updated';
    await current.locator('#btn-wp').click(); await wp.locator('.wp-item').first().waitFor();
    check(await go.innerText() === '导出 1 篇', 'incremental includes updated, not unchanged');
    // selectOption 绕过自绘菜单,发现不了模态框遮住选项的问题。
    const pick = async (tab, id, label, value) => {
      const select = tab.locator('#wp-' + id);
      await select.click();
      await tab.locator('#combo-pop').getByRole('option', { name: label, exact: true }).click({ timeout: 2000 });
      check(await select.inputValue() === value && await tab.locator('#combo-pop').isHidden(), id + ' can be picked above the modal');
    };
    await pick(current, 'mode', '合并到原目录（覆盖同名）', 'merge');
    await pick(current, 'mode', '独立批次目录', 'batch');
    await wp.locator('#wp-state').click(); await current.keyboard.press('Escape');
    check(await wp.evaluate(d => d.open) && await current.locator('#combo-pop').isHidden(), 'Escape closes the menu only');
    await pick(current, 'state', '尚未导出', 'new');
    check(await go.isDisabled(), 'new only excludes updated');
    await pick(current, 'state', '全部状态', 'all'); await wp.locator('#wp-search').fill('heap');
    check(await go.innerText() === '导出 1 篇', 'search narrows actual selection');
    await wp.locator('#wp-search').fill(''); await wp.locator('#wp-invert').click();
    check(await go.isDisabled(), 'invert clears selected rows');
    await pick(current, 'contest', 'Retired', 'Retired');
    await current.waitForFunction(() => document.querySelector('#wp-hint').textContent.includes('已确认 1'));
    check(await go.isDisabled(), 'archived excluded by default');
    await pick(current, 'archive', '仅已归档', 'archived');
    check(await go.innerText() === '导出 1 篇' && await input.inputValue() === 'Winter', 'archived contest export is independent of board');
    await current.locator('#wp-close').click();
    state.challenges[4].wpState = 'new'; wpMissing = true;
    await current.locator('#btn-wp').click(); await go.click();
    await current.waitForFunction(() => !document.querySelector('#wp-result').hidden);
    check(await wp.evaluate(d => d.open) && (await current.locator('#wp-result').innerText()).includes('Heap'), 'challenges without a writeup are named and the dialog stays open');
    wpMissing = false;
    await current.locator('#wp-close').click();

    await badge.click();
    check(await isOpen() && await choices.filter({ hasText: 'Winter' }).getAttribute('aria-pressed') === 'true', 'the header reopens the prompt with the current competition marked');
    contestFailure = true;
    await dialog.locator('[name=name]').fill('Broken');
    await dialog.locator('[name=name]').press('Enter');
    await current.waitForFunction(() => document.querySelector('#toasts').textContent.includes('fixture contest save failed'));
    check(await isOpen() && await input.inputValue() === 'Winter', 'a failed creation keeps the prompt open and the previous competition');
    contestFailure = false;
    await dialog.locator('[name=name]').fill('  Spring Open  ');
    await dialog.locator('[name=name]').press('Enter');
    await current.waitForFunction(() => !document.querySelector('#contest-dialog').open);
    check(created.at(-1) === 'Spring Open' && state.contests.includes('Spring Open'), 'a competition is created on its own, without any task');
    check(await input.inputValue() === 'Spring Open' && await badge.innerText() === '比赛：Spring Open', 'the created competition becomes current');
    await current.locator('#btn-wp').click();
    await current.waitForFunction(() => document.querySelector('#wp-hint').textContent.includes('已确认 0'));
    check(await go.isDisabled(), 'empty competition still allows choosing another competition');
    await current.locator('#wp-close').click();
    await current.waitForFunction(() => [...document.querySelectorAll('#task-contest option')].some(o => o.value === 'contest:Spring Open'));
    check(true, 'a task-less competition appears in the list filter');
    await current.locator('#composer .bulk summary').click();
    await current.locator('#composer [name=bulk]').fill('Bulk one\nBulk two');
    await current.locator('#composer [name=bulk-go]').click();
    await current.waitForFunction(() => !document.querySelector('#composer')._submitting);
    const bulk = state.challenges.filter(c => c.title.startsWith('Bulk'));
    check(bulk.length === 2 && bulk.every(c => c.contest === 'Spring Open'), 'bulk import defaults to the current competition');

    await current.reload(); await current.waitForFunction(() => !!ST);
    check(!await isOpen(), 'a reload in the same tab does not ask again');
    check(await input.inputValue() === 'Spring Open' && await badge.innerText() === '比赛：Spring Open', 'the current competition survives a reload');
    check((await visible()).join('|') === 'Spring Open|Spring Open', 'new competition survives bulk import and reload');
    await input.fill('Typed Cup'); await input.blur();
    check(await badge.innerText() === '比赛：Typed Cup', 'typing a competition in the composer makes it current');

    state.contests.push(...Array.from({ length: 12 }, (_, i) => 'Cup ' + i));
    const next = await context.newPage(); next.setDefaultTimeout(5000);
    next.on('pageerror', error => errors.push(error.message));
    await next.addInitScript(() => { window.EventSource = class { close() {} }; });
    await next.setViewportSize({ width: 390, height: 844 });
    await next.goto('http://contest.fixture/');
    await next.waitForFunction(() => document.querySelector('#contest-dialog').open);
    check((await next.locator('#contest-current').innerText()).includes('Typed Cup'), 'a newly opened tab asks again and names the remembered competition');
    check(await next.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the prompt does not overflow a narrow screen');
    const box = await next.locator('#contest-dialog').boundingBox();
    check(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844, 'the prompt fits a narrow screen');
    const out = path.join(__dirname, '..', 'output', 'maintenance-20261111-contest-prompt'); fs.mkdirSync(out, { recursive: true });
    await next.screenshot({ path: path.join(out, 'contest-mobile.png') });
    await next.keyboard.press('Escape');
    check(!await next.locator('#contest-dialog').evaluate(d => d.open) && await next.locator('#composer [name=contest]').inputValue() === 'Typed Cup', 'dismissing the prompt keeps the remembered competition');
    await next.locator('#btn-contest').click();
    await next.locator('#contest-none').click();
    check(await next.locator('#composer [name=contest]').inputValue() === '' && await next.locator('#btn-contest').innerText() === '比赛：未分组', 'the operator can choose to stay ungrouped');
    check(await next.evaluate(() => localStorage.getItem('ops-contest')) === null, 'ungrouped is remembered too');
    await next.reload(); await next.waitForFunction(() => !!ST);
    check(await next.locator('#task-contest').inputValue() === 'unassigned', 'reload distinguishes unassigned from all contests');
    await next.locator('#btn-wp').click();
    await next.locator('#wp-contest').click();
    const search = next.locator('#combo-pop .combo-q');
    check(await search.evaluate(e => document.activeElement === e), 'long competition list focuses search inside modal');
    await search.fill('Wint');
    await next.locator('#combo-pop').getByRole('option', { name: 'Winter', exact: true }).click();
    check(await next.locator('#wp-contest').inputValue() === 'Winter', 'filtered competition is clickable on narrow screens');
    await next.locator('.wp-item').first().waitFor();
    check(await next.locator('#wp-dialog').evaluate(d => d.scrollWidth <= d.clientWidth && d.getBoundingClientRect().bottom <= innerHeight), 'WP filters and rows fit a narrow screen');
    await pick(next, 'mode', '合并到原目录（覆盖同名）', 'merge');
    await pick(next, 'state', '全部状态', 'all');
    await pick(next, 'archive', '含已归档', 'all');
    await next.locator('#wp-state').click(); await next.locator('#wp-title').click();
    check(await next.locator('#combo-pop').isHidden(), 'click outside closes the dropdown');
    await next.locator('#wp-close').click();
    await next.close();
    await current.reload(); await current.waitForFunction(() => !!ST);
    check(await current.locator('#task-contest').inputValue() === 'contest:Typed Cup', 'another tab cannot change this tab on reload');

    await current.locator('#btn-contest').click();
    await current.screenshot({ path: path.join(out, 'contest-desktop.png') });
    check(errors.length === 0, 'competition prompt has no uncaught errors: ' + errors.join('; '));
  } finally { await context.close(); }
  return { checks, failures };
};
