/* ---- 卡片调和 ---- */
function syncCards() {
  syncContests();
  const ids = new Set(ST.challenges.map(c => c.id));
  for (const cid of failedUploads.keys()) if (!ids.has(cid)) failedUploads.delete(cid);
  for (const [cid, card] of els) if (!ids.has(cid)) { card.remove(); els.delete(cid); terms.delete(cid); }
  if (ST.challenges.length && [...folded].some(cid => !ids.has(cid))) { for (const cid of folded) if (!ids.has(cid)) folded.delete(cid); localStorage.setItem('ops-folded', JSON.stringify([...folded])); }
  // 板块列只查一次:逐卡 querySelector 要从文档头扫到所在列,题越多、板块越靠后越慢
  const cols = new Map([...document.querySelectorAll('.col[data-bid]')].map(col => [col.dataset.bid, col]));
  const byBoard = new Map();
  for (const c of ST.challenges) {
    const card = els.get(c.id);
    if (card && !cols.has(c.boardId)) card.remove();
    let arr = byBoard.get(c.boardId);
    if (!arr) { arr = []; byBoard.set(c.boardId, arr); }
    arr.push(c);
  }
  for (const b of ST.boards) {
    const body = cols.get(b.id)?.querySelector('.col-b'); if (!body) continue;
    const list = byBoard.get(b.id) || [];
    for (const c of list) {
      let card = els.get(c.id);
      if (!card) { card = buildCard(c); els.set(c.id, card); }
      card.dataset.bid = c.boardId;
      if (card.parentElement !== body) body.append(card);
    }
    // 仅在顺序错乱时重排(搬移节点会打断输入焦点)
    const nodes = list.map(c => els.get(c.id));
    const existing = [...body.querySelectorAll('.card')];
    let ordered = existing.length === nodes.length;
    if (ordered) for (let i = 0; i < existing.length; i++) if (existing[i] !== nodes[i]) { ordered = false; break; }
    if (!ordered) nodes.forEach(n => body.append(n));
  }
  const cfg = ST.config || {};
  const context = JSON.stringify([ST.boards, ST.variants, cfg.defaultModel, cfg.demo, cfg.workspace, cfg.executors, cfg.shortcuts?.feed,
    cfg.linux?.hosts?.map(h => [h.id, h.name, h.enabled]), cfg.linux?.defaults, cfg.linux?.byBoard,
    ST.executors?.map(e => [e.id, e.ok, e.restartRequired]), modelsVersion, linkAuth()]);
  for (const c of ST.challenges) {
    const card = els.get(c.id); if (!card) continue;
    // Log tails share their existing string; do not duplicate large logs in the render cache.
    // logOffset / logMessages 随每个增量变化而卡片外壳不读它们(终端由 syncTermSnapshot 单独同步):
    // 计入快照的话,在流的卡片每次状态刷新都要整卡重绘
    const { logTail, logOffset, logMessages, ...fields } = c;
    const snapshot = JSON.stringify([fields, folded.has(c.id)]);
    const editing = card.contains(document.activeElement) || unsavedEdits.has(c.id) || attachmentsPending(c)
      || card._feeding || card._dispatching || card._deletingAttachment || card._verdictSaving;
    if (!editing && card._shellSnapshot === snapshot && card._shellContext === context && card._shellLogTail === logTail) continue;
    refreshCardShell(c);
    // shortcut: oversized metadata always renders; avoid retaining another large copy per card.
    card._shellSnapshot = !editing && snapshot.length <= 32768 ? snapshot : null;
    card._shellContext = context; card._shellLogTail = logTail;
  }
  applyTaskFilters();
  restoreOutputModal();
}

function restoreOutputModal() {
  const dialog = document.querySelector('.output-dialog[open]');
  if (!dialog || dialog.matches(':modal')) return;
  const box = dialog.querySelector('.term-body'), scroll = box.scrollTop;
  dialog.close(); dialog.showModal(); box.scrollTop = scroll;
}

function buildCard(c) {
  const card = el('div', 'card');
  card.dataset.cid = c.id; card.dataset.bid = c.boardId; card.tabIndex = -1;

  const h = el('div', 'card-h');
  const chip = el('span', 'chip', '<span class="dot"></span><span class="txt"></span>');
  const ttl = el('div', 'ttl'); const tinp = el('input'); tinp.placeholder = '题名'; tinp.setAttribute('aria-label', '题名');
  ttl.append(tinp, el('span', 'contest-label'));
  const grip = el('span', 'grip', '⋮⋮'); grip.draggable = true; grip.tabIndex = 0; grip.setAttribute('role', 'button');
  grip.title = '拖动调整顺序（聚焦后可用方向键）'; grip.setAttribute('aria-label', '调整题目顺序');
  const fold = el('button', 'iconbtn', ''); fold.name = 'fold';
  const edit = el('button', 'iconbtn det', '详情'); edit.title = '展开/收起详情';
  edit.setAttribute('aria-label', '展开或收起题目详情'); edit.setAttribute('aria-expanded', 'false');
  const del = el('button', 'iconbtn danger', '删除'); del.title = '删除题目';
  const archive = el('button', 'iconbtn', '归档'); archive.name = 'archive';
  del.setAttribute('aria-label', '删除题目');
  const timer = el('span', 'solve-timer'); timer.setAttribute('aria-label', '累计解题时间');
  const beatNode = el('span', 'beat'); beatNode.title = '最近一次收到这道题的事件（文字、工具或推理活动）距今多久';
  h.append(grip, chip, timer, beatNode, fold, edit, archive, del, ttl);
  card.append(h);

  const flagbar = el('div', 'flagbar', ''); flagbar.style.display = 'none';
  const alertbar = el('div', 'alertbar'); alertbar.hidden = true; alertbar.setAttribute('role', 'status');
  card.append(flagbar, alertbar);
  const candidates = el('div', 'candidate-list'); card.append(candidates);
  const actionStatus = el('div', 'action-status'); actionStatus.setAttribute('role', 'status'); card.append(actionStatus);
  card.append(el('div', 'artifact-status'));

  const body = el('div', 'card-b');
  const project = el('div', 'fld proj');
  project.innerHTML = '<label>项目</label><div class="row3"><select name="ex" aria-label="解题项目"></select><select name="eng" aria-label="引擎"></select></div><div class="project-path"></div>';
  project.append(el('details', 'linux-selection'));
  const detail = el('div', 'detail'); detail.style.display = 'none';
  detail.innerHTML = `
    <div class="fld"><label>所属板块</label><select name="board" aria-label="转移题目板块"></select></div>
    <div class="fld"><label>所属比赛</label><input class="combo-input" name="contest" maxlength="120" placeholder="未分组" autocomplete="off" title="选择已有比赛，或直接输入新比赛名称"></div>
    <div class="fld"><label>描述</label><textarea name="desc" rows="2"></textarea></div>
    <div class="xflds"></div>
    <div class="fld"><label>附件 <span class="hint">图片关键信息请写入描述</span></label>
      <div class="dropzone">拖入文件 / ZIP 保存到本题目录 · Ctrl+V 粘贴截图</div><div class="attrow"></div></div>
    <details class="adv"><summary>本题模式与推理强度</summary>
      <div class="row3"><select name="mode" aria-label="Agent 模式"><option value="yolo">yolo 无人值守</option><option value="build">build 确认</option><option value="plan">plan 只读</option></select><select name="mr" aria-label="推理等级" title="选择具体模型后可调"><option value="low">low</option><option value="high">high</option><option value="max">max</option></select></div>
    </details>`;
  const disp = el('div', 'dispatchrow');
  disp.innerHTML = `<select class="vsel" aria-label="提示词变体"></select><select name="cmodel" aria-label="本题模型"></select><button class="btn acc" name="go">派发</button>`;
  const term = el('div', 'term');
  term.innerHTML = `<div class="term-h"><button class="tg" aria-haspopup="dialog" aria-expanded="false" aria-controls="output-${c.id}">查看实时输出</button><span class="live"></span><a name="download-log" download>下载日志</a></div><dialog class="output-dialog" id="output-${c.id}" aria-labelledby="output-title-${c.id}"><div class="output-head"><h2 id="output-title-${c.id}"></h2><button class="tbtn" name="copy-output" title="复制当前显示的全部输出">复制输出</button><button class="tbtn" name="scroll-output" title="滚动到底部并跟随最新输出">跳到底部</button><button class="x" name="close-output" aria-label="关闭实时输出" autofocus>✕</button></div><div class="term-body" id="term-${c.id}" tabindex="0" aria-label="本题实时输出"></div></dialog>`;
  const logWarning = el('div', 'log-warning'); logWarning.hidden = true; logWarning.setAttribute('role', 'status');
  term.querySelector('[name=download-log]').onclick = e => e.stopPropagation();
  const outputDialog = term.querySelector('dialog');
  term.querySelector('[name=close-output]').onclick = () => outputDialog.close();
  term.querySelector('[name=copy-output]').onclick = () => {
    const text = term.querySelector('.term-body').innerText.trim();
    if (!text) { toast('暂无可复制的输出'); return; }
    copyWithToast(text, '实时输出');
  };
  term.querySelector('[name=scroll-output]').onclick = () => {
    const box = term.querySelector('.term-body');
    ensureTerm(c).follow = true;
    box.scrollTop = box.scrollHeight;
  };
  outputDialog.onclose = () => {
    if (outputDialog.open) return;
    const t = ensureTerm(c); t.open = false;
    term.querySelector('.tg').setAttribute('aria-expanded', 'false'); termCaret(c, false); trimTerm(t);
    // Trimming the buffer must also release its obsolete rendered text while the dialog is closed.
    if (!t.inited) { term.querySelector('.term-body').replaceChildren(); t.r = null; }
    applyTaskFilters();
    const trigger = term.querySelector('.tg');
    if (!document.querySelector('dialog[open]') && !$('#boot').classList.contains('show')
      && !$('#drawer').classList.contains('open') && trigger.getClientRects().length) trigger.focus({ preventScroll: true });
  };
  term.querySelector('.term-body').onscroll = e => {
    const box = e.currentTarget; ensureTerm(c).follow = box.scrollHeight - box.clientHeight - box.scrollTop < 24;
  };
  const tline = el('details', 'tline');
  tline.innerHTML = `<summary>历史动态 · 最近记录</summary><div class="timeline-current"></div><div class="tl-b"></div>`;
  const feed = el('div', 'feedrow');
  feed.innerHTML = `<input aria-label="续喂指令" placeholder="续喂一句话，如：靶机已开放 nc 1.2.3.4 9999"><button class="btn ghost" name="pivot" title="让 Agent 停掉当前重计算并回退主假设（2026-11 实战：卡壳续喂「继续」只会原路重复）">换思路</button><button class="btn ghost" name="send">发送</button>`;
  const uploadState = el('div', 'upload-state attrow'); uploadState.setAttribute('role', 'status');
  body.append(project, detail, uploadState, disp, feed, term, logWarning, tline); // 操作集中在上方,输出在下
  card.append(body);

  /* --- 事件 --- */
  card.addEventListener('dragover', e => {
    if (isFileDrag(e)) { e.preventDefault(); card.classList.add('drag'); return; }
    const side = cardDropSide(c, card, e); if (!side) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'move';
    card.classList.toggle('drop-before', side === 'before'); card.classList.toggle('drop-after', side === 'after');
  });
  card.addEventListener('dragleave', () => card.classList.remove('drag', 'drop-before', 'drop-after'));
  card.addEventListener('drop', e => {
    card.classList.remove('drag', 'drop-before', 'drop-after');
    if (isFileDrag(e)) { e.preventDefault(); uploadFiles(c, droppedFiles(e.dataTransfer)); return; }
    const side = cardDropSide(c, card, e);
    if (side) { e.preventDefault(); moveCard(draggingCard, c.id, side === 'after'); }
  });
  grip.ondragstart = e => {
    draggingCard = c.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/x-ctf-card', c.id);
    e.dataTransfer.setDragImage(card, 16, 16); card.classList.add('dragging');
  };
  grip.ondragend = () => { draggingCard = null; card.classList.remove('dragging'); };
  grip.onkeydown = e => {
    const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key]; if (!step) return;
    e.preventDefault();
    const same = ST.challenges.filter(x => x.boardId === c.boardId && (x === c || !els.get(x.id)?.hidden)), target = same[same.indexOf(c) + step];
    if (target) { moveCard(c.id, target.id, step > 0); grip.focus(); }
  };
  fold.onclick = () => setFolded(c.id, !folded.has(c.id));
  card.addEventListener('paste', e => {
    const files = clipboardFiles(e);
    if (files.length) { uploadFiles(c, files); e.preventDefault(); }
  });
  tinp.onchange = () => saveField(c, { title: tinp.value });
  detail.querySelector('[name=board]').onchange = async e => {
    const board = ST.boards.find(b => b.id === e.target.value), extra = Object.create(null);
    for (const f of board.fields || []) if (f.required && (!Object.hasOwn(c.extra || {}, f.key) || !String(c.extra[f.key] || '').trim())) {
      const value = prompt(`转移到「${board.name}」需填写「${f.label}」`);
      if (!value?.trim()) { e.target.value = c.boardId; return; }
      extra[f.key] = value.trim();
    }
    await saveField(c, { boardId: board.id, extra });
  };
  detail.querySelector('[name=desc]').onchange = e => saveField(c, { desc: e.target.value });
  detail.querySelector('[name=contest]').onchange = e => saveField(c, { contest: e.target.value.trim() });
  detail.querySelector('[name=mode]').onchange = e => saveField(c, { mode: e.target.value });
  project.querySelector('[name=ex]').onchange = e => {
    const executor = e.target.value;
    const sameName = c.historyDesktop && executor === c.executor && ST.config.executors.find(cfg => cfg.id === executor);
    return saveField(c, sameName ? { executor, engine: sameName.engines[0] } : { executor });
  };
  project.querySelector('[name=eng]').onchange = e => saveField(c, { engine: e.target.value });
  // 模型下拉懒加载:点开/聚焦时才填完整列表,平时只有当前项
  const cmodel = disp.querySelector('[name=cmodel]');
  const modelSelection = () => ST.config.demo?.enabled
    ? demoModelSelections.get(c.id) || (ST.config.demo.models?.length ? demoModelSelection(ST.config.demo.models[0], 0) : null)
    : editedValue(c, 'model', c.model);
  // 先用快照立即填(不阻塞弹开),再按 TTL 补拉最新清单后重填:zcode 新加的模型点开就能看到
  const fillOnUse = () => {
    fillModelSelect(cmodel, modelSelection());
    refreshModels().then(() => { if (document.activeElement === cmodel) fillModelSelect(cmodel, modelSelection()); });
  };
  // 收起时回到只留当前项:题数 × 模型数的 option 节点不常驻 DOM;
  // dataset.value 一并清掉,让 fillModelControls 的重建启发式必定命中(展开首项文本可能与当前项相同)
  cmodel.addEventListener('blur', () => {
    if (cmodel.dataset.full === undefined) return;
    delete cmodel.dataset.full; delete cmodel.dataset.value;
    fillModelControls(c, card);
  });
  cmodel._prepareOptions = () => fillModelSelect(cmodel, modelSelection());
  cmodel.addEventListener('focus', fillOnUse); cmodel.addEventListener('mousedown', fillOnUse);
  cmodel.onchange = () => saveModelOverride(c, card);
  detail.querySelector('[name=mr]').onchange = () => saveModelOverride(c, card);
  detail.querySelector('.dropzone').onclick = () => {
    const inp = el('input'); inp.type = 'file'; inp.multiple = true;
    inp.onchange = () => uploadFiles(c, inp.files); inp.click();
  };
  const dropzone = detail.querySelector('.dropzone');
  dropzone.tabIndex = 0; dropzone.setAttribute('role', 'button'); dropzone.setAttribute('aria-label', '选择本题附件');
  dropzone.onkeydown = e => { if ((e.key === 'Enter' || e.key === ' ') && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); dropzone.click(); } };
  edit.onclick = () => {
    const open = detail.style.display === 'none';
    detail.style.display = open ? '' : 'none';
    edit.setAttribute('aria-expanded', String(open));
    edit.classList.toggle('on', open);
  };
  archive.onclick = () => runAction(archive, () => archiveChallenges({ id: c.id }, !c.archived)).finally(() => refreshCardShell(c));
  del.onclick = () => runAction(del, async () => {
    if (!confirm(`删除题目「${c.title}」？`)) return;
    // 第二个确认决定是否连同磁盘目录一起删除；取消则保留目录
    const purgeDir = confirm(`是否同时删除磁盘目录 ${c.projectPath || ('tasks/' + c.dir)}？\n该目录包含附件、会话日志与 Agent 工件，删除后不可恢复。\n选择「取消」将保留该目录。`);
    await api('DELETE', '/api/challenges/' + c.id + (purgeDir ? '?purgeDir=1' : '')); await fetchState(true);
  });
  disp.querySelector('[name=go]').onclick = () => doDispatch(c);
  term.querySelector('.tg').onclick = () => toggleTerm(c);
  feed.querySelector('[name=send]').onclick = () => doFeed(c);
  feed.querySelector('[name=pivot]').onclick = () => doFeed(c, PIVOT_PROMPT);
  feed.querySelector('input').onkeydown = e => { if (matchesShortcut(e, 'feed')) { e.preventDefault(); doFeed(c); } };

  labelFields(card);
  return card;
}

// 折叠状态只是本浏览器的视图偏好,存 localStorage
const folded = new Set((() => { try { return JSON.parse(localStorage.getItem('ops-folded')) || []; } catch { return []; } })());
function setFolded(cid, on) {
  if (on) folded.add(cid); else folded.delete(cid);
  localStorage.setItem('ops-folded', JSON.stringify([...folded]));
  const c = challengesById.get(cid); if (c) refreshCardShell(c);
}
let draggingCard = null, reorderPending = 0, reorderRevision = 0, reorderChain = Promise.resolve();
function cardDropSide(c, card, e) {
  const src = draggingCard && challengesById.get(draggingCard);
  if (!src || src === c || src.boardId !== c.boardId) return null;
  const r = card.getBoundingClientRect(), oneColumn = card.parentElement.clientWidth < r.width * 2;
  return (oneColumn ? e.clientY < r.top + r.height / 2 : e.clientX < r.left + r.width / 2) ? 'before' : 'after';
}
async function moveCard(srcId, targetId, after) {
  const list = ST.challenges, src = challengesById.get(srcId), target = challengesById.get(targetId);
  if (!src || !target || src === target) return;
  list.splice(list.indexOf(src), 1);
  list.splice(list.indexOf(target) + (after ? 1 : 0), 0, src);
  syncCards();
  // 串行发送:并行连接可能让旧顺序后到服务端;每次都带整板顺序,最后一次即最终结果
  const ids = list.filter(x => x.boardId === src.boardId).map(x => x.id);
  reorderPending++; reorderRevision = ++liveRevision;
  const request = reorderChain.then(() => api('POST', '/api/challenges/reorder', { ids }));
  reorderChain = request.catch(() => {});
  try { await request; }
  catch (e) { toast(e.message, 'err'); }
  finally { if (!--reorderPending) { reorderRevision = ++liveRevision; fetchState(true).catch(() => {}); } }
}

function saveField(c, patch) {
  const drafts = unsavedEdits.get(c.id) || new Map(), edits = new Map();
  for (const [key, value] of Object.entries(patch)) {
    for (const [name, next] of key === 'extra' ? Object.entries(value).map(([field, v]) => ['extra.' + field, v]) : [[key, value]]) {
      const edit = { value: next }; drafts.set(name, edit); edits.set(name, edit);
    }
  }
  unsavedEdits.set(c.id, drafts);
  const previous = pendingEdits.get(c.id);
  const request = previous ? previous.then(() => writeField(c, patch, edits)) : writeField(c, patch, edits);
  const completion = request.finally(() => {
    if (pendingEdits.get(c.id) === completion) { pendingEdits.delete(c.id); pruneEdits(c); }
  });
  pendingEdits.set(c.id, completion);
  return completion;
}
function editedValue(c, key, value) {
  const edit = unsavedEdits.get(c.id)?.get(key); return edit ? edit.value : value;
}
function pruneEdits(c) {
  const drafts = unsavedEdits.get(c.id);
  if (!drafts?.size || pendingEdits.has(c.id)) return;
  const fields = new Set((ST?.boards.find(board => board.id === c.boardId)?.fields || []).map(field => field.key)), removed = [];
  for (const key of drafts.keys()) if (key.startsWith('extra.') && !fields.has(key.slice(6))) { drafts.delete(key); removed.push(key.slice(6)); }
  if (!drafts.size) unsavedEdits.delete(c.id);
  if (removed.length) toast('板块字段已更改，已移除失效字段草稿：' + removed.join('、'));
}
async function waitForEdits(c, checkUploads = true) {
  while (pendingEdits.has(c.id)) await pendingEdits.get(c.id);
  pruneEdits(c);
  if (unsavedEdits.get(c.id)?.size) throw new Error('「' + c.title + '」有未保存修改，请修正后再次保存');
  if (checkUploads) requireAttachmentsReady(c);
}
function requireAttachmentsReady(c) {
  if (attachmentsPending(c)) throw new Error('「' + c.title + '」有待上传附件，请上传成功或移除后再派发');
}
function attachmentsPending(c) {
  return !!c.uploadProgress || !!c.pendingUploads?.length || pendingUploads.has(c.id) || !!failedUploads.get(c.id)?.length
    || [...quickUploads].some(f => f._createdChallenge === c.id && (f._submitting || qfiles.get(f)?.length));
}
async function writeField(c, patch, submitted) {
  if (challengesById.get(c.id) !== c) return false;
  try {
    const requestRevision = liveRevision;
    const r = await api('PUT', '/api/challenges/' + c.id, patch);
    if (challengesById.get(c.id) !== c) return false;
    const live = (liveRevisions.get(c.id) || 0) > requestRevision ? {
      status: c.status, flag: c.flag, turnActive: c.turnActive, sessionId: c.sessionId,
      queuePos: c.queuePos, streamId: c.streamId, logOffset: c.logOffset, alert: c.alert, stall: c.stall,
    } : null;
    // PUT never changes archive state; a late edit must not undo a newer archive refresh.
    const archive = { archived: c.archived, ...(!!c.archived !== !!r.challenge.archived ? { timeline: c.timeline } : {}) };
    Object.assign(c, r.challenge, live, archive);
    if (r.dirWarning) toast(r.dirWarning, 'err');
    const edits = savedEdits.get(c.id) || new Map(), revision = ++liveRevision;
    const keys = new Set(Object.keys(patch));
    if (keys.has('title')) { keys.add('dir'); keys.add('sessionDir'); keys.add('attachments'); keys.add('projectPath'); }
    if (keys.has('boardId')) keys.add('variantId');
    if (keys.has('executor') || keys.has('engine'))
      for (const key of ['engine', 'model', 'status', 'sessionId', 'remoteSession', 'flag', 'wpFed', 'executionPaused', 'historyDesktop', 'projectPath']) keys.add(key);
    for (const key of keys) edits.set(key, { revision, value: c[key] });
    savedEdits.set(c.id, edits);
    const drafts = unsavedEdits.get(c.id);
    for (const [key, edit] of submitted) if (drafts?.get(key) === edit) drafts.delete(key);
    if (!drafts?.size) unsavedEdits.delete(c.id);
    syncCards(); return true;
  }
  catch (e) { toast(e.message, 'err'); fetchStateSoon(); return false; }
}
function saveModelOverride(c, card) {
  const value = card.querySelector('[name=cmodel]').value, reasoningLevel = card.querySelector('[name=mr]').value;
  if (ST.config.demo?.enabled) {
    const selection = value ? JSON.parse(value) : null;
    if (demoModelIndex(selection) >= 0) demoModelSelections.set(c.id, selection); else demoModelSelections.delete(c.id);
    syncCards(); return;
  }
  saveField(c, { model: value ? modelWithReasoning(JSON.parse(value), reasoningLevel) : null });
}
async function uploadFiles(c, files) {
  const batch = Array.from(files).filter(Boolean); if (!batch.length) return;
  const previous = pendingUploads.get(c.id);
  let release;
  const pending = new Promise(resolve => release = resolve);
  pendingUploads.set(c.id, pending); refreshCardShell(c);
  try {
    if (previous) await previous;
    const failed = [];
    await Promise.all(batch.map(async f => {
      try {
        const result = await uploadAttachment(c.id, f);
        if (Array.isArray(result?.attachments)) c.attachments = result.attachments;
        if (result?.duplicateOf) toast(`「${f.name}」与已上传的「${result.duplicateOf}」内容相同，清单已保留两份；确认无用可删除其一`, 'warn');
      } catch (e) { failed.push(f); toast(f.name + ' 上传失败: ' + e.message, 'err'); }
    }));
    if (batch.length > failed.length) toast(`已上传 ${batch.length - failed.length} 个附件到「${c.title}」${c.executor && c.executor !== 'local' ? '，远端已校验' : ''}`, 'ok');
    const retained = (failedUploads.get(c.id) || []).filter(file => !batch.includes(file)).concat(failed);
    if (retained.length && ST.challenges.includes(c)) failedUploads.set(c.id, retained); else failedUploads.delete(c.id);
  } finally {
    if (pendingUploads.get(c.id) === pending) pendingUploads.delete(c.id);
    release(); refreshCardShell(c); fetchStateSoon();
  }
}
async function doDispatch(c, reveal = true) {
  const go = els.get(c.id)?.querySelector('[name=go]');
  const blocked = dispatchBlock(editedValue(c, 'executor', c.executor));
  if (blocked) return toast(`「${c.title}」${blocked}，未派发，题目已保留`, 'warn');
  if (go?.disabled) {
    if (!reveal && !els.get(c.id)._dispatching) toast(`「${c.title}」已保存为草稿，暂不能开跑（附件未传完或执行器暂停），请在卡片上重试`, 'err');
    return;
  }
  // 题面与靶机全空的弱确认:agent 只能靠附件盲猜题意(2026-11 实战 11 题里 6 题 desc 为空);
  // 后台开跑(录入台自动开跑)不打断;precheck 失败的强制确认文案合并该提示,一次派发最多弹一个 confirm
  const bareBriefing = !String(c.desc || '').trim() && !(c.extra && Object.values(c.extra).some(v => String(v || '').trim()));
  if (reveal && bareBriefing && !confirm(`「${c.title}」没有题面描述和靶机地址，Agent 只能靠附件推断题意。\n建议取消后先在「详情」补一句描述。仍要派发？`)) return;
  const card = els.get(c.id); card._dispatching = true;
  if (go) { go.disabled = true; go.textContent = '派发中…'; }
  const sel = els.get(c.id)?.querySelector('.vsel');
  try {
    await waitForEdits(c);
    if (sel && sel.value !== (c.variantId || '')) await api('PUT', '/api/challenges/' + c.id, { variantId: sel.value || null });
    requireAttachmentsReady(c);
    const r = await api('POST', `/api/challenges/${c.id}/dispatch`, {});
    toast(r.queued ? `「${c.title}」并发已满，已排队` : '已开跑：' + c.title, 'ok');
    reveal ? setWorkspace('work', c.id) : revealCard(c.id, false);
  } catch (e) {
    // 后台开跑时操作者正在录下一题:弹 confirm 会被回车/空格误确认成强制派发,只提示
    if (e.precheck && !reveal) toast(`「${c.title}」${e.message}；已保存为草稿，可在卡片上点「派发」确认后强制开跑`, 'err');
    else if (e.precheck) {
      if (confirm(e.message + (bareBriefing ? '\n\n另注：该题没有描述与靶机地址，Agent 只能靠附件推断题意。' : '') + '\n\n仍要派发？')) {
        try { requireAttachmentsReady(c); await api('POST', `/api/challenges/${c.id}/dispatch`, { force: true }); toast('已强制开跑：' + c.title, 'ok'); reveal ? setWorkspace('work', c.id) : revealCard(c.id, false); }
        catch (e2) { toast(e2.message, 'err'); }
      }
    } else toast(e.message, 'err');
  } finally {
    card._dispatching = false;
    await fetchState(true).catch(e => toast(e.message, 'err'));
    if (go) { go.disabled = false; refreshCardShell(c); }
  }
}
const continuationBlocked = c => (c.archived ? '题目已归档，请恢复后继续' : '') || c.executionPaused || ((!c.executor || c.executor === 'local') && c.sessionDir && c.sessionDir !== c.dir ? '题目录已改名，请重新派发' : '');
const canFeed = c => !continuationBlocked(c) && !c.turnActive && !['draft', 'queued', 'running'].includes(c.status)
  && (c.status !== 'interrupted' || !!(c.executor && c.executor !== 'local' && c.remoteSession?.id));
// 运行中也能输入:发送 = 先中断当前回合,再在同一会话发新指令
const canRedirect = c => !continuationBlocked(c) && isRunning(c) && !!c.sessionId;
// 「换思路」固定指令:停止重计算 + 回退主假设 + 列备选路径(实战中 make_stego 卡 43 分钟,
// 续喂「继续啊」只会让 agent 原路继续爆破;运行中发送会先中断再发,复用 doFeed 的 redirect 通道)
const PIVOT_PROMPT = '操作员指令：当前方向疑似停滞。立即停止所有重计算任务（密码爆破/hashcat/长扫描），不要重复已验证无效的操作。先用三行总结：当前主假设、已验证证据、已排除项；然后提出 2 条与当前方向不同的备选路径及各自的最小验证步骤，选成本最低的一条开始执行。';
async function doFeed(c, preset) {
  const card = els.get(c.id), inp = card?.querySelector('.feedrow input');
  const text = preset ?? inp?.value.trim(); if (!text || inp?.disabled || card._feeding) return;
  // 回车即清空并保持焦点(只读而非禁用),失败放回原文;终端的 ▶ 续喂 行由服务端在送达后推送
  if (!preset) inp.value = '';
  card._feeding = text; refreshCardShell(c);
  const redirect = isRunning(c);
  try {
    await waitForEdits(c);
    if (redirect) {
      if (!canRedirect(c)) throw new Error('会话状态已变化，请稍后重试');
      await api('POST', `/api/challenges/${c.id}/stop`);
    } else if (!canFeed(c)) throw new Error('会话状态已变化，请等待回合结束或重新派发');
    await api('POST', `/api/challenges/${c.id}/message`, { text });
    if (redirect) toast('已中断并发送新指令：' + c.title, 'ok');
  }
  catch (e) { if (!preset && !inp.value) inp.value = text; toast(e.message, 'err'); }
  finally { card._feeding = false; refreshCardShell(c); fetchStateSoon(); } // SSE 已推状态;这里只兜底一次合并刷新
}

/* ---- 中断提醒 ---- */
const isRunning = c => !!c.turnActive || c.status === 'running';
const ALERT_TXT = { 'turn-completed': '回合结束，未采集到候选，等你续喂', 'turn-failed': '回合出错', 'session-dead': '会话已丢失，需重新派发',
  'reconcile-dead': '会话已丢失，需重新派发', 'reconcile-restart': '控制台重启时中断', 'proc-dead': 'zcode 进程退出', 'remote-exit-error': '远程执行出错',
  'remote-proc-error': '远程连接出错', 'dispatch-failed': '派发失败' };
function readableError(value) {
  const text = String(value || '');
  if (/Reasoning level is required/i.test(text)) return '创建会话时未传入推理等级。请重启更新后的控制台；默认等级为 high。';
  if (/reasoning effort.*not supported/i.test(text)) return '当前模型不支持所选推理等级，请在设置 → 常用中检查默认模型与推理等级。';
  if (/Permission denied/i.test(text)) return 'SSH 文件同步认证失败。桌面项目登录与 SSH 文件同步使用不同连接，请核对 SSH 账号和私钥。';
  if (/timed out|TIMEOUT|超时/i.test(text)) return '连接或请求超时。请检查 zcode 和远程连接；发送确认丢失时先核对会话，避免重复派发。';
  return text.split(/\r?\n/)[0].slice(0, 240);
}
const alertText = a => (ALERT_TXT[a.event] || '已停止') + (a.note ? '：' + readableError(a.note) : '');
const stallText = st => st.kind === 'permission' ? '等待权限确认 · 请到 zcode 桌面处理'
  : st.kind === 'startup' ? '派发后长时间无任何输出 · 疑似未启动，可重派或停止'
  : `已 ${Math.max(1, Math.round((Date.now() - st.since) / 60000))} 分钟没有新事件 · 可能卡住，可在下方输入指令中断并重定向`;
const hhmm = t => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
function notify(c, text, kind = 'err') {
  toast(`「${c.title}」${text}`, kind);
  if (!soundOn) return;
  beep();
  if (document.hidden && window.Notification?.permission === 'granted') {
    const n = new Notification('CTF OPS · ' + c.title, { body: text, tag: c.id });
    n.onclick = () => { window.focus(); setWorkspace('work', c.id); n.close(); };
  }
}
function openErrorDetails(c) {
  const alert = c.alert; if (!alert?.note) return;
  const dialog = $('#error-dialog'), time = new Date(alert.t).toISOString();
  $('#error-context').textContent = `${c.title} · ${time}`;
  $('#error-raw').textContent = alert.note;
  $('#error-copy').onclick = () => copyWithToast(`${c.title}\n${time}\n${alert.note}`, '错误详情');
  dialog.showModal(); $('#error-raw').scrollTop = 0;
}
$('#error-close').onclick = () => $('#error-dialog').close();
function renderAlert(c, card) {
  const bar = card.querySelector('.alertbar'), running = isRunning(c);
  const alert = !running && c.alert, stall = running && c.stall;
  if (alert) card.dataset.alert = ''; else delete card.dataset.alert;
  bar.hidden = !alert && !stall;
  if (bar.hidden) { bar.dataset.text = ''; return; }
  const text = alert ? alertText(alert) : stallText(stall);
  const resumable = alert && modelFailure(alert) && c.sessionId && !c.flag && canFeed(c);
  if (bar.dataset.text === text && bar._alert === alert && bar._resumable === resumable) return;
  bar._resumable = resumable;
  bar._alert = alert;
  bar.dataset.text = text; bar.classList.toggle('stall', !alert);
  const time = el('time'); time.textContent = hhmm(alert ? alert.t : stall.since);
  const span = el('span'); span.textContent = text;
  bar.replaceChildren(time, span);
  if (!alert && stall.kind === 'startup') {
    // 疑似未启动:一键「停止并重派」,省去先找停止再点派发两步(2026-11 决赛-ColdChain 场景)
    const rego = el('button', 'btn ghost', '停止并重派'); rego.name = 'startup-redispatch';
    rego.onclick = () => runAction(rego, async () => {
      const cur = challengesById.get(c.id);
      if (cur && isRunning(cur)) await api('POST', `/api/challenges/${cur.id}/stop`);
      const again = challengesById.get(c.id);
      if (again) await doDispatch(again);
    });
    bar.append(rego);
  }
  if (alert) {
    if (resumable) {
      const resume = el('button', 'btn ghost', '继续原会话'), sid = c.sessionId;
      resume.name = 'resume-turn';
      resume.onclick = () => runAction(resume, () => resumeFailedTurn(c, sid, alert.t));
      bar.append(resume);
    }
    if (alert.event !== 'turn-completed' && alert.note) {
      const details = el('button', 'btn ghost', '错误详情'); details.name = 'error-details';
      details.onclick = () => openErrorDetails(c); bar.append(details);
    }
    const dismiss = el('button', 'x', '知道了'); dismiss.name = 'dismiss-alert'; dismiss.onclick = () => dismissAlert(c);
    bar.append(dismiss);
  }
}
const modelFailure = alert => alert?.event === 'turn-failed' && /model request failed|cannot connect to api|模型回合失败|ECONNRESET|ETIMEDOUT/i.test(alert.note);
async function resumeFailedTurn(c, sessionId, alertAt) {
  const card = els.get(c.id);
  if (!card || card._feeding) return;
  await waitForEdits(c);
  if (challengesById.get(c.id) !== c || c.sessionId !== sessionId || c.alert?.t !== alertAt || !canFeed(c) || c.flag || card._feeding || attachmentsPending(c))
    throw new Error('会话状态已变化，未发送恢复指令');
  card._feeding = '继续原会话'; refreshCardShell(c);
  try {
    await api('POST', `/api/challenges/${c.id}/message`, { sessionId, alertAt, text: '上一回合因模型请求异常中断，请从已有进度继续，不重复已完成的操作。' });
  } finally { card._feeding = false; refreshCardShell(c); fetchStateSoon(); }
}
async function dismissAlert(c) {
  const alert = c.alert; if (!alert) return;
  const { sessionId, status } = c;
  const revision = ++liveRevision;
  liveRevisions.set(c.id, revision);
  const current = () => challengesById.get(c.id) === c && liveRevisions.get(c.id) === revision
    && c.sessionId === sessionId && c.status === status && !isRunning(c) && (!c.alert || c.alert.t === alert.t);
  c.alert = null; c._dismissedT = alert.t; refreshCardShell(c); refreshStatusSummary();
  try {
    await api('PUT', '/api/challenges/' + c.id, { alert: null, alertAt: alert.t });
    if (current()) c.alert = null;
  } catch (e) { delete c._dismissedT; if (current()) c.alert = alert; toast(e.message, 'err'); }
  finally {
    if (current()) liveRevisions.set(c.id, ++liveRevision);
    if (challengesById.get(c.id) === c) { refreshCardShell(c); refreshStatusSummary(); }
    fetchStateSoon();
  }
}

/* ---- 卡片状态刷新(仅就地更新,不重建 DOM) ---- */
const CHIP_TXT = { draft: '草稿', queued: '排队中', running: '运行中', idle: '已停下', review: '待确认', solved: '已解出', failed: '已中断', interrupted: '会话丢失' };
// 跟折叠一样，只改变本浏览器的视图。不能用判错代替忽略，判错会续喂。
const ignoredByTask = new Map();
const ignoredKey = id => 'ops-ignored-candidates:' + id;
function ignoredValues(id) {
  if (!ignoredByTask.has(id)) {
    let values;
    try { values = JSON.parse(localStorage.getItem(ignoredKey(id))); } catch {}
    ignoredByTask.set(id, new Set(Array.isArray(values) ? values : []));
  }
  return ignoredByTask.get(id);
}
function toggleIgnored(c, items, hide) {
  const values = ignoredValues(c.id);
  for (const item of items) hide ? values.add(item.value) : values.delete(item.value);
  try {
    if (values.size) localStorage.setItem(ignoredKey(c.id), JSON.stringify([...values]));
    else localStorage.removeItem(ignoredKey(c.id));
  } catch { toast('浏览器无法保存忽略记录，本次仅在当前页面生效', 'warn'); }
  refreshCardShell(c); refreshStatusSummary();
}
window.addEventListener('storage', e => {
  if (!e.key?.startsWith('ops-ignored-candidates:')) return;
  const id = e.key.slice('ops-ignored-candidates:'.length);
  ignoredByTask.delete(id);
  const c = challengesById.get(id);
  if (c) { refreshCardShell(c); refreshStatusSummary(); }
});
function displayStatus(c) {
  if (c.status !== 'review') return c.status;
  const pending = (c.candidates || []).filter(x => x.sessionId === c.sessionId && x.verdict === 'pending');
  return pending.length && pending.every(x => ignoredValues(c.id).has(x.value)) ? (isRunning(c) ? 'running' : 'idle') : c.status;
}
function lastArtifactFailure(c) {
  if (!c.remoteSession || !c.sessionId || c.executor === 'local') return null;
  if ('artifactFailure' in c) return c.artifactFailure;
  const last = (c.timeline || []).findLast(e => ['artifacts-pulled', 'artifacts-pull-failed', 'dispatched', 'executor-changed'].includes(e.event));
  return last?.event === 'artifacts-pull-failed' ? last : null;
}
function renderArtifactStatus(c, card) {
  const bar = card.querySelector('.artifact-status'), failure = lastArtifactFailure(c);
  if (!failure) {
    if (bar.dataset.sig) { bar.dataset.sig = ''; bar.replaceChildren(); }
    return;
  }
  if (card._pulling) return;
  const disabled = !!(c.archived || isRunning(c) || c.status === 'queued' || attachmentsPending(c) || dispatchBlock(c.executor));
  const title = c.archived ? '请先恢复归档题目' : dispatchBlock(c.executor) || '只同步远程工件，不发送 AI 消息';
  const sig = JSON.stringify([c.sessionId, failure.t, failure.note || '', disabled, title]);
  if (bar.dataset.sig === sig) return;
  bar.dataset.sig = sig;
  const retry = el('button', 'btn ghost', '重新回收'), sessionId = c.sessionId;
  retry.name = 'pull-artifacts';
  retry.disabled = disabled;
  retry.title = title;
  retry.onclick = () => runAction(retry, async () => {
    if (sessionId !== c.sessionId || card._pulling) return;
    card._pulling = true; retry.textContent = '回收中…';
    try {
      await api('POST', `/api/challenges/${c.id}/pull-artifacts`, { sessionId });
      if (sessionId === c.sessionId) toast(`「${c.title}」工件已同步`, 'ok');
    } finally {
      card._pulling = false; bar.dataset.sig = ''; fetchStateSoon(); renderArtifactStatus(c, card);
    }
  });
  const label = el('span', '', '工件回收失败'); label.title = failure.note || '';
  bar.replaceChildren(label, retry);
}
const needsAttention = c => displayStatus(c) === 'review' || !!lastArtifactFailure(c)
  || ['failed', 'uncertain'].includes(c.pendingAction?.status) || (!!c.alert && !isRunning(c)) || (isRunning(c) && c.stall?.kind === 'permission');
function refreshCardShell(c) {
  const card = els.get(c.id); if (!card) return;
  card._shellSnapshot = null; // Direct event/local rendering invalidates the last bulk snapshot.
  const chip = card.querySelector('.chip');
  const shownStatus = displayStatus(c);
  chip.className = 'chip ' + shownStatus; card.dataset.status = shownStatus;
  const isFolded = folded.has(c.id), foldButton = card.querySelector('[name=fold]');
  card.classList.toggle('folded', isFolded);
  foldButton.textContent = isFolded ? '展开' : '折叠'; foldButton.title = isFolded ? '展开题目卡片' : '折叠成标题卡片';
  foldButton.setAttribute('aria-expanded', String(!isFolded));
  chip.querySelector('.txt').textContent = (CHIP_TXT[shownStatus] || shownStatus) + (c.queuePos ? ' #' + c.queuePos : '');

  // 详情默认折叠(录入在左侧完成,题目区保持紧凑);用户手动展开后保持
  const detail = card.querySelector('.detail');
  const boardSelect = detail.querySelector('[name=board]');
  const boardOptions = JSON.stringify(ST.boards.map(b => [b.id, b.name, b.visible]));
  if (boardSelect.dataset.options !== boardOptions) {
    boardSelect.dataset.options = boardOptions;
    boardSelect.innerHTML = ST.boards.map(b => `<option value="${esc(b.id)}">${esc(b.name)}${b.visible === false ? '（已隐藏）' : ''}</option>`).join('');
  }
  if (document.activeElement !== boardSelect) boardSelect.value = editedValue(c, 'boardId', c.boardId);
  boardSelect.disabled = !!(c.turnActive || c.status === 'running' || c.status === 'queued' || card._dispatching);
  const logLink = card.querySelector('[name=download-log]');
  logLink.href = `/api/challenges/${c.id}/log?token=${linkAuth()}`;
  logLink.title = c.logError || '下载完整会话日志';
  logLink.textContent = c.logError ? '日志不可读' : '下载日志';
  const warning = card.querySelector('.log-warning');
  warning.hidden = !c.logWriteError && !c.logDropped;
  warning.textContent = [c.logWriteError && '日志写入失败，正在重试：' + c.logWriteError,
    c.logDropped && `磁盘故障期间已舍弃 ${c.logDropped} 个字符，请保留当前终端输出`].filter(Boolean).join('；');

  const tinp = card.querySelector('.ttl input');
  if (document.activeElement !== tinp) tinp.value = editedValue(c, 'title', c.title);
  const contestInput = detail.querySelector('[name=contest]');
  if (document.activeElement !== contestInput) contestInput.value = editedValue(c, 'contest', c.contest || '');
  const contestLabel = card.querySelector('.contest-label');
  contestLabel.textContent = (c.archived ? '已归档 · ' : '') + (c.contest || '未分组');
  contestLabel.title = contestLabel.textContent;
  const archive = card.querySelector('[name=archive]');
  archive.textContent = c.archived ? '恢复' : '归档';
  archive.title = c.archived ? '恢复到当前题目列表' : '归档后从首页隐藏，保留目录和会话';
  archive.disabled = archive.getAttribute('aria-busy') === 'true' || (!c.archived && (isRunning(c) || c.status === 'queued' || !!card._dispatching || !!card._feeding || attachmentsPending(c)));

  const fb = card.querySelector('.flagbar');
  const showFlag = c.flag && !(c.candidates || []).some(item => item.sessionId === c.sessionId && item.value === c.flag) ? c.flag : '';
  if (fb.dataset.flag !== showFlag) {
    fb.dataset.flag = showFlag;
    if (showFlag) {
      fb.style.display = ''; fb.className = 'flagbar';
      fb.innerHTML = `<small>FLAG</small><span>${esc(showFlag)}</span><span class="copy-hint">点击复制</span>`;
      fb.onclick = () => copyWithToast(c.flag, 'flag');
      fb.tabIndex = 0; fb.setAttribute('role', 'button'); fb.setAttribute('aria-label', '复制 flag');
      fb.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fb.click(); } };
    } else fb.style.display = 'none';
  }

  renderCandidates(c, card);
  renderArtifactStatus(c, card);
  renderAlert(c, card);
  updateSolveTimer(c, card);
  updateBeat(c, card);
  const desc = detail.querySelector('[name=desc]');
  if (document.activeElement !== desc) desc.value = editedValue(c, 'desc', c.desc || '');
  if (document.activeElement !== card.querySelector('[name=mode]')) card.querySelector('[name=mode]').value = editedValue(c, 'mode', c.mode || 'yolo');
  // 执行器/引擎选择(远程执行器配置变化时重建选项;回合/排队中禁用)
  const exSel = card.querySelector('[name=ex]'), engSel = card.querySelector('[name=eng]');
  const exCfgs = ST.config.executors || [];
  const curEx = editedValue(c, 'executor', c.executor || 'local');
  const historyDesktop = curEx === c.executor && c.historyDesktop;
  const unavailable = curEx !== 'local' && !exCfgs.some(e => e.id === curEx);
  const exOptions = JSON.stringify([workspaceLabel(), curEx, historyDesktop, ...exCfgs.map(e => [e.id, e.engines, dispatchBlock(e.id)])]);
  if (exSel.dataset.options !== exOptions) {
    exSel.dataset.options = exOptions;
    exSel.innerHTML = projectOptions();
    if (historyDesktop) exSel.add(new Option(historyDesktop + '（本机会话记录）', ''));
    else if (unavailable) exSel.add(new Option(curEx + '（已暂停或不可用）', curEx));
    if (historyDesktop || unavailable) exSel.lastElementChild.disabled = true;
  }
  if (document.activeElement !== exSel) exSel.value = historyDesktop ? '' : curEx;
  const exCfg = exCfgs.find(e => e.id === exSel.value);
  const curEngine = editedValue(c, 'engine', c.engine || c.remoteSession?.engine);
  const unavailableEngine = curEngine && !exCfg?.engines.includes(curEngine);
  const engOptions = JSON.stringify([exCfg?.engines || [], unavailableEngine ? curEngine : null]);
  if (engSel.dataset.options !== engOptions) {
    engSel.dataset.options = engOptions;
    engSel.innerHTML = exCfg ? exCfg.engines.map(x => `<option value="${esc(x)}">${esc(x)}</option>`).join('') : '';
    if (unavailableEngine) engSel.innerHTML += `<option value="${esc(curEngine)}" disabled>${esc(curEngine)}（已暂停或不可用）</option>`;
  }
  engSel.hidden = !exCfg || (exCfg.engines.length < 2 && !unavailableEngine);
  if (document.activeElement !== engSel) engSel.value = curEngine || exCfg?.engines[0] || '';
  const exLocked = !!(c.turnActive || c.status === 'running' || c.status === 'queued' || card._dispatching);
  exSel.disabled = exLocked; engSel.disabled = exLocked;
  syncLinuxSelection(card.querySelector('.linux-selection'), editedValue(c, 'linuxHostIds', c.linuxHostIds ?? null), linuxInherited(c.boardId), value => {
    const pending = saveField(c, { linuxHostIds: value }); refreshCardShell(c); return pending;
  });
  const projectPath = card.querySelector('.project-path');
  projectPath.textContent = [c.projectPath ? '题目录：' + c.projectPath : '', continuationBlocked(c)].filter(Boolean).join(' · ');
  if (c.projectPath) {
    projectPath.title = '点击复制题目录路径：' + c.projectPath;
    projectPath.tabIndex = 0; projectPath.setAttribute('role', 'button'); projectPath.setAttribute('aria-label', '复制题目录路径');
    projectPath.onclick = () => copyWithToast(c.projectPath, '题目录路径');
    projectPath.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); copyWithToast(c.projectPath, '题目录路径'); } };
  } else {
    projectPath.title = ''; projectPath.onclick = null; projectPath.onkeydown = null;
    projectPath.removeAttribute('tabindex'); projectPath.removeAttribute('role'); projectPath.removeAttribute('aria-label');
  }
  // 自定义字段
  const b = ST.boards.find(x => x.id === c.boardId);
  const xf = detail.querySelector('.xflds');
  const wantKeys = JSON.stringify(b?.fields || []);
  if (xf.dataset.keys !== wantKeys) {
    xf.dataset.keys = wantKeys;
    xf.innerHTML = (b?.fields || []).map(f =>
      `<div class="fld"><label>${esc(f.label)}</label><input name="x_${esc(f.key)}" placeholder="${esc(f.placeholder || '')}"></div>`).join('');
    labelFields(xf);
    for (const f of (b?.fields || [])) {
      const inp = xf.querySelector(`[name="x_${f.key}"]`);
      inp.onchange = () => {
        saveField(c, { extra: { [f.key]: inp.value } });
      };
    }
  }
  for (const f of (b?.fields || [])) {
    const inp = xf.querySelector(`[name="x_${f.key}"]`);
    if (inp && document.activeElement !== inp) inp.value = editedValue(c, 'extra.' + f.key, Object.hasOwn(c.extra || {}, f.key) ? c.extra[f.key] : '');
  }
  // 附件(内容未变不重建,避免状态刷新打断悬停/选中)
  const ar = detail.querySelector('.attrow');
  const attSig = JSON.stringify([linkAuth(), (c.attachments || []).map((a, i) => [i, a.origName, a.size, a.diskPath])]);
  if (ar.dataset.sig !== attSig) {
    ar.dataset.sig = attSig;
    ar.innerHTML = (c.attachments || []).map((a, i) =>
      `<span class="att" title="${esc(a.diskPath)} (${fmtSize(a.size)})"><a href="/api/challenges/${c.id}/attachments/${i}?token=${linkAuth()}&amp;name=${encodeURIComponent(a.origName)}" download>${esc(a.origName)}</a><button class="x" data-i="${i}" data-name="${esc(a.origName)}" aria-label="删除 ${esc(a.origName)}">✕</button></span>`).join('');
    ar.querySelectorAll('.x').forEach(x => x.onclick = e => {
      e.stopPropagation();
      if (card._deletingAttachment) return;
      return runAction(x, async () => {
        card._deletingAttachment = true;
        ar.querySelectorAll('.x').forEach(button => button.disabled = true);
        try {
          const result = await api('DELETE', `/api/challenges/${c.id}/attachments/${x.dataset.i}?name=${encodeURIComponent(x.dataset.name)}`);
          if (Array.isArray(result.attachments)) { c.attachments = result.attachments; refreshCardShell(c); }
          await fetchState(true);
        }
        finally { card._deletingAttachment = false; refreshCardShell(c); }
      });
    });
  }
  ar.querySelectorAll('.x').forEach(button => button.disabled = !!card._deletingAttachment);
  // 模型覆盖控件
  fillModelControls(c, card);
  // 变体下拉
  const vsel = card.querySelector('.vsel');
  const variants = (ST.variants || {})[c.boardId] || [];
  const wantOpts = JSON.stringify(variants);
  if (vsel.dataset.opts !== wantOpts) {
    vsel.dataset.opts = wantOpts;
    vsel.innerHTML = variants.map(v => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join('') || '<option value="">(无变体，仅全局约定)</option>';
  }
  const effVar = editedValue(c, 'variantId', c.variantId) || (variants[0] && variants[0].id) || '';
  if (document.activeElement !== vsel) vsel.value = effVar;
  vsel.onchange = () => saveField(c, { variantId: vsel.value || null });

  // draft 卡不显示终端与续喂
  const draft = c.status === 'draft';
  if (draft && card.querySelector('.output-dialog').open) {
    card.querySelector('.output-dialog').close(); ensureTerm(c).open = false;
  }
  card.querySelector('.term').style.display = draft ? 'none' : '';
  card.querySelector('.feedrow').style.display = draft ? 'none' : '';
  // 动态时间线(最近 8 条,新在上)
  const tld = card.querySelector('.tline');
  tld.style.display = (c.timeline || []).length ? '' : 'none';
  tld.querySelector('.timeline-current').textContent = '当前：' + (isRunning(c) ? '运行中' : CHIP_TXT[shownStatus] || c.status);
  const TL_TXT = { created: '创建', dispatched: '派发成功', redispatched: '重新派发成功', queued: '排队', flag: 'flag', suspect: '疑似',
    archived: '归档', restored: '恢复归档',
    'manual-message': '续喂', stopped: '手动停止', interrupted: '中断', 'turn-completed': '回合结束', 'external-turn': '外部接手',
    'proc-dead': '进程退出', 'reconcile-dead': '会话消失', 'session-dead': '会话失效', unqueued: '取消排队', 'dispatch-failed': '派发失败', moved: '转移板块',
    'connection-retry-failed': '连接恢复失败', 'auto-wp': '自动写 WP', 'artifacts-pulled': '工件已同步', 'artifacts-pull-failed': '工件同步失败', candidate: '已找到候选，待确认',
    'flag-correct': '已确认正确', 'flag-incorrect': '已标记错误', 'dispatch-uncertain': '派发送达待核对', 'dispatch-retry': '等待重试派发' };
  const tlb = tld.querySelector('.tl-b');
  const recent = (c.timeline || []).slice(-8).filter(e => e.event !== 'candidate' || !ignoredValues(c.id).has(e.note));
  const tlSig = JSON.stringify([c.dispatchedAt, recent.map(e => [e.t, e.event, e.note])]);
  if (tld.dataset.sig !== tlSig) {
    tld.dataset.sig = tlSig;
    tlb.innerHTML = recent.reverse().map(e => {
      const d = new Date(e.t);
      const time = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hhmm(e.t)}`;
      const isFlag = e.event === 'flag';
      const historical = e.event === 'dispatch-failed' && (c.timeline || []).some(later => later.t > e.t && ['dispatched', 'redispatched'].includes(later.event));
      const label = historical ? '历史失败，后续已派发成功' : TL_TXT[e.event] || e.event;
      return `<div class="ti"><time datetime="${d.toISOString()}">${time}</time><span${isFlag ? ' class="fl"' : ''} title="${esc(e.note || '')}">${esc(label)}${e.note ? ' · ' + esc(String(e.note).slice(0, 100)) : ''}</span></div>`;
    }).join('');
  }

  // 操作区可见性
  const go = card.querySelector('[name=go]');
  const uploadState = card.querySelector('.upload-state');
  const failed = failedUploads.get(c.id) || [];
  const uploadSig = JSON.stringify([pendingUploads.has(c.id), c.uploadProgress, c.pendingUploads, c.attachmentSyncError, failed.map(file => [file.name, file.size, file.lastModified])]);
  if (uploadState.dataset.sig !== uploadSig) {
    uploadState.dataset.sig = uploadSig;
    uploadState.replaceChildren(); uploadState.hidden = !pendingUploads.has(c.id) && !c.uploadProgress && !c.pendingUploads?.length && !failed.length && !c.attachmentSyncError;
    if (c.uploadProgress) uploadState.textContent = uploadProgressText(c.uploadProgress);
    else if (pendingUploads.has(c.id)) uploadState.textContent = c.executor && c.executor !== 'local' ? '正在上传并校验远端附件，请等待完成…' : '附件上传中，请等待全部完成…';
    else if (failed.length) {
      const retry = el('button', 'btn ghost', '重试上传'); retry.name = 'retry-upload';
      retry.onclick = () => uploadFiles(c, failedUploads.get(c.id));
      uploadState.append(retry);
      failed.forEach(file => {
        const item = el('span', 'att', '<b>' + esc(file.name) + '</b> 上传失败');
        const remove = el('button', 'x', '✕'); remove.setAttribute('aria-label', '移除待上传 ' + file.name);
        remove.onclick = () => runAction(remove, async () => {
          if (fileUploadSessions.has(file)) await cancelFileUpload(c.id, file);
          const current = (failedUploads.get(c.id) || []).filter(item => item !== file);
          if (current.length) failedUploads.set(c.id, current); else failedUploads.delete(c.id);
          refreshCardShell(c);
          fetchStateSoon();
        });
        item.append(remove); uploadState.append(item);
      });
    }
    if (c.pendingUploads?.length && !pendingUploads.has(c.id) && !c.uploadProgress) {
      const resume = el('button', 'btn ghost', '选择原文件续传');
      resume.onclick = () => { const input = el('input'); input.type = 'file'; input.multiple = true; input.onchange = () => uploadFiles(c, input.files); input.click(); };
      uploadState.append(resume);
      for (const pending of c.pendingUploads) {
        const item = el('span', 'att'); item.append(document.createTextNode(`${pending.name} · 已接收 ${fmtSize(pending.offset)} / ${fmtSize(pending.size)}`));
        const cancel = el('button', 'x', '✕'); cancel.setAttribute('aria-label', '取消续传 ' + pending.name);
        cancel.onclick = async () => {
          cancel.disabled = true;
          try {
            const result = await api('DELETE', `/api/challenges/${c.id}/uploads/${pending.id}`);
            if (result.remoteCleanupPending) toast('上传已取消，远端临时文件将在恢复连接后自动清理', 'warn');
            const retained = (failedUploads.get(c.id) || []).filter(file => fileUploadSessions.get(file) !== pending.id);
            if (retained.length) failedUploads.set(c.id, retained); else failedUploads.delete(c.id);
            await fetchState(true);
          } catch (e) { cancel.disabled = false; toast(e.message, 'err'); }
        };
        item.append(cancel); uploadState.append(item);
      }
    }
    if (c.attachmentSyncError && !pendingUploads.has(c.id)) uploadState.append(document.createTextNode('远程附件未同步：' + c.attachmentSyncError + '。重试上传或重新派发时会再次校验。'));
  }
  const feedInp = card.querySelector('.feedrow input');
  const running = c.turnActive || c.status === 'running', queued = c.status === 'queued';
  go.textContent = card._dispatching ? '派发中…' : c.status === 'draft' ? '派发' : '重新派发';
  go.style.display = (running || queued) ? 'none' : '';
  go.title = dispatchBlock(curEx);
  if (go.title && !card._dispatching) go.textContent = go.title;
  go.disabled = !!go.title || !!c.archived || !!c.executionPaused || !!card._dispatching || attachmentsPending(c);
  const stopBtn = ensureStopBtn(card);
  stopBtn.style.display = (running || queued) && !c.historyDesktop ? '' : 'none';
  stopBtn.textContent = queued ? '取消排队' : '中断';
  stopBtn.title = queued ? '移出队列，恢复排队前状态' : '中断当前回合；会话保留，可继续续喂';
  const interrupted = c.status === 'interrupted' && !(c.executor && c.executor !== 'local' && c.remoteSession?.id);
  feedInp.disabled = (!card._feeding && !(canFeed(c) || canRedirect(c))) || attachmentsPending(c);
  feedInp.readOnly = !!card._feeding;
  feedInp.placeholder = card._feeding ? '发送中：' + card._feeding.slice(0, 60) : continuationBlocked(c) || (running ? `输入新指令，${shortcuts().feed} = 中断当前回合并发送` : queued ? '排队中…' : interrupted ? '会话已丢失 · 请重新派发' :
    c.status === 'draft' ? '派发后可在此续喂' : '续喂一句话，如：靶机已开放 nc 1.2.3.4 9999');
  const send = card.querySelector('[name=send]');
  send.title = shortcuts().feed;
  send.disabled = feedInp.disabled || !!card._feeding; send.textContent = card._feeding ? '发送中…' : running ? '中断并发送' : '发送';
  const pivot = card.querySelector('[name=pivot]');
  if (pivot) pivot.disabled = feedInp.disabled || !!card._feeding;

  // 终端摘要行
  const t = terms.get(c.id);
  const live = card.querySelector('.term-h .live');
  card.querySelector('.output-head h2').textContent = c.title + ' · 实时输出';
  const preview = termPreviewLine(t, c.logTail);
  if (preview || (!t && !c.logTail)) { if (live.textContent !== preview) live.textContent = preview; }
  termCaret(c, running);
}
function ensureStopBtn(card) {
  let b = card.querySelector('[name=stop]');
  if (!b) {
    b = el('button', 'btn red', '中断'); b.name = 'stop';
    // 中断不删会话随时可续喂:直接非阻塞一键中断,避免弹窗冻结整个页面的实时流与后台上传
    b.onclick = () => runAction(b, async () => {
      const c = ST.challenges.find(x => x.id === b.closest('.card').dataset.cid);
      if (!c) return;
      await api('POST', `/api/challenges/${c.id}/stop`, {}); await fetchState(true);
    });
    card.querySelector('.dispatchrow').append(b);
  }
  return b;
}
function updateSolveTimer(c, card) {
  const node = card.querySelector('.solve-timer');
  // solved 后显示派发→确认 flag 的总墙钟耗时(flaggedAt):solveMs 只累计回合运行时间,
  // 多回合+续喂等待的题会明显偏小(2026-11 实战:秘密图书馆 solveMs 2.4 分钟,实际 10.4 分钟)
  if (c.status === 'solved' && c.flaggedAt && c.dispatchedAt) {
    const total = Math.max(0, Math.floor((c.flaggedAt - c.dispatchedAt) / 1000));
    node.textContent = fmtTimer(total);
    node.title = '派发 → 确认 flag 总耗时';
    return;
  }
  node.title = '累计解题时间';
  node.textContent = fmtTimer(Math.floor(((Number(c.solveMs) || 0) + (c.solveStartedAt ? Math.max(0, Date.now() - c.solveStartedAt) : 0)) / 1000));
}
// 运行中的卡片显示「最近活动」:没有文字输出不等于没在干活(长工具调用、推理),也不等于还活着。
// 有事件但没文字 → 处理中;20 秒以上什么事件都没有 → 静默多久(满 1 分钟变色);5 分钟由服务端的卡住提醒接手
function updateBeat(c, card) {
  const node = card._beat ||= card.querySelector('.beat'), entry = beats.get(c.id);
  let text = '', quiet = false;
  if (isRunning(c) && c.status !== 'queued' && entry?.at) {
    const silent = Date.now() - entry.at;
    if (silent >= 60000) { text = '静默 ' + Math.floor(silent / 60000) + ' 分钟'; quiet = true; }
    else if (silent >= 20000) text = '静默 ' + Math.floor(silent / 10000) * 10 + ' 秒';
    else if (entry.at > (entry.textAt || 0) && Date.now() - (entry.textAt || 0) >= 8000) text = '处理中';
  }
  if (node.textContent !== text) node.textContent = text;
  node.classList.toggle('quiet', quiet);
}
function fmtTimer(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600), minutes = Math.floor(totalSeconds / 60) % 60, seconds = totalSeconds % 60;
  return (hours ? hours + ':' : '') + String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
}
setInterval(() => {
  if (document.hidden) return;
  for (const c of ST?.challenges || []) {
    if (!c.solveStartedAt && !c.stall && !isRunning(c)) continue;
    const card = els.get(c.id); if (!card) continue;
    if (c.solveStartedAt) updateSolveTimer(c, card);
    if (c.stall) renderAlert(c, card); // 卡住的分钟数随时间更新
    updateBeat(c, card);
  }
}, 1000);

async function submitVerdict(c, item, correct, card) {
  if (card._verdictSaving) return;
  card._verdictSaving = true;
  card.querySelectorAll('.candidate-list button,.action-status button').forEach(button => button.disabled = true);
  const sessionId = c.sessionId, verdictRevision = c.verdictRevision, requestRevision = liveRevision;
  try {
    const result = await api('POST', `/api/challenges/${c.id}/verdict`, { value: item.value, correct, sessionId });
    if (challengesById.get(c.id) !== c) return;
    if (c.sessionId !== sessionId || c.verdictRevision !== verdictRevision || (liveRevisions.get(c.id) || 0) > requestRevision) {
      await fetchState(true); return;
    }
    Object.assign(c, result.challenge, { archived: c.archived });
    liveRevisions.set(c.id, ++liveRevision);
    toast(correct ? ST.config.autoWriteup === false ? '已确认正确' : '已确认正确，等待当前回合结束后生成 WP' : '已标记错误，将在原会话继续解题', 'ok');
    await fetchState(true);
  } catch (error) { toast(error.message, 'err'); }
  finally { card._verdictSaving = false; card.querySelector('.candidate-list').dataset.signature = ''; refreshCardShell(c); }
}
function renderCandidates(c, card) {
  const container = card.querySelector('.candidate-list');
  const candidates = (c.candidates || []).filter(item => item.sessionId === c.sessionId);
  const hidden = candidates.filter(x => x.verdict === 'pending' && ignoredValues(c.id).has(x.value));
  const signature = JSON.stringify([c.sessionId, candidates, hidden, c.pendingAction]);
  if (container.dataset.signature === signature) return;
  container.dataset.signature = signature; container.replaceChildren();
  candidates.filter(item => !hidden.includes(item)).map((item, index) => ({ item, index })).sort((a, b) => (b.item.confidence ?? -1) - (a.item.confidence ?? -1) || a.index - b.index).forEach(({ item }) => {
    const row = el('div', 'candidate-row ' + item.verdict);
    const value = el('span', 'candidate-value', esc(item.value)); value.title = '点击复制，提交到比赛平台核对';
    const confidence = el('span', 'candidate-confidence', item.confidence == null ? '未评级' : Math.round(item.confidence * 100) + '%');
    const correct = el('button', 'btn ' + (item.verdict === 'pending' ? 'acc' : 'ghost'), item.verdict === 'correct' ? '✓ 已确认' : '确认正确');
    const incorrect = el('button', 'btn red', item.verdict === 'incorrect' ? '✕ 已排除' : '标记错误');
    correct.disabled = card._verdictSaving || item.verdict === 'correct'; incorrect.disabled = card._verdictSaving || item.verdict === 'incorrect';
    correct.name = 'correct'; incorrect.name = 'incorrect';
    correct.onclick = () => submitVerdict(c, item, true, card); incorrect.onclick = () => submitVerdict(c, item, false, card);
    const copy = el('button', 'btn ghost', '复制'); copy.name = 'copy';
    copy.onclick = value.onclick = () => copyWithToast(item.value, 'flag');
    row.append(value, confidence, copy, correct, incorrect);
    if (item.verdict === 'pending') {
      const ignore = el('button', 'btn ghost', '忽略'); ignore.name = 'ignore-candidate';
      ignore.title = '仅在本浏览器隐藏，不判错、不通知 AI';
      ignore.onclick = () => toggleIgnored(c, [item], true); row.append(ignore);
    }
    container.append(row);
  });
  if (hidden.length) {
    const restore = el('button', 'btn ghost', `已忽略 ${hidden.length} · 恢复显示`);
    restore.name = 'restore-candidates'; restore.style.justifySelf = 'start';
    restore.onclick = () => toggleIgnored(c, hidden, false); container.append(restore);
  }
  const action = card.querySelector('.action-status'), pending = c.pendingAction;
  action.replaceChildren();
  if (pending && pending.sessionId === c.sessionId) {
    const activity = pending.kind === 'writeup' ? '生成 WP' : '继续解题';
    const state = { pending: '等待当前回合结束', sending: '正在发送', sent: '已发送', failed: '发送失败', uncertain: '送达状态待核对' }[pending.status] || pending.status;
    action.append(document.createTextNode(`${activity}：${state}${pending.error ? ' · ' + pending.error : ''}`));
    if (['failed', 'uncertain'].includes(pending.status)) {
      if (pending.status === 'uncertain') {
        const check = el('button', 'btn ghost', '核对送达'); check.disabled = !!card._verdictSaving;
        check.onclick = () => submitFollowupAction(c, 'reconcile', card); action.append(check);
      }
      const retry = el('button', 'btn ghost', pending.status === 'uncertain' ? '确认未送达并重试' : '重试发送');
      retry.disabled = !!card._verdictSaving;
      retry.onclick = () => submitFollowupAction(c, 'retry', card); action.append(retry);
    }
  }
}

async function submitFollowupAction(c, action, card) {
  if (card._verdictSaving) return;
  if (action === 'retry' && c.pendingAction?.status === 'uncertain'
    && !confirm('请先查看原会话，确认没有收到这条指令。确认后将核对送达记录，未找到时重试发送。')) return;
  card._verdictSaving = true;
  card.querySelectorAll('.candidate-list button,.action-status button').forEach(button => button.disabled = true);
  const sessionId = c.sessionId, verdictRevision = c.verdictRevision, requestRevision = liveRevision;
  try {
    const result = await api('POST', `/api/challenges/${c.id}/action`, { sessionId, revision: verdictRevision, action });
    if (challengesById.get(c.id) !== c) return;
    if (c.sessionId !== sessionId || c.verdictRevision !== verdictRevision || (liveRevisions.get(c.id) || 0) > requestRevision) {
      await fetchState(true); return;
    }
    Object.assign(c, result.challenge, { archived: c.archived }); liveRevisions.set(c.id, ++liveRevision);
    toast(action === 'reconcile' ? result.delivered ? '已核对：指令已送达' : '未找到送达记录，请查看原会话确认' : '已处理重试请求');
    await fetchState(true);
  } catch (error) { toast(error.message, 'err'); }
  finally { card._verdictSaving = false; card.querySelector('.candidate-list').dataset.signature = ''; refreshCardShell(c); }
}

const modelKey = m => m ? JSON.stringify({ providerId: m.providerId, modelId: m.modelId }) : '';
function modelWithReasoning(model, preferred = 'high') {
  const levels = MODELS.find(p => p.providerId === model.providerId)?.reasoningLevels?.[model.modelId];
  return { ...model, reasoningLevel: levels?.length && !levels.includes(preferred) ? levels[0] : preferred };
}
function fillReasoningSelect(select, model) {
  const level = model?.reasoningLevel || 'high';
  const supported = MODELS.find(p => p.providerId === model?.providerId)?.reasoningLevels?.[model?.modelId];
  const levels = [...new Set([...(supported?.length ? supported : ['low', 'high', 'max']), level])];
  const signature = JSON.stringify(levels);
  if (select.dataset.levels !== signature) {
    select.replaceChildren(...levels.map(value => new Option(value, value))); select.dataset.levels = signature;
  }
  select.value = level;
}
function modelName(m) {
  if (ST.config.demo?.enabled) return demoModelName(m) || (ST.config.demo.models?.[0] ? demoModelLabel(ST.config.demo.models[0]) : '跟随默认模型');
  if (!m) return '默认 · ' + (ST.config.defaultModel?.modelId || '未配置');
  return MODELS.find(p => p.providerId === m.providerId)?.modelNames?.[m.modelId] || m.modelId;
}
// 卡片平时只放当前模型一项:题数 × 模型数的 option 节点常驻 DOM 很浪费,点开时由 fillModelSelect 补全
function fillModelControls(c, card) {
  const select = card.querySelector('[name=cmodel]'), mr = card.querySelector('[name=mr]');
  const displayModels = ST.config.demo?.models || [];
  const model = ST.config.demo?.enabled
    ? demoModelSelections.get(c.id) || (displayModels.length ? demoModelSelection(displayModels[0], 0) : null)
    : editedValue(c, 'model', c.model), value = modelKey(model);
  if (document.activeElement !== select) {
    if (select.dataset.full !== String(modelsVersion)) {
      if (select.dataset.value !== value || select.dataset.full || select.options[0]?.textContent !== modelName(model)) {
        select.replaceChildren(new Option(modelName(model), value)); delete select.dataset.full;
      }
    } else if (![...select.options].some(option => option.value === value)) select.add(new Option(modelName(model), value));
    if (select.dataset.full === String(modelsVersion) && select.options[0].textContent !== modelName(null)) select.options[0].textContent = modelName(null);
    select.dataset.value = value; select.value = value;
    select.title = ST.config.demo?.enabled ? '展示模型：' + modelName(model) + '（实际请求使用默认模型）'
      : '派发和续喂使用的模型：' + modelName(model);
  }
  if (document.activeElement !== mr) fillReasoningSelect(mr, ST.config.demo?.enabled ? ST.config.defaultModel
    : { ...(model || ST.config.defaultModel), reasoningLevel: model?.reasoningLevel || ST.config.defaultModel?.reasoningLevel || 'high' });
  mr.disabled = ST.config.demo?.enabled || !model;
}
function fillModelSelect(select, model) {
  if (select.dataset.full === String(modelsVersion)) return;
  const value = modelKey(model), options = [new Option(modelName(null), '')];
  if (ST.config.demo?.enabled) for (const [index, item] of (ST.config.demo.models || []).entries())
    options.push(new Option(demoModelLabel(item), modelKey(demoModelSelection(item, index))));
  else for (const p of MODELS) for (const m of p.models)
    options.push(new Option(`${p.providerName || p.providerId} · ${p.modelNames?.[m] || m}`, modelKey({ providerId: p.providerId, modelId: m })));
  if (value && !options.some(option => option.value === value)) options.push(new Option(modelName(model), value));
  select.replaceChildren(...options); select.value = value; select.dataset.full = String(modelsVersion);
}

