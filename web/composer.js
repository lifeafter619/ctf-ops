/* ================= 录入台:单一表单,按复制顺序 题名→描述→提示→靶机→附件 ================= */
const composer = $('#composer');
const qfiles = new WeakMap(); // 录入表单 → File[]
const quickUploads = new Set(); // 已建题但附件未传完的录入表单;对应题目的派发按钮保持禁用
const composerBoard = () => ST?.boards.find(b => b.id === composer.dataset.bid) || null;
const entryFields = () => [...composer.querySelectorAll('[name=title],[name=desc],[name=hint],.q-row input')];
const pasteAdvance = $('#paste-advance');
pasteAdvance.checked = localStorage.getItem('ops-paste-advance') !== '0';
pasteAdvance.onchange = () => localStorage.setItem('ops-paste-advance', pasteAdvance.checked ? '1' : '0');
function syncProjectDestination() {
  const id = composer.querySelector('[name=executor]').value;
  const remote = (ST.config.executors || []).find(ex => ex.id === id);
  const localRoot = String(ST.config.workspace || '').replace(/[\\/]+$/, '');
  const localTasks = localRoot + (localRoot.includes('\\') ? '\\tasks' : '/tasks');
  const destination = composer.querySelector('.project-destination');
  destination.textContent = remote
    ? `远程解题目录：${remote.remoteRoot.replace(/\/+$/, '')}/tasks\n附件本机留存：${localTasks}`
    : `本机题目目录：${localTasks}`;
}
composer.querySelector('[name=executor]').onchange = () => {
  syncProjectDestination();
  const b = composerBoard();
  if (b) syncQuickConfig(composer, b);
};
// 粘贴推进到下一个空栏;回车推进到紧邻下一栏;最后一栏之后落到附件区
function nextEntryTarget(from, emptyOnly) {
  const list = entryFields(), rest = list.slice(list.indexOf(from) + 1);
  return (emptyOnly ? rest.find(input => !input.value) : rest[0]) || composer.querySelector('.dropzone');
}
function syncComposer() {
  syncShortcutHints();
  const boards = entryBoards(), chips = composer.querySelector('.cat-chips');
  const signature = JSON.stringify(boards.map(b => [b.id, b.name]));
  if (chips.dataset.sig !== signature) {
    chips.dataset.sig = signature;
    chips.replaceChildren(...boards.map((b, i) => {
      const chip = el('button', '', esc(b.name) + (i < 9 ? `<kbd>${i + 1}</kbd>` : ''));
      chip.type = 'button'; chip.dataset.bid = b.id; chip.setAttribute('role', 'radio');
      if (i < 9) chip.title = 'Alt+' + (i + 1);
      chip.onclick = () => selectComposerBoard(b.id);
      return chip;
    }));
  }
  let bid = composer.dataset.bid;
  // 已建题待重试时保留原题型(即使被隐藏),避免重试把题目悄悄挪到别的板块;板块被删除才回退
  const pinned = (composer._submitting || composer._createdChallenge) && ST.boards.some(b => b.id === bid);
  if (!pinned && !boards.some(b => b.id === bid)) bid = (boards.find(b => b.id === localStorage.getItem('ops-entry-board')) || boards[0])?.id || '';
  applyComposerBoard(bid);
  const select = composer.querySelector('[name=executor]'), options = projectOptions();
  if (!select.disabled && select.dataset.options !== options) {
    const selected = select.value;
    select.innerHTML = options; select.dataset.options = options;
    if ([...select.options].some(option => option.value === selected)) select.value = selected;
  }
  syncProjectDestination();
  if (composer._submitting) setFormBusy(composer, true);
}
function selectComposerBoard(bid) {
  if (composer._submitting || !entryBoards().some(b => b.id === bid) || bid === composer.dataset.bid) return;
  // 已建题待重试时切题型,重试会把已建的题改到别的板块
  if (composer._createdChallenge) { toast('已建题等待重试：重试成功，或移除失败附件后保存，才能切换题型', 'err'); return; }
  localStorage.setItem('ops-entry-board', bid);
  applyComposerBoard(bid);
}
function applyComposerBoard(bid) {
  composer.dataset.bid = bid;
  for (const chip of composer.querySelectorAll('.cat-chips button')) {
    const on = chip.dataset.bid === bid;
    chip.setAttribute('aria-checked', String(on)); chip.tabIndex = on ? 0 : -1;
  }
  const b = composerBoard();
  composer.querySelector('[name=bulk-go]').textContent = b ? '导入到 ' + b.name : '导入为草稿';
  if (b) { renderQuickFields(composer, b); syncQuickConfig(composer, b); }
}
composer.querySelector('.cat-chips').onkeydown = e => {
  const chips = [...composer.querySelectorAll('.cat-chips button')], i = chips.indexOf(document.activeElement);
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (i < 0 || !step) return;
  e.preventDefault();
  const next = chips[(i + step + chips.length) % chips.length];
  selectComposerBoard(next.dataset.bid); next.focus();
};
function syncQuickConfig(f, b) {
  if (f._submitting) return;
  syncComposerLinux(b);
  const variants = ST.variants[b.id] || [];
  const ex = f.querySelector('[name=executor]').value || 'local';
  const antigravity = ex === 'antigravity', codex = ex === 'codex';
  const demo = !antigravity && !codex && ST.config.demo?.enabled, displayModels = ST.config.demo?.models || [];
  const providers = MODELS.filter(p => antigravity ? p.providerId === 'antigravity' : codex ? p.providerId === 'codex' : !['antigravity', 'codex'].includes(p.providerId));
  const agDef = ST.config.defaultModels?.antigravity?.modelId;
  const cxDef = ST.config.defaultModels?.codex?.modelId;
  const defaultLabel = antigravity ? '跟随默认 · ' + esc(agDef && agDef !== 'default' ? agDef : '桌面默认模型')
    : codex ? '跟随默认 · ' + esc(cxDef && cxDef !== 'default' ? cxDef : 'Codex 默认模型')
    : '跟随默认' + (demo ? '' : ' · ' + esc(ST.config.defaultModel?.modelId || '未配置'));
  const options = {
    variant: variants.length ? variants.map(v => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join('') : '<option value="">默认解题</option>',
    qmodel: `<option value="">${defaultLabel}</option>` + (demo
      ? displayModels.map((item, i) => `<option value="${esc(JSON.stringify(demoModelSelection(item, i)))}">${esc(demoModelLabel(item))}</option>`).join('')
      : providers.flatMap(p => p.models.map(m => {
        const model = modelWithReasoning({ providerId: p.providerId, modelId: m }, ST.config.defaultModel?.reasoningLevel || 'high');
        return `<option value="${esc(JSON.stringify(model))}">${esc(p.providerName || p.providerId)} · ${esc(p.modelNames?.[m] || m)}</option>`;
      })).join('')),
  };
  for (const [name, html] of Object.entries(options)) {
    const select = f.querySelector(`[name=${name}]`);
    if (select.dataset.options === html) continue;
    const previous = select.value, label = select.selectedOptions[0]?.textContent;
    const demoAlias = name === 'qmodel' && previous && JSON.parse(previous).providerId?.startsWith('demo:');
    const exChanged = name === 'qmodel' && select.dataset.ex !== ex;
    // 切换题型时变体随板块重置;切换执行器时模型随执行器重置;同板块/同执行器的列表刷新保留已选值
    const keep = name === 'qmodel' ? !exChanged : select.dataset.bid === b.id;
    select.innerHTML = html; select.dataset.options = html; select.dataset.bid = b.id; select.dataset.ex = ex;
    if (name === 'qmodel' && (demo || exChanged)) select.value = '';
    else if ([...select.options].some(option => option.value === previous)) select.value = previous;
    else if (previous && keep && !demoAlias) { const option = new Option(label, previous); select.add(option); select.value = previous; }
  }
}
// 按 key 复用已有输入框:板块字段变化或切换题型时保留已输入的值与焦点
function renderQuickFields(f, b) {
  const row = f.querySelector('.q-row'), fields = b.fields || [], signature = JSON.stringify(fields);
  if (row.dataset.fields === signature) return;
  row.dataset.fields = signature;
  const stash = f._fieldValues || (f._fieldValues = new Map());
  for (const item of [...row.children]) {
    if (fields.some(field => field.key === item.dataset.key)) continue;
    stash.set(item.dataset.key, item.querySelector('input').value); item.remove();
  }
  fields.forEach((field, index) => {
    let item = [...row.children].find(x => x.dataset.key === field.key);
    if (!item) {
      item = el('div', 'fld'); item.dataset.key = field.key;
      const input = el('input'); input.name = 'qf_' + field.key; input.autocomplete = 'off'; input.value = stash.get(field.key) || '';
      item.append(el('label'), input);
    }
    item.querySelector('label').textContent = field.label + (field.required ? ' *' : '');
    item.querySelector('input').placeholder = field.placeholder || '';
    if (row.children[index] !== item) row.insertBefore(item, row.children[index] || null);
  });
  labelFields(row);
  if (f._submitting) setFormBusy(f, true);
}
function qAddFiles(f, files) {
  if (f._submitting) { toast('正在提交，请稍后再添加附件', 'err'); return; }
  const arr = qfiles.get(f) || [];
  for (const file of files) if (file) arr.push(file);
  qfiles.set(f, arr);
  renderQAtts(f);
}
function renderQAtts(f) {
  const ar = f.querySelector('.attrow');
  const arr = qfiles.get(f) || [];
  ar.innerHTML = arr.map((a, i) => `<span class="att"><b>${esc(a.name)}</b><small>${fmtSize(a.size)}</small><button class="x" data-i="${i}" aria-label="移除 ${esc(a.name)}">✕</button></span>`).join('');
  ar.querySelectorAll('.x').forEach(x => {
    const file = arr[Number(x.dataset.i)];
    x.onclick = e => {
      e.stopPropagation(); if (f._submitting) return;
      return runAction(x, async () => {
        setFormBusy(f, true);
        try {
          if (fileUploadSessions.has(file)) await cancelFileUpload(f._createdChallenge, file);
          qfiles.set(f, (qfiles.get(f) || []).filter(current => current !== file));
        } finally { setFormBusy(f, false); renderQAtts(f); fetchStateSoon(); }
      });
    };
  });
  if (f._createdChallenge && (f._submitting || arr.length)) quickUploads.add(f); else quickUploads.delete(f);
  const c = ST?.challenges.find(c => c.id === f._createdChallenge);
  if (c) refreshCardShell(c);
}
async function qSubmit(f, b, start = false) {
  if (f._submitting) return;
  b ||= composerBoard();
  if (!b) { toast('没有可用题型，请在设置 → 题型中添加或显示', 'err'); return; }
  const title = f.querySelector('[name=title]').value.trim();
  if (!title) { toast('题名必填', 'err'); f.querySelector('[name=title]').focus(); return; }
  const rawDesc = f.querySelector('[name=desc]').value, hint = f.querySelector('[name=hint]').value.trim();
  const desc = hint ? (rawDesc.trim() ? rawDesc.trimEnd() + '\n\n' : '') + '提示：' + hint : rawDesc;
  const url = '';
  const extra = Object.create(null);
  for (const fd of (b.fields || [])) {
    const inp = f.querySelector(`[name="qf_${fd.key}"]`);
    extra[fd.key] = inp ? inp.value.trim() : '';
  }
  const files = [...(qfiles.get(f) || [])];
  const btn = f.querySelector('[name=go]'), startButton = f.querySelector('[name=start]');
  setFormBusy(f, true); (start ? startButton : btn).textContent = start ? '提交中…' : '保存中…';
  let cid = f._createdChallenge, done = false;
  try {
    const model = f.querySelector('[name=qmodel]').value;
    const variant = f.querySelector('[name=variant]').value;
    const ex = f.querySelector('[name=executor]').value || 'local';
    const demo = !['antigravity', 'codex'].includes(ex) && ST.config.demo?.enabled;
    let selectedModel = model ? JSON.parse(model) : null;
    if (demo) selectedModel = cid ? f._submittedFields?.model ?? null : null;
    else if (selectedModel?.providerId?.startsWith('demo:')) selectedModel = null;
    const fields = { boardId: b.id, title, desc, url, extra, linuxHostIds: f.querySelector('.linux-selection')._value ?? null, executor: ex,
      contest: f.querySelector('[name=contest]').value.trim(),
      variantId: variant === ST.variants[b.id]?.[0]?.id ? null : variant || null,
      model: selectedModel };
    if (!cid) {
      const created = await api('POST', '/api/challenges', fields);
      cid = created.challenge.id; f._createdChallenge = cid;
      if (demo && model) demoModelSelections.set(cid, JSON.parse(model));
      if (created.dirWarning) toast(created.dirWarning, 'err');
      if (fields.model || fields.variantId) await api('PUT', '/api/challenges/' + cid, { model: fields.model, variantId: fields.variantId });
    }
    else {
      const previous = f._submittedFields || {}, patch = {}, changedExtra = Object.create(null);
      for (const key of ['boardId', 'title', 'desc', 'url', 'contest', 'executor', 'variantId', 'model', 'linuxHostIds']) if (JSON.stringify(fields[key]) !== JSON.stringify(previous[key])) patch[key] = fields[key];
      for (const [key, value] of Object.entries(extra)) if (value !== previous.extra?.[key]) changedExtra[key] = value;
      if (Object.keys(changedExtra).length) patch.extra = changedExtra;
      if (Object.keys(patch).length) await api('PUT', '/api/challenges/' + cid, patch);
    }
    f._submittedFields = fields;
    quickUploads.add(f);
    const failed = [];
    const results = await Promise.all(files.map(async file => {
      showComposerUpload({ name: file.name, stage: 'receiving', loaded: 0, total: file.size });
      try {
        const r = await uploadAttachment(cid, file);
        if (r?.duplicateOf) toast(`「${file.name}」与已上传的「${r.duplicateOf}」内容相同，清单已保留两份；确认无用可删除其一`, 'warn');
      }
      catch (e) { failed.push(file); toast(file.name + ' 上传失败: ' + e.message, 'err'); return e; }
    }));
    qfiles.set(f, failed); renderQAtts(f);
    if (results.some(e => e?.status === 404)) throw results.find(e => e?.status === 404);
    if (failed.length) return;
    // 建题与附件已落盘:立即清空放行下一题,派发在后台进行(失败时题目以草稿留在右侧,可就地重试)
    done = true;
    delete f._createdChallenge; delete f._submittedFields; f._fieldValues?.clear();
    f.querySelectorAll('[name=title],[name=desc],[name=hint],[name^=qf_]').forEach(i => i.value = '');
    if (!start) toast('已保存：' + title, 'ok');
  } catch (e) {
    if (e.status === 404) { delete f._createdChallenge; delete f._submittedFields; toast('原题目已删除，附件已保留；请更换题名后重新录入', 'err'); }
    else toast(e.message, 'err');
  }
  finally {
    showComposerUpload(null);
    setFormBusy(f, false); renderQAtts(f);
    btn.textContent = f._createdChallenge ? '重试保存' : '仅保存'; startButton.textContent = f._createdChallenge ? '重试开跑' : '创建并开跑';
    // 提交期间操作者若已在别处输入(卡片续喂/改名、搜索框),不抢焦点,免得后续按键落进题名栏
    const active = document.activeElement;
    const typingElsewhere = active && !composer.contains(active) && active.matches('input,textarea,select,[contenteditable]');
    if (composerShown() && !typingElsewhere) f.querySelector('[name=title]').focus();
    fetchStateSoon();
  }
  if (done && start) await startInBackground(cid, title);
}
async function startInBackground(cid, title) {
  await fetchState(true).catch(() => {});
  const c = challengesById.get(cid);
  if (!c || !els.has(cid)) { toast(`「${title}」已保存但未能开跑，请在右侧重试`, 'err'); return; }
  if (c.status !== 'draft' || els.get(cid)._dispatching) return; // 已在卡片上手动开跑
  refreshCardShell(c); // 快照读取失败时按钮可能还停在上传中的禁用态
  await doDispatch(c, false);
}
(function wireComposer() {
  labelFields(composer);
  const dropzone = composer.querySelector('.dropzone');
  dropzone.onclick = () => {
    if (composer._submitting) return;
    const inp = el('input'); inp.type = 'file'; inp.multiple = true; inp.onchange = () => qAddFiles(composer, inp.files); inp.click();
  };
  dropzone.onkeydown = e => { if ((e.key === 'Enter' || e.key === ' ') && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); dropzone.click(); } };
  composer.addEventListener('dragover', e => { if (isFileDrag(e)) { e.preventDefault(); composer.classList.add('drag'); } });
  composer.addEventListener('dragleave', () => composer.classList.remove('drag'));
  composer.addEventListener('drop', e => { composer.classList.remove('drag'); if (isFileDrag(e)) { e.preventDefault(); qAddFiles(composer, droppedFiles(e.dataTransfer)); } });
  composer.addEventListener('paste', e => {
    const files = clipboardFiles(e);
    if (files.length) { e.preventDefault(); qAddFiles(composer, files); return; }
    if (!e.target.matches('input:not([type=checkbox]),textarea')) { pasteIntoComposer(e); return; }
    // 只记录"空栏粘贴";真正跳转放在随后的 input 事件里——它与粘贴插入同属一个任务,
    // 计时器则可能晚几十毫秒,期间紧跟的按键会落进旧栏
    if (pasteAdvance.checked && !e.target.value && entryFields().includes(e.target)) e.target._pasteAdvance = true;
  });
  composer.addEventListener('input', e => {
    const advance = e.target._pasteAdvance; e.target._pasteAdvance = false;
    if (advance && e.inputType === 'insertFromPaste' && e.target.value) nextEntryTarget(e.target, true).focus();
  });
  composer.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat) return;
    if (e.target.closest('.bulk')) {
      if (e.target.tagName === 'TEXTAREA' && matchesShortcut(e, 'bulk')) { e.preventDefault(); composer.querySelector('[name=bulk-go]').click(); }
      return;
    }
    if (!e.target.matches('input:not([type=checkbox]),textarea')) return;
    if (matchesShortcut(e, 'dispatch')) { e.preventDefault(); qSubmit(composer, null, true); }
    else if (matchesShortcut(e, 'save')) { e.preventDefault(); qSubmit(composer); }
    else if (matchesShortcut(e, 'nextField') && entryFields().includes(e.target)) { e.preventDefault(); nextEntryTarget(e.target, false).focus(); }
  });
  // 点击录入台空白处(包括从其他窗口点回来)不丢失当前输入框焦点,紧接着 Ctrl+V 仍落在原处
  composer.addEventListener('mousedown', e => {
    if (e.button || e.target.closest('input,textarea,select,button,a,label,summary,.dropzone,.att')) return;
    if (composer.contains(document.activeElement) && document.activeElement !== composer) e.preventDefault();
  });
  composer.querySelector('[name=go]').onclick = () => qSubmit(composer);
  composer.querySelector('[name=start]').onclick = () => qSubmit(composer, null, true);
  const bulk = composer.querySelector('[name=bulk]'), preview = composer.querySelector('[name=preview]');
  bulk.oninput = () => { const n = parseBulk(bulk.value).length; preview.textContent = n ? `识别 ${n} 题` : ''; };
  const bulkGo = composer.querySelector('[name=bulk-go]');
  bulkGo.onclick = () => runAction(bulkGo, async () => {
    const b = composerBoard(), rows = parseBulk(bulk.value);
    if (composer._submitting) return;
    if (!b) { toast('没有可用题型，请在设置 → 题型中添加或显示', 'err'); return; }
    if (!rows.length) { toast('没有可导入的行', 'err'); return; }
    let ok = 0; const remain = [], reasons = new Set();
    setFormBusy(composer, true);
    try {
      for (const row of rows) {
        try { await api('POST', '/api/challenges', { boardId: b.id, title: row.title, desc: row.desc, extra: row.target ? { target: row.target } : {}, linuxHostIds: composer.querySelector('.linux-selection')._value ?? null, executor: composer.querySelector('[name=executor]').value, contest: composer.querySelector('[name=contest]').value.trim() }); ok++; }
        catch (e) { remain.push(row.raw); reasons.add(e.message); }
      }
      toast(`已导入 ${ok} 题到 ${b.name}` + (remain.length ? `，${remain.length} 行失败已保留：${[...reasons].join('；')}` : ''), remain.length ? 'err' : 'ok');
      bulk.value = remain.join('\n'); bulk.oninput();
    }
    finally { setFormBusy(composer, false); bulk.focus(); fetchStateSoon(); }
  });
})();
