'use strict';
/* ================= 理论题模式 ================= */
// 与 CTF 工作区并列、互不相干:粘贴题目文字或截图 → 发给模型 → 回显答案。数据走 /api/quiz,不进 ST;
// 比赛分组只按题目上的名称归类,与 CTF 的比赛目录无关。
let QUIZ = null;                 // /api/quiz 结果 { items, channels, model }
let quizContest = localStorage.getItem('ops-quiz-contest') || '';
let quizLoadTicket = 0, quizLoading = 0, demoQuizSelection = 0;
const quizShots = [];            // 待发送截图(data URL)
const quizCards = new Map();     // id → { stamp, node };内容没变的卡片不重建,选中的文字不会被别的题刷掉
const quizContests = () => [...new Set((QUIZ?.items || []).map(item => item.contest).filter(Boolean))].sort((a, b) => a.localeCompare(b));
const QUIZ_LEVEL_NAMES = { disabled: '不思考', none: '不思考', enabled: '思考：开', low: '思考：低', medium: '思考：中', high: '思考：高', xhigh: '思考：超高', max: '思考：最高' };
const quizSpec = () => QUIZ?.channels.find(channel => channel.providerId === QUIZ.model?.providerId)?.models.find(entry => entry.id === QUIZ.model.modelId);

function setMode(next) {
  const quiz = next === 'quiz';
  document.body.dataset.mode = quiz ? 'quiz' : 'ctf';
  localStorage.setItem('ops-mode', document.body.dataset.mode);
  $('#quiz').hidden = !quiz; $('#app').hidden = quiz;
  for (const [id, on] of [['mode-ctf', !quiz], ['mode-quiz', quiz]]) { $('#' + id).setAttribute('aria-selected', String(on)); $('#' + id).tabIndex = on ? 0 : -1; }
  closeCombo();
  if (quiz) { if (TOKEN) loadQuiz(); $('#quiz-text').focus(); }
}
async function loadQuiz() {
  const ticket = ++quizLoadTicket; quizLoading++;
  try { const next = await api('GET', '/api/quiz'); if (ticket === quizLoadTicket) { QUIZ = next; renderQuiz(); } }
  catch (e) { if (e.message !== '未授权') toast('理论题加载失败：' + e.message, 'err'); }
  finally { quizLoading--; }
}
function quizEvent(m) {
  if (quizLoading) loadQuiz(); // 在途的快照可能早于这条事件,重新取一次
  if (!QUIZ) return;
  if (m.model) QUIZ.model = m.model;
  if (m.removed) QUIZ.items = QUIZ.items.filter(item => item.id !== m.removed);
  if (m.item) {
    const index = QUIZ.items.findIndex(item => item.id === m.item.id);
    if (index >= 0 && QUIZ.items[index].status === 'running' && m.item.status !== 'running' && soundOn) beep();
    if (index < 0) QUIZ.items.push(m.item); else if ((m.item.rev || 0) >= (QUIZ.items[index].rev || 0)) QUIZ.items[index] = m.item;
  }
  renderQuiz();
}

function quizTip() {
  const tip = $('#quiz-tip'), spec = quizSpec(), blind = spec && !spec.image && quizShots.length > 0;
  const offline = QUIZ?.channels.find(channel => channel.providerId === QUIZ.model?.providerId)?.offline;
  tip.textContent = !QUIZ ? '' : !QUIZ.model ? '没有可用的模型渠道：连接 zcode 桌面（Start Plan 等账号渠道经它作答），或在 zcode 里添加带 API Key 的渠道。'
    : offline ? '当前选的是账号渠道，要经 zcode 桌面作答，但桌面没有连接：完全退出 zcode 后用「启动控制台.cmd」启动，或先换一个渠道。'
    : blind ? 'zcode 标注当前模型不支持图片，截图可能被忽略或报错；换一个带「可看图」的模型，或改贴文字。'
    : '单选、多选、判断、填空、简答都可以，题型由模型的回答自动识别；一张截图里有多道题会逐题作答。'
      + (QUIZ.desktop ? '' : ' Start Plan 等账号渠道在连接 zcode 桌面后出现。');
  tip.classList.toggle('err', !!QUIZ && (!QUIZ.model || !!offline || !!blind));
}
function quizCard(item) {
  const card = el('article', 'quiz-card ' + item.status), question = el('div', 'quiz-q');
  item.images.forEach((_, index) => {
    const link = el('a'), image = el('img');
    link.href = image.src = `/api/quiz/${item.id}/images/${index}?token=${linkAuth()}`; link.target = '_blank'; link.rel = 'noopener';
    image.alt = '题目截图 ' + (index + 1); image.loading = 'lazy'; link.append(image); question.append(link);
  });
  if (item.text) { const text = el('div', 'quiz-q-text'); text.textContent = item.text; question.append(text); }
  const answer = el('div', 'quiz-a');
  if (item.status === 'running') answer.append(el('span', 'chip running', '<span class="dot"></span>作答中…'));
  else if (item.status === 'failed') { const error = el('div', 'quiz-error'); error.textContent = '作答失败：' + item.error; answer.append(error); }
  else {
    for (const found of item.answers || []) {
      const chip = el('button', 'quiz-ans' + (found.kind === '简答' ? ' long' : '')); chip.title = '点击复制答案';
      chip.append(el('small', '', esc((found.no ? '第' + found.no + '题 · ' : '') + found.kind)), el('b', '', esc(found.value)));
      chip.onclick = () => copyWithToast(found.value, '答案');
      answer.append(chip);
    }
    const reply = el('div', 'quiz-reply'); reply.textContent = item.reply; answer.append(reply);
  }
  const foot = el('div', 'quiz-foot'), meta = el('span', 'hint');
  meta.textContent = [QUIZ.demoModels?.[demoQuizSelection] ? demoModelLabel(QUIZ.demoModels[demoQuizSelection]) : item.model?.modelId,
    QUIZ_LEVEL_NAMES[item.model?.reasoningLevel] || item.model?.reasoningLevel, item.ms ? (item.ms / 1000).toFixed(1) + ' 秒' : '',
    new Date(item.createdAt).toLocaleTimeString()].filter(Boolean).join(' · ');
  foot.append(meta);
  if (item.status !== 'running') {
    const retry = el('button', 'tbtn', item.status === 'failed' ? '重试' : '重新作答'); retry.title = '用当前选择的模型和思考强度再答一次';
    retry.onclick = () => runAction(retry, async () => quizEvent(await api('POST', `/api/quiz/${item.id}/retry`, {})));
    const remove = el('button', 'tbtn', '删除');
    remove.onclick = () => { if (confirm('删除这道题和它的答案？')) runAction(remove, async () => { await api('DELETE', '/api/quiz/' + item.id); quizEvent({ removed: item.id }); }); };
    foot.append(retry, remove);
  }
  card.append(question, answer, foot);
  return card;
}
function renderQuiz() {
  if (!QUIZ) return;
  const select = $('#quiz-model'), model = QUIZ.model;
  if (QUIZ.demoModels) {
    demoQuizSelection = Math.min(demoQuizSelection, Math.max(0, QUIZ.demoModels.length - 1));
    const signature = JSON.stringify(QUIZ.demoModels);
    if (select.dataset.options !== signature) {
      select.dataset.options = signature;
      select.innerHTML = QUIZ.demoModels.map((item, index) => `<option value="${index}">${esc(demoModelLabel(item))}</option>`).join('') || '<option value="">未配置展示模型</option>';
    }
    select.value = String(demoQuizSelection);
  } else {
    const signature = JSON.stringify(QUIZ.channels);
    if (select.dataset.options !== signature) {
      select.dataset.options = signature;
      select.innerHTML = QUIZ.channels.length ? QUIZ.channels.map((channel, c) => `<optgroup label="${esc(channel.providerName + (channel.offline ? '（zcode 桌面未连接）' : channel.via === 'zcode' ? '（经 zcode 桌面）' : ''))}">`
        + channel.models.map((entry, i) => `<option value="${c}:${i}">${esc(entry.id)}${entry.image ? ' · 可看图' : ''}</option>`).join('') + '</optgroup>').join('') : '<option value="">没有可用模型</option>';
    }
  }
  const channel = QUIZ.channels.findIndex(value => value.providerId === model?.providerId);
  const spec = QUIZ.channels[channel]?.models.find(entry => entry.id === model.modelId);
  if (!QUIZ.demoModels) select.value = spec ? channel + ':' + QUIZ.channels[channel].models.indexOf(spec) : '';
  select.disabled = !model || !!QUIZ.demoModels && !QUIZ.demoModels.length;
  // 思考档位逐模型不同:只列 zcode 里该模型支持的档位
  const level = $('#quiz-level'), levels = spec?.levels || [];
  if (level.dataset.options !== levels.join()) {
    level.dataset.options = levels.join();
    level.innerHTML = levels.length ? levels.map(value => `<option value="${esc(value)}">${esc(QUIZ_LEVEL_NAMES[value] || '思考：' + value)}</option>`).join('') : '<option value="">无思考档位</option>';
  }
  level.value = model?.reasoningLevel || ''; level.disabled = !levels.length || !!QUIZ.demoModels;
  quizTip();
  const items = QUIZ.items.filter(item => (item.contest || '') === quizContest).reverse(); // 新题在最上面,紧挨输入框
  for (const id of quizCards.keys()) if (!items.some(item => item.id === id)) quizCards.delete(id);
  $('#quiz-empty').hidden = items.length > 0;
  $('#quiz-list').replaceChildren(...items.map(item => {
    const stamp = [item.rev, item.status, item.ms, item.reply?.length, item.error, item.model?.modelId, item.model?.reasoningLevel, linkAuth(), demoQuizSelection].join();
    if (quizCards.get(item.id)?.stamp !== stamp) quizCards.set(item.id, { stamp, node: quizCard(item) });
    return quizCards.get(item.id).node;
  }));
}

function renderQuizShots() {
  $('#quiz-shots').replaceChildren(...quizShots.map((url, index) => {
    const shot = el('span', 'quiz-shot'), image = el('img'), remove = el('button', 'chip-x', '✕');
    image.src = url; image.alt = '待发送截图 ' + (index + 1); remove.setAttribute('aria-label', '移除截图 ' + (index + 1));
    remove.onclick = () => { quizShots.splice(index, 1); renderQuizShots(); $('#quiz-text').focus(); };
    shot.append(image, remove); return shot;
  }));
  quizTip();
}
async function quizAddImages(files) {
  for (const file of files) {
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { toast('只支持 PNG / JPEG / WebP / GIF 图片：' + (file.name || file.type || '未知文件'), 'err'); continue; }
    if (file.size > 5 * 1048576) { toast('单张截图不能超过 5 MB，请缩小后再粘贴', 'err'); continue; }
    if (quizShots.length >= 8) { toast('截图最多 8 张', 'err'); break; }
    quizShots.push(await new Promise((resolve, reject) => {
      const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error); reader.readAsDataURL(file);
    }));
    renderQuizShots();
  }
}
async function quizSend() {
  const input = $('#quiz-text'), text = input.value, images = quizShots.slice();
  if (!text.trim() && !images.length) { toast('先粘贴题目文字或截图', 'err'); return; }
  input.value = ''; quizShots.length = 0; renderQuizShots(); input.focus(); // 立即腾空,下一题可以接着粘贴
  try { quizEvent(await api('POST', '/api/quiz', { contest: quizContest, text, images })); }
  catch (e) {
    toast('发送失败：' + e.message, 'err');
    if (!input.value && !quizShots.length) { input.value = text; quizShots.push(...images); renderQuizShots(); } // 没开始写下一题就把这题放回去
  }
}

(function wireQuiz() {
  for (const mode of ['ctf', 'quiz']) {
    const button = $('#mode-' + mode);
    button.onclick = () => setMode(mode);
    button.onkeydown = e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault(); const next = e.key === 'ArrowLeft' ? 'ctf' : 'quiz'; setMode(next); $('#mode-' + next).focus();
    };
  }
  const contest = $('#quiz-contest'); contest.value = quizContest;
  contest.addEventListener('change', () => {
    contest.value = quizContest = contest.value.trim();
    if (quizContest) localStorage.setItem('ops-quiz-contest', quizContest); else localStorage.removeItem('ops-quiz-contest');
    renderQuiz();
  });
  const saveModel = change => api('PUT', '/api/quiz/model', change).then(result => { QUIZ.model = result.model; }).catch(e => toast(e.message, 'err')).finally(renderQuiz);
  $('#quiz-model').onchange = e => {
    if (QUIZ?.demoModels) { demoQuizSelection = Number(e.target.value) || 0; renderQuiz(); return; }
    const [c, i] = e.target.value.split(':'), channel = QUIZ?.channels[c];
    if (channel) saveModel({ providerId: channel.providerId, modelId: channel.models[i].id });
  };
  $('#quiz-level').onchange = e => { if (e.target.value) saveModel({ reasoningLevel: e.target.value }); };
  $('#quiz-send').onclick = quizSend;
  $('#quiz-text').onkeydown = e => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229 || e.repeat) return;
    e.preventDefault(); quizSend();
  };
  // 捕获阶段先于 CTF 录入台的粘贴/拖放处理:理论题模式下截图和文字都归这里
  const blocked = () => !quizMode() || $('#boot').classList.contains('show') || $('#drawer').classList.contains('open') || document.querySelector('dialog[open]');
  document.addEventListener('paste', e => {
    if (blocked()) return;
    const input = $('#quiz-text'), text = e.clipboardData?.getData('text/plain') || '';
    const images = clipboardFiles(e).filter(file => file.type.startsWith('image/'));
    // 从 Word / 表格复制的内容同时带文字和一张渲染图:有文字就按文字粘贴
    if (images.length && !text.trim()) { e.preventDefault(); quizAddImages(images); input.focus(); return; }
    if (text && !e.target.closest?.('input,textarea,select,[contenteditable]')) {
      e.preventDefault(); input.focus(); input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
    }
  }, true);
  document.addEventListener('drop', e => {
    if (blocked() || !isFileDrag(e)) return;
    e.preventDefault(); e.stopPropagation(); document.body.classList.remove('file-drag');
    quizAddImages(droppedFiles(e.dataTransfer)); $('#quiz-text').focus();
  }, true);
  setMode(localStorage.getItem('ops-mode'));
})();
