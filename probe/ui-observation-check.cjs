'use strict';
const path = require('node:path');
module.exports = async page => {
  const context = await page.context().browser().newContext(), failures = [], errors = [], calls = [];
  let checks = 0, reads = 0, conflict = false;
  const check = (ok, message) => { checks++; if (!ok) failures.push(message); };
  const c = { id: 'c_01', title: 'graph fixture', boardId: 'web', desc: '', extra: {}, dir: 'graph', attachments: [], status: 'running', turnActive: true,
    sessionId: 'session1', timeline: [], graphSummary: { revision: 1, nodes: 1 } };
  let graph = { revision: 1, targetKey: 'fixture', sessionId: 'session1', agents: [{ name: 'search', status: 'completed', sessionId: 'child', parentSessionId: 'session1' }],
    nodes: [{ id: 'prior', kind: 'fact', summary: '<img src=x onerror=alert(1)>', status: 'open', parents: [], evidence: [], confidence: 'Reported', source: 'agent', stale: true, sessionId: 'older' }] };
  const state = { boards: [{ id: 'web', name: 'Web', fields: [] }], variants: { web: [] }, contests: [], serverOk: true, challenges: [c],
    config: { workspace: 'fixture', executors: [], maxConcurrent: 2, defaultMode: 'yolo', defaultModel: { providerId: 'fixture', modelId: 'fixture' }, monitoring: { quietMinutes: 5, textMinutes: 10, toolMinutes: 10 } } };
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()); let data = { ok: true };
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: require('../web/page.cjs').renderPage(path.join(__dirname, '..')) });
    if (url.pathname === '/api/state') data = state;
    if (url.pathname === '/api/models') data = { providers: [] };
    if (url.pathname === '/api/templates') data = { global: '', byBoard: { web: [] } };
    if (url.pathname.endsWith('/graph')) {
      if (req.method() === 'GET') { reads++; data = graph; }
      else {
        calls.push(req.postDataJSON());
        if (conflict) return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Graph revision changed' }) });
        const body = req.postDataJSON(); graph = { ...graph, revision: graph.revision + 1, nodes: [...graph.nodes, { ...body.node, source: 'operator', sessionId: 'session1', stale: false }] };
        c.graphSummary = { revision: graph.revision, nodes: graph.nodes.length }; data = graph;
      }
    }
    if (url.pathname.endsWith('/snooze')) { calls.push(req.postDataJSON()); c.stall = null; }
    if (url.pathname === '/api/config' && req.method() === 'PUT') { calls.push(req.postDataJSON()); Object.assign(state.config, req.postDataJSON()); }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(data) });
  });
  try {
    const current = await context.newPage(); current.on('pageerror', e => errors.push(e.message)); current.setDefaultTimeout(5000);
    await current.addInitScript(() => { localStorage.setItem('ops-token', 'fixture'); sessionStorage.setItem('ops-contest-asked', '1'); window.EventSource = class { close() {} }; });
    await current.goto('http://observation.fixture/'); await current.waitForFunction(() => !!ST);
    check(reads === 0, 'closed graph performs no fetch');
    const panel = current.locator('.task-graph'); await panel.locator('summary').click(); await panel.locator('[name=nodeId]').waitFor();
    check(reads === 1, 'graph fetches once on opening');
    check(await panel.locator('li').first().innerText().then(t => t.includes('旧靶机') && t.includes('<img')), 'stale and malicious text are visible literally');
    check(await panel.locator('img').count() === 0, 'graph content cannot inject markup');
    check(await panel.locator('li button').first().isDisabled(), 'stale evidence cannot be silently reassigned');
    await panel.locator('[name=nodeId]').fill('next'); await panel.locator('[name=summary]').fill('Check the parser'); await panel.locator('[type=submit]').click();
    await current.waitForFunction(() => document.querySelectorAll('.task-graph li').length === 2);
    check(calls[0].revision === 1 && calls[0].targetKey === 'fixture' && calls[0].node.id === 'next', 'report includes revision and current target identity');
    conflict = true; await panel.locator('[name=nodeId]').fill('conflict'); await panel.locator('[name=summary]').fill('keep draft'); await panel.locator('[type=submit]').click();
    await panel.locator('[name=result]').filter({ hasText: 'Graph revision changed' }).waitFor();
    check(await panel.locator('[name=summary]').inputValue() === 'keep draft', 'conflict retains the operator draft');
    await current.evaluate(() => { const c = challengesById.get('c_01'); c.graphTargetKey = 'new-target'; refreshCardShell(c); });
    check(await panel.locator('summary').innerText().then(t => t.includes('靶机已变化')), 'open panel identifies changed target even without graph revision');
    check(await panel.locator('[type=submit]').isDisabled(), 'stale snapshot cannot submit edits');
    await panel.locator('summary').click(); await current.waitForFunction(() => document.querySelectorAll('.task-graph li').length === 0);
    check(await panel.locator('li').count() === 0, 'closing releases graph DOM');
    c.stall = { kind: 'long-tool', key: '1:tool:a', name: 'shell', since: Date.now() - 700000 };
    await current.evaluate(stall => handleSSE({ type: 'stall', challengeId: 'c_01', data: stall }), c.stall);
    await current.locator('[name=snooze]').click(); await current.waitForFunction(() => !challengesById.get('c_01').stall);
    check(calls.some(x => x.key === '1:tool:a' && x.sessionId === 'session1'), 'snooze sends scoped identity');
    await current.evaluate(() => openDrawer()); await current.locator('[name=toolMinutes]').fill('3'); await current.locator('[name=toolMinutes]').press('Tab');
    await current.waitForTimeout(100);
    check(calls.some(x => x.monitoring?.toolMinutes === 3), 'behavior thresholds save through settings');
    check(errors.length === 0, errors.join('; ')); return { checks, failures };
  } finally { await context.close(); }
};
