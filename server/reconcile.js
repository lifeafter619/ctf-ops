'use strict';
// 启动对账、断线恢复、卡住回合校正
// --- 启动对账与自愈 ---
async function reconcile(client = zc) {
  const zc = client;
  log('[reconcile] 开始对账', client.kind, store.challenges.filter(c => c.sessionId && ownsNativeSession(client, c)).length, '张有会话的卡片');
  for (const c of store.challenges) {
    if (c.status === 'running' && !c.sessionId && !starting.has(c.id)) setStatus(c, 'draft', 'dispatch-failed', '启动时会话初始化未完成，请重新派发');
  }
  // 设计§5.4:只对账 running/idle。solved/failed/interrupted 是终态,重启后死会话不应把它们改写
  // (重启必杀孤儿 app-server,全会话皆死,若纳入对账会把已解出的题回退成「已中断」)
  // 远程执行器的回合进程随控制台退出而死亡(ssh 子进程被杀,远程 CLI 收 SIGHUP):
  // 重启时运行中的回合标 interrupted(已验旗保留 solved);远程引擎支持 resume,续喂即可带着上下文恢复
  if (client.kind === 'zcode') reconcileRemote();
  if (zc.desktop) {
    nativeRecoveries++;
    try {
    for (const c of store.challenges) if (c.status === 'queued' && !queue.includes(c.id)) queue.push(c.id);
    const jobs = store.challenges.filter(c => c.sessionId && ownsNativeSession(client, c)
      && c.status !== 'draft' && !starting.has(c.id)
      && (!c.archived || c.status === 'running' || c.status === 'queued' || (!c.pendingAction?.completedAt && c.pendingAction?.sessionId === c.sessionId && c.pendingAction?.revision === c.verdictRevision && ['sending', 'sent', 'uncertain'].includes(c.pendingAction?.status))));
    // 在跑、排队和有后续指令在途的卡片先对账:历史题再多,也不让活着的回合排在它们后面等恢复跟踪
    const urgent = c => c.status === 'running' || c.status === 'queued' || (!c.pendingAction?.completedAt && c.pendingAction?.sessionId === c.sessionId && c.pendingAction?.revision === c.verdictRevision && ['sending', 'sent', 'uncertain'].includes(c.pendingAction?.status));
    jobs.sort((a, b) => urgent(b) - urgent(a));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
      while (next < jobs.length) {
        const c = jobs[next++], sid = c.sessionId, s = trackSession(c.sessionId, c);
        const same = () => challengeById(c.id) === c && c.sessionId === sid && sessions.get(sid) === s && !starting.has(c.id);
        s.turnOpen ||= c.status === 'running';
        if (s.turnOpen && (!s.monitor || s.connectionLost)) { const monitor = sessionMonitor(s); monitor.tools.clear(); monitor.incomplete = true; }
        const action = c.pendingAction;
        const sameAction = () => c.pendingAction === action && action?.sessionId === sid && action.revision === c.verdictRevision;
        if (sameAction() && action.kind === 'writeup' && ['sending', 'sent', 'uncertain'].includes(action.status) && !action.completedAt) s.turnPurpose = 'writeup';
        let generation = s.turnGeneration, eventCount = s.eventCount;
        try {
          try { await zc.subscribe(sid); }
          catch (error) {
            if (!isDeadSessionError(error, 'session/read')) throw error;
            const resumed = await zc.req('session/resume', { sessionId: sid, workspace: nativeWorkspace(c) });
            if (resumed.error) throw resumed.error;
            await zc.subscribe(sid, true);
          }
          delete s.connectionLost;
          generation = s.turnGeneration; eventCount = s.eventCount;
          let response = await zc.req('session/read', { sessionId: sid, contentProfile: 'index', messageLimit: 1 });
          if (response.error && isDeadSessionError(response.error, 'session/read')) {
            const resumed = await zc.req('session/resume', { sessionId: sid, workspace: nativeWorkspace(c) });
            if (resumed.error) throw resumed.error;
            await zc.subscribe(sid, true);
            response = await zc.req('session/read', { sessionId: sid, contentProfile: 'index', messageLimit: 1 });
          }
          if (response.error) throw response.error;
          if (!same()) continue;
          if (s.turnGeneration !== generation || s.eventCount !== eventCount) { startSolve(c, s); continue; }
          const snapshot = response.result;
          const active = snapshot?.session?.status === 'running' || !!snapshot?.runtime?.activeTurnId
            || !!snapshot?.projection?.activeToolCalls?.length || !!snapshot?.projection?.pendingPermissions?.length;
          if (!active && snapshot?.session?.status !== 'idle') throw new Error('原生回合状态未就绪');
          if (sameAction() && action.status === 'uncertain') {
            await reconcileActionDelivery(c);
            if (!same()) continue;
            if (s.turnGeneration !== generation || s.eventCount !== eventCount) { startSolve(c, s); continue; }
          }
          delete s.connectionLost; delete s.awaitingTurnStart;
          const unfinishedWriteup = sameAction() && action.kind === 'writeup' && action.status === 'sent' && !action.completedAt;
          const turnWasOpen = !!s.turnOpen, wasOpen = turnWasOpen || unfinishedWriteup;
          if (c.status === 'queued' && active) turnStarted(c);
          s.turnOpen = active; s.seenEventAt = now(); c._reconciledAt = now();
          if (!active) {
            s.turnPurpose = null;
            if (unfinishedWriteup) {
              const current = () => same() && sameAction() && action.status === 'sent' && !action.completedAt
                && s.turnGeneration === generation && s.eventCount === eventCount && !s.turnOpen;
              await recoverWriteupArtifact(c, action, current);
              if (!same() || !sameAction() || s.turnGeneration !== generation || s.eventCount !== eventCount) continue;
            }
          }
          const status = c.flag ? 'solved' : active && idleStatus(c) !== 'review' ? 'running' : idleStatus(c);
          // 状态、回合、提醒都没变的卡片(历史题的绝大多数)不重发状态:每条 status 事件会让所有页面重拉一次状态,并各写一次 meta.json、同步一次标题
          if (c.status === status && turnWasOpen === active && !c.alert) markReleasable(c);
          else if (c.status !== 'queued') setStatus(c, status);
          if (wasOpen && !active && c.remoteSession?.native && !unfinishedWriteup) pullRemoteArtifacts(c, remoteExecutors.get(executorIdOf(c)));
          if (active) startSolve(c, s);
          autoWriteup(c);
        } catch (error) {
          if (!same() || s.turnGeneration !== generation || s.eventCount !== eventCount) continue;
          pauseSolve(c); s.connectionLost = true;
          addTimeline(c, 'native-recovery-failed', error.message || String(error));
          if (c.status === 'queued') setStatus(c, queuedReturnStatus(c), 'dispatch-failed', '无法确认原会话状态，已暂停重新派发；请先在 zcode 核对原会话。' + (error.message || ''));
          saveChallenges();
        }
      }
    }));
    store._reconciledAt = now();
    } finally { nativeRecoveries--; pump(); }
    return;
  }
  const jobs = store.challenges.filter(c => (c.status === 'running' || c.status === 'idle') && c.sessionId && executorIdOf(c) === 'local');
  // 对账开始即计时:死会话最坏 3×15s 重试,任务多时单卡对账开始可能晚于 correctStaleRunning
  // 的 30s 首轮;不先盖章会被它按"对账后 120s 无事件"提前降级
  for (const c of jobs) c._reconciledAt = now();
  // 队列恢复
  for (const c of store.challenges) if (c.status === 'queued' && !queue.includes(c.id)) { queue.push(c.id); sseSend({ type: 'status', challengeId: c.id, data: 'queued' }); }
  // 4 路并发对账:死会话最坏 3 次重试×15s 超时+间隔,串行时 N 张卡能把恢复拖到分钟级;
  // zc.req 按 id 路由,subscribe 天然并发安全
  let job = 0;
  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
    while (job < jobs.length) {
      const c = jobs[job++];
      const sid = c.sessionId;
      if (challengeById(c.id) !== c || starting.has(c.id) || (c.status !== 'running' && c.status !== 'idle')) continue;
      const s = trackSession(sid, c);
      s.turnOpen = (c.status === 'running'); // Subscribe may deliver events before its response.
      const generation = s.turnGeneration;
      const stillCurrent = () => challengeById(c.id) === c && c.sessionId === sid && !starting.has(c.id)
        && sessions.get(sid) === s && s.turnGeneration === generation
        && (c.status === 'running' || c.status === 'idle');
      let alive = false;
      for (let i = 0; i < 3 && !alive && stillCurrent(); i++) {
        try { await zc.subscribe(sid); alive = true; }
        catch (e) { if (i < 2 && stillCurrent()) await new Promise(r => setTimeout(r, 2500)); }
      }
      if (!stillCurrent()) continue;
      if (alive) {
        c._reconciledAt = now();
      } else {
        s.turnOpen = false;
        setStatus(c, c.flag ? 'solved' : 'interrupted', 'reconcile-dead', '会话已不存在');
        flushLogBuf(c);
      }
    }
  }));
  store._reconciledAt = now(); // 对账完成盖章
  pump();
}
// 对账后 running 但长期无事件的卡片校正(回合早已结束或状态误标)。
// turnOpen=false 说明本地根本没有进行中的回合,turnCompleted 会提前返回,
// 必须直接落 idle,否则这张卡会永远停在 running。
let staleSweep = null;
function correctStaleRunning() {
  if (!store._reconciledAt) return Promise.resolve();
  if (!staleSweep) staleSweep = checkStaleRunning().finally(() => { staleSweep = null; });
  return staleSweep;
}
async function checkStaleRunning() {
  // 启动对账完成前一律不校正;之后新派发的卡片没有 _reconciledAt,由这道闸放行,
  // 否则丢失一次 turn.completed 的卡片会永久占住一个并发槽
  if (!store._reconciledAt) return;
  const cards = [...store.challenges];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, cards.length) }, async () => {
  while (next < cards.length) {
    const c = cards[next++];
    const s = sessions.get(c.sessionId);
    if (c.status !== 'running' && !(['solved', 'review'].includes(c.status) && s?.turnOpen)) continue;
    if (!isLocalExecutor(c) && !c.remoteSession?.native) continue; // Headless process close is authoritative.
    if (starting.has(c.id) || stopping.has(c.id)) continue;
    if (s && now() - s.seenEventAt <= 120000) continue;
    if (c._reconciledAt && now() - c._reconciledAt <= 120000) continue;
    if (challengeById(c.id) !== c) continue;
    if (s?.turnOpen) {
      if (s.checkingStale) continue;
      const client = desktopClientFor(c);
      const sid = c.sessionId, generation = s.turnGeneration, eventCount = s.eventCount;
      const stillCurrent = () => challengeById(c.id) === c && c.sessionId === sid && sessions.get(sid) === s
        && s.turnGeneration === generation && s.eventCount === eventCount && s.turnOpen && ['running', 'solved', 'review'].includes(c.status)
        && !starting.has(c.id) && !stopping.has(c.id);
      s.checkingStale = true;
      // Silence is normal during long tools; only the CLI can confirm a missing completion.
      const read = policy => client.req('session/read', { sessionId: sid, contentProfile: 'index', messageLimit: 1, ...policy }, 10000);
      // The cheap poll must not start a runtime; a refusal is confirmed with the normal policy before declaring the session dead.
      await read(client.desktop ? { runtimePolicy: 'existing-only' } : {}).then(r => r.error && client.desktop ? read({}) : r).then(r => {
        if (r.error) throw r.error;
        if (!stillCurrent()) return;
        delete s.connectionLost; // The session answered: a recovery that failed earlier no longer blocks stop or timing.
        if (r.result.projection?.pendingPermissions?.length) { setStall(c, s, 'permission'); return; }
        if (r.result?.session?.status !== 'idle' || r.result.runtime?.activeTurnId || r.result.projection?.activeToolCalls?.length) {
          if (now() - s.seenEventAt > STALL_SILENT_MS) setStall(c, s, 'silent');
          return;
        }
        c._reconciledAt = 0;
        delete s.awaitingTurnStart;
        turnCompleted(c, null);
      }).catch(e => {
        if (!stillCurrent()) return;
        if (isDeadSessionError(e, 'session/read')) { markSessionDead(c); pump(); }
        // 状态读不出来(远程项目断开、桌面繁忙)同样提醒:否则这张卡一直「运行中」,既没有输出也没有任何提示
        // 桌面整个断开时不逐卡提醒:顶部状态栏已经在报连接问题
        else if (!client.down && now() - s.seenEventAt > STALL_SILENT_MS) setStall(c, s, 'silent');
      }).finally(() => { s.checkingStale = false; });
    } else {
      c._reconciledAt = 0;
      setStatus(c, idleStatus(c), 'turn-completed');
      autoWriteup(c);
      pump();
    }
  }
  }));
}
setInterval(() => { sweepObservation(); correctStaleRunning(); }, 30000);

// app-server 进程死亡 → local 会话随之死亡(远程执行器的会话跑在各自 ssh 进程里,不受影响)
zc.onDeath = () => {
  for (const c of store.challenges) {
    if (executorIdOf(c) !== 'local') continue;
    pauseSolve(c);
    if (c.status === 'queued' && c.sessionId) {
      c.queuedFrom = c.flag ? 'solved' : 'interrupted';
      saveChallenges();
    }
    if (['running', 'idle', 'review', 'solved'].includes(c.status)) setStatus(c, c.flag ? 'solved' : idleStatus(c) === 'review' ? 'review' : 'interrupted', 'proc-dead', 'app-server 进程退出');
  }
  flushAllLogs(true);
  for (const [sid, s] of sessions) {
    if (s.executorId && s.executorId !== 'local') continue;
    if (s.logBuf) s.turnOpen = false; else releaseSession(sid, challengeById(s.challengeId));
  }
  precheckCache.key = ''; precheckCache.epoch++; precheckCache.pending.clear();
  // _spawnProc resumes the queue directly after recovery.
};
