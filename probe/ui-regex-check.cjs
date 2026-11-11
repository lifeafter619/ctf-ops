'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async page => {
  const context = await page.context().browser().newContext();
  const html = fs.readFileSync(path.join(__dirname, '..', 'console.html'), 'utf8');
  const failures = [], errors = [];
  let checks = 0, workers = 0;
  const check = (condition, message) => { checks++; if (!condition) failures.push(message); };
  const state = { boards: [], challenges: [], variants: {}, serverOk: true,
    config: { flagRegex: 'flag\\{[^}]+\\}', executors: [] } };
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(url.pathname === '/api/state' ? state : { providers: [] }) });
  });
  try {
    const current = await context.newPage();
    current.on('pageerror', error => errors.push(error.message));
    current.on('worker', () => workers++);
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.goto('http://regex.fixture/');
    await current.waitForFunction(() => !!ST);
    const normal = await current.evaluate(async () => {
      const line = makeLn('flag{<img src=x onerror=alert(1)>}');
      window.regexFixture = line;
      document.body.append(line);
      const immediate = line.textContent;
      const start = performance.now();
      while (!line.querySelector('mark') && performance.now() - start < 3000) await new Promise(resolve => setTimeout(resolve, 10));
      return { immediate, text: line.textContent, marks: line.querySelectorAll('mark').length, images: line.querySelectorAll('img').length };
    });
    check(normal.immediate === normal.text && normal.marks === 1 && normal.images === 0, 'custom highlighting must preserve readable escaped text');
    check(workers === 1, 'ordinary custom highlighting must use one background worker');
    // Do not execute the malicious fixture on an old implementation in the renderer main thread.
    if (!workers) return { checks, failures };
    const scrolling = await current.evaluate(async () => {
      const box = document.createElement('div'); box.className = 'term-body'; box.id = 'term-regex-fixture';
      box.style.cssText = 'display:block;width:190px;height:100px;max-height:100px;overflow:auto';
      const wrapper = document.createElement('div'); wrapper.className = 'term open'; wrapper.append(box); document.body.append(wrapper);
      const terminal = { follow: true }; terms.set('regex-fixture', terminal);
      const fill = () => { for (let i = 0; i < 10; i++) box.append(makeLn('flag{a} flag{b} flag{c}')); };
      const wait = async () => {
        const start = performance.now();
        while ((flagHighlights.active || flagHighlights.pending.size) && performance.now() - start < 3000)
          await new Promise(resolve => setTimeout(resolve, 10));
      };
      fill(); box.scrollTop = box.scrollHeight;
      const before = box.scrollHeight; await wait();
      const grew = box.scrollHeight > before, followed = box.scrollHeight - box.clientHeight - box.scrollTop <= 1;
      terminal.follow = false; box.scrollTop = 0; fill(); await wait();
      const paused = box.scrollTop === 0;
      wrapper.remove(); terms.delete('regex-fixture');
      return { grew, followed, paused };
    });
    check(scrolling.grew && scrolling.followed, 'background highlights that wrap lines must keep a following terminal at the bottom');
    check(scrolling.paused, 'background highlights must preserve manually paused scrolling');
    const lifecycle = await current.evaluate(async () => {
      const line = window.regexFixture;
      setLine(line, 'flag{stale}'); setLine(line, 'latest plain text');
      for (let i = 0; i < 800; i++) makeLn('row-' + i + 'x'.repeat(1024));
      const bounded = flagHighlights.pending.size <= 256 && flagHighlights.chars <= 256 * 1024;
      ST.config.flagRegex = '(?<=ticket-)[0-9]{4}';
      setLine(line, 'ticket-1234');
      const start = performance.now();
      while (line.querySelector('mark')?.textContent !== '1234' && performance.now() - start < 3000) await new Promise(resolve => setTimeout(resolve, 10));
      const recovered = line.textContent === 'ticket-1234' && line.querySelector('mark')?.textContent === '1234';
      setLine(line, 'ticket-5678'); setLine(line, 'fresh plain text');
      await new Promise(resolve => setTimeout(resolve, 100));
      return { bounded, recovered, staleIgnored: line.textContent === 'fresh plain text' && !line.querySelector('mark') };
    });
    check(lifecycle.bounded, 'queued highlighting must have both row and text limits');
    check(lifecycle.recovered, 'configuration changes must cancel queued work and preserve lookbehind support');
    check(lifecycle.staleIgnored, 'an obsolete result must not overwrite a newer line');
    const hostile = await current.evaluate(async () => {
      const line = window.regexFixture;
      ST.config.flagRegex = '(a+)+$';
      const start = performance.now(); setLine(line, 'a'.repeat(32) + '!');
      const synchronousMs = performance.now() - start;
      let ticks = 0; const heartbeat = setInterval(() => ticks++, 10);
      while (!flagHighlightWarning && performance.now() - start < 3500) await new Promise(resolve => setTimeout(resolve, 10));
      clearInterval(heartbeat);
      return { synchronousMs, ticks, warning: flagHighlightWarning, visible: !document.querySelector('#health').hidden,
        elapsedMs: performance.now() - start, raw: line.textContent, stopped: !flagHighlights.worker && !flagHighlights.pending.size };
    });
    check(hostile.synchronousMs < 100 && hostile.ticks >= 2, 'a pathological rule must leave the page responsive');
    check(hostile.warning && hostile.visible && hostile.stopped && hostile.elapsedMs < 3000, 'timed-out highlighting must terminate and show a persistent warning');
    check(hostile.raw === 'a'.repeat(32) + '!', 'timeout must preserve the unmodified log');
    const previousWorkers = workers;
    await current.evaluate(() => { for (let i = 0; i < 64; i++) makeLn('a'.repeat(32) + '!'); });
    check(workers === previousWorkers, 'a failed configuration must not restart workers for every log line');
    const recovery = await current.evaluate(() => {
      ST.config.flagRegex = 'flag\\{[^}\\s]{1,64}\\}';
      const line = makeLn('flag{default}'); updateHealth();
      return !flagHighlightWarning && line.querySelector('mark')?.textContent === 'flag{default}' && !flagHighlights.worker;
    });
    check(recovery, 'default matching must remain immediate and recover without a worker');
    await current.evaluate(() => {
      ST.flagRegexWarnings = ['fixture server regex disabled']; updateHealth();
    });
    check((await current.locator('#health').textContent()).includes('fixture server regex disabled'), 'server timeouts must be visible in the browser health message');
    check(errors.length === 0, 'regex fixtures must have no page errors: ' + errors.join('; '));
  } finally { await context.close(); }
  return { checks, failures };
};
