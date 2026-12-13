/* 导出范围独立于题板,可回看整场已归档的比赛。只提交当前筛选中明确勾选的题。 */
const wpDialog = $('#wp-dialog'), wpGo = $('#wp-go');
const wpLabels = { new: '未导出', exported: '已导出', updated: '有更新', missing: '缺少 WP' };
let wpItems = [], wpRequest = 0, wpSaving = false;
const wpBoxes = () => [...$('#wp-list').querySelectorAll('input[data-cid]:not(:disabled)')];
function syncWpDialog() {
  const boxes = wpBoxes(), picked = boxes.filter(box => box.checked).length;
  for (const group of $('#wp-list').querySelectorAll('input[data-bid]')) {
    const members = boxes.filter(box => box.dataset.board === group.dataset.bid), on = members.filter(box => box.checked).length;
    group.disabled = !members.length;
    group.checked = !!on && on === members.length; group.indeterminate = on > 0 && on < members.length;
  }
  wpGo.textContent = `导出 ${picked} 篇`; wpGo.disabled = !picked || wpSaving;
  $('#wp-all').textContent = picked && picked === boxes.length ? '全不选' : '全选';
  $('#wp-all').disabled = $('#wp-invert').disabled = !boxes.length;
}
function renderWpList() {
  const state = $('#wp-state').value, archive = $('#wp-archive').value, query = $('#wp-search').value.trim().toLowerCase();
  const visible = wpItems.filter(c => (archive === 'all' || !!c.archived === (archive === 'archived'))
    && (state === 'all' || (state === 'delta' ? ['new', 'updated'].includes(c.state) : state === 'exported' ? c.count > 0 : state === c.state))
    && `${c.title} ${c.board}`.toLowerCase().includes(query));
  const list = $('#wp-list'); list.replaceChildren();
  const row = (cls, label, data) => {
    const line = el('label', 'checkrow ' + cls), box = el('input'), text = el('span');
    box.type = 'checkbox'; box.checked = true; Object.assign(box.dataset, data); text.textContent = text.title = label;
    line.append(box, text); list.append(line); return { line, box };
  };
  for (const [bid, members] of Map.groupBy(visible, c => c.boardId)) {
    row('wp-group', `${members[0].board} · ${members.length} 题`, { bid });
    for (const c of members) {
      const { line, box } = row('wp-item', c.title, { cid: c.id, board: bid });
      const info = el('small'); line.dataset.state = c.state;
      info.textContent = (c.archived ? '已归档 · ' : '') + wpLabels[c.state] + (c.legacy ? ' · 旧版匹配' : c.count ? ` · ${c.count} 次` : '');
      line.title = c.reason || (c.lastAt ? `上次导出：${new Date(c.lastAt).toLocaleString()}\n${c.lastPath}` : c.title);
      if (c.state === 'missing') { box.checked = false; box.disabled = true; }
      line.append(info);
    }
  }
  if (!visible.length) list.textContent = wpItems.length ? '没有匹配的稿件，试试切换导出状态或归档范围。' : '该场还没有已确认 flag 的题目。';
  syncWpDialog();
}
async function loadWpPreview() {
  const request = ++wpRequest, contest = $('#wp-contest').value;
  $('#wp-title').textContent = '导出 WP · ' + (contest || '未分组');
  $('#wp-hint').textContent = '正在核对稿件与导出记录…';
  wpItems = []; $('#wp-list').replaceChildren(); syncWpDialog();
  try {
    const result = await api('POST', '/api/wp-preview', { contest });
    if (request !== wpRequest) return;
    wpItems = result.items;
    const count = state => wpItems.filter(c => c.state === state).length;
    $('#wp-hint').textContent = `全场已确认 ${wpItems.length} · 未导出 ${count('new')} · 已导出未变 ${count('exported')} · 有更新 ${count('updated')} · 缺少 WP ${count('missing')}`;
    renderWpList();
  } catch (error) { if (request === wpRequest) $('#wp-hint').textContent = '预览失败：' + error.message; }
}
$('#btn-wp').onclick = () => {
  if (!ST || wpSaving) return;
  const names = new Set(contestNames()); if (currentContest) names.add(currentContest);
  $('#wp-contest').replaceChildren(new Option('未分组', ''), ...[...names].map(name => new Option(name, name)));
  $('#wp-contest').value = contestScope ? currentContest : ST.challenges.find(c => c.flag && !c.archived)?.contest || '';
  $('#wp-state').value = 'delta'; $('#wp-archive').value = 'active'; $('#wp-search').value = '';
  $('#wp-result').hidden = true; $('#wp-mode').value = 'batch';
  wpDialog.showModal(); loadWpPreview();
};
$('#wp-close').onclick = () => wpDialog.close();
wpDialog.oncancel = e => { if (wpSaving) e.preventDefault(); };
$('#wp-contest').onchange = $('#wp-refresh').onclick = () => { $('#wp-result').hidden = true; loadWpPreview(); };
$('#wp-state').onchange = $('#wp-archive').onchange = $('#wp-search').oninput = renderWpList;
$('#wp-list').onchange = e => {
  if (e.target.dataset.bid) for (const box of wpBoxes()) if (box.dataset.board === e.target.dataset.bid) box.checked = e.target.checked;
  syncWpDialog();
};
$('#wp-all').onclick = () => { const boxes = wpBoxes(), on = boxes.some(box => !box.checked); for (const box of boxes) box.checked = on; syncWpDialog(); };
$('#wp-invert').onclick = () => { for (const box of wpBoxes()) box.checked = !box.checked; syncWpDialog(); };
wpGo.onclick = () => runAction(wpGo, async () => {
  const ids = wpBoxes().filter(box => box.checked).map(box => box.dataset.cid);
  if (!ids.length) return;
  const expected = Object.fromEntries(wpItems.filter(c => ids.includes(c.id)).map(c => [c.id, { hash: c.hash, count: c.count, archived: !!c.archived }]));
  wpSaving = true;
  const controls = [...wpDialog.querySelectorAll('button:enabled,select:enabled,input:enabled')];
  for (const control of controls) control.disabled = true;
  try {
    const done = await api('POST', '/api/wp-export', { contest: $('#wp-contest').value, ids, expected,
      open: $('#wp-open').checked, batch: $('#wp-mode').value === 'batch' });
    const summary = `已导出 ${done.exported.length} 篇 WP 到 ${done.dir}`;
    if (!done.missing.length) { wpDialog.close(); toast(summary, 'ok'); return; }
    $('#wp-result').hidden = false;
    $('#wp-result').textContent = `${summary}。${done.missing.length} 道没有导出：` + done.missing.map(item => `${item.title}（${item.reason}）`).join('、');
    await loadWpPreview();
    const retry = new Set(done.missing.map(item => item.id));
    for (const box of wpBoxes()) box.checked = retry.has(box.dataset.cid);
  } finally {
    wpSaving = false;
    for (const control of controls) control.disabled = false;
  }
}).finally(syncWpDialog);
