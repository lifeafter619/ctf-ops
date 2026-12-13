/* ================= 状态拉取与渲染 ================= */
function fetchStateSoon() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => { refreshTimer = 0; fetchState().catch(e => { if (e.message !== '未授权') toast(e.message, 'err'); }); }, 250);
}
function fetchState(fresh = false) {
  if (stateRequest) { refreshAgain = true; return fresh ? stateRequest.then(() => fetchState()) : stateRequest; }
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = 0; }
  const revision = liveRevision;
  stateRequest = loadState(revision).finally(() => {
    stateRequest = null;
    if (refreshAgain) { refreshAgain = false; fetchStateSoon(); }
  });
  return stateRequest;
}
// 已同步的终端只报偏移,服务端省掉重复的日志尾(大题量时刷新体积降一个数量级)
function knownLogs() {
  const parts = [];
  for (const [id, t] of terms) {
    if (!t.items.length || !challengesById.has(id)) continue;
    parts.push(id + '~' + (t.streamId || '') + '~' + (t.offset || 0));
    if (parts.length >= 10000) break; // shortcut: cap request memory; larger boards still receive omitted tails correctly.
  }
  return parts.join(',');
}
async function loadState(revision) {
  const next = await api('POST', '/api/state', { have: knownLogs() });
  const oldBoards = new Map((ST?.boards || []).map(b => [b.id, b]));
  const oldChallenges = new Map((ST?.challenges || []).map(c => [c.id, c]));
  let rolledBackBoardFields = false;
  next.boards = next.boards.map(b => {
    const draft = boardFieldDrafts.get(b.id);
    if (draft && (pendingBoardFields.has(b.id) || draft.revision > revision)) b.fields = draft.fields;
    else if (draft) { rolledBackBoardFields ||= !!draft.failed; boardFieldDrafts.delete(b.id); }
    return Object.assign(oldBoards.get(b.id) || {}, b);
  });
  for (const id of boardFieldDrafts.keys()) if (!next.boards.some(board => board.id === id)) boardFieldDrafts.delete(id);
  next.challenges = next.challenges.map(c => {
    const old = oldChallenges.get(c.id);
    const newer = old && (liveRevisions.get(c.id) || 0) > revision
      ? { status: old.status, flag: old.flag, turnActive: old.turnActive, sessionId: old.sessionId, queuePos: old.queuePos, alert: old.alert, stall: old.stall, uploadProgress: old.uploadProgress } : null;
    // 服务端给的是「已安静多久」,换算成本地时刻;不留在卡片对象上,免得每次刷新都被当成卡片内容变了
    if (c.quietMs != null) {
      const at = Date.now() - c.quietMs, entry = beats.get(c.id);
      if (!entry) beats.set(c.id, { at, textAt: at }); // 刚打开页面:还不知道最近有没有文字,先不显示「处理中」
      // 页面已知的最后一条事件是文字时,两个时刻一起挪:状态请求比 SSE 慢是常态,只挪 at 会把「文字之后再无动静」显示成「处理中」
      else if (!(entry.at > at)) { if (entry.textAt === entry.at) entry.textAt = at; entry.at = at; }
    }
    delete c.quietMs;
    const terminal = terms.get(c.id);
    if (terminal && terminal.revision > revision && terminal.streamId !== c.streamId) {
      c.streamId = terminal.streamId; c.logOffset = terminal.offset; c.logTail = '';
    }
    if (old) { delete old.queuePos; delete old.logError; delete old.logWriteError; delete old.logDropped; delete old.attachmentSyncError; }
    const edits = savedEdits.get(c.id);
    if (edits) {
      for (const [key, edit] of edits) {
        if (edit.revision > revision) c[key] = edit.value;
        else edits.delete(key);
      }
      if (!edits.size) savedEdits.delete(c.id);
    }
    return Object.assign(old || {}, c, newer);
  });
  // 本地拖动排序尚未落到服务端时,沿用本地顺序,避免在途的旧快照把卡片弹回去
  if (reorderPending || reorderRevision > revision) {
    const position = new Map((ST?.challenges || []).map((c, i) => [c.id, i]));
    next.challenges.sort((a, b) => (position.get(a.id) ?? 1e9) - (position.get(b.id) ?? 1e9));
  }
  if (ST && settingsRevision > revision) next.config = ST.config;
  const quizConfigChanged = JSON.stringify(ST?.config.demo) !== JSON.stringify(next.config.demo)
    || next.config.demo?.enabled && JSON.stringify(ST?.config.defaultModel) !== JSON.stringify(next.config.defaultModel);
  if (JSON.stringify(ST?.config.demo) !== JSON.stringify(next.config.demo)) {
    modelsVersion++;
    demoModelSelections.clear();
  }
  ST = next;
  syncFlagHighlightSource();
  // zcode 桌面连上或断开后,理论题可用的账号渠道随之变化
  if (QUIZ && (quizConfigChanged || !!QUIZ.desktop !== !!(ST.serverOk && ST.nativeDesktop))) loadQuiz();
  startupError = '';
  challengesById.clear();
  for (const c of ST.challenges) challengesById.set(c.id, c);
  for (const id of liveRevisions.keys()) if (!challengesById.has(id)) liveRevisions.delete(id);
  for (const id of beats.keys()) if (!challengesById.has(id)) beats.delete(id);
  for (const id of savedEdits.keys()) if (!challengesById.has(id)) savedEdits.delete(id);
  for (const id of unsavedEdits.keys()) if (!challengesById.has(id)) unsavedEdits.delete(id);
  updateHealth();
  $('#d-body .d-content')?._refreshDiagnostics?.();
  syncBoards(); updateStats();
  for (const c of ST.challenges) {
    pruneEdits(c);
    if (!isRunning(c)) delete c._stallNotified;
    syncTermSnapshot(c);
    if (c.logTail && !terms.has(c.id)) ensureTerm(c); // 收进终端缓冲,下次刷新即可报"已同步"
  }
  syncCards();
  if (composer._submitting && composer._createdChallenge) showComposerUpload(challengesById.get(composer._createdChallenge)?.uploadProgress);
  if (rolledBackBoardFields && drawerTab === 'board' && $('#drawer').classList.contains('open')) renderDrawer('board');
  if (!quizMode() && !sessionStorage.getItem('ops-contest-asked')) { sessionStorage.setItem('ops-contest-asked', '1'); openContestDialog(); }
}
const defaultPageTitle = document.title;
function updateStats() {
  if (!ST) return;
  let total = 0, running = 0, solved = 0, attention = 0;
  for (const c of ST.challenges) {
    if (c.archived) continue;
    total++;
    if (c.turnActive || c.status === 'running' || c.status === 'queued') running++;
    if (c.status === 'solved') solved++;
    if (needsAttention(c)) attention++;
  }
  $('#st-total').textContent = total;
  $('#st-run').textContent = running;
  $('#st-solved').textContent = solved;
  const attnBtn = $('#st-attn-btn');
  if (attnBtn) { $('#st-attn').textContent = attention; attnBtn.hidden = !attention; }
  $('#workspace-count').textContent = total;
  // 操作者多在 CTF 平台标签页:待确认、意外中断、等待权限的题数挂到标签标题,切走也能看到
  const title = ST.config.demo?.enabled ? ST.config.demo.title : '';
  const brand = $('#demo-brand');
  if (brand.textContent !== title) brand.textContent = title;
  brand.hidden = !title;
  brand.previousElementSibling.hidden = !!title;
  document.title = (attention ? `(${attention}) 待处理 · ` : '') + (ST.config.demo?.enabled && title ? title : defaultPageTitle);
}

// 宽屏录入台与题目并排常驻;窄屏才用两个标签切换
const narrowLayout = matchMedia('(max-width: 999px)');
const quizMode = () => document.body.dataset.mode === 'quiz';
const composerShown = () => !quizMode() && (!narrowLayout.matches || workspace === 'new');
let workspace = 'new';
function setWorkspace(next, cid) {
  workspace = next === 'work' ? 'work' : 'new';
  document.body.dataset.workspace = workspace;
  for (const view of ['new', 'work']) {
    const button = $('#workspace-' + view), selected = view === workspace;
    button.setAttribute('aria-selected', String(selected)); button.tabIndex = selected ? 0 : -1;
  }
  if (cid) {
    $('#task-search').value = ''; $('#task-status').value = '';
    const target = challengesById.get(cid);
    if (target && !matchesContest(target)) setCurrentContest(target.contest || '');
    $('#task-view').value = challengesById.get(cid)?.archived ? 'archived' : 'active';
  }
  applyTaskFilters();
  if (cid) revealCard(cid, true);
}
function revealCard(cid, focus) {
  const card = els.get(cid);
  // 被筛选隐藏时清掉筛选让新题露出来;操作者正在编辑筛选框时不动它
  const editingFilter = document.activeElement?.closest('#task-tools');
  if (card?.hidden && !editingFilter) {
    $('#task-search').value = ''; $('#task-status').value = '';
    const target = challengesById.get(cid);
    if (target && !matchesContest(target)) setCurrentContest(target.contest || '');
    $('#task-view').value = challengesById.get(cid)?.archived ? 'archived' : 'active'; applyTaskFilters();
  }
  if (!card || card.hidden) return;
  const col = card.closest('.col');
  if (col?.classList.contains('closed')) { col.classList.remove('closed'); col.querySelector('.col-h').setAttribute('aria-expanded', 'true'); }
  if (focus) card.focus({ preventScroll: true });
  card.scrollIntoView({ block: 'nearest' });
  card.classList.add('flash'); clearTimeout(card._flash);
  card._flash = setTimeout(() => card.classList.remove('flash'), 1600);
}
for (const view of ['new', 'work']) {
  const button = $('#workspace-' + view);
  button.onclick = () => setWorkspace(view);
  button.onkeydown = e => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault(); const next = ['ArrowLeft', 'Home'].includes(e.key) ? 'new' : 'work';
    setWorkspace(next); $('#workspace-' + next).focus();
  };
}

const selectedContest = () => $('#task-contest').value.startsWith('contest:') ? $('#task-contest').value.slice(8) : null;
const matchesContest = c => !$('#task-contest').value || (selectedContest() === null ? !c.contest : c.contest === selectedContest());
const contestNames = () => [...new Set([...(ST.contests || []), ...ST.challenges.map(c => c.contest)].filter(Boolean))].sort((a, b) => a.localeCompare(b));
function syncContests() {
  const names = contestNames();
  const select = $('#task-contest'), current = contestScope.startsWith('contest:') ? contestScope.slice(8) : '';
  if (current && !names.includes(current)) names.push(current);
  const signature = JSON.stringify(names);
  if (select.dataset.options === signature) { select.value = contestScope; return; }
  select.dataset.options = signature;
  select.innerHTML = '<option value="">全部比赛</option><option value="unassigned">未分组</option>'
    + names.map(name => `<option value="contest:${esc(name)}">${esc(name)}</option>`).join('');
  select.value = contestScope;
  $('#contest-names').innerHTML = names.map(name => `<option value="${esc(name)}"></option>`).join('');
}
async function archiveChallenges(selector, archived) {
  const selected = ST.challenges.filter(c => !!c.archived !== archived && (selector.id ? c.id === selector.id
    : c.contest === selector.contest || editedValue(c, 'contest', c.contest) === selector.contest));
  for (const c of selected) {
    await waitForEdits(c, false);
    if (archived && (selector.id || c.contest === selector.contest)) requireAttachmentsReady(c);
  }
  const result = await api('POST', '/api/challenges/archive', { ...selector, archived });
  await fetchState(true);
  toast(`已${archived ? '归档' : '恢复'} ${result.changed} 道题目`, 'ok');
}
function applyTaskFilters() {
  if (!ST) return;
  const query = $('#task-search').value.trim().toLowerCase(), status = $('#task-status').value;
  const archived = $('#task-view').value === 'archived', filtering = !!(query || status || $('#task-contest').value);
  // 未筛选时的快速路径:跳过每题的附件/字段大字符串拼接(该函数随每条 status SSE 触发,非筛选期全是白算)
  const visibleBoards = new Set(ST.boards.filter(b => b.visible !== false).map(b => b.id));
  const totals = new Map(), shownByBoard = new Map(), drafts = new Set();
  let shown = 0, totalInView = 0;
  for (const c of ST.challenges) {
    const card = els.get(c.id); if (!card) continue;
    const inView = !!c.archived === archived;
    if (inView) { totalInView++; totals.set(c.boardId, (totals.get(c.boardId) || 0) + 1); }
    let matches = inView && visibleBoards.has(c.boardId) && matchesContest(c);
    if (filtering && matches) {
      const content = query ? [c.title, c.contest, c.platformId, c.desc, c.url, c.flag, ...Object.values(c.extra || {}), ...(c.attachments || []).map(a => a.origName)].join('\n').toLowerCase() : '';
      matches = content.includes(query) && (!status || (status === 'running' ? isRunning(c) : status === 'attention' ? needsAttention(c) : displayStatus(c) === status));
    }
    const dialog = card.querySelector('.output-dialog[open]');
    if (dialog && !inView) dialog.close();
    matches ||= inView && !!dialog;
    card.hidden = !matches;
    if (matches) { shown++; shownByBoard.set(c.boardId, (shownByBoard.get(c.boardId) || 0) + 1); }
    if (matches && !c.archived && c.status === 'draft') drafts.add(c.boardId);
  }
  for (const col of document.querySelectorAll('#boards .col')) {
    const bid = col.dataset.bid, total = totals.get(bid) || 0, matches = shownByBoard.get(bid) || 0;
    col.hidden = !matches; // 空方向不占位,题目区只剩有题的分组
    col.querySelector('.ct').textContent = filtering ? matches + '/' + total : total;
    col.querySelector('.col-h .tbtn').hidden = !drafts.has(bid);
  }
  $('#filter-count').textContent = '显示 ' + shown + ' / ' + totalInView;
  $('#filter-empty').hidden = !filtering || shown > 0;
  $('#tasks-empty').hidden = filtering || shown > 0;
  $('#tasks-empty').textContent = archived ? '还没有归档题目' : '还没有当前题目 · 在「新建题目」中粘贴题名开始';
  $('#filter-clear').disabled = !filtering;
  document.querySelectorAll('#stats [data-stat-filter]').forEach(button => {
    const want = button.dataset.statFilter;
    button.classList.toggle('on', !archived && (want ? status === want : !status && !filtering));
  });
  const group = $('#contest-archive'), contest = selectedContest();
  group.hidden = !contest;
  group.textContent = archived ? '恢复整场比赛' : '归档整场比赛';
  group.title = '操作所选比赛全部' + (archived ? '已归档' : '当前') + '题目，不受搜索和状态筛选影响';
  group.disabled = group.getAttribute('aria-busy') === 'true' || !ST.challenges.some(c => c.contest === contest && !!c.archived === archived);
}
// 搜索即键即滤(几十题规模下每键全量过滤无感,防抖反而引入可感的结果延迟)
$('#report-close').onclick = () => $('#report-dialog').close();
$('#contest-report').onclick = () => {
  const rows = ST.challenges.filter(matchesContest);
  const sum = key => rows.reduce((n, c) => n + (c.failureCounts?.[key] || 0), 0);
  $('#report-title').textContent = '比赛复盘 · ' + ($('#task-contest').selectedOptions[0]?.textContent || '全部比赛');
  const lines = [
    `${rows.length} 道题（含归档） · 已解出 ${rows.filter(c => c.flag).length} · 待确认 ${rows.filter(c => displayStatus(c) === 'review').length}`,
    `派发失败 ${sum('dispatch')} 次 · 回合失败 ${sum('turn')} 次 · 工件回收失败 ${sum('pull')} 次`,
    '失败次数按每题最近 120 条事件统计，含已恢复的故障。', '',
  ];
  for (const c of rows) {
    const counts = c.failureCounts;
    const issues = [counts?.dispatch && `派发失败 ×${counts.dispatch}`, counts?.turn && `回合失败 ×${counts.turn}`,
      counts?.pull && `回收失败 ×${counts.pull}`, c.pendingAction?.kind === 'writeup' && c.pendingAction.status === 'failed' && 'WP 失败'];
    lines.push([c.title, CHIP_TXT[displayStatus(c)] || c.status, `${((c.solveMs || 0) / 60000).toFixed(1)} 分钟`, ...issues].filter(Boolean).join(' · '));
  }
  $('#report-content').textContent = lines.join('\n');
  $('#report-dialog').showModal();
};
$('#task-search').oninput = $('#task-status').onchange = applyTaskFilters;
$('#task-view').onchange = applyTaskFilters;
$('#task-contest').onchange = e => setCurrentContest(selectedContest() || '', !e.target.value, false);
$('#filter-clear').onclick = () => { $('#task-search').value = ''; $('#task-status').value = ''; applyTaskFilters(); };
document.querySelectorAll('#stats [data-stat-filter]').forEach(button => {
  button.onclick = () => {
    const want = button.dataset.statFilter;
    $('#task-view').value = 'active';
    $('#task-status').value = $('#task-status').value === want ? '' : want;
    setWorkspace('work');
    applyTaskFilters();
  };
});
$('#contest-archive').onclick = () => runAction($('#contest-archive'), async () => {
  const contest = selectedContest(); if (!contest) return;
  await archiveChallenges({ contest }, $('#task-view').value !== 'archived');
}).finally(applyTaskFilters);
document.addEventListener('keydown', e => {
  if (quizMode() || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat || document.querySelector('dialog[open]') || $('#drawer').classList.contains('open') || $('#boot').classList.contains('show')) return;
  if (matchesShortcut(e, 'search')) { e.preventDefault(); setWorkspace('work'); $('#task-search').focus(); return; }
  // Alt+1…9 直接切换录入题型(用 code,不受键盘布局影响)
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
    const board = entryBoards()[Number(e.code.slice(5)) - 1];
    if (board) { e.preventDefault(); selectComposerBoard(board.id); }
  }
  if (e.key === 'Escape' && document.activeElement === $('#task-search')) $('#filter-clear').click();
});

/* ---- 题目分组 ---- */
function syncBoards() {
  const box = $('#boards');
  const have = new Set([...box.querySelectorAll('.col')].map(x => x.dataset.bid));
  let previous = null;
  for (const b of boardsInOrder()) {
    if (!have.has(b.id)) box.append(buildCol(b));
    const col = box.querySelector(`.col[data-bid="${b.id}"]`);
    col.querySelector('.nm').textContent = b.name;
    col.querySelector('.col-h').setAttribute('aria-label', '展开或收起 ' + b.name);
    if (col.previousElementSibling !== previous) box.insertBefore(col, previous ? previous.nextElementSibling : box.firstElementChild);
    previous = col;
  }
  for (const col of [...box.querySelectorAll('.col')]) if (!ST.boards.some(b => b.id === col.dataset.bid)) col.remove();
  syncComposer();
  restoreOutputModal();
}
const boardsInOrder = () => [...ST.boards].sort((a, b) => a.order - b.order);
const entryBoards = () => ST ? boardsInOrder().filter(b => b.visible !== false) : [];
const isFileDrag = e => Array.from(e.dataTransfer?.types || []).includes('Files');
const clipboardFiles = e => [...(e.clipboardData?.items || [])].filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
function droppedFiles(transfer) {
  if (Array.from(transfer?.items || []).some(item => item.kind === 'file' && item.webkitGetAsEntry?.()?.isDirectory)) {
    toast('文件夹请先压缩为 ZIP，再拖入', 'err');
    return [];
  }
  return Array.from(transfer?.files || []);
}
function workspaceLabel() {
  const raw = String(ST?.config?.workspace || '').replace(/[\\/]+$/, '');
  return raw.split(/[\\/]/).pop() || '本机项目';
}
function dispatchBlock(id) {
  if (!id || id === 'local') return '';
  const ex = ST.executors?.find(e => e.id === id);
  if (ex?.restartRequired) return '配置变更待重启控制台';
  if (ex?.ok === false) return '远程执行器尚未就绪';
  return '';
}
function projectOptions() {
  return `<option value="local">${esc(workspaceLabel())}（本机 zcode）</option>` + (ST.config.executors || []).map(e =>
    `<option value="${esc(e.id)}">${esc(e.id)}（远程 ${esc(e.engines.join('/'))}）${dispatchBlock(e.id)}</option>`).join('');
}

