'use strict';
// 队列与并发闸、执行器路由、pump
// --- 队列与并发闸 ---
const queue = []; // challengeId FIFO
const dispatches = new Set();
const starting = new Set();
const stopping = new Set();
const uploads = new Map();
const resumableGroups = new Map(), resumableActive = new Set(), uploadCleanups = new Set();
const uploadStore = new UploadStore(path.join(DATA_DIR, 'uploads'), id => resumableActive.has(id));
const hasPendingUploads = c => uploads.has(c.id) || uploadCleanups.has(c.id) || uploadStore.pending(c.id).length > 0;
const uploadProgress = new Map();
function updateUpload(c, stage, loaded = 0, total = 0, name) {
  const progress = uploadProgress.get(c.id); if (!progress) return;
  if (progress.items) {
    const item = progress.items.get(name); if (!item) return;
    const changed = item.stage !== stage;
    Object.assign(item, { stage, loaded, total });
    progress.data = { items: [...progress.items.values()] };
    if (changed || now() - progress.sentAt >= 250) {
      progress.sentAt = now(); sseSend({ type: 'upload', challengeId: c.id, data: progress.data });
    }
    return;
  }
  const changed = progress.data.stage !== stage;
  Object.assign(progress.data, { stage, loaded, total });
  if (changed || now() - progress.sentAt >= 250) {
    progress.sentAt = now();
    sseSend({ type: 'upload', challengeId: c.id, data: progress.data });
  }
}
const artifactPulls = new Map();
const turnActive = c => starting.has(c.id) || stopping.has(c.id) || c.status === 'running' || !!sessions.get(c.sessionId)?.turnOpen;

// --- 执行器路由(local = 本机 zcode app-server;ssh = 远程 CLI 引擎) ---
// local 即全局 zc 单例;远程实例由 RemoteCliExecutor 注册进 remoteExecutors(M2)。
// M1 只立路由与分池结构,全部题目仍走 zc,行为不变。
const executorIdOf = c => (c.executor && String(c.executor)) || 'local';
const executorConfigs = () => [...new Map([
  ...(store.config.executors || []).map(e => [e.id, e]),
  ...[...remoteExecutors].map(([id, ex]) => [id, ex.cfg]),
]).values()].map(e => ({ ...e, engines: activeRemoteEngines(e) })).filter(e => e.engines.length);
const executorConfig = id => remoteExecutors.get(id)?.cfg || (store.config.executors || []).find(e => e.id === id);
function executorRestartRequired(id) {
  const saved = (store.config.executors || []).find(e => e.id === id), live = remoteExecutors.get(id)?.cfg;
  const key = e => e && JSON.stringify([e.host, e.user, e.port ?? 22, e.keyPath || '', e.remoteRoot, e.maxSlots || 1, activeRemoteEngines(e)]);
  return !saved || !live || key(saved) !== key(live);
}
function challengeLocation(c) {
  if (isAntigravityHistory(c)) return { historyDesktop: 'Antigravity', executionPaused: ANTIGRAVITY_HISTORY_NOTICE, projectPath: challengeDir(c) };
  const remote = executorConfig(executorIdOf(c));
  return { historyDesktop: null, executionPaused: executionPauseReason(c), projectPath: remote
    ? path.posix.join(c.remoteSession?.root || remote.remoteRoot, selectedRemoteEngine(c, remote) === 'zcode' ? 'tasks' : '', c.dir)
    : challengeDir(c) };
}
const executorExists = id => id === 'local' || !!executorConfig(id);
function assertExecutor(id) {
  if (!executorExists(id)) throw httpError(400, `执行器 ${id} 未配置`);
}
function validateExecutorSelection(c, body) {
  const executor = body.executor === undefined ? executorIdOf(c) : String(body.executor);
  if (executor !== c.executor || !isAntigravityHistory(c)) assertExecutor(executor);
  const changedExecutor = executor !== executorIdOf(c);
  const engine = body.engine === undefined ? (changedExecutor ? null : c.engine || null)
    : body.engine == null || body.engine === '' ? null : String(body.engine);
  if (engine && !executorConfig(executor)?.engines.includes(engine)) throw httpError(400, `引擎 ${engine} 不在执行器 ${executor} 的引擎列表内`);
  const changed = changedExecutor || engine !== (c.engine || null);
  if (changed && (turnActive(c) || dispatches.has(c.id) || hasPendingUploads(c) || artifactPulls.has(c.id) || c.status === 'queued'))
    throw httpError(409, '回合、派发、产物回收或排队进行中，请结束后切换执行器或引擎');
  const paused = executionPauseReason({ executor, engine, remoteSession: changed ? null : c.remoteSession });
  if (changed && paused) throw httpError(503, paused);
  return { executor, engine, changed };
}
function applyExecutorSelection(c, selection) {
  let sid;
  if (selection.changed && isAntigravityHistory(c)) {
    if (c.model?.providerId === 'antigravity') c.model = null;
    delete c.nativeCursor;
    delete c.pendingNativeCreate;
  }
  if (selection.changed && c.sessionId) {
    sid = c.sessionId;
    resetWorkflow(c);
    c.sessionId = null; c.remoteSession = null; c.nativeSession = false; c.status = 'draft';
    addTimeline(c, 'executor-changed', '执行器或引擎已改变，请重新派发');
  }
  c.executor = selection.executor; c.engine = selection.engine;
  return sid;
}
function releaseExecutorSession(c, sid) {
  if (!sid) return;
  flushLogBuf(c, sid, true);
  if (!sessions.get(sid)?.logBuf) sessions.delete(sid);
  sidIndex.delete(sid); indexer.forgetNativeTitle(sid);
  if (!sid.startsWith('ag:')) zc.desktop?.forget?.(sid)?.catch(error => log('[zc] 订阅清理失败:', error.message));
}
const remoteExecutors = new Map(); // id → RemoteCliExecutor(M2 起)
function resolveExecutor(c) {
  const id = executorIdOf(c);
  if (isAntigravityHistory(c)) throw httpError(409, ANTIGRAVITY_HISTORY_NOTICE);
  if (id === 'local') return zc;
  const paused = executionPauseReason(c);
  if (paused) throw httpError(503, paused);
  const ex = remoteExecutors.get(id);
  if (!ex) throw httpError(503, `执行器 ${id} 不可用(未实现或未启用)`);
  return ex;
}
function nativeWorkspace(c) {
  if (c.remoteSession?.native && c.remoteSession.workspace) return { ...c.remoteSession.workspace, nativeSessionId: c.remoteSession.id };
  const remote = executorConfig(executorIdOf(c));
  if (!remote) return { workspacePath: c.workspace || store.config.workspace, workspaceKey: c.workspace || store.config.workspace };
  assertRemoteSessionRoute(c, remote);
  if (zc.desktop) {
    // Remote projects live on the remote server; the local database only supplies optional host identities.
    let db, remoteHostIds = [];
    try {
      db = new DatabaseSync(INDEX_DB, { readOnly: true });
      remoteHostIds = db.prepare("SELECT host_id,target_json FROM hosts WHERE kind='ssh'").all().filter(row => {
        let target; try { target = JSON.parse(row.target_json); } catch { return false; }
        return target?.host?.toLowerCase() === remote.host.toLowerCase() && target.username === remote.user
          && Number(target.port || 22) === Number(remote.port || 22);
      }).map(row => row.host_id);
    } catch {} finally { db?.close(); }
    return { workspacePath: remote.remoteRoot, remote: true, remoteHostIds,
      remoteTarget: { host: remote.host, username: remote.user, port: remote.port || 22 }, nativeSessionId: c.remoteSession?.id || undefined };
  }
  let db;
  try {
    db = new DatabaseSync(INDEX_DB, { readOnly: true });
    const matches = db.prepare(`SELECT DISTINCT h.host_id,h.target_json FROM hosts h
      JOIN projects p USING(host_id) JOIN project_roots r USING(project_id)
      WHERE h.kind='ssh' AND p.deleted=0 AND r.root_path=?`).all(remote.remoteRoot).filter(row => {
      let target; try { target = JSON.parse(row.target_json); } catch { return false; }
      return typeof target.host === 'string' && target.host.toLowerCase() === remote.host.toLowerCase() && target.username === remote.user
        && Number(target.port || 22) === Number(remote.port || 22);
    });
    if (matches.length !== 1) throw new Error('需唯一匹配 SSH 主机、账号、端口及绝对项目路径');
    const identity = matches[0].host_id + ':' + remote.remoteRoot;
    return { workspacePath: remote.remoteRoot, workspaceIdentity: identity, workspaceKey: identity,
      remote: true, nativeSessionId: c.remoteSession?.id || undefined };
  } catch (error) { throw httpError(409, '无法确定原生远程项目；请在 zcode 打开对应项目，并配置相同绝对路径。' + error.message); }
  finally { db?.close(); }
}
function assertRemoteSessionRoute(c, remote) {
  if (!c.remoteSession?.native) return;
  const target = c.remoteSession.workspace?.remoteTarget;
  if (c.remoteSession.root && c.remoteSession.root.replace(/\/+$/, '') !== remote.remoteRoot.replace(/\/+$/, '')
    || target && (target.host.toLowerCase() !== remote.host.toLowerCase() || target.username !== remote.user || Number(target.port || 22) !== Number(remote.port || 22)))
    throw httpError(409, '远程连接已变更，当前会话属于原项目；请恢复原连接配置后续喂，或重新派发。');
}
const slotsOf = c => {
  const id = executorIdOf(c);
  return id === 'local' ? store.config.maxConcurrent : Math.max(1, Number(executorConfig(id)?.maxSlots) || 1);
};
// 执行器配置白名单校验:host/user 字符集限制即 ssh 参数注入防线;keyPath 只存路径不读内容
function validateExecutors(list) {
  if (!Array.isArray(list)) throw httpError(400, 'executors 必须为数组');
  const ids = new Set(), out = [];
  for (const e of list) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw httpError(400, 'executors 项必须为对象');
    const id = String(e.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || id === 'local') throw httpError(400, '执行器 id 非法(1-32 位字母数字_-，且不可为 local)');
    if (ids.has(id)) throw httpError(400, `执行器 id 重复: ${id}`);
    ids.add(id);
    if (e.type !== 'ssh') throw httpError(400, `执行器 ${id}: type 仅支持 ssh`);
    const host = String(e.host || '').trim();
    if (!/^(?!-)[A-Za-z0-9._-]{1,190}$/.test(host)) throw httpError(400, `执行器 ${id}: host 非法`); // 前导 - 会被 ssh 当作选项
    const user = String(e.user || '').trim();
    if (!/^(?!-)[A-Za-z0-9._-]{1,64}$/.test(user)) throw httpError(400, `执行器 ${id}: user 非法`);
    const keyPath = String(e.keyPath || '').trim();
    if (keyPath.length > 300) throw httpError(400, `执行器 ${id}: keyPath 过长`);
    const port = Number(e.port ?? 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpError(400, `执行器 ${id}: port 非法(1-65535)`);
    const engines = [...new Set(Array.isArray(e.engines) ? e.engines.map(String) : ['claude'])].filter(x => ['claude', 'codex', 'zcode'].includes(x));
    if (!engines.length) throw httpError(400, `执行器 ${id}: engines 仅支持 claude/codex/zcode`);
    const maxSlots = Number(e.maxSlots);
    if (!Number.isInteger(maxSlots) || maxSlots < 1 || maxSlots > 8) throw httpError(400, `执行器 ${id}: maxSlots 非法(1-8)`);
    const remoteRoot = String(e.remoteRoot || '~/ctf').trim() || '~/ctf';
    if (!/^~?[A-Za-z0-9._/-]{0,120}$/.test(remoteRoot) || remoteRoot.includes('..')) throw httpError(400, `执行器 ${id}: remoteRoot 非法`);
    if (engines.includes('zcode') && !remoteRoot.startsWith('/')) throw httpError(400, `执行器 ${id}: zcode 项目需远程绝对目录`);
    out.push({ id, type: 'ssh', host, port, user, keyPath, engines, maxSlots, remoteRoot });
  }
  return out;
}
// 板块级并发:board.slots 为 0/未设时不单独限制;>0 时该板块同时运行的题数不超过它(执行器上限仍同时生效)
const boardSlotsOf = c => {
  const n = Number(boardById(c.boardId)?.slots);
  return Number.isInteger(n) && n > 0 ? n : 0;
};
// 并发闸按执行器分池:一台远程服务器满载不影响本机与其他服务器出队
const runningCount = exId => store.challenges.filter(c => executorIdOf(c) === exId && turnActive(c) && !isAntigravityHistory(c)).length;
const runningInBoard = boardId => store.challenges.filter(c => c.boardId === boardId && turnActive(c) && !isAntigravityHistory(c)).length;
const boardFull = c => { const slots = boardSlotsOf(c); return slots > 0 && runningInBoard(c.boardId) >= slots; };
const poolFull = c => runningCount(executorIdOf(c)) >= slotsOf(c) || boardFull(c);
const queuedReturnStatus = c => c.queuedFrom || (c.sessionId ? idleStatus(c) : 'draft');

function enqueue(c) {
  c.queuedFrom = c.status; // A cancelled or failed redispatch returns to its existing session state.
  c.status = 'queued';
  addTimeline(c, 'queued', boardFull(c)
    ? `板块并发已满(${boardSlotsOf(c)}@${boardById(c.boardId)?.name || c.boardId})`
    : `并发已满(${slotsOf(c)}@${executorIdOf(c)})`);
  queue.push(c.id);
  sseSend({ type: 'status', challengeId: c.id, data: 'queued' });
  mirrorMeta(c);
  saveChallenges();
}
let pumping = false, desktopBusyUntil = 0, nativeRecoveries = 0;
const slotWaiters = new Set(); // challenge ids whose approved continuation found the pool full
function pump() {
  if (pumping || nativeRecoveries || zc.connecting) return;
  pumping = true;
  try {
  // Operator-approved continuations that found the pool full take freed slots before new dispatches.
  for (const id of [...slotWaiters]) { slotWaiters.delete(id); const c = challengeById(id); if (c) autoWriteup(c); }
  if (!queue.length) return;
  const byId = new Map(), active = new Map(), activeBoards = new Map();
  for (const c of managedChallenges()) {
    byId.set(c.id, c);
    if (turnActive(c)) {
      const id = executorIdOf(c); active.set(id, (active.get(id) || 0) + 1);
      activeBoards.set(c.boardId, (activeBoards.get(c.boardId) || 0) + 1);
    }
  }
  const desktopBusy = zc.desktop && now() < desktopBusyUntil;
  // 队列可能混多个执行器:local 引擎不在时只跳过 local 项,远程项照常出队
  for (const id of [...queue]) {
    const c = byId.get(id);
    if (!c || c.status !== 'queued') { const i = queue.indexOf(id); if (i >= 0) queue.splice(i, 1); continue; }
    const exId = executorIdOf(c);
    if (executionPauseReason(c)) {
      queue.splice(queue.indexOf(id), 1);
      setStatus(c, queuedReturnStatus(c), 'unqueued', '自建 SSH Claude/Codex 已暂停');
      continue;
    }
    if (desktopBusy) continue;
    const remoteEx = exId === 'local' ? null : remoteExecutors.get(exId);
    if (exId === 'local' ? zc.down : (remoteEx?.down ?? true) || (remoteEx.engineOf(c) === 'zcode' && zc.down)) continue;
    if (remoteEx && ['unauthenticated', 'missing'].includes(remoteEx.engineStatus[remoteEx.engineOf(c)])) continue;
    if (starting.has(id)) continue; // Keep initialization entries in FIFO order until creation succeeds.
    if ((active.get(exId) || 0) >= slotsOf(c)) continue;
    const boardSlots = boardSlotsOf(c);
    if (boardSlots && (activeBoards.get(c.boardId) || 0) >= boardSlots) continue;
    startSession(c).catch(e => {
      // BUSY keeps the card queued and retries shortly; reporting each refusal would only flood the page.
      if (e?.code !== 'BUSY' && c.status !== 'queued') {
        logFailure(`后台派发失败 ${c.id}`, e);
        sseSend({ type: 'error', challengeId: c.id, data: '派发失败: ' + (e.message || e.code || e) });
      }
    });
    // Initialization reserves synchronously; a synchronous failure has already released its slot.
    if (turnActive(c)) {
      active.set(exId, (active.get(exId) || 0) + 1);
      activeBoards.set(c.boardId, (activeBoards.get(c.boardId) || 0) + 1);
    }
  }
  } finally { pumping = false; }
}
