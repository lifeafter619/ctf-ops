'use strict';
// 派发、远程回合、续喂、停止
// --- 派发链路: create → subscribe → setModel → setMode → send → indexer ---
// 派发预检结果缓存:批量逐题派发时每题都现打一次 testModelConnectivity(1-3s),
// 同 provider/model 60s 内复用成功结论;失败不缓存,下一题仍现查
const precheckCache = { key: '', at: 0, epoch: 0, pending: new Map() };
async function precheckModel(c) {
  const zc = desktopClientFor(c);
  if (zc.desktop) return { ok: true, skipped: true }; // Native send validates the selection; avoid an extra model generation before it.
  if (executorIdOf(c) !== 'local') return { ok: true }; // provider 预检是 zcode app-server 专属;远程引擎用 ssh 探活
  const m = requestModel(c);
  const workspace = c.workspace || store.config.workspace;
  const key = JSON.stringify([workspace, m.providerId, m.modelId]);
  if (precheckCache.key === key && now() - precheckCache.at < 60000) return { ok: true, cached: true };
  if (precheckCache.pending.has(key)) return precheckCache.pending.get(key);
  const epoch = precheckCache.epoch;
  const probe = (async () => {
  try {
    // 实测(2026-10-31):该方法的 params 形状是 { workspace:{workspacePath,workspaceKey}, selection:{providerId,modelId} },
    // 成功返回 {success:true};不带 workspace 会被 -32602 拒掉导致预检永远被静默跳过
    const r = await zc.req('provider/testModelConnectivity', {
      workspace: { workspacePath: workspace, workspaceKey: workspace },
      selection: { providerId: m.providerId, modelId: m.modelId },
    }, 12000);
    const res = r.result || {};
    if (r.error) return { ok: false, msg: '模型连通性预检失败: ' + (r.error.message || r.error.code) };
    if (res.success === false || res.ok === false || res.connected === false || res.reachable === false)
      return { ok: false, msg: '模型连通性预检失败' + (res.message ? ': ' + res.message : '') };
    if (epoch === precheckCache.epoch) { precheckCache.key = key; precheckCache.at = now(); }
    return { ok: true };
  } catch (e) { return { ok: true, skipped: true }; } // 方法不可用/超时 → 提示不阻断
  })();
  precheckCache.pending.set(key, probe);
  try { return await probe; }
  finally { if (precheckCache.pending.get(key) === probe) precheckCache.pending.delete(key); }
}

// rctx:远程执行器渲染上下文(题目录/根规则/附件全是远程绝对路径);缺省=本机路径
function remotePromptCtx(ex, c) {
  const dir = ex.remoteDir(c);
  return {
    dir, root: ex.cfg.remoteRoot,
    ruleFile: dir + '/AGENTS.md',
    attachments: (c.attachments && c.attachments.length)
      ? c.attachments.map(a => `- ${dir}/${path.basename(a.diskPath)}`).join('\n') : '（本题无附件）',
  };
}
function renderPrompt(c, rctx) {
  const board = boardById(c.boardId);
  const variants = (store.templates.byBoard && store.templates.byBoard[c.boardId]) || [];
  const v = variants.find(x => x.id === c.variantId) || variants[0];
  const map = {
    ...((c.extra && typeof c.extra === 'object') ? c.extra : {}),
    ...(c.preparation && c.approval?.phase === 'analysis' ? { target: '' } : {}),
    '题名': c.title, '分类': board ? board.name : c.boardId, '描述': c.desc || '',
    '题目URL': c.url || '',
    '题目录': rctx ? rctx.dir : challengeDir(c),
    '项目根目录': rctx ? rctx.root : ROOT,
    '根规则': rctx ? rctx.ruleFile : path.join(ROOT, 'AGENTS.md'),
    '附件清单': rctx ? rctx.attachments : (c.attachments && c.attachments.length)
      ? c.attachments.map(a => '- ' + path.join(challengeDir(c), path.basename(a.diskPath))).join('\n') : '（本题无附件）',
    '模式': requestMode(c), '工作区': rctx ? rctx.root : c.workspace || store.config.workspace,
  };
  const render = s => String(s || '').replace(/\{\{([^}]+)\}\}/g, (_, k) => {
    const key = String(k).trim();
    const v = Object.hasOwn(map, key) ? map[key] : undefined;
    return v == null ? '' : String(v);
  });
  let global = store.templates.global;
  if (rctx) global = String(global)
    .replace('先读取 {{根规则}} 和 {{项目根目录}}/brain/prompt-modules/root/00-decision-quick.md。', '先读取已同步并校验的 {{根规则}}；该文件包含完整远程规则。')
    .replace('按真实证据选择分类模块；不要全量加载知识库。', '按真实证据选择本题方法；不读取本机分类模块。')
    .replace('优先 native Windows 工具；WSL 仅在操作员明确要求时使用。', '使用远端已安装的 Linux 工具；不套用本机 Windows 路径和命令。');
  let out = render(global);
  if (rctx) out = `远程 Linux 项目根目录：${rctx.root}\n本题规则绝对路径：${rctx.ruleFile}\n本题工件绝对路径：${rctx.dir}/artifacts/\n项目根目录与本题目录不同，所有文件操作明确指定本题绝对路径。\n\n` + out;
  if (!out.includes(SEARCH_POLICY)) out = SEARCH_POLICY + '\n\n' + out;
  if (v && v.body && String(v.body).trim()) out += '\n\n---\n\n' + render(rctx ? v.body.replace('切对应分类模块', '按对应题型方法分析') : v.body);
  const environment = linuxHosts.linuxPrompt(store.config.linux, c);
  if (environment) out += '\n\n---\n\n' + environment;
  return (out + preparationPrompt(c) + explorationPrompt(c)).toWellFormed(); // 半个表情(孤立代理项,旧数据里可能残留)一旦发出去,模型接口会拒收整条请求
}

const modelKey = model => JSON.stringify([model.providerId, model.modelId, model.reasoningLevel || 'high']);
const modelSelection = model => ({ providerId: model.providerId, modelId: model.modelId, options: { reasoningLevel: model.reasoningLevel || 'high' } });
const currentReadiness = (ex, client = zc) => client.down
  ? { ok: false, msg: client.error || `${client.kind} 桌面未连接，请恢复连接后重新检查。`, code: 'PROC_DOWN', checkedAt: ex?.readiness?.checkedAt,
    ...(ex?.retryUntil > now() ? { pending: true } : {}) }
  : ex?.readiness;
async function checkNativeReadiness(c = { executor: 'local' }, workspace) {
  const id = executorIdOf(c), client = desktopClientFor(c);
  const ex = isLocalExecutorId(id) ? client : remoteExecutors.get(id);
  const checkedConfig = store.config, checkedDesktop = client.desktop;
  let result;
  try {
    if (!isLocalExecutorId(id) && executorRestartRequired(id)) throw Object.assign(new Error('远程连接配置已保存但尚未生效，请重启控制台后重新检查。'), { code: 'EXECUTOR_RESTART_REQUIRED' });
    if (!client.desktop || client.down) throw Object.assign(new Error(client.error || `尚未连接 ${client.kind} 桌面。`), { code: 'PROC_DOWN' });
    const response = await client.req('workspace/check', { workspace: workspace || nativeWorkspace(c), model: modelSelection(requestModel(c)) }, 15000);
    if (response.error) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    if (response.result?.ok !== true) throw new Error('桌面未返回有效的检查结果，请更新并重启控制台。');
    result = { ...response.result, checkedAt: now(), msg: '项目和模型设置已核对；尚未测试模型实际回复。' };
  } catch (error) { result = { ok: false, checkedAt: now(), msg: error.message || String(error), code: error.code }; }
  if (store.config !== checkedConfig || client.desktop !== checkedDesktop) return { ok: false, msg: '配置或桌面连接已改变，请重新检查。',
    code: result.code || (client.down ? 'PROC_DOWN' : undefined) };
  // 暂时性失败(桌面未连、远程项目还在加载)按"重试中"处理:每次失败把宽限滚动顺延,
  // 直到成功或整段连续失败用满 5 分钟;成功后宽限刷新,之后的短暂抖动同样自动恢复
  if (ex) {
    if (!c.id) {
      if (result.ok) { ex.retryUntil = now() + 300000; ex.retryStreakStart = 0; }
      else if (['PROC_DOWN', 'REMOTE_PROJECT_NOT_READY', 'ZCODE_REMOTE_WORKSPACE_DISCONNECTED'].includes(result.code)) {
        ex.retryStreakStart ||= now();
        if (now() < Math.min(ex.retryUntil, ex.retryStreakStart + 300000)) {
          ex.retryUntil = Math.min(now() + 60000, ex.retryStreakStart + 300000);
          result.pending = true;
        }
      }
    }
    // Card overrides and older workspaces must not change the diagnostic for the saved defaults.
    if (!c.id) ex.readiness = result;
  }
  sseSend({ type: 'refresh' });
  return result;
}
// Returns the settings the runtime accepted; warm native continuations reuse them instead of reading before each send.
async function configureSession(sessionId, model, mode, current, settings, client = zc) {
  const zc = client;
  const plain = { providerId: model.providerId, modelId: model.modelId };
  let selection = modelSelection(model);
  const actual = settings?.model?.current;
  const sameModel = actual?.providerId === model.providerId && actual?.modelId === model.modelId
    && actual?.options?.reasoningLevel === selection.options.reasoningLevel;
  // Setters must settle before releasing the slot, including after a failure or stop.
  const results = await Promise.allSettled([
    (async () => {
      if (sameModel) return;
      let r = await zc.req('session/setModel', { sessionId, model: selection });
      if (r.error && !zc.desktop && current()) { selection = plain; r = await zc.req('session/setModel', { sessionId, model: selection }); }
      if (r.error) throw Object.assign(new Error(r.error.message || String(r.error.code)), { code: r.error.code, rpcMethod: 'session/setModel' });
    })(),
    settings?.mode?.current === (mode || 'yolo') ? Promise.resolve() : zc.req('session/setMode', { sessionId, mode: mode || 'yolo' }).then(r => {
      if (r.error) throw Object.assign(new Error(r.error.message || String(r.error.code)), { code: r.error.code, rpcMethod: 'session/setMode' });
    }),
  ]);
  const failed = results.find(r => r.status === 'rejected');
  if (failed) throw Object.assign(new Error(failed.reason?.message || String(failed.reason)),
    { code: failed.reason?.code, status: failed.reason?.status, rpcMethod: failed.reason?.rpcMethod || 'session/configure' });
  return { desktop: zc.desktop, key: modelKey(model), selection, mode: mode || 'yolo' };
}

async function startSession(c) {
  assertPrepared(c);
  const zc = desktopClientFor(c);
  const ex = resolveExecutor(c);
  const remoteZcode = ex !== zc && ex.engineOf(c) === 'zcode';
  if (remoteZcode && !zc.desktop && zc.down) throw httpError(503, 'zcode 桌面未连接，请先恢复桌面连接再派发远程项目。');
  if (ex !== zc && !zc.desktop) return startRemoteSession(c, ex);
  if (isLocalExecutor(c) && zc.kind !== 'zcode' && (!zc.desktop || zc.down)) throw httpError(503, zc.error || `${zc.kind} 桌面未连接，请先启动对应桌面再派发。`);
  const desktop = zc.desktop, native = !!desktop;
  const previous = { sessionId: c.sessionId, sessionDir: c.sessionDir, nativeSession: c.nativeSession, status: c.status, flag: c.flag, dispatchedAt: c.dispatchedAt, wpFed: c.wpFed,
    pendingAction: c.pendingAction, verdictRevision: c.verdictRevision, solveMs: c.solveMs, solveStartedAt: c.solveStartedAt, remoteSession: c.remoteSession, approval: c.approval, approvalSentAt: c.approval?.sentAt, flaggedAt: c.flaggedAt };
  const unchanged = captureTurnGuard(c);
  dispatches.add(c.id);
  starting.add(c.id); // Reserve a slot without overwriting the last durable session.
  sseSend({ type: 'refresh' });
  let sid, sendAttempted = false;
  try {
    // 远程运行时未就绪由下面的 checkNativeReadiness 现查现拒(派发成功后桌面不产事件会静默挂 16+ 分钟,
    // 2026-11 决赛-ColdChain 实测)。不看 ex.readiness 的缓存结论:它最多旧一分钟,桌面刚恢复时会把排队的题误拒出队列
    if (c.preparation) { await verifyPreparationFiles(c); assertPrepared(c); }
    checkedTaskDir(c, true);
    const workspace = nativeWorkspace({ ...c, remoteSession: null });
    const m = requestModel(c);
    if (native) {
      const readiness = await checkNativeReadiness({ ...c, model: m }, workspace);
      if (!readiness.ok) throw httpError(409, readiness.msg, { code: readiness.code });
      if (readiness.workspaceIdentity) workspace.workspaceIdentity = readiness.workspaceIdentity;
      if (readiness.workspacePath) workspace.workspacePath = readiness.workspacePath;
    }
    if (ex !== zc) { if (artifactPulls.has(c.id)) await artifactPulls.get(c.id); await ex.prepareWorkspace(c); }
    if (native && (zc.desktop !== desktop || zc.down)) throw httpError(409, '桌面连接已改变，本次消息尚未发送，请重新派发。', { code: zc.down ? 'PROC_DOWN' : undefined });
    // Like the desktop's own creation, carry the initial model and mode so the snapshot usually needs no setter round trips.
    const initial = native ? { model: modelSelection(m), thoughtLevel: m.reasoningLevel || 'high', mode: requestMode(c), title: c.title } : {};
    assertPrepared(c);
    const r = await zc.req('session/create', { workspace, ...initial }, 30000);
    if (r.error) throw Object.assign(new Error('session/create: ' + (r.error.message || r.error.code)), { code: r.error.code });
    sid = r.result && r.result.session && r.result.session.sessionId;
    const traceId = (r.result && r.result.session && r.result.session.traceId) || '';
    if (!sid) throw new Error('session/create 未返回 sessionId');
    if (!unchanged()) throw httpError(409, '原会话已出现新回合，取消重新派发');
    const [, applied] = await Promise.all([
      zc.subscribe(sid),
      configureSession(sid, m, requestMode(c), unchanged, native ? r.result?.settings : undefined, zc),
    ]);

    if (!unchanged()) throw httpError(409, '原会话已出现新回合，取消重新派发');
    if (c.preparation) await verifyPreparationFiles(c);
    assertPrepared(c);
    const prompt = ex === zc ? renderPrompt(c) : renderPrompt(c, remotePromptCtx(ex, c)) + REMOTE_PROMPT_APPENDIX;
    resetWorkflow(c);
    c.sessionId = sid; c.sessionDir = c.dir; c.nativeSession = native;
    if (ex !== zc) c.remoteSession = { id: sid, executor: ex.id, engine: 'zcode', dir: c.dir, root: ex.cfg.remoteRoot, native: true,
      workspace: { ...workspace, ...r.result.workspace } };
    const s = trackSession(sid, c);
    s.unpersisted = true;
    if (native) s.nativeSettings = applied;
    s.turnGeneration = (s.turnGeneration || 0) + 1;
    s.turnOpen = true;
    const qi = queue.indexOf(c.id); if (qi >= 0) queue.splice(qi, 1);
    setStatus(c, 'running');
    armStartupWatch(c);
    const line = previous.sessionId ? '\n↻ 重新派发，新会话已建立…\n' : '\n⏳ 会话已建立，模型连接中…\n';
    pushLine(c, line);
    let se, sendError;
    // Native work survives this process: its new identity must be recoverable before admission.
    if (native && !store._save('challenges.json', store.challenges)) throw httpError(507, '无法保存原生会话身份，本次消息尚未发送；请检查磁盘后重试');
    markPreparationSent(c);
    sendAttempted = true;
    try { se = await zc.req('session/send', { sessionId: sid, content: prompt }); }
    catch (e) {
      // Output proves delivery even if the acknowledgement times out.
      if (c.sessionId === sid && c.flag && zc.down) sendError = e;
      else {
        if (e.code !== 'TIMEOUT' || !s.eventCount || c.sessionId !== sid || zc.down) throw e;
        addTimeline(c, 'dispatch-send-timeout', '发送确认超时，已收到本轮事件，保留会话');
      }
    }
    if (se?.error) throw Object.assign(new Error('session/send: ' + (se.error.message || se.error.code)), { code: se.error.code });

    const old = previous.sessionId;
    // 旧会话重派后不会再发事件,热路径索引必须即时清,否则每个会话泄漏一条
    if (old && old !== sid) { sidIndex.delete(old); indexer.forgetNativeTitle(old); zc.desktop?.forget?.(old)?.catch(e => log('[zc] 旧订阅清理失败:', e.message)); }
    c.dispatchedAt = now();
    if (old) { flushLogBuf(c, old, true); if (!sessions.get(old)?.logBuf) sessions.delete(old); }
    addTimeline(c, old ? 'redispatched' : 'dispatched', old ? `旧会话 ${old}` : '');
    const modelLabel = `${m.providerId}/${m.modelId}`;
    indexer.insertTask(c, sid, traceId, modelLabel, m);
    indexer.updateTask(c);
    mirrorMeta(c);
    sseSend({ type: 'refresh' });
    saveChallenges();
    log(`[dispatch] ${c.title} → ${sid} (${modelLabel})`);
    if (sendError) throw sendError;
  } catch (e) {
    if (native && sendAttempted && sid === c.sessionId && ['TIMEOUT', 'PROC_DOWN', 'PROC_DEAD', 'WRITE', 'CDP_ERROR', 'ZCODE_REMOTE_WORKSPACE_DISCONNECTED'].includes(e.code)) {
      // Native work survives transport loss. Keep its identity until the runtime confirms the outcome.
      const s = sessions.get(sid);
      if (s) s.connectionLost = zc.down || e.code === 'ZCODE_REMOTE_WORKSPACE_DISCONNECTED';
      if (s?.connectionLost) pauseSolve(c);
      c.dispatchedAt = now();
      if (previous.sessionId && previous.sessionId !== sid) {
        sidIndex.delete(previous.sessionId); indexer.forgetNativeTitle(previous.sessionId);
        flushLogBuf(c, previous.sessionId, true);
        if (!sessions.get(previous.sessionId)?.logBuf) sessions.delete(previous.sessionId);
        zc.desktop?.forget?.(previous.sessionId)?.catch(error => log('[zc] 旧订阅清理失败:', error.message));
      }
      addTimeline(c, 'dispatch-uncertain', '发送确认丢失，保留原生会话等待核对，不会自动重发');
      mirrorMeta(c); saveChallenges();
      throw httpError(502, '发送确认丢失，已保留原生会话；请先核对或停止当前回合，避免重复发送', { deliveryUncertain: true });
    }
    if (sid && c.sessionId === sid && c.flag && zc.down) {
      const s = sessions.get(sid); if (s) s.turnOpen = false;
      setStatus(c, 'solved', 'dispatch-failed', '服务断开，保留已验证 flag');
      flushLogBuf(c, sid, true);
      throw e;
    }
    if (sid) {
      indexer.forgetNativeTitle(sid);
      flushLogBuf(c, sid, true);
      if (!sessions.get(sid)?.logBuf) sessions.delete(sid);
      try { await zc.req('session/stop', { sessionId: sid }, 10000); } catch {}
      zc.desktop?.forget?.(sid)?.catch(error => log('[zc] 订阅清理失败:', error.message));
    }
    const keepExternal = c.sessionId === previous.sessionId && !unchanged();
    // BUSY means the desktop refused before sending; a queued card waits for the connection to drain instead of failing.
    const busy = e?.code === 'BUSY' && !sendAttempted;
    const retryQueued = previous.status === 'queued' && !sendAttempted && !keepExternal && (busy || zc.down
      && (e?.code === 'PROC_DEAD' || e?.code === 'PROC_DOWN' || e?.code === 'WRITE'));
    if (busy) {
      const until = desktopBusyUntil = now() + 1000;
      setTimeout(() => {
        // The elapsed timer releases its own pause even if the wall clock lags behind it.
        if (desktopBusyUntil === until) desktopBusyUntil = 0;
        pump();
      }, 1000);
    }
    if (!keepExternal) Object.assign(c, previous);
    if (sendAttempted && e?.code === -32602 && !keepExternal && c.approval?.key === previous.approval?.key) {
      const rejectedAt = c.approval.sentAt;
      if (previous.approvalSentAt === undefined) delete c.approval.sentAt; else c.approval.sentAt = previous.approvalSentAt;
      if (!store._save('challenges.json', store.challenges)) c.approval.sentAt = rejectedAt;
    }
    if (c.status === 'queued' && !retryQueued) c.status = queuedReturnStatus(c);
    if (zc.down && (c.status === 'running' || c.status === 'idle')) c.status = 'interrupted';
    if (retryQueued) {
      setStatus(c, 'queued', 'dispatch-retry', e.message || e.code);
    } else {
      setStatus(c, c.status, 'dispatch-failed', e.message || e.code);
    }
    if (native && sid) store._save('challenges.json', store.challenges);
    throw e;
  } finally {
    starting.delete(c.id);
    dispatches.delete(c.id);
    if (c.status !== 'queued') { const qi = queue.indexOf(c.id); if (qi >= 0) queue.splice(qi, 1); }
    sseSend({ type: 'refresh' });
    if (sid && c.sessionId === sid && c.status === 'solved') autoWriteup(c);
    pump();
  }
}

// --- 远程回合(headless CLI):事件解析 → 派发/续喂/停止 ---
// stream-json(claude)/exec --json(codex)的事件翻译层;与 zc.notifyHandler 等价,
// 下游 appendDelta/turnStarted/turnCompleted/flag 窗口/日志落盘全部复用。
function parseCliStreamLine(run, c, line) {
  let j; try { j = JSON.parse(line); } catch { return; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return;
  if (run.engine === 'claude') {
    if (j.type === 'system' && j.subtype === 'init' && typeof j.session_id === 'string') run.remoteSid = j.session_id;
    if (j.type === 'assistant' && j.message && Array.isArray(j.message.content)) {
      for (const part of j.message.content) {
        if (part && part.type === 'text' && typeof part.text === 'string' && part.text) appendDelta(c, part.text + '\n', j.message.id || rid(6));
      }
    }
    // result 事件的 result 字段是末条 assistant 的重复,不追加;session_id 兜底捕获
    if (j.type === 'result' && typeof j.session_id === 'string') run.remoteSid = j.session_id;
  } else if (run.engine === 'codex') {
    if (j.type === 'thread.started' && typeof j.thread_id === 'string') run.remoteSid = j.thread_id;
    // 事件形状以 M3 探针实测为准,先按公开形状兜底:item.completed(agent_message)
    if (j.type === 'item.completed' && j.item && j.item.type === 'agent_message' && typeof j.item.text === 'string' && j.item.text)
      appendDelta(c, j.item.text + '\n', j.item.id || rid(6));
    if (typeof j.session_id === 'string') run.remoteSid = j.session_id;
  } else if (run.engine === 'zcode') {
    if (j.type === 'session' && typeof j.session_id === 'string' && /^sess_[A-Za-z0-9_-]+$/.test(j.session_id)) run.remoteSid = j.session_id;
    if (j.type === 'text' && typeof j.text === 'string') appendDelta(c, j.text);
  }
  if (run.remoteSid && c.remoteSession?.id !== run.remoteSid) {
    c.remoteSession.id = run.remoteSid;
    const s = sessions.get(c.sessionId);
    if (s) s.remoteSid = run.remoteSid;
    saveChallenges();
  }
}

function watchRemoteRun(c, ex, run) {
  ex.runs.set(c.id, run);
  run.buf = '';
  run.proc.stdout.setEncoding('utf8');
  run.proc.stdout.on('data', d => {
    if (ex.runs.get(c.id) !== run) return;
    run.buf += d;
    // 与 zcclient 同款:offset 一次扫描,循环后整体 slice,逐行 slice 是 O(n²) 拷贝
    let pos = 0, i;
    while ((i = run.buf.indexOf('\n', pos)) >= 0) {
      const line = run.buf.slice(pos, i); pos = i + 1;
      if (line.trim()) { touchSession(c.sessionId); parseCliStreamLine(run, c, line); }
    }
    if (pos) run.buf = run.buf.length > pos ? run.buf.slice(pos) : '';
    if (run.buf.length > 4 * 1024 * 1024) run.buf = run.buf.slice(-65536); // 单行爆量保护
  });
  let errTail = '';
  run.proc.stderr.setEncoding('utf8');
  run.proc.stderr.on('data', d => { errTail = (errTail + d).slice(-4000); });
  const fail = (msg) => {
    if (ex.runs.get(c.id) !== run) return;
    ex.runs.delete(c.id);
    try { run.proc.kill(); } catch {}
    const s = sessions.get(c.sessionId);
    if (s) s.turnOpen = false;
    pushLine(c, `\n⚠ 远程回合进程失败: ${msg}\n`);
    appendDelta(c, '\n');
    setStatus(c, c.flag ? 'solved' : 'interrupted', 'remote-proc-error', clipText(msg, 160));
    flushLogBuf(c); pump();
  };
  run.proc.on('error', e => fail('ssh 启动失败: ' + (e.message || e)));
  for (const stream of [run.proc.stdin, run.proc.stdout, run.proc.stderr])
    stream.on('error', e => fail('ssh 流错误: ' + (e.message || e)));
  run.proc.on('close', (code, sig) => {
    if (ex.runs.get(c.id) !== run) return; // stop/重派发已接管,不重复收尾
    ex.runs.delete(c.id);
    if (run.buf.trim()) { touchSession(c.sessionId); parseCliStreamLine(run, c, run.buf); } // 末行无换行兜底
    const s = sessions.get(c.sessionId);
    if (s && run.remoteSid) {
      s.remoteSid = run.remoteSid;
    }
    if (code !== 0 || sig) {
      pushLine(c, `\n⚠ 引擎进程退出(码 ${code ?? sig})${errTail.trim() ? ': ' + errTail.trim().split('\n').slice(-2).join(' | ') : ''}\n`);
      setStatus(c, c.flag ? 'solved' : 'interrupted', 'remote-exit-error', clipTail(errTail.trim(), 160));
    }
    // Reserve the pull before turnCompleted can start an automatic follow-up.
    pullRemoteArtifacts(c, ex);
    turnCompleted(c, null);
  });
  // Keep stdin open: the supervisor treats its EOF as cancellation, while the CLI receives a complete prompt.
  try { run.proc.stdin.write(JSON.stringify(run.prompt) + '\n'); } catch (e) { fail(e.message); throw e; }
}

function pullRemoteArtifacts(c, ex) {
  if (!ex || artifactPulls.has(c.id)) return artifactPulls.get(c.id);
  const sid = c.sessionId;
  const current = () => challengeById(c.id) === c && c.sessionId === sid;
  const pulling = Promise.resolve(uploads.get(c.id)).then(() => { assertRemoteSessionRoute(c, ex.cfg); return ex.pullArtifacts(c); })
    .then(note => { if (current()) { addTimeline(c, 'artifacts-pulled', note ? clipText(`${ex.id}，${note}`, 160) : ex.id); saveChallenges(); } })
    .catch(e => { if (current()) { addTimeline(c, 'artifacts-pull-failed', clipText(String(e.message || e.code || e), 160)); saveChallenges(); } })
    .finally(() => { if (artifactPulls.get(c.id) === pulling) artifactPulls.delete(c.id); });
  artifactPulls.set(c.id, pulling);
  return pulling;
}

const REMOTE_PROMPT_APPENDIX = `

---
远程执行环境说明:本回合跑在 Linux 执行器上；原生项目根目录不是题目录。
使用开头给出的本题规则和工件绝对路径；本题 AGENTS.md 已在发送提示词前同步校验，包含完整规则。
本机 brain 模块不属于远端依赖，不尝试探测这些本机路径。
这是 zcode 原生远程项目，由 zcode 管理会话；与另行分配的 SSH Linux 工具机不同，不做通用环境能力扫描。
所有写入（临时文件、缓存、虚拟环境、依赖）必须在本题目录内；禁止全局安装或 pip install --user。优先使用已有工具，缺少能力时报告具体缺口。`;

async function startRemoteSession(c, ex) {
  assertPrepared(c);
  const previous = { sessionId: c.sessionId, nativeSession: c.nativeSession, status: c.status, flag: c.flag, dispatchedAt: c.dispatchedAt, wpFed: c.wpFed, engine: c.engine, remoteSession: c.remoteSession,
    pendingAction: c.pendingAction, verdictRevision: c.verdictRevision, solveMs: c.solveMs, solveStartedAt: c.solveStartedAt, flaggedAt: c.flaggedAt };
  const unchanged = captureTurnGuard(c);
  dispatches.add(c.id);
  starting.add(c.id);
  sseSend({ type: 'refresh' });
  try {
    if (ex.down) throw httpError(503, `远程执行器 ${ex.id} 的 SSH 探活失败：${ex.error || '请先在设置里探活'}`);
    ex.checkEngine(c);
    if (c.preparation) { await verifyPreparationFiles(c); assertPrepared(c); }
    checkedTaskDir(c, true);
    const engine = ex.engineOf(c);
    if (artifactPulls.has(c.id)) await artifactPulls.get(c.id);
    await ex.prepareWorkspace(c); // ssh/tar 失败直接 throw(工作区没就绪不建会话)
    if (!unchanged()) throw httpError(409, '原会话已出现新回合，取消重新派发');
    if (c.preparation) { await verifyPreparationFiles(c); assertPrepared(c); }
    const sid = 'r_' + rid(12);
    const prompt = renderPrompt(c, remotePromptCtx(ex, c)) + REMOTE_PROMPT_APPENDIX;
    resetWorkflow(c);
    c.sessionId = sid; c.engine = engine; c.nativeSession = false;
    c.remoteSession = { id: null, executor: ex.id, engine, dir: c.dir, root: ex.cfg.remoteRoot };
    const s = trackSession(sid, c);
    s.remoteSid = null; s.executorId = ex.id;
    s.turnGeneration = (s.turnGeneration || 0) + 1;
    s.turnOpen = true;
    const qi = queue.indexOf(c.id); if (qi >= 0) queue.splice(qi, 1);
    setStatus(c, 'running');
    armStartupWatch(c);
    pushLine(c, (previous.sessionId ? '\n↻ 重新派发' : '\n⏳') + ` 远程执行器 ${ex.id}(${engine})回合进程启动中…\n`);
    markPreparationSent(c);
    const spawned = await ex.spawnTurn(c, prompt);
    watchRemoteRun(c, ex, { ...spawned, engine, remoteSid: null });
    turnStarted(c);
    c.dispatchedAt = now();
    const old = previous.sessionId;
    if (old && old !== sid) { sidIndex.delete(old); indexer.forgetNativeTitle(old); }
    if (old) { flushLogBuf(c, old, true); if (!sessions.get(old)?.logBuf) sessions.delete(old); }
    addTimeline(c, old ? 'redispatched' : 'dispatched', `${ex.id}/${engine}`);
    mirrorMeta(c); sseSend({ type: 'refresh' }); saveChallenges();
    log(`[dispatch] ${c.title} → ${ex.id}/${engine} (远程回合 ${sid})`);
  } catch (e) {
    const keepExternal = c.sessionId === previous.sessionId && !unchanged();
    if (c.sessionId !== previous.sessionId) {
      ex.killRun(c);
      const failed = sessions.get(c.sessionId);
      if (failed) failed.turnOpen = false;
      flushLogBuf(c, c.sessionId, true);
      if (!failed?.logBuf) sessions.delete(c.sessionId);
      sidIndex.delete(c.sessionId); indexer.forgetNativeTitle(c.sessionId);
    }
    if (!keepExternal) Object.assign(c, previous);
    setStatus(c, c.status === 'queued' ? queuedReturnStatus(c) : c.status, 'dispatch-failed', String(e.message || e.code || e));
    throw e;
  } finally {
    starting.delete(c.id);
    dispatches.delete(c.id);
    if (c.status !== 'queued') { const qi = queue.indexOf(c.id); if (qi >= 0) queue.splice(qi, 1); }
    sseSend({ type: 'refresh' });
    pump();
  }
}

async function feedRemote(c, ex, text, options = {}) {
  ex.checkEngine(c);
  const saved = c.remoteSession;
  if (saved && (saved.executor !== ex.id || saved.engine !== ex.engineOf(c) || saved.dir !== c.dir || (saved.root && saved.root !== ex.cfg.remoteRoot)))
    throw httpError(409, '执行器、引擎或题目录已变化，请重新派发');
  let s = sessions.get(c.sessionId) || trackSession(c.sessionId, c);
  const sid = c.sessionId, generation = (s.turnGeneration || 0) + 1;
  s.turnGeneration = generation;
  const sameTurn = () => challengeById(c.id) === c && c.sessionId === sid && sessions.get(sid) === s && s.turnGeneration === generation && s.turnOpen;
  const validAction = () => !options.action || (c.pendingAction === options.action && c.verdictRevision === options.action.revision);
  const previousStatus = c.status;
  const validSid = ex.engineOf(c) === 'zcode' ? /^sess_[A-Za-z0-9_-]{1,100}$/ : /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
  if (!s.remoteSid || !validSid.test(s.remoteSid))
    throw { status: 409, message: '远程会话缺少可恢复的引擎会话 id，请重新派发' };
  s.turnOpen = true;
  s.turnPurpose = options.purpose || 'solve';
  starting.add(c.id);
  setStatus(c, s.turnPurpose === 'writeup' ? 'solved' : 'running');
  try {
    if (artifactPulls.has(c.id)) await artifactPulls.get(c.id);
    if (!sameTurn() || !validAction()) return;
    await ex.prepareWorkspace(c);
    if (!sameTurn() || !validAction()) return;
    if (!options.purpose || options.purpose === 'solve') { await verifyPreparationFiles(c); markPreparationSent(c); }
    const spawned = await ex.spawnTurn(c, text, s.remoteSid); // --resume 新进程;resume 失败表现为非零退出+stderr 横幅
    if (!sameTurn() || !validAction()) { try { spawned.proc.kill(); } catch {} return; }
    watchRemoteRun(c, ex, { ...spawned, remoteSid: s.remoteSid });
    turnStarted(c);
    addTimeline(c, 'manual-message', clipText(text, 120));
    pushLine(c, `\n▶ 续喂(远程 ${ex.id}): ${text}\n`, 'user');
    mirrorMeta(c); sseSend({ type: 'refresh' }); saveChallenges();
  } catch (e) {
    if (!sameTurn()) throw e;
    s.turnOpen = false;
    setStatus(c, previousStatus);
    throw e;
  } finally {
    starting.delete(c.id);
    if (sameTurn() && !validAction()) { s.turnOpen = false; s.turnPurpose = null; setStatus(c, idleStatus(c)); }
    autoWriteup(c); pump();
  }
}

function assertDispatchable(c) {
  if (c.archived) throw httpError(409, '题目已归档，请恢复后再派发');
  const client = desktopClientFor(c);
  if (nativeRecoveries || client.connecting) throw httpError(503, '正在恢复桌面会话，请稍后派发。');
}
async function dispatchChallenge(c, force) {
  assertDispatchable(c);
  assertPrepared(c);
  if (c.preparation && c.approval?.sentAt) throw httpError(409, '该审批已有派发记录；请续喂，或撤销后重新审批');
  if (turnActive(c) || dispatches.has(c.id)) throw { status: 409, message: '正在派发或回合进行中，先停止再重新派发' };
  if (c.status === 'queued') throw { status: 409, message: '已在队列中' };
  if (hasPendingUploads(c)) throw httpError(409, '附件仍在上传，请上传完成后派发');
  resolveExecutor(c); // 提前失败:执行器不可用时排队只会反复失败,不入队
  const sid = c.sessionId, unchanged = captureTurnGuard(c);
  dispatches.add(c.id);
  try {
    if (c.preparation) { await verifyPreparationFiles(c); assertPrepared(c); }
    checkedTaskDir(c, true);
    if (poolFull(c)) { enqueue(c); return { queued: true }; } // 排队不需要连通性预检,先入队省去最长 8s 等待
    if (!force) {
      const pre = await precheckModel(c);
      if (!pre.ok) throw { status: 400, precheck: true, message: pre.msg };
    }
    if (!unchanged()) throw httpError(409, '原会话已出现新回合，取消重新派发');
    if (poolFull(c)) { enqueue(c); return { queued: true }; }
    await startSession(c);
    return { ok: true };
  } finally {
    dispatches.delete(c.id);
    if (c.sessionId === sid && !unchanged() && c.status === 'solved') autoWriteup(c);
  }
}

const isDeadSessionError = (e, method) => e?.code === -32004 || /not active|not resident|no such session|session.*not found/i.test(e?.message || '')
  || (['session/send', 'session/read', 'session/stop'].includes(method) && /not found/i.test(e?.message || ''));

function markSessionDead(c) {
  const s = sessions.get(c.sessionId);
  if (s) {
    s.turnOpen = false; s.turnGeneration = (s.turnGeneration || 0) + 1;
    delete s.awaitingTurnStart; s.flagwin.reset();
  }
  setStatus(c, c.flag ? 'solved' : 'interrupted', 'session-dead', '会话已不存在，请重新派发');
  flushLogBuf(c);
}

async function feedChallenge(c, text, options = {}) {
  const zc = desktopClientFor(c);
  if (!options.purpose || options.purpose === 'solve') assertPrepared(c);
  if (typeof text === 'string') text = text.toWellFormed(); // 同 renderPrompt:不把半个表情发给模型
  if (c.archived) throw httpError(409, '题目已归档，请恢复后再续喂');
  if (turnActive(c) || dispatches.has(c.id)) throw httpError(409, '回合进行中，等本轮结束后再续喂');
  if (hasPendingUploads(c)) throw httpError(409, '附件仍在上传，请上传完成后续喂');
  if (!c.sessionId) throw { status: 409, message: '尚未派发过' };
  if (c.remoteSession?.native && (!zc.desktop || zc.down)) throw httpError(503, '原生桌面连接不可用，请恢复连接后继续');
  if (c.status === 'interrupted' && !zc.desktop && !(executorIdOf(c) !== 'local' && !isLocalExecutor(c) && c.remoteSession?.id))
    throw { status: 409, message: '原会话已中断，请重新派发' };
  if (c.status === 'draft' || c.status === 'queued') throw { status: 409, message: '卡片未在会话中' };
  const ex = resolveExecutor(c);
  if (ex !== zc) assertRemoteSessionRoute(c, ex.cfg);
  if (poolFull(c)) throw httpError(429, '执行器并发已满，本次消息尚未发送；请等回合结束后重试');
  if (ex !== zc && !zc.desktop) return feedRemote(c, ex, text, options);
  const native = !!zc.desktop;
  if (c.sessionDir && c.sessionDir !== c.dir) throw httpError(409, '题目录已改名，请重新派发后继续');
  let s = sessions.get(c.sessionId);
  if (!s) s = trackSession(c.sessionId, c);
  const sid = c.sessionId, generation = (s.turnGeneration || 0) + 1;
  s.turnGeneration = generation;
  const sameTurn = () => challengeById(c.id) === c && c.sessionId === sid && sessions.get(sid) === s && s.turnGeneration === generation;
  const validAction = () => !options.action || (c.pendingAction === options.action && c.verdictRevision === options.action.revision);
  const previousStatus = c.status;
  let eventCount = s.eventCount || 0, sendAttempted = false;
  s.awaitingTurnStart = generation;
  s.seenEventAt = now();
  s.turnOpen = true;
  s.turnPurpose = options.purpose || 'solve';
  setStatus(c, s.turnPurpose === 'writeup' ? 'solved' : 'running');
  const model = requestModel(c), cached = s.nativeSettings;
  // Warm local sessions skip the status read: runtime admission rejects concurrent prompts itself,
  // and the inline selection keeps the card's model like the desktop composer does.
  let warm = native && ex === zc && !s.connectionLost && cached?.desktop === zc.desktop && cached.key === modelKey(model)
    && cached.mode === requestMode(c) && !!zc.desktop.subscribed?.has(sid);
  const prepare = async () => {
    let settings;
    if (zc.desktop) {
      const subscribed = zc.desktop.subscribed?.has(c.remoteSession?.id || sid) && !s.connectionLost;
      let response = subscribed
        ? await zc.req('session/read', { sessionId: sid, contentProfile: 'index', messageLimit: 1, runtimePolicy: 'existing-only' }) : null;
      let resumed = false;
      if (!response || (response.error && isDeadSessionError(response.error, 'session/read'))) {
        response = await zc.req('session/resume', { sessionId: sid, workspace: nativeWorkspace(c) }); resumed = true;
      }
      if (response.error) throw Object.assign(new Error(response.error.message), response.error, { rpcMethod: resumed ? 'session/resume' : 'session/read' });
      if (ex !== zc) c.remoteSession.native = true;
      // Subscribe before reporting a running turn so an external desktop turn still reaches this card.
      if (!subscribed || resumed || ex !== zc) await zc.subscribe(sid, resumed);
      delete s.connectionLost;
      if (response.result?.session?.status === 'running' || response.result?.runtime?.activeTurnId
        || response.result?.projection?.activeToolCalls?.length || response.result?.projection?.pendingPermissions?.length)
        throw Object.assign(new Error('Native turn already running'), { code: -32010 });
      settings = response.result?.settings;
    }
    if (sameTurn() && s.turnOpen) {
      const applied = await configureSession(sid, model, requestMode(c), () => sameTurn() && s.turnOpen, settings, zc);
      if (native && sameTurn()) s.nativeSettings = applied;
    }
  };
  try {
    starting.add(c.id);
    try {
      if (native && ex !== zc) { if (artifactPulls.has(c.id)) await artifactPulls.get(c.id); await ex.prepareWorkspace(c); }
      if (!warm) await prepare();
      if (!options.purpose || options.purpose === 'solve') { if (c.preparation) await verifyPreparationFiles(c); assertPrepared(c); }
    }
    finally { starting.delete(c.id); }
    let r;
    for (;;) {
      if (!sameTurn() || !s.turnOpen) {
        if (c.sessionId === sid && c.status === 'solved') autoWriteup(c);
        return;
      }
      if (!validAction()) {
        s.turnOpen = false; s.turnPurpose = null; delete s.awaitingTurnStart;
        setStatus(c, idleStatus(c)); autoWriteup(c); return;
      }
      eventCount = s.eventCount || 0; // Configuration notifications do not prove prompt delivery.
      if (!options.purpose || options.purpose === 'solve') markPreparationSent(c);
      sendAttempted = true;
      r = await zc.req('session/send', { sessionId: sid, content: text, ...(options.action ? { inputId: options.action.inputId } : {}),
        ...(warm ? { modelSelection: cached.selection } : {}) }, 15000);
      // Only refusals raised before admission (unloaded session, rejected parameters) are safe to resend.
      if (!warm || !r.error || !(isDeadSessionError(r.error, 'session/send') || r.error.code === -32602)) break;
      warm = false; sendAttempted = false; delete s.nativeSettings;
      starting.add(c.id);
      try { await prepare(); } finally { starting.delete(c.id); }
    }
    if (r.error) throw Object.assign(new Error(r.error.message || String(r.error.code)), { code: r.error.code, rpcMethod: 'session/send' });
    if (!sameTurn()) return;
    addTimeline(c, 'manual-message', clipText(text, 120));
    const echo = `\n▶ 续喂: ${text}\n`;
    pushLine(c, echo, 'user');
    indexer.updateTask(c);
    mirrorMeta(c);
    sseSend({ type: 'refresh' });
    saveChallenges();
  } catch (e) {
    const code = e.code, msg = e.message || '';
    const turnObserved = sendAttempted && (s.eventCount || 0) > eventCount;
    const deliveryUncertain = sendAttempted && (code === 'ZCODE_REMOTE_WORKSPACE_DISCONNECTED'
      || !e.rpcMethod && ['TIMEOUT', 'PROC_DOWN', 'PROC_DEAD', 'WRITE', 'CDP_ERROR'].includes(code));
    const externalTurn = code === -32010 || /already running/i.test(msg);
    // Configuration can discover expired sessions before session/send does.
    if (isDeadSessionError(e, e.rpcMethod)) {
      const current = sameTurn();
      if (current) markSessionDead(c);
      e = httpError(410, current ? `会话已失效，${c.flag ? '已保留 flag' : '已标记为中断'} —— 请「重新派发」新建会话` : '旧续喂回合已失效，当前回合未被改动');
    } else if (externalTurn) e = httpError(409, '回合进行中，等本轮结束后再续喂');
    else if (e.rpcMethod) e = httpError(e.status || 502, e.rpcMethod + ': ' + msg);
    e.turnObserved = turnObserved;
    e.deliveryUncertain = deliveryUncertain;
    if (!sameTurn()) throw e;
    if (native && deliveryUncertain) {
      s.connectionLost = zc.down || code === 'ZCODE_REMOTE_WORKSPACE_DISCONNECTED';
      if (s.connectionLost) pauseSolve(c);
      addTimeline(c, 'message-uncertain', '发送确认丢失，等待原生会话核对，不会自动重发');
      saveChallenges(); sseSend({ type: 'refresh' });
      e.message = '发送确认丢失，已保留原生回合；请先核对或停止，避免重复发送';
    } else if (externalTurn) {
      delete s.awaitingTurnStart;
      s.turnOpen = true;
      setStatus(c, 'running', 'external-turn'); // 不能回滚成"无回合",否则外部回合的事件会被去重丢弃
    } else if (['running', 'solved'].includes(c.status) && ((!sendAttempted && s.awaitingTurnStart === generation) || (s.eventCount || 0) === eventCount)) {
      s.turnOpen = false;
      s.turnPurpose = null;
      setStatus(c, previousStatus);
    }
    if (!s.turnOpen) delete s.awaitingTurnStart;
    throw e;
  } finally { pump(); }
}

async function stopChallenge(c, note) {
  if (dispatches.has(c.id) || stopping.has(c.id)) throw httpError(409, '会话正在初始化或停止，请稍后重试');
  const noteText = clipText(String(note || '').trim(), 160);
  if (c.status === 'queued') { // 取消排队
    const qi = queue.indexOf(c.id); if (qi >= 0) queue.splice(qi, 1);
    setStatus(c, queuedReturnStatus(c), 'unqueued');
    return;
  }
  if (!c.sessionId) return;
  // Dropped up front so a turn ending during the stop cannot send it; put back if the stop itself fails.
  const dropped = ['pending', 'sending'].includes(c.pendingAction?.status) ? { action: c.pendingAction, wpFed: c.wpFed } : null;
  if (dropped) {
    if (dropped.action.kind === 'writeup') c.wpFed = false;
    c.pendingAction = null; c.verdictRevision = (c.verdictRevision || 0) + 1;
  }
  const revision = c.verdictRevision;
  const restore = () => {
    // A send already in flight is not put back: its outcome can no longer be matched to the action.
    if (dropped?.action.status !== 'pending' || challengeById(c.id) !== c || c.sessionId !== dropped.action.sessionId || c.pendingAction || c.verdictRevision !== revision) return;
    dropped.action.revision = revision; c.pendingAction = dropped.action; c.wpFed = dropped.wpFed;
  };
  if (!isLocalExecutor(c) && !c.remoteSession?.native) { // Headless SSH owns a separate process group.
    const ex = remoteExecutors.get(executorIdOf(c));
    stopping.add(c.id);
    try {
      ex?.killRun(c);
      if (c.sessionId) {
        const s = sessions.get(c.sessionId);
        if (s) { s.turnOpen = false; s.turnGeneration = (s.turnGeneration || 0) + 1; s.flagwin.reset(); }
        setStatus(c, 'failed', 'stopped', noteText || 'SSH 已断开，远端监督进程将清理本回合进程组');
        pushLine(c, '\n■ 已手动停止' + (noteText ? '：' + noteText : '') + '\n');
        flushLogBuf(c);
      } else setStatus(c, 'failed', 'stopped');
    } finally { stopping.delete(c.id); pump(); }
    return;
  }
  const zc = desktopClientFor(c);
  stopping.add(c.id);
  const sid = c.sessionId, generation = sessions.get(sid)?.turnGeneration || 0;
  try {
    if (sessions.get(sid)?.connectionLost || c.remoteSession?.native && (!zc.desktop || zc.down))
      throw httpError(503, '原生桌面连接已断开，无法确认停止；请恢复连接后重试');
    let procDown = false, r;
    if (c.sessionId) {
      try { r = await zc.req('session/stop', { sessionId: sid }, 10000); }
      catch (e) {
        if (e.code === 'PROC_DOWN') procDown = true;
        else if (isDeadSessionError(e, 'session/stop')) r = { error: e };
        else throw httpError(502, '停止失败: ' + (e.message || e.code));
      }
    }
    if (challengeById(c.id) !== c || c.sessionId !== sid || (sessions.get(sid)?.turnGeneration || 0) !== generation) return;
    if (r?.error) {
      if (isDeadSessionError(r.error, 'session/stop')) { markSessionDead(c); return; }
      throw httpError(502, '停止失败: ' + (r.error.message || r.error.code));
    }
    const s = sessions.get(sid), wasOpen = !!s?.turnOpen;
    if (s) { s.turnOpen = false; s.turnGeneration = (s.turnGeneration || 0) + 1; s.flagwin.reset(); }
    setStatus(c, 'failed', 'stopped', procDown ? 'app-server 未运行，本地停止' : noteText);
    if (wasOpen && !procDown && c.remoteSession?.native) pullRemoteArtifacts(c, remoteExecutors.get(executorIdOf(c)));
    if (s) { pushLine(c, '\n■ 已手动停止' + (noteText ? '：' + noteText : '') + '\n'); flushLogBuf(c); }
  } catch (error) { restore(); throw error; }
  finally { stopping.delete(c.id); pump(); }
}

// Remote recovery must also run when the local app-server is unavailable.
function reconcileRemote() {
  for (const c of store.challenges) {
    if (c.remoteSession?.native) continue;
    if (isLocalExecutor(c) || remoteExecutors.get(executorIdOf(c))?.runs.has(c.id) || starting.has(c.id)) continue;
    if (c.status === 'queued' && executionPauseReason(c)) {
      const qi = queue.indexOf(c.id); if (qi >= 0) queue.splice(qi, 1);
      setStatus(c, queuedReturnStatus(c), 'unqueued', '自建 SSH Claude/Codex 已暂停');
    }
    if (c.status === 'queued' && !queue.includes(c.id)) queue.push(c.id);
    // Idle remote turns have no live process; only a running turn dies with the console.
    if (c.status === 'running' && c.sessionId)
      setStatus(c, c.flag ? 'solved' : 'interrupted', 'reconcile-restart', '控制台重启，远程连接已断开（有会话 ID 时可续喂恢复）');
  }
}
