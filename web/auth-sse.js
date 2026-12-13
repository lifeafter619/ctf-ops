/* ================= 启动令牌 ================= */
function showBoot() {
  if (sse) sse.close(); streamConnected = false;
  document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
  if ($('#drawer').classList.contains('open')) closeDrawer();
  $('#boot').classList.add('show'); $('#boot-token').focus();
}
$('#boot-go').onclick = $('#boot-token').onkeydown = e => {
  if (e.type === 'keydown' && e.key !== 'Enter') return;
  const token = $('#boot-token').value.trim(), button = $('#boot-go');
  if (!token || button.disabled) return;
  return runAction(button, async () => {
    authVersion++;
    TOKEN = token;
    // An older request belongs to its original token; settle it before validating this submission.
    if (stateRequest) await stateRequest.catch(() => {});
    try {
      await fetchState(true); localStorage.setItem('ops-token', token);
      $('#boot').classList.remove('show'); connectSSE(); loadModels();
    } catch { toast('令牌无效', 'err'); }
  });
};

/* ================= SSE ================= */
let sse = null;
let streamConnected = false, streamFailed = false;
let startupError = '';
let flagHighlightWarning = '';
const DEFAULT_SHORTCUTS = { dispatch: 'Enter', save: 'Ctrl+S', nextField: 'Ctrl+Enter', search: 'Ctrl+K', feed: 'Enter', bulk: 'Ctrl+Enter' };
const shortcuts = () => ({ ...DEFAULT_SHORTCUTS, ...ST?.config?.shortcuts });
function pressedShortcut(event) {
  if (event.isComposing || event.keyCode === 229 || event.repeat) return '';
  const key = /^Key[A-Z]$/.test(event.code) ? event.code.slice(3) : /^Digit\d$/.test(event.code) ? event.code.slice(5)
    : event.key?.length === 1 ? event.key.toUpperCase() : event.key;
  if (!/^(Enter|F([1-9]|1\d|2[0-4])|[A-Z0-9])$/.test(key || '')) return '';
  return [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta', key].filter(Boolean).join('+');
}
const matchesShortcut = (event, action) => pressedShortcut(event) === shortcuts()[action];
function syncShortcutHints() {
  const keys = shortcuts();
  $('#composer [name=start]').title = keys.dispatch;
  $('#composer [name=go]').title = keys.save;
  $('#composer [name=bulk-go]').title = keys.bulk;
  $('#composer .entry-tip').textContent = `${keys.dispatch} 创建并开跑 · Shift+Enter 换行 · ${keys.nextField} 下一栏 · ${keys.save} 仅保存 · Alt+数字 切换题型。快捷键可在设置 → 系统中修改。`;
  $('#task-search').placeholder = '搜索题名、描述、地址、附件或 flag · ' + keys.search;
}
function updateHealth() {
  const ready = !!ST?.serverOk;
  $('#srv-dot').classList.toggle('ok', ready && streamConnected);
  $('#connection-label').textContent = !ready ? 'Agent 服务离线' : streamConnected ? '实时已连接' : '实时连接中';
  $('#srv-dot').title = $('#connection-label').textContent;
  const problems = (ST?.persistenceErrors || []).map(error => '状态保存失败，正在重试：' + error);
  for (const executor of ST?.executors || []) {
    if (executor.restartRequired) problems.push((executor.name || executor.id) + '：远程连接配置已保存，请重启控制台使其生效。');
    else if (executor.readiness?.ok === false && !executor.readiness.pending) problems.push((executor.name || executor.id) + '：' + readableError(executor.readiness.msg));
  }
  const failures = ST?.challenges?.filter(c => !c.archived && !isRunning(c) && modelFailure(c.alert)) || [];
  if (failures.length > 1) problems.push(`${failures.length} 道题模型请求失败，请检查服务连接，在「待处理」中继续原会话。`);
  const failedDispatch = ST?.challenges?.find(c => c.alert?.event === 'dispatch-failed');
  if (failedDispatch) problems.push(`「${failedDispatch.title}」派发失败：${readableError(failedDispatch.alert.note)}（卡片中可查看详情）`);
  problems.push(...(ST?.flagRegexWarnings || []));
  if (flagHighlightWarning) problems.push(flagHighlightWarning);
  if (startupError) problems.push('初始化失败：' + startupError);
  if (streamFailed) problems.push('实时连接已断开，正在自动重连；也可以点击重新连接');
  else if (ST && !ready) problems.push(ST.serverError || 'Agent 服务离线，控制台正在尝试恢复');
  $('#health').hidden = !problems.length;
  $('#health span').textContent = problems.join('；');
  $('#health-retry').textContent = streamFailed ? '重新连接' : '重新检查';
}
$('#health-retry').onclick = () => runAction($('#health-retry'), async () => {
  const token = TOKEN;
  try { await api('POST', '/api/diagnostics', {}); await fetchState(true); if (TOKEN === token && !streamConnected) connectSSE(); }
  catch (error) { startupError = error.message; updateHealth(); throw error; }
});
function connectSSE() {
  if (sse) sse.close();
  streamConnected = false; streamFailed = false; updateHealth();
  sse = new EventSource('/api/stream?token=' + linkAuth());
  sse.onopen = () => { streamConnected = true; streamFailed = false; updateHealth(); fetchStateSoon(); if (quizMode()) loadQuiz(); };
  sse.onerror = () => { streamConnected = false; streamFailed = true; updateHealth(); $('#connection-label').textContent = '连接已断开，自动重连'; fetchStateSoon(); };
  sse.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    try { handleSSE(m); } catch (e) { console.error('[sse]', m.type, e); }
  };
}
let statusSummaryFrame = 0, statusSummaryDirty = false;
function refreshStatusSummary() {
  if (document.hidden) updateStats(); // 后台标签页的提醒计数直接更新
  if (statusSummaryFrame) { statusSummaryDirty = true; return; }
  if (!document.hidden) updateStats(); // 首条事件保持同步,同帧后续事件合并
  statusSummaryFrame = requestAnimationFrame(() => {
    statusSummaryFrame = 0;
    if (statusSummaryDirty) updateStats();
    statusSummaryDirty = false; applyTaskFilters();
  });
}
function handleSSE(m) {
  if (m.type === 'quiz') { quizEvent(m); return; }
  const c = challengesById.get(m.challengeId);
  if (c && (m.type === 'status' || m.type === 'flag' || m.type === 'stall' || m.type === 'upload')) {
    liveRevisions.set(c.id, ++liveRevision);
    if (m.sessionId && m.sessionId !== c.sessionId) { c.sessionId = m.sessionId; c.flag = null; delete c._stallNotified; }
  }
  if (m.type === 'delta' && c) { beat(c.id, true); receiveDelta(c, m); }
  else if (m.type === 'alive') { if (c) beat(c.id); } // 只记时刻,显示由每秒一次的 updateBeat 统一刷新
  else if (m.type === 'upload') {
    if (c) { c.uploadProgress = m.data; refreshCardShell(c); }
    if (composer._createdChallenge === m.challengeId && composer._submitting) showComposerUpload(m.data);
  }
  else if (m.type === 'status' && c) {
    // 已关闭的提醒可能被关闭请求落地前的状态事件带回,不再重复提示
    const dismissed = m.alert && m.alert.t === c._dismissedT;
    const fresh = m.alert && m.alert.t !== c.alert?.t && !dismissed, wasRunning = isRunning(c);
    c.status = m.data; c.turnActive = m.active ?? m.data === 'running'; if (m.data !== 'queued') delete c.queuePos;
    if (!c.turnActive) delete c._stallNotified;
    if ('alert' in m && !dismissed) c.alert = m.alert;
    if (m.data === 'running' || (!c.turnActive && c.status !== 'running')) c.stall = null; // 服务端进入 running 即清除卡住
    if (!wasRunning && isRunning(c)) beat(c.id, true); // 新回合(解题或收尾)从头计时
    refreshCardShell(c); refreshStatusSummary(); fetchStateSoon();
    if (fresh && modelFailure(m.alert)) {
      updateHealth();
      if (!ST.challenges.some(other => other !== c && !other.archived && !isRunning(other) && modelFailure(other.alert))) notify(c, alertText(m.alert));
    } else if (fresh) notify(c, alertText(m.alert));
  }
  else if (m.type === 'stall' && c) {
    // 同一回合内同类卡住只提醒一次:事件间隔长于检测窗口时卡住会反复清除/重设
    const fresh = m.data && m.data.kind !== c.stall?.kind && !(c._stallNotified?.kind === m.data.kind && c._stallNotified.sid === c.sessionId && c._stallNotified.status === c.status);
    if (fresh) c._stallNotified = { kind: m.data.kind, sid: c.sessionId, status: c.status };
    c.stall = m.data; refreshCardShell(c); refreshStatusSummary();
    if (fresh) notify(c, stallText(m.data), 'warn');
  }
  else if (m.type === 'flag' && c) {
    c.flag = m.data; c.status = 'solved'; c.turnActive = m.active ?? c.turnActive;
    refreshCardShell(c); refreshStatusSummary(); fetchStateSoon();
  }
  else if (m.type === 'candidate' && c) {
    fetchStateSoon();
    if (!c.flag && !ignoredValues(c.id).has(m.value)) notify(c, '有待确认的 flag', 'ok');
  }
  else if (m.type === 'suspect' && c && !c.flag && !ignoredValues(c.id).has(m.data)) { termMark(c, 'sus', m.data); toast('疑似 flag [' + c.title + ']: ' + m.data); }
  else if (m.type === 'error' && c) toast(m.data, 'err');
  else if (m.type === 'refresh') fetchStateSoon();
}

