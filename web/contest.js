/* 每个标签页独立记住题板范围;新标签页沿用最近选择。空串是全部,unassigned 是未分组。 */
let contestScope = sessionStorage.getItem('ops-scope') ?? localStorage.getItem('ops-scope')
  ?? (localStorage.getItem('ops-contest') ? 'contest:' + localStorage.getItem('ops-contest') : '');
let currentContest = '';
function setCurrentContest(name, all = false, resetView = true) {
  currentContest = name;
  contestScope = all ? '' : name ? 'contest:' + name : 'unassigned';
  sessionStorage.setItem('ops-scope', contestScope);
  localStorage.setItem('ops-scope', contestScope);
  if (name) localStorage.setItem('ops-contest', name); else localStorage.removeItem('ops-contest');
  composer.querySelector('[name=contest]').value = name;
  $('#btn-contest').textContent = $('#btn-contest').title = '比赛：' + (all ? '全部比赛' : name || '未分组');
  if (!ST) return;
  $('#task-search').value = ''; $('#task-status').value = '';
  if (resetView) $('#task-view').value = 'active';
  syncContests(); applyTaskFilters();
}
setCurrentContest(contestScope.startsWith('contest:') ? contestScope.slice(8) : '', !contestScope);
composer.querySelector('[name=contest]').addEventListener('change', e => setCurrentContest(e.target.value.trim()));
function openContestDialog() {
  if (!ST) return;
  const dialog = $('#contest-dialog');
  // 整场已归档的比赛不再提供;单独创建、尚无题目的比赛保留
  const names = contestNames().filter(name => { const members = ST.challenges.filter(c => c.contest === name); return !members.length || members.some(c => !c.archived); });
  $('#contest-current').textContent = (currentContest ? `当前比赛：${currentContest}。` : '') + '选择比赛后只显示该场题目，新建题目也会归入该场。';
  $('#contest-choices').replaceChildren(...names.map(name => {
    const choice = el('button'); choice.type = 'button'; choice.textContent = choice.title = name;
    choice.setAttribute('aria-pressed', String(name === currentContest));
    choice.onclick = () => { setCurrentContest(name); dialog.close(); };
    return choice;
  }));
  dialog.querySelector('[name=name]').value = '';
  if (!dialog.open) dialog.showModal();
}
$('#btn-contest').onclick = openContestDialog;
$('#contest-close').onclick = () => $('#contest-dialog').close();
$('#contest-all').onclick = () => { setCurrentContest('', true); $('#contest-dialog').close(); };
$('#contest-none').onclick = () => { setCurrentContest(''); $('#contest-dialog').close(); };
$('#contest-form').onsubmit = e => {
  e.preventDefault();
  const form = e.target;
  runAction(form.querySelector('button'), async () => {
    const name = (await api('POST', '/api/contests', { name: form.elements.name.value })).name;
    setCurrentContest(name); $('#contest-dialog').close(); fetchStateSoon();
  });
};
/* ---- 导出 WP:当前比赛里已确认 flag 的题目,整场 / 按方向 / 逐题勾选,复制到 exports/<比赛名>-wp/ ---- */
const wpBoxes = () => [...$('#wp-list').querySelectorAll('input[data-cid]')];
function syncWpDialog() {
  const boxes = wpBoxes(), picked = boxes.filter(box => box.checked).length;
  for (const group of $('#wp-list').querySelectorAll('input[data-bid]')) {
    const members = boxes.filter(box => box.dataset.board === group.dataset.bid), on = members.filter(box => box.checked).length;
    group.checked = on === members.length; group.indeterminate = on > 0 && on < members.length;
  }
  $('#wp-go').textContent = `导出 ${picked} 篇`; $('#wp-go').disabled = !picked;
  $('#wp-all').textContent = picked === boxes.length ? '全不选' : '全选';
}
function openWpDialog() {
  if (!ST) return;
  const name = currentContest || '未分组', solved = ST.challenges.filter(c => (c.contest || '') === currentContest && c.flag);
  if (!solved.length) { toast(`「${name}」还没有已确认 flag 的题目；确认 flag 后再导出 WP`, 'warn'); return; }
  const row = (cls, label, data) => {
    const line = el('label', 'checkrow ' + cls), box = el('input'), text = el('span');
    box.type = 'checkbox'; box.checked = true; Object.assign(box.dataset, data); text.textContent = text.title = label;
    line.append(box, text); return line;
  };
  const groups = Map.groupBy(solved, c => c.boardId);
  $('#wp-list').replaceChildren(...[...groups].flatMap(([bid, members]) => [
    row('wp-group', `${ST.boards.find(b => b.id === bid)?.name || bid} · ${members.length} 题`, { bid }),
    ...members.map(c => row('wp-item', c.title, { cid: c.id, board: bid }))]));
  $('#wp-title').textContent = '导出 WP · ' + name;
  $('#wp-hint').textContent = `已确认 flag 的题目 ${solved.length} 道。默认整场导出；只勾某个方向或某几道题就是分批导出。文件放进 exports/${name}-wp/，重复导出覆盖同名文件。`;
  $('#wp-result').hidden = true;
  syncWpDialog();
  if (!$('#wp-dialog').open) $('#wp-dialog').showModal();
}
$('#btn-wp').onclick = openWpDialog;
$('#wp-close').onclick = () => $('#wp-dialog').close();
$('#wp-list').onchange = e => {
  if (e.target.dataset.bid) for (const box of wpBoxes()) if (box.dataset.board === e.target.dataset.bid) box.checked = e.target.checked;
  syncWpDialog();
};
$('#wp-all').onclick = () => { const boxes = wpBoxes(), on = boxes.some(box => !box.checked); for (const box of boxes) box.checked = on; syncWpDialog(); };
$('#wp-go').onclick = () => runAction($('#wp-go'), async () => {
  const done = await api('POST', '/api/wp-export', { contest: currentContest, ids: wpBoxes().filter(box => box.checked).map(box => box.dataset.cid), open: true });
  if (!done.missing.length) { $('#wp-dialog').close(); toast(`已导出 ${done.exported.length} 篇 WP 到 ${done.dir}`, 'ok'); return; }
  $('#wp-result').hidden = false;
  $('#wp-result').textContent = `已导出 ${done.exported.length} 篇到 ${done.dir}。${done.missing.length} 道没有导出：`
    + done.missing.map(item => `${item.title}（${item.reason}）`).join('、') + '。可在题目卡片里让 Agent 补写 writeup.md 后再导出。';
});
// 拖到卡片以外的任何位置、或焦点不在输入框时粘贴:都交给录入台,不必瞄准小目标
let fileDragTimer = 0;
document.addEventListener('dragover', e => {
  if (!isFileDrag(e)) return;
  e.preventDefault(); document.body.classList.add('file-drag');
  clearTimeout(fileDragTimer); fileDragTimer = setTimeout(() => document.body.classList.remove('file-drag'), 200);
});
document.addEventListener('drop', e => {
  if (!isFileDrag(e)) return;
  e.preventDefault(); document.body.classList.remove('file-drag');
  if (e.target.closest?.('.card,#composer') || $('#boot').classList.contains('show')) return;
  if (composerShown() && !$('#drawer').classList.contains('open')) {
    const files = droppedFiles(e.dataTransfer);
    if (files.length && !composer._submitting) toast(`已添加 ${files.length} 个附件到新建题目`, 'ok');
    qAddFiles(composer, files);
  } else toast('请把附件拖入对应题目卡片，或切到「新建题目」', 'err');
});
// 文字填入录入台第一个空栏(焦点不在可输入框时)
function pasteIntoComposer(e) {
  const text = e.clipboardData?.getData('text/plain'), field = entryFields().find(input => !input.value);
  if (!text?.trim() || !field || composer._submitting) return;
  e.preventDefault(); field.value = text.trim();
  (pasteAdvance.checked ? nextEntryTarget(field, true) : field).focus();
}
document.addEventListener('paste', e => {
  if (e.defaultPrevented || !composerShown() || $('#drawer').classList.contains('open') || $('#boot').classList.contains('show')) return;
  if (e.target.closest?.('#composer,.card,input,textarea,select,[contenteditable]')) return;
  const files = clipboardFiles(e);
  if (files.length) { e.preventDefault(); qAddFiles(composer, files); return; }
  pasteIntoComposer(e);
});
addEventListener('beforeunload', e => {
  if (composer._submitting || pendingUploads.size || qfiles.get(composer)?.length || entryFields().some(input => input.value.trim())) e.preventDefault();
});
function buildCol(b) {
  const col = el('div', 'col'); col.dataset.bid = b.id;
  const h = el('div', 'col-h');
  h.tabIndex = 0; h.setAttribute('role', 'button'); h.setAttribute('aria-label', '展开或收起 ' + b.name);
  h.append(el('span', 'nm', esc(b.name)), el('span', 'ct', '0'));
  const all = el('button', 'tbtn', '全部开跑'); all.title = '派发本板块当前显示的草稿（并发闸自动排队）';
  all.setAttribute('aria-label', '派发本板块全部草稿');
  all.onclick = async e => {
    e.stopPropagation();
    const drafts = ST.challenges.filter(c => c.boardId === b.id && c.status === 'draft' && !c.archived && matchesContest(c) && !els.get(c.id)?.hidden);
    if (!drafts.length) { toast('本板块没有草稿题目'); return; }
    all.disabled = true;
    let ok = 0; const errs = [];
    for (const c of drafts) { // 串行派发:并发闸排队即可,并行会绕过槽位检查产生竞态
      try { await waitForEdits(c); requireAttachmentsReady(c); await api('POST', `/api/challenges/${c.id}/dispatch`, {}); ok++; }
      catch (err) { errs.push(c.title + ': ' + err.message); }
    }
    toast(`已派发 ${ok}/${drafts.length} 题` + (errs.length ? '；失败：' + errs.join('；') : ''), errs.length ? '' : 'ok');
    all.disabled = false; await fetchState(true); if (ok) setWorkspace('work');
  };
  h.append(all);
  h.append(el('span', 'car', '▼'));
  if (localStorage.getItem('ops-fold-' + b.id) === '1') col.classList.add('closed');
  h.setAttribute('aria-expanded', String(!col.classList.contains('closed')));
  h.onclick = () => {
    col.classList.toggle('closed');
    h.setAttribute('aria-expanded', String(!col.classList.contains('closed')));
    localStorage.setItem('ops-fold-' + b.id, col.classList.contains('closed') ? '1' : '0');
  };
  h.onkeydown = e => { if (e.target === h && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); h.click(); } };
  col.append(h, el('div', 'col-b'));
  return col;
}
function parseBulk(text) {
  return String(text || '').split('\n').map(l => l.trim()).filter(Boolean).map(raw => {
    const parts = raw.split('|').map(s => s.trim());
    return { raw, title: parts[0] || '', desc: parts[1] || '', target: parts[2] || '' };
  }).filter(r => r.title);
}

