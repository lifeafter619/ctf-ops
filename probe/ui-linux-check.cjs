'use strict';
const path = require('node:path');
module.exports = async page => {
  const context = await page.context().browser().newContext();
  const failures = []; let checks = 0;
  const check = (condition, message) => { checks++; if (!condition) failures.push(message); };
  const hosts = ['webbox', 'pwnbox'].map(id => ({ id, name: id, enabled: true, source: 'ssh', alias: id, os: 'Ubuntu 24.04 LTS' }));
  const linux = { hosts, defaults: ['webbox'], byBoard: { pwn: ['pwnbox'] } };
  const state = { boards: [{ id: 'web', name: 'Web', fields: [] }, { id: 'pwn', name: 'Pwn', fields: [] }], challenges: [], contests: [], serverOk: true,
    variants: { web: [], pwn: [] }, executors: [{ id: 'local', ok: true }],
    config: { linux, workspace: 'fixture', executors: [], defaultModel: { providerId: 'test', modelId: 'test' }, flagFormats: [], maxConcurrent: 4 } };
  const creates = [], updates = [];
  let delaySave = false, releaseSave, delayProbe = false, releaseProbe, rejectDeletion = false;
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: require('../web/page.cjs').renderPage(path.join(__dirname, '..')) });
    let result = { ok: true };
    if (url.pathname === '/api/state') result = state;
    else if (url.pathname === '/api/models') result = { providers: [] };
    else if (url.pathname === '/api/templates') result = { global: '', byBoard: { web: [], pwn: [] } };
    else if (url.pathname === '/api/config') {
      if (request.method() === 'PUT') {
        if (delaySave) { delaySave = false; await new Promise(resolve => { releaseSave = resolve; }); }
        if (rejectDeletion && !request.postDataJSON().linux.hosts.some(host => host.id === 'webbox')) {
          updates.push(request.postDataJSON());
          return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Host still assigned to a challenge' }) });
        }
        updates.push(request.postDataJSON()); Object.assign(state.config, request.postDataJSON());
      }
      result = state.config;
    } else if (url.pathname === '/api/linux/ssh-hosts') result = { hosts: [{ alias: 'extra-lab' }], warnings: [], configPath: 'fixture/.ssh/config' };
    else if (url.pathname.endsWith('/probe')) {
      if (delayProbe) { delayProbe = false; await new Promise(resolve => { releaseProbe = resolve; }); }
      result = { health: { checkedAt: Date.now(), sshOk: true, systemOk: true, os: 'Kali GNU/Linux', arch: 'x86_64', kernel: '6.8' } };
    }
    else if (url.pathname === '/api/challenges' && request.method() === 'POST') {
      const input = request.postDataJSON(); creates.push(input);
      const challenge = { ...input, id: 'c_abcd', status: 'draft', dir: 'fixture', attachments: [], candidates: [], timeline: [], createdAt: Date.now() };
      state.challenges.push(challenge); result = { ok: true, challenge };
    } else if (url.pathname === '/api/challenges/c_abcd' && request.method() === 'PUT') {
      Object.assign(state.challenges[0], request.postDataJSON()); result = { ok: true, challenge: state.challenges[0] };
    }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(result) });
  });
  try {
    const current = await context.newPage();
    current.on('pageerror', error => failures.push(error.message));
    current.on('dialog', dialog => dialog.accept());
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.goto('http://linux.fixture/');
    await current.waitForFunction(() => !!ST?.config.linux);
    const selection = current.locator('#composer .linux-selection');
    check((await selection.innerText()).includes('webbox'), 'composer shows inherited default host');
    await current.locator('button[data-bid=pwn]').click();
    check((await selection.innerText()).includes('pwnbox'), 'switching board changes inherited hosts');
    await selection.locator('summary').click();
    await selection.locator('[name=inherit]').uncheck();
    await selection.locator('[data-host=webbox]').check();
    await current.locator('#composer [name=title]').fill('fixture');
    await current.locator('#composer [name=go]').click();
    await current.waitForFunction(() => ST.challenges.length === 1);
    check(creates[0].linuxHostIds.length === 2, 'composer sends both explicitly selected hosts');
    const card = current.locator('.card .linux-selection');
    await card.locator('summary').click();
    await card.locator('[data-host=webbox]').uncheck();
    await card.locator('[data-host=pwnbox]').uncheck();
    await current.waitForFunction(() => ST.challenges[0].linuxHostIds?.length === 0);
    check(state.challenges[0].linuxHostIds.length === 0, 'card can explicitly select no hosts');
    await current.locator('#btn-set').click(); await current.locator('[data-tab=conn]').click();
    await current.locator('[name=import-ssh]').click();
    await current.locator('[data-alias=extra-lab]').click();
    await current.waitForFunction(() => ST.config.linux.hosts.length === 3);
    check(state.config.linux.hosts[2].alias === 'extra-lab', 'SSH import saves selected alias');
    await current.locator('[data-linux-host=webbox] [name=probe-linux]').click();
    await current.waitForFunction(() => document.querySelector('[data-linux-host=webbox] [role=status]').textContent.includes('Kali'));
    check((await current.locator('[data-linux-host=webbox]').innerText()).includes('SSH 可连接'), 'connection and detected system are visible');
    check(updates.length > 0, 'Linux settings autosave through the config API');
    delaySave = true;
    await current.locator('[data-linux-host=webbox] [name=name]').fill('Edited name');
    await current.locator('[data-linux-host=webbox] [name=name]').press('Tab');
    await current.waitForFunction(() => linuxSaveCount === 1);
    await current.locator('[data-tab=disp]').click(); await current.locator('[data-tab=conn]').click();
    await current.locator('[data-linux-host=webbox] [name=os]').fill('Custom OS');
    await current.locator('[data-linux-host=webbox] [name=os]').press('Tab');
    releaseSave();
    await current.waitForFunction(() => linuxSaveCount === 0);
    check(state.config.linux.hosts[0].name === 'Edited name' && state.config.linux.hosts[0].os === 'Custom OS', 'reopening during autosave retains both edits');
    delayProbe = true;
    await current.locator('[data-linux-host=webbox] [name=probe-linux]').click();
    for (let i = 0; i < 60 && !releaseProbe; i++) await current.waitForTimeout(20);
    check(!!releaseProbe, 'delayed probe request reached the server');
    await current.locator('[data-linux-host=webbox] [name=alias]').fill('changed-host');
    await current.locator('[data-linux-host=webbox] [name=alias]').press('Tab');
    await current.waitForFunction(() => linuxSaveCount === 0);
    releaseProbe();
    await current.waitForFunction(() => !document.querySelector('[data-linux-host=webbox] [name=probe-linux]').disabled);
    check(!(await current.locator('[data-linux-host=webbox] [role=status]').innerText()).includes('SSH 可连接'), 'old probe response cannot report success beside edited connection');
    rejectDeletion = true; delaySave = true;
    await current.locator('[data-linux-host=webbox] [name=delete-linux]').click();
    await current.waitForFunction(() => linuxSaveCount === 1);
    await current.locator('[data-tab=disp]').click(); await current.locator('[data-tab=conn]').click();
    releaseSave();
    await current.waitForFunction(() => linuxSaveCount === 0);
    check(await current.locator('[data-linux-host=webbox]').count() === 1, 'rejected deletion restores the host after reopening settings during save');
    await current.locator('[data-linux-host=pwnbox] [name=os]').fill('Debian 13');
    await current.locator('[data-linux-host=pwnbox] [name=os]').press('Tab');
    await current.waitForFunction(() => linuxSaveCount === 0);
    check(state.config.linux.hosts.find(host => host.id === 'pwnbox').os === 'Debian 13'
      && updates.at(-1).linux.hosts.some(host => host.id === 'webbox'), 'editing after rejected deletion retains the referenced host and saves successfully');
    await current.setViewportSize({ width: 375, height: 812 });
    check(await current.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Linux UI fits a narrow viewport');
  } catch (error) { failures.push(error.stack || error.message); } finally { await context.close(); }
  return { checks, failures };
};
