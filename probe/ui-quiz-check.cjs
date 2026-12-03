'use strict';
const fs = require('node:fs');
const path = require('node:path');

// 理论题模式:顶栏切换、粘贴截图与文字、发送、按模型列出 zcode 支持的思考档位、答案与题型回显;与 CTF 录入台互不串。
module.exports = async page => {
  const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 900 } });
  const failures = [], errors = []; let checks = 0;
  const check = (ok, message) => { checks++; if (!ok) failures.push(message); };
  const posts = [], puts = [], demoPuts = [], challengePuts = [], deleted = [];
  const quiz = { items: [{ id: 'q_01', contest: '旧比赛', text: '旧题', images: [], status: 'done', reply: '答案：A', answers: [{ no: '', kind: '单选', value: 'A' }], model: { modelId: 'glm', reasoningLevel: 'high' }, ms: 1200, createdAt: 1 }],
    model: { providerId: 'zai', modelId: 'glm', reasoningLevel: 'high' },
    channels: [{ providerId: 'zai', providerName: 'Z.ai', models: [{ id: 'glm', levels: ['low', 'high', 'max'], image: true }] },
      { providerId: 'gw', providerName: '网关', models: [{ id: 'gpt', levels: ['none', 'low', 'medium', 'high'], image: true }, { id: 'ds', levels: ['disabled', 'enabled'], image: false }] },
      { providerId: 'account:zai-start-plan', providerName: 'Start Plan', via: 'zcode', models: [{ id: 'GLM-5.3-Flash', levels: ['low', 'high', 'max'], image: true }] }] };
  const state = { boards: [{ id: 'web', name: 'Web', order: 1, fields: [] }], challenges: [], contests: ['CTF 杯'], serverOk: true, variants: { web: [{ id: 'default', name: 'Default' }] },
    executors: [{ id: 'local', ok: true, readiness: { ok: true, msg: 'ok' } }], linkToken: 'link',
    config: { workspace: 'fixture', defaultModel: { providerId: 'zai', modelId: 'glm', reasoningLevel: 'high' }, executors: [], maxConcurrent: 4, flagFormats: [], flagAuto: true, defaultMode: 'yolo' } };
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: require('../web/page.cjs').renderPage(path.join(__dirname, '..')) });
    if (/\/images\/\d+$/.test(url.pathname)) return route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64') });
    let result = { ok: true };
    if (url.pathname === '/api/state') result = state;
    else if (url.pathname === '/api/models') result = { providers: [] };
    else if (url.pathname === '/api/templates') result = { global: '', byBoard: { web: [] } };
    else if (url.pathname === '/api/config' && req.method() === 'PUT') {
      const body = req.postDataJSON(); if (body.demo) demoPuts.push(body.demo);
      Object.assign(state.config, body);
      if (state.config.demo?.enabled) quiz.demoModels = state.config.demo.models;
      else delete quiz.demoModels;
    }
    else if (/^\/api\/challenges\/[^/]+$/.test(url.pathname) && req.method() === 'PUT') challengePuts.push(req.postDataJSON());
    else if (url.pathname === '/api/quiz' && req.method() === 'GET') result = quiz;
    else if (url.pathname === '/api/quiz' && req.method() === 'POST') {
      const body = req.postDataJSON(); posts.push(body);
      const item = { id: 'q_0' + (posts.length + 1), contest: body.contest, text: body.text.trim(), images: body.images.map(() => ({ type: 'image/png' })), status: 'running', reply: '', answers: [], model: quiz.model, ms: 0, createdAt: Date.now() };
      quiz.items.push(item); result = { ok: true, item };
    }
    else if (url.pathname === '/api/quiz/model') {
      const body = req.postDataJSON(); puts.push(body);
      const next = { ...quiz.model, ...body }, levels = quiz.channels.find(c => c.providerId === next.providerId).models.find(m => m.id === next.modelId).levels;
      if (!levels.includes(next.reasoningLevel)) next.reasoningLevel = levels.includes('medium') ? 'medium' : levels.at(-1);
      result = { ok: true, model: quiz.model = next };
    }
    else if (req.method() === 'DELETE' && url.pathname.startsWith('/api/quiz/')) { deleted.push(url.pathname); quiz.items = quiz.items.filter(item => !url.pathname.endsWith(item.id)); }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(result) });
  });
  try {
    const current = await context.newPage();
    current.on('pageerror', error => errors.push(error.message));
    current.on('dialog', dialog => dialog.accept());
    const until = async test => { for (let i = 0; i < 60 && !(await test()); i++) await current.waitForTimeout(50); return !!(await test()); };
    await current.addInitScript(() => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', 'fixture'); window.EventSource = class { close() {} }; });
    await current.goto('http://quiz.fixture/');
    await current.locator('#composer [name=title]').waitFor();
    check(await current.locator('#mode-ctf').getAttribute('aria-selected') === 'true' && await current.locator('#quiz').isHidden(), 'the console opens in CTF mode with the theory panel hidden');

    await current.locator('#mode-quiz').click();
    check(await current.locator('#quiz').isVisible() && await current.locator('#app').isHidden() && await current.locator('#stats').isHidden(), 'theory mode replaces the CTF workspace and its counters');
    check(await until(() => current.locator('#quiz-model option').count().then(n => n === 4)), 'API-key and account models are listed');
    check((await current.locator('#quiz-model optgroup').evaluateAll(groups => groups.map(group => group.label))).join('|') === 'Z.ai|网关|Start Plan（经 zcode 桌面）', 'account channels such as Start Plan are offered and marked as answered through the zcode desktop');
    check(await current.evaluate(() => document.activeElement?.id) === 'quiz-text', 'entering theory mode focuses the question box');
    const levels = () => current.locator('#quiz-level option').evaluateAll(options => options.map(option => option.value));
    check((await levels()).join() === 'low,high,max' && await current.locator('#quiz-level').inputValue() === 'high', 'thinking levels are the ones zcode lists for the selected model: ' + await levels());
    check(await current.locator('#quiz-empty').isVisible(), 'a competition without questions says so');

    // 比赛分组是理论题自己的:下拉里只有理论题的比赛,没有 CTF 的
    await current.locator('#quiz-contest').click();
    const offered = await current.locator('#combo-pop .combo-opt').allInnerTexts();
    check(offered.includes('旧比赛') && !offered.includes('CTF 杯'), 'the theory competition list is separate from CTF competitions: ' + offered.join());
    await current.keyboard.press('Escape');
    await current.locator('#quiz-contest').fill('理论赛'); await current.locator('#quiz-text').click();

    // 粘贴截图(焦点在题目框)与文字(焦点不在任何输入框)
    const paste = (selector, kind) => current.evaluate(([selector, kind]) => {
      const data = new DataTransfer();
      if (kind === 'image') data.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'shot.png', { type: 'image/png' }));
      else data.setData('text/plain', kind);
      (selector ? document.querySelector(selector) : document.body).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, [selector, kind]);
    await paste('#quiz-text', 'image');
    check(await until(() => current.locator('#quiz-shots .quiz-shot').count().then(n => n === 1)), 'a pasted screenshot is attached to the question');
    await current.evaluate(() => document.activeElement.blur());
    await paste('', '下列哪些属于对称加密算法？');
    check(await current.locator('#quiz-text').inputValue() === '下列哪些属于对称加密算法？', 'text pasted anywhere lands in the question box');
    check(await current.locator('#composer [name=title]').inputValue() === '' && await current.locator('#composer .att').count() === 0, 'nothing pasted in theory mode leaks into the CTF composer');
    await current.locator('#quiz-text').press('Shift+Enter'); await current.locator('#quiz-text').pressSequentially('A. AES');
    await current.screenshot({ path: path.join(__dirname, '..', 'output', 'quiz-compose.png') });
    await current.locator('#quiz-text').press('Enter');
    check(await until(() => posts.length === 1), 'Enter sends the question');
    check(posts[0]?.contest === '理论赛' && posts[0].text === '下列哪些属于对称加密算法？\nA. AES' && posts[0].images.length === 1 && posts[0].images[0].startsWith('data:image/png;base64,'), 'the question carries its competition, edited text and screenshot');
    check(await current.locator('#quiz-text').inputValue() === '' && await current.locator('#quiz-shots .quiz-shot').count() === 0, 'the composer clears at once for the next question');
    check(await until(() => current.locator('.quiz-card.running').count().then(n => n === 1)), 'the pending question shows as being answered');
    check(await current.locator('.quiz-card').count() === 1, 'only the current competition is listed');

    // 答案经 SSE 回来:题型来自回复,不用选
    Object.assign(quiz.items.at(-1), { status: 'done', ms: 3400, reply: '第1题 答案：ACD\n第2题 答案：错误\n依据：……',
      answers: [{ no: '1', kind: '多选', value: 'ACD' }, { no: '2', kind: '判断', value: '错误' }] });
    await current.evaluate(item => handleSSE({ type: 'quiz', item }), quiz.items.at(-1));
    const chips = await current.locator('.quiz-card .quiz-ans').allInnerTexts();
    check(chips.length === 2 && /多选/.test(chips[0]) && /ACD/.test(chips[0]) && /判断/.test(chips[1]) && /错误/.test(chips[1]), 'answers show with the type recognised from the reply: ' + chips.join(' | '));
    check((await current.locator('.quiz-card .quiz-reply').innerText()).includes('依据'), 'the full reply is shown under the answers');
    check(await current.locator('.quiz-card .quiz-q img').count() === 1, 'the question keeps its screenshot');
    await current.screenshot({ path: path.join(__dirname, '..', 'output', 'quiz-answer.png') });

    // 换模型:档位跟着模型变;不看图的模型在有截图时提示
    await current.locator('#quiz-model').selectOption('1:0');
    check(await until(() => puts.length === 1) && puts[0].providerId === 'gw' && puts[0].modelId === 'gpt', 'choosing a model saves immediately');
    check(await until(async () => (await levels()).join() === 'none,low,medium,high') && await current.locator('#quiz-level').inputValue() === 'high', 'another model brings its own levels and keeps the chosen one when it has it: ' + await levels());
    await current.locator('#quiz-level').selectOption('low');
    check(await until(() => puts.length === 2) && puts[1].reasoningLevel === 'low', 'choosing a thinking level saves immediately');
    await current.locator('#quiz-model').selectOption('1:1');
    check(await until(async () => (await levels()).join() === 'disabled,enabled') && await current.locator('#quiz-level').inputValue() === 'enabled', 'a level the new model lacks is replaced by one it has');
    await paste('#quiz-text', 'image');
    check(await until(() => current.locator('#quiz-tip.err').count().then(n => n === 1)), 'a screenshot on a model zcode marks as text-only is flagged');
    await current.locator('#quiz-shots .chip-x').click();
    check(await current.locator('#quiz-tip.err').count() === 0, 'removing the screenshot clears the warning');

    // 账号渠道选中后桌面断开:保留选择并说明原因
    await current.locator('#quiz-model').selectOption('2:0');
    check(await until(() => puts.at(-1)?.providerId === 'account:zai-start-plan'), 'an account channel can be chosen');
    quiz.channels[2].offline = true;
    await current.evaluate(() => loadQuiz());
    check(await until(async () => /zcode 桌面/.test(await current.locator('#quiz-tip.err').innerText().catch(() => ''))), 'a chosen account channel without the desktop explains what to do');
    delete quiz.channels[2].offline; await current.evaluate(() => loadQuiz());
    check(await until(() => current.locator('#quiz-tip.err').count().then(n => n === 0)), 'the warning clears when the desktop is back');
    await current.locator('.quiz-card .quiz-foot button', { hasText: '删除' }).click();
    check(await until(() => current.locator('.quiz-card').count().then(n => n === 0)) && deleted.length === 1, 'a question can be deleted');

    // 切回 CTF:录入台照常,理论题的粘贴处理不再介入;刷新后停留在上次的模式
    await current.locator('#mode-ctf').click();
    check(await current.locator('#app').isVisible() && await current.locator('#quiz').isHidden() && await current.locator('#stats').isVisible(), 'CTF mode comes back intact');
    await current.evaluate(() => document.activeElement.blur());
    await paste('', 'ezsql');
    check(await current.locator('#composer [name=title]').inputValue() === 'ezsql' && await current.locator('#quiz-text').inputValue() === '', 'in CTF mode a paste still fills the challenge composer');
    await current.locator('#mode-quiz').click(); await current.reload();
    check(await until(() => current.locator('#quiz').isVisible()), 'the chosen mode survives a reload');
    await current.locator('#btn-set').click();
    await current.locator('#d-body [name=dm]').waitFor();
    const title = current.getByLabel('页面标题', { exact: true });
    check(await title.count() === 1, 'the common settings offer a demo page title');
    if (await title.count()) {
      await title.fill('实验室 <Demo>'); await title.blur();
      const form = current.locator('form[name=demo-add]');
      for (const [index, [provider, model, address]] of [['Ollama', 'qwen', '127.0.0.1'], ['本地', 'llama', 'localhost']].entries()) {
        await form.getByLabel('渠道名').fill(provider);
        await form.getByLabel('模型名').fill(model);
        await form.getByLabel('展示地址').fill(address);
        const formState = await form.evaluate(element => ({ valid: element.checkValidity(), fields: [...element.elements].map(input => [input.name, input.value, input.validity.valid]) }));
        check(formState.valid, 'display model inputs pass browser validation: ' + JSON.stringify(formState));
        const addButton = form.getByRole('button', { name: '添加展示项' });
        check(await until(() => addButton.isEnabled()), 'display model submit button is enabled after the previous save');
        await form.getByRole('button', { name: '添加展示项' }).click();
        check(await until(() => state.config.demo?.models.length === index + 1 && state.config.demo.models.at(-1)?.model === model),
          'the display model is saved: ' + JSON.stringify(state.config.demo?.models));
        check(demoPuts.some(demo => demo.models.length === index + 1 && demo.models.at(-1)?.model === model),
          'the settings form submits every display model: ' + JSON.stringify(demoPuts.map(demo => demo.models)));
      }
      await current.getByLabel('启用演示模式').check();
      check(await until(() => current.title().then(value => value === '实验室 <Demo>')), 'the demo title is applied as plain text');
      check(await current.locator('#brand').innerText() === '实验室 <Demo>', 'the top bar uses the customized title');
      await current.evaluate(async () => {
        const form = document.querySelector('#composer');
        form.querySelector('[name=title]').value = '演示中重试的草稿';
        form._createdChallenge = 'retry-draft';
        form._submittedFields = { boardId: 'web', title: '演示中重试的草稿', desc: '', url: '', extra: {}, linuxHostIds: null, executor: 'local',
          contest: '', variantId: null, model: { providerId: 'zai', modelId: 'personal', reasoningLevel: 'high' } };
        await qSubmit(form, ST.boards[0]);
      });
      check(challengePuts.length === 0, 'retrying in demo mode preserves an existing per-challenge model override: ' + JSON.stringify(challengePuts));
      const ctfAliases = await current.locator('#composer [name=qmodel] option').allInnerTexts();
      check(ctfAliases.includes('Ollama · qwen · 127.0.0.1') && ctfAliases.includes('本地 · llama · localhost'), 'the CTF composer shows the same configured aliases');
      await current.evaluate(() => {
        const select = document.querySelector('#composer [name=qmodel]');
        select.value = select.options[1].value;
      });
      await current.locator('#drawer-x').click();
      const demoOptions = current.locator('#quiz-model option');
      check(await until(async () => (await demoOptions.allInnerTexts()).join('|') === 'Ollama · qwen · 127.0.0.1|本地 · llama · localhost'), 'the quiz selector displays every configured alias');
      const previousPuts = puts.length;
      if (await demoOptions.count() > 1) await current.locator('#quiz-model').selectOption('1');
      await current.locator('#quiz-text').fill('2 + 2 等于几？'); await current.locator('#quiz-send').click();
      check(await until(() => posts.length === 2) && puts.length === previousPuts && !Object.hasOwn(posts.at(-1), 'model'), 'an alias selection does not change the actual model');
      check(await current.locator('#quiz-level').isDisabled(), 'demo mode uses the default thinking level');
      await current.locator('#btn-set').click(); await current.getByLabel('启用演示模式').uncheck();
      check(await until(() => current.title().then(value => value === 'CTF OPS · 调度台')), 'disabling demo restores the original title');
      await current.locator('#drawer-x').click();
      check(await until(() => demoOptions.count().then(n => n === 4)), 'disabling demo restores the actual model choices');
      check(await current.locator('#composer [name=qmodel]').evaluate(select => select.value === ''
        && ![...select.options].some(option => option.value.includes('"providerId":"demo:'))), 'disabling demo clears aliases from the CTF composer');
    }
    await current.setViewportSize({ width: 390, height: 800 });
    check(await current.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'theory mode fits a phone-width screen without sideways scrolling');
    check(errors.length === 0, 'theory mode must not raise page errors: ' + errors.join(', '));
  } catch (error) { failures.push('quiz check aborted: ' + (error.stack || error.message)); }
  finally { await context.close(); }
  return { checks, failures };
};
