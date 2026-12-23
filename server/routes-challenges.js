'use strict';
// 路由:页面、状态快照、题目增删改、比赛、归档、输出、导出 WP
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

// 页面 = console.html + 它引用的 web/ 样式与脚本,内联成一个文档。各文件 mtime 都没变就复用;
// stat 失败(stamp 为 null)强制重读,页面缺失要报错而非静默空页
const PAGE_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
let pageCache = { stamp: '', html: null };
let uploadHashCache = { mtimeMs: -1, body: null };
route('GET', /^\/$/, async (req, res) => {
  let stamp = null;
  try { stamp = pageFiles(ROOT).map(file => fs.statSync(file).mtimeMs).join(); } catch {}
  if (stamp === null || stamp !== pageCache.stamp || !pageCache.html) pageCache = { stamp, html: Buffer.from(renderPage(ROOT)) };
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': PAGE_CSP,
    'X-Frame-Options': 'DENY',          // 防点击劫持:页面按钮有派发/删除等高危操作
    'Referrer-Policy': 'no-referrer' }); // 防令牌经引用头外泄
  res.end(pageCache.html);
});
route('GET', /^\/favicon\.ico$/, async (req, res) => { res.writeHead(204); res.end(); });
route('GET', /^\/upload-hash\.js$/, (req, res) => {
  const file = path.join(ROOT, 'upload-hash.js');
  const mtimeMs = fs.statSync(file).mtimeMs;
  if (uploadHashCache.mtimeMs !== mtimeMs || !uploadHashCache.body) uploadHashCache = { mtimeMs, body: fs.readFileSync(file) };
  res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : uploadHashCache.body);
});

route('GET', /^\/api\/stream$/, async (req, res, m, urlObj) => {
  if (req.method !== 'HEAD' && sseClients.size >= 64) throw httpError(503, '实时连接数已达上限');
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  if (req.method === 'HEAD') { res.end(); return; }
  res.write(': hello\n\n');
  sseClients.add(res);
  res.on('close', () => sseClients.delete(res));
});

// POST have (legacy GET X-Have): <id>~<streamId>~<offset>,...
function parseHave(value) {
  const have = new Map();
  const entries = String(value || '').split(',', 10001);
  if (entries.length > 10000) throw httpError(400, '已同步日志条目不能超过 10000 个');
  for (const item of entries) {
    const [id, streamId = '', offset] = item.split('~');
    if (id && streamId && offset !== undefined && Number.isSafeInteger(Number(offset)) && Number(offset) >= 0)
      have.set(id, { streamId, offset: Number(offset) });
  }
  return have;
}
const stateReaders = new Set();
async function stateResponse(req, res, m, urlObj) {
  if (stateReaders.size >= 16) throw httpError(503, '状态读取繁忙，请稍后刷新');
  stateReaders.add(res);
  const deadline = setTimeout(() => res.destroy(), 30000);
  try {
  const body = req.method === 'POST' ? await readJsonBody(req) : null;
  if (body && body.have !== undefined && typeof body.have !== 'string') throw httpError(400, 'have 必须为字符串');
  const have = parseHave(body ? body.have : req.headers['x-have']);
  const timelineSinceText = urlObj.searchParams.get('timelineSince');
  const timelineSince = timelineSinceText === null ? null : Number(timelineSinceText);
  if (timelineSinceText !== null && (!/^-?\d+$/.test(timelineSinceText) || !Number.isSafeInteger(timelineSince)))
    throw httpError(400, 'timelineSince 必须为安全整数');
  const timelineAt = lastTimelineAt;
  const logIssues = new Map();
  for (const s of sessions.values()) {
    if (!s.logWriteError && !s.logDropped) continue;
    const issue = logIssues.get(s.challengeId) || { errors: new Set(), dropped: 0 };
    if (s.logWriteError) issue.errors.add(s.logWriteError);
    issue.dropped += s.logDropped || 0;
    logIssues.set(s.challengeId, issue);
  }
  const queuePositions = new Map(queue.map((id, i) => [id, i + 1]));
  const allCards = [...store.challenges];
  const timelineStats = timelineSince === null ? null : { total: allCards.length, running: 0, solved: 0 };
  const cards = [];
  for (const c of allCards) {
    if (timelineStats) {
      if (turnActive(c) || c.status === 'queued') timelineStats.running++;
      if (c.status === 'solved') timelineStats.solved++;
      if (!(c.timeline || []).some(e => e.t > timelineSince && e.t <= timelineAt)) continue;
    }
    cards.push(c);
  }
  // logs=0:只要状态不要日志尾(MCP 轮询),省掉每卡 8KB 的读取与传输
  const wantLogs = urlObj.searchParams.get('logs') !== '0';
  const snapshot = c => {
    // timeline 只发 UI 实际消费的尾 8 条(console.html 的变更签名也按尾 8 条算),整场大题能省上千条 JSON 序列化
    const history = c.timeline || [];
    const artifact = c.remoteSession && history.findLast(e => ['artifacts-pulled', 'artifacts-pull-failed', 'dispatched', 'executor-changed'].includes(e.event));
    const o = { ...c, ...challengeLocation(c),
      artifactFailure: artifact?.event === 'artifacts-pull-failed' ? artifact : null,
      failureCounts: { turn: history.filter(e => e.event === 'turn-failed').length,
        dispatch: history.filter(e => e.event === 'dispatch-failed').length,
        pull: history.filter(e => e.event === 'artifacts-pull-failed').length },
      uploadProgress: uploadProgress.get(c.id)?.data || null,
      pendingUploads: uploadStore.pending(c.id),
      _reconciledAt: undefined, turnActive: turnActive(c),
      timeline: timelineSince === null ? (c.timeline || []).slice(-8) : (c.timeline || []).filter(e => e.t > timelineSince && e.t <= timelineAt),
      ...(timelineSince !== null && Array.isArray(c.timeline) && c.timeline.length === 120 && c.timeline[0].t > timelineSince ? { timelineTruncated: true } : {}) };
    const s = c.sessionId && sessions.get(c.sessionId);
    if (s?.logError) {
      try { const recovered = diskLogTail(c); if (!s.rb.tail(1)) s.rb.push(recovered); s.logError = null; }
      catch (e) { s.logError = '日志读取失败: ' + e.message; }
    }
    const known = have.get(c.id);
    try {
      const disk = s || !wantLogs ? null : diskLogTailCached(c, known);
      o.streamId = s ? s.streamId : disk?.streamId ?? 'logs-skipped';
      o.logOffset = s ? s.rb.total : disk ? disk.logOffset ?? disk.tail.length : 0;
      const synced = !wantLogs || (!s?.logError && known?.streamId === o.streamId && known.offset >= o.logOffset);
      // 环形缓冲按码元裁剪,尾巴可能从半个表情开始:去掉这半个(磁盘尾 diskLogTail 同样处理),页面顶上不出 �
      o.logTail = synced ? '' : s ? s.rb.tail(8000).replace(/^[\uDC00-\uDFFF]/, '') : disk.tail;
      o.logMessages = synced ? [] : (s?.outputMessages || []).filter((message, index, messages) =>
        index === messages.length - 1 || messages[index + 1].id > o.logOffset - o.logTail.length);
    } catch (e) { o.logTail = ''; o.logError = '日志读取失败: ' + e.message; }
    o.stall = (s?.turnOpen && s.stall) || null; // 显式 null:错过 SSE 清除事件的浏览器也能在刷新时清掉
    // 卡片「最近活动」的起点。给相对时长而不是时间戳:浏览器可能在另一台机器上,时钟不必与本机一致
    o.quietMs = s?.turnOpen ? Math.max(0, now() - s.seenEventAt) : null;
    if (s?.logError) o.logError = s.logError;
    const issue = logIssues.get(c.id);
    if (issue?.errors.size) o.logWriteError = [...issue.errors].join('; ');
    if (issue?.dropped) o.logDropped = issue.dropped;
    if (queuePositions.has(c.id)) o.queuePos = queuePositions.get(c.id);
    // Runtime figures for MCP reads only: the page derives its own and must not re-render on every event.
    if (!wantLogs) {
      o.lastEventAt = s?.seenEventAt || null;
      o.turnPurpose = s?.turnOpen ? s.turnPurpose || 'solve' : null;
      o.solveSeconds = Math.round(((Number(c.solveMs) || 0) + (c.solveStartedAt != null ? Math.max(0, now() - c.solveStartedAt) : 0)) / 1000);
    }
    return o;
  };
  const variants = {};
  for (const b of store.boards) {
    variants[b.id] = ((store.templates.byBoard || {})[b.id] || []).map(v => ({ id: v.id, name: v.name }));
  }
  const cfg = store.config;
  const metadata = JSON.stringify({
    // Cards are serialized in batches after this point; events stamped later belong to the next read.
    timelineAt,
    boards: store.boards, variants, contests: store.contests,
    config: { port: cfg.port, zcodeCli: cfg.zcodeCli, workspace: cfg.workspace, defaultModel: cfg.defaultModel,
      demo: cfg.demo, defaultMode: cfg.defaultMode, maxConcurrent: cfg.maxConcurrent, flagRegex: cfg.flagRegex, flagFormats: cfg.flagFormats, flagAuto: cfg.flagAuto !== false, ringBufferKB: cfg.ringBufferKB,
      autoWriteup: cfg.autoWriteup, retryConnection: cfg.retryConnection === true, maxUploadMB: cfg.maxUploadMB, resumableUploads: true, shortcuts: cfg.shortcuts, executors: executorConfigs(), savedExecutors: cfg.executors || [],
      linux: cfg.linux, mcp: { node: process.execPath, server: MCP_SERVER },
      tokenMasked: cfg.token.slice(0, 4) + '…' + cfg.token.slice(-4) },
    executors: [
      { id: 'local', name: '本机 zcode', ok: !zc.down && zc.readiness?.ok === true, readiness: currentReadiness(zc), slots: cfg.maxConcurrent },
      ...executorConfigs().map(e => { const ex = remoteExecutors.get(e.id), restartRequired = executorRestartRequired(e.id); return { id: e.id, name: `${e.user}@${e.host}:${e.port ?? 22}`, engines: e.engines,
        ok: !!ex && !ex.down && !restartRequired && (!e.engines.includes('zcode') || (!zc.down && ex.readiness?.ok === true)), restartRequired,
        sshOk: ex?.sshOk, readiness: currentReadiness(ex), engineStatus: ex?.engineStatus || {}, error: ex?.error || '', slots: Math.max(1, Number(e.maxSlots) || 1) }; }),
    ],
    serverOk: !zc.down, linkToken: linkToken(),
    serverError: zc.error || null,
    nativeDesktop: !!zc.desktop,
    persistenceErrors: Object.values(store._errors),
    flagRegexWarnings: [...flagRegexWarnings.values()],
  });
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  if (req.method === 'HEAD') { res.end(); return; }
  // Bound each synchronous batch and let pipeline stop production for slow/disconnected readers.
  await pipeline(async function* ({ signal }) {
    const stats = timelineStats || { total: 0, running: 0, solved: 0 };
    let list = null, live = null, first = true;
    yield '{"challenges":[';
    for (let i = 0; i < cards.length;) {
      await yieldToIO(undefined, { signal });
      deadline.refresh(); // Idle limit: a slow but progressing reader keeps its slot, a stalled one is dropped.
      if (!checkToken(req, urlObj)) throw httpError(401, '未授权：token 已失效');
      // Deletion replaces the list; skip cards removed while earlier batches were streaming.
      if (store.challenges !== list) { list = store.challenges; live = new Set(list); }
      let chunk = '', count = 0;
      while (i < cards.length && count++ < 16 && chunk.length < 65536) {
        const c = cards[i++];
        if (!live.has(c)) continue;
        const card = snapshot(c);
        if (!timelineStats) {
          stats.total++;
          if (card.turnActive || card.status === 'queued') stats.running++;
          if (card.status === 'solved') stats.solved++;
        }
        chunk += (first ? '' : ',') + JSON.stringify(card); first = false;
      }
      yield chunk;
    }
    yield '],' + metadata.slice(1, -1) + ',"stats":' + JSON.stringify(stats) + '}';
  }, res);
  } finally { clearTimeout(deadline); stateReaders.delete(res); }
}
route('GET', /^\/api\/state$/, stateResponse);
route('POST', /^\/api\/state$/, stateResponse);
route('POST', /^\/api\/diagnostics$/, async (req, res) => {
  const local = await checkNativeReadiness();
  await Promise.all([...remoteExecutors.values()].map(ex => ex.probeAlive()));
  json(res, 200, { ok: !zc.down && local.ok && executorConfigs().every(e => {
    const ex = remoteExecutors.get(e.id);
    return ex && !ex.down && !executorRestartRequired(e.id) && (!e.engines.includes('zcode') || ex.readiness?.ok === true);
  }), local });
});

route('POST', /^\/api\/executors\/([A-Za-z0-9_-]{1,32})\/probe$/, async (req, res, m) => {
  const cfg = executorConfig(m[1]);
  if (cfg && !activeRemoteEngines(cfg).length) throw httpError(503, '自建 SSH Claude/Codex 已暂停，不执行探活');
  const ex = remoteExecutors.get(m[1]); if (!ex) throw httpError(404, '执行器未启用，请保存配置并重启后检测');
  await ex.probeAlive();
  const restartRequired = executorRestartRequired(ex.id);
  json(res, 200, { ok: !ex.down && !restartRequired && (!ex.cfg.engines.includes('zcode') || (!zc.down && ex.readiness?.ok === true)), restartRequired,
    sshOk: ex.sshOk, readiness: currentReadiness(ex), engineStatus: ex.engineStatus, error: ex.error });
});

route('POST', /^\/api\/challenges$/, async (req, res) => {
  const body = await readJsonBody(req);
  const board = boardById(body.boardId);
  if (!board) throw httpError(400, '板块不存在');
  let title = String(body.title || '').trim();
  if (!title) throw httpError(400, '题名必填');
  const contest = body.contest === undefined ? '' : validateContest(body.contest);
  const identity = body.platformId === undefined ? '' : validatePlatformId(body.platformId);
  const existing = identity && store.challenges.find(c => (c.contest || '') === contest && c.platformId === identity);
  if (existing) return json(res, 200, { ok: true, existed: true, challenge: existing });
  // 不同比赛可以有同名题;同一场比赛里重名则题名也加 (2),列表里分得清
  const taken = new Set(store.challenges.filter(x => (x.contest || '') === contest).map(x => x.title.toLowerCase()));
  const entered = title;
  for (let n = 2; taken.has(title.toLowerCase()); n++) title = `${entered} (${n})`;
  const c = newChallenge(board.id, title);
  c.contest = contest;
  if (body.linuxHostIds !== undefined) c.linuxHostIds = linuxHosts.validateHostIds(body.linuxHostIds, store.config.linux.hosts);
  if (body.platformId !== undefined) c.platformId = validatePlatformId(body.platformId);
  const selection = validateExecutorSelection(c, body);
  c.dir = uniqueDir(sanitizeTitle(entered), taskRoot(c)); // numbered from the title as entered: "x (3)", never "x (2) (2)"
  const dirPath = challengeDir(c);
  releaseExecutorSession(c, applyExecutorSelection(c, selection));
  c.desc = String(body.desc || '');
  c.url = String(body.url || '');
  c.extra = validateExtra(board, body.extra);
  fs.mkdirSync(dirPath, { recursive: true });
  store.challenges.push(c);
  if (!store._save('challenges.json', store.challenges)) {
    store.challenges.pop();
    try { fs.rmdirSync(dirPath); } catch (error) { log('[create] 未清理非空题目录:', dirPath, error.message); }
    throw httpError(507, '题目保存失败，未创建卡片；请检查磁盘后重试');
  }
  mirrorMeta(c);
  sseSend({ type: 'refresh' });
  // 建题时即时提示题名是否会被远程执行器拒绝:赛时在附件同步 complete 阶段才发现(502)太晚
  const dirWarning = remoteSafeNameOk(c.dir) ? null : `题目录「${c.dir}」含远程执行器不支持的字符（允许中英文、数字、括号、_-. 和空格），若用远程执行器派发会同步失败；建议现在改名`;
  json(res, 200, { ok: true, challenge: c, ...(dirWarning ? { dirWarning } : {}) });
});

// 单独创建比赛:名称先入目录,之后新建题目即可归入;重复创建是幂等的
route('POST', /^\/api\/contests$/, async (req, res) => {
  const name = validateContest((await readJsonBody(req)).name);
  if (!name) throw httpError(400, '比赛名称必填');
  if (!store.contests.includes(name)) {
    store.contests.push(name);
    if (!store._save('contests.json', store.contests)) {
      store.contests.pop();
      throw httpError(507, '比赛保存失败，未创建；请检查磁盘后重试');
    }
    sseSend({ type: 'refresh' });
  }
  json(res, 200, { ok: true, name });
});

route('POST', /^\/api\/challenges\/archive$/, async (req, res) => {
  const body = await readJsonBody(req);
  if (typeof body.archived !== 'boolean' || (body.id !== undefined) === (body.contest !== undefined))
    throw httpError(400, '需指定题目 id 或比赛名称，并提供 archived 布尔值');
  let selected;
  if (body.id !== undefined) {
    if (typeof body.id !== 'string') throw httpError(400, '题目 id 非法');
    const c = challengeById(body.id);
    selected = c ? [c] : [];
  } else {
    const contest = validateContest(body.contest);
    if (!contest) throw httpError(400, '请选择一个比赛');
    selected = store.challenges.filter(c => c.contest === contest);
  }
  if (!selected.length) throw httpError(404, '题目或比赛不存在');
  const changed = selected.filter(c => !!c.archived !== body.archived);
  if (body.archived) for (const c of changed) {
    if (turnActive(c) || c.status === 'queued' || dispatches.has(c.id) || hasPendingUploads(c) || artifactPulls.has(c.id))
      throw httpError(409, `「${c.title}」有派发、回合、排队、上传或产物回收进行中，本次归档未执行`);
  }
  const previous = changed.map(c => ({ archived: c.archived, timeline: c.timeline.slice() }));
  for (const c of changed) {
    c.archived = body.archived;
    addTimeline(c, body.archived ? 'archived' : 'restored', c.contest || '');
  }
  if (changed.length && !store._save('challenges.json', store.challenges)) {
    changed.forEach((c, i) => Object.assign(c, previous[i]));
    throw httpError(507, '归档状态保存失败，所有题目已保持原状；请检查磁盘后重试');
  }
  for (const c of changed) {
    mirrorMeta(c);
    if (body.archived) slotWaiters.delete(c.id);
    else if (c.pendingAction?.status === 'pending') slotWaiters.add(c.id);
  }
  if (changed.length) sseSend({ type: 'refresh' });
  json(res, 200, { ok: true, changed: changed.length });
  if (!body.archived) pump();
});

// 拖动排序:ids 是某板块内的新顺序,只在这些题原本占的位置之间重排,其他题位置不动
route('POST', /^\/api\/challenges\/reorder$/, async (req, res) => {
  const ids = (await readJsonBody(req)).ids;
  const picked = Array.isArray(ids) ? ids.map(challengeById) : [];
  if (!picked.length || picked.some(c => !c) || new Set(ids).size !== ids.length) throw httpError(400, 'ids 非法');
  const wanted = new Set(picked);
  let next = 0;
  store.challenges.forEach((c, i) => { if (wanted.has(c)) store.challenges[i] = picked[next++]; });
  saveChallenges();
  sseSend({ type: 'refresh' });
  json(res, 200, { ok: true });
});

route('GET', /^\/api\/challenges\/(c_[0-9a-f]+)\/messages$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  if (isAntigravityHistory(c)) throw httpError(409, ANTIGRAVITY_HISTORY_NOTICE);
  if (!c.sessionId) throw httpError(409, '题目尚未建立会话');
  if (turnActive(c)) throw httpError(409, '回合运行中，保留实时内容');
  const sid = c.sessionId, stream = sessions.get(sid);
  const log = stream ? { streamId: stream.streamId, logOffset: stream.rb.total } : diskLogTailCached(c);
  const response = await zc.req('session/messages', { sessionId: sid, limit: 200 });
  if (response.error) throw httpError(502, response.error.message || '无法读取消息历史');
  const currentLog = stream ? { streamId: stream.streamId, logOffset: stream.rb.total } : diskLogTailCached(c);
  if (turnActive(c) || c.sessionId !== sid || challengeById(c.id) !== c || sessions.get(sid) !== stream
    || currentLog.streamId !== log.streamId || currentLog.logOffset !== log.logOffset)
    throw httpError(409, '输出已更新，保留实时内容');
  if (!Array.isArray(response.result?.messages)) throw httpError(502, '消息历史格式不兼容');
  const messages = [];
  let remaining = 256 * 1024;
  for (const message of response.result.messages.toReversed()) {
    if (message?.info?.role !== 'assistant' || !Array.isArray(message.parts)) continue;
    const text = message.parts.filter(p => p.type === 'text' && typeof p.text === 'string').map(p => p.text).join('');
    if (!text) continue;
    const agent = publicAgent(message.info.agent);
    messages.unshift({ id: String(message.info.id), text: text.slice(-remaining), ...(agent ? { agent } : {}) });
    remaining -= Math.min(text.length, remaining);
    if (!remaining) break;
  }
  json(res, 200, { sessionId: sid, streamId: log.streamId, logOffset: log.logOffset ?? log.tail.length, messages });
});

route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/pull-artifacts$/, async (req, res, m) => {
  const body = await readJsonBody(req);
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  if (typeof body?.sessionId !== 'string' || !body.sessionId) throw httpError(400, '请提供 sessionId');
  if (body.sessionId !== c.sessionId) throw httpError(409, '会话已改变，请刷新');
  if (c.archived) throw httpError(409, '题目已归档，请恢复后再回收');
  if (turnActive(c) || c.status === 'queued' || dispatches.has(c.id) || hasPendingUploads(c) || artifactPulls.has(c.id))
    throw httpError(409, '回合、派发、上传或产物回收进行中，请稍后重试');
  const saved = c.remoteSession;
  if (!saved || executorIdOf(c) === 'local' || c.status === 'draft') throw httpError(409, '当前题目没有远程会话');
  const ex = resolveExecutor(c);
  if (ex.stopped || ex.down || executorRestartRequired(ex.id)) throw httpError(503, '远程执行器不可用或配置待重启');
  // 同名执行器可能已被重新配置；旧记录缺少主机快照时不猜测目标。
  const target = saved.native ? saved.workspace?.remoteTarget : saved.remoteTarget;
  if (ex.runs?.has(c.id) || saved.executor !== ex.id || saved.engine !== ex.engineOf(c) || saved.dir !== c.dir
      || (c.sessionDir && c.sessionDir !== c.dir) || typeof saved.root !== 'string' || !saved.root
      || saved.root.replace(/\/+$/, '') !== ex.cfg.remoteRoot.replace(/\/+$/, '') || (saved.native && saved.id !== c.sessionId)
      || typeof target?.host !== 'string' || target.host.toLowerCase() !== ex.cfg.host.toLowerCase()
      || target.username !== ex.cfg.user || Number(target.port || 22) !== Number(ex.cfg.port || 22))
    throw httpError(409, '远程会话、执行器或项目路径不匹配，无法安全回收');
  const { error, note } = await pullRemoteArtifacts(c, ex);
  if (error) throw error.status ? error : httpError(502, String(error.message || error.code || error));
  json(res, 200, { ok: true, sessionId: c.sessionId, note: note || '', timeline: c.timeline.slice(-8) });
});

route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/verdict$/, async (req, res, m) => {
  const body = await readJsonBody(req);
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  applyVerdict(c, body);
  json(res, 200, { ok: true, challenge: { ...c, ...challengeLocation(c), turnActive: turnActive(c) } });
});

route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/action$/, async (req, res, m) => {
  const body = await readJsonBody(req);
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  if (isAntigravityHistory(c)) throw httpError(409, ANTIGRAVITY_HISTORY_NOTICE);
  const action = c.pendingAction;
  if (!action || body.sessionId !== c.sessionId || body.revision !== c.verdictRevision || action.revision !== body.revision)
    throw httpError(409, '会话或判定已改变，请刷新');
  if (!['reconcile', 'retry'].includes(body.action)) throw httpError(400, 'action 需为 reconcile 或 retry');
  if (!['failed', 'uncertain'].includes(action.status)) throw httpError(409, '该指令已处理或正在发送');
  const delivered = action.status === 'uncertain' && await reconcileActionDelivery(c);
  if (body.action === 'retry' && !delivered) {
    if (challengeById(c.id) !== c) throw httpError(404, '题目不存在'); // 核对送达期间题目被删:不能再为它起会话
    if (c.pendingAction !== action || action.revision !== c.verdictRevision) throw httpError(409, '判定已改变，请刷新');
    if (!['failed', 'uncertain'].includes(action.status)) throw httpError(409, '该指令已处理或正在发送');
    if (turnActive(c) || dispatches.has(c.id) || hasPendingUploads(c)) throw httpError(409, '当前回合或附件操作尚未结束');
    const prior = { ...action };
    action.status = 'pending'; delete action.error;
    if (!store._save('challenges.json', store.challenges)) { Object.assign(action, prior); throw httpError(500, '重试状态保存失败，未发送'); }
    autoWriteup(c);
  }
  json(res, 200, { ok: true, delivered, challenge: { ...c, ...challengeLocation(c), turnActive: turnActive(c) } });
});

route('PUT', /^\/api\/challenges\/(c_[0-9a-f]+)$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const alertAtStart = c.alert;
  const body = await readJsonBody(req);
  if (challengeById(c.id) !== c) throw httpError(404, '题目已删除');
  const board = boardById(body.boardId ?? c.boardId);
  if (!board) throw httpError(400, '板块不存在');
  const moving = board.id !== c.boardId;
  if (moving && (turnActive(c) || c.status === 'queued' || hasPendingUploads(c))) throw httpError(409, '回合、排队或上传进行中，请结束后转移');
  if (dispatches.has(c.id)) throw httpError(409, '派发初始化中，请稍后修改题目');
  const extra = moving ? { ...c.extra, ...validateExtra(board, { ...c.extra, ...(body.extra || {}) }) }
    : body.extra !== undefined ? { ...c.extra, ...validateExtra(board, body.extra, true) } : c.extra;
  if (body.mode !== undefined && !['yolo', 'build', 'plan'].includes(body.mode)) throw httpError(400, 'mode 非法');
  if (body.model != null && (typeof body.model !== 'object' || typeof body.model.providerId !== 'string' || !body.model.providerId.trim() || typeof body.model.modelId !== 'string' || !body.model.modelId.trim()))
    throw httpError(400, 'model 需 providerId/modelId');
  const selection = validateExecutorSelection(c, body);
  // 所有取值先完成转换,再做目录改名等副作用,避免改名后才抛错留下半更新状态
  const desc = body.desc !== undefined ? String(body.desc) : undefined;
  const url = body.url !== undefined ? String(body.url) : undefined;
  const contest = body.contest !== undefined ? validateContest(body.contest) : undefined;
  const platformId = body.platformId !== undefined ? validatePlatformId(body.platformId) : undefined;
  const linuxHostIds = body.linuxHostIds !== undefined ? linuxHosts.validateHostIds(body.linuxHostIds, store.config.linux.hosts) : undefined;
  let renamedFrom, previous;
  if (body.title !== undefined) {
    const title = String(body.title).trim();
    if (!title) throw httpError(400, '题名不能为空');
    // 题名没变就不动目录(目录可能带着建题时加的 (2));变了则目录跟着改,撞名同样自动加序号
    const newDir = title === c.title ? c.dir : uniqueDir(sanitizeTitle(title), taskRoot(c), c);
    if (newDir !== c.dir) {
      if (turnActive(c) || c.status === 'queued' || hasPendingUploads(c) || artifactPulls.has(c.id)) throw httpError(409, '回合、排队、上传或产物回收进行中，请结束后改名');
      const newPath = path.join(taskRoot(c), newDir);
      const exists = fs.existsSync(challengeDir(c));
      if (exists) checkedTaskDir(c);
      previous = { ...c, attachments: c.attachments.map(a => ({ ...a })), timeline: c.timeline.slice() };
      renamedFrom = challengeDir(c);
      try { if (exists) fs.renameSync(challengeDir(c), newPath); else fs.mkdirSync(newPath, { recursive: true }); }
      catch (e) { throw httpError(500, '目录改名失败: ' + e.message); }
      if (c.sessionId && executorIdOf(c) === 'local') c.sessionDir ||= c.dir;
      for (const a of c.attachments) a.diskPath = path.relative(ROOT, path.join(newPath, path.basename(a.diskPath)));
      c.dir = newDir;
    }
    c.title = title;
  }
  if (desc !== undefined) c.desc = desc;
  if (url !== undefined) c.url = url;
  if (contest !== undefined) c.contest = contest;
  if (platformId !== undefined) c.platformId = platformId;
  if (linuxHostIds !== undefined) c.linuxHostIds = linuxHostIds;
  c.extra = extra;
  if (moving) { c.boardId = board.id; c.variantId = null; addTimeline(c, 'moved', board.name); }
  if (body.mode !== undefined) c.mode = body.mode;
  if (body.model !== undefined) c.model = body.model || null;
  const abandonedSid = applyExecutorSelection(c, selection);
  if (body.variantId !== undefined && !moving) c.variantId = body.variantId || null;
  if (body.alert === null && (body.alertAt === undefined ? c.alert === alertAtStart : body.alertAt === c.alert?.t)) c.alert = null;
  if (renamedFrom && !store._save('challenges.json', store.challenges)) {
    try { fs.renameSync(challengeDir(c), renamedFrom); }
    catch (error) {
      releaseExecutorSession(c, abandonedSid);
      saveChallenges();
      throw httpError(507, '目录已改名但状态保存和目录回退均失败，请勿重启；正在重试保存：' + error.message);
    }
    for (const key of Object.keys(c)) if (!Object.hasOwn(previous, key)) delete c[key];
    Object.assign(c, previous);
    throw httpError(507, '题目保存失败，目录改名已回退；请检查磁盘后重试');
  }
  releaseExecutorSession(c, abandonedSid);
  indexer.updateTask(c);
  mirrorMeta(c); saveChallenges();
  sseSend({ type: 'refresh' });
  const dirWarning = renamedFrom && !remoteSafeNameOk(c.dir)
    ? `题目录「${c.dir}」含远程执行器不支持的字符（允许中英文、数字、括号、_-. 和空格），若用远程执行器派发会同步失败；建议再次改名` : null;
  json(res, 200, { ok: true, challenge: { ...c, ...challengeLocation(c) }, ...(dirWarning ? { dirWarning } : {}) });
});

// 输出分段读取:外部 Agent 按 offset 增量拉取解题输出,避免每次拉整个日志
// 分块读取解题日志(字节偏移)。offset 省略或为负读末尾;返回 next 作为下次调用的 offset 增量拉取。
// 分块边界不切坏多字节字符;limit 下限 4 字节保证读取始终前进,调用方不会空转
route('GET', /^\/api\/challenges\/(c_[0-9a-f]+)\/output$/, (req, res, m, urlObj) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const limitParam = urlObj.searchParams.get('limit');
  let rawLimit = 20000;
  if (limitParam !== null) {
    rawLimit = Number(limitParam);
    if (!/^\d+$/.test(limitParam) || !Number.isSafeInteger(rawLimit) || rawLimit < 1) throw httpError(400, 'limit 需为正整数');
  }
  const limit = Math.min(200000, Math.max(4, rawLimit));
  const offsetParam = urlObj.searchParams.get('offset');
  let rawOffset = -limit;
  if (offsetParam !== null) {
    rawOffset = Number(offsetParam);
    if (!/^-?\d+$/.test(offsetParam) || !Number.isSafeInteger(rawOffset)) throw httpError(400, 'offset 需为安全整数');
  }
  let file;
  try { file = checkedTaskFile(c, sessionLogPath(c)); }
  catch (e) { if (e.status === 404) return json(res, 200, { size: 0, offset: 0, next: 0, text: '', eof: true }); throw e; }
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  let size = stat ? stat.size : 0;
  let from = Math.max(0, Math.min(size, rawOffset < 0 ? size - Math.min(-rawOffset, limit) : rawOffset));
  if (!stat || from >= size) return json(res, 200, { size, offset: from, next: size, text: '', eof: true });
  let buf = Buffer.alloc(Math.min(limit, size - from));
  const fd = fs.openSync(file, 'r');
  let read = 0;
  try {
    while (read < buf.length) {
      const count = fs.readSync(fd, buf, read, buf.length - read, from + read);
      if (!count) { size = Math.min(size, fs.fstatSync(fd).size); break; }
      read += count;
    }
  } finally { fs.closeSync(fd); }
  from = Math.min(from, size);
  buf = buf.subarray(0, Math.min(read, size - from));
  let start = 0; while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++; // 偏移落在字符中间时跳过续字节
  let end = buf.length;
  if (from + end < size) { // 只有未到文件末尾才可能切在字符中间
    let lead = end - 1;
    while (lead > start && (buf[lead] & 0xc0) === 0x80) lead--;
    const first = buf[lead];
    const need = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
    // 尾部字符完整则整个保留;不完整则连首字节一起留给下一次读取,下次从它开头解码
    if (lead + need > end) end = lead;
  }
  const next = from + end;
  json(res, 200, { size, offset: next, next, text: buf.subarray(start, end).toString('utf8'), eof: next >= size });
});

// 派发提示词预览:改完模板、变体、描述或靶机后,不派发就能核对解题 Agent 会收到的首条消息
route('GET', /^\/api\/challenges\/(c_[0-9a-f]+)\/prompt$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const ex = executorIdOf(c) === 'local' ? zc : remoteExecutors.get(executorIdOf(c));
  if (!ex) throw httpError(503, `执行器 ${executorIdOf(c)} 不可用，无法生成提示词`);
  json(res, 200, { prompt: ex === zc ? renderPrompt(c) : renderPrompt(c, remotePromptCtx(ex, c)) + REMOTE_PROMPT_APPENDIX });
});
route('GET', /^\/api\/challenges\/(c_[0-9a-f]+)\/log$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  await downloadTaskFile(req, res, c, sessionLogPath(c), c.title + '-session.log', 'text/plain; charset=utf-8');
});
route('GET', /^\/api\/challenges\/(c_[0-9a-f]+)\/attachments\/(\d+)$/, async (req, res, m, urlObj) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const a = c.attachments[Number(m[2])]; if (!a) throw httpError(404, '附件不存在');
  if (urlObj.searchParams.has('name') && urlObj.searchParams.get('name') !== a.origName) throw httpError(409, '附件列表已变化，请刷新后重试');
  await downloadTaskFile(req, res, c, path.resolve(ROOT, a.diskPath), a.origName, 'application/octet-stream');
});

// 导出 WP:一场比赛里已确认 flag 的题目,writeup 复制到 exports/<比赛名>-wp/;ids / boardIds 可只导一部分
route('POST', /^\/api\/wp-(export|preview)$/, async (req, res, m) => {
  const body = await readJsonBody(req);
  const contest = validateContest(body.contest ?? '');
  for (const key of ['ids', 'boardIds'])
    if (body[key] !== undefined && (!Array.isArray(body[key]) || body[key].some(value => typeof value !== 'string'))) throw httpError(400, key + ' 需为字符串数组');
  const picked = store.challenges.filter(c => (c.contest || '') === contest
    && (!body.ids || body.ids.includes(c.id)) && (!body.boardIds || body.boardIds.includes(c.boardId)));
  const solved = picked.filter(c => c.flag);
  const preview = m[1] === 'preview';
  if (!preview && !solved.length) throw httpError(404, `${contest ? `比赛「${contest}」` : '未分组题目'}在所选范围内没有已确认 flag 的题目`);
  const outDir = path.join(EXPORT_DIR, sanitizeTitle(contest || '未分组') + '-wp');
  const filename = 'wp-history.json', file = path.join(DATA_DIR, filename);
  let history;
  try {
    history = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    if (!history || typeof history !== 'object' || Array.isArray(history)) throw new Error('格式不正确');
  } catch (error) { throw httpError(500, '无法读取 WP 导出记录：' + error.message); }
  const result = exportWriteups({ challenges: solved, outDir, dirOf: checkedTaskDir,
    boardName: c => boardById(c.boardId)?.name || c.boardId, history, preview, batch: body.batch === true, expected: body.expected });
  if (preview) return json(res, 200, { ok: true, ...result });
  if (result.exported.length && !store._save(filename, history))
    throw httpError(507, `WP 已写入 ${result.dir}，但导出记录保存失败，请勿重复提交`);
  if (body.open === true && result.exported.length && process.platform === 'win32') {
    try {
      const child = spawn(path.join(path.dirname(SYSTEM32), 'explorer.exe'), [result.dir], { detached: true, stdio: 'ignore' });
      child.on('error', () => {}); child.unref();
    } catch {}
  }
  json(res, 200, { ok: true, ...result, unsolved: picked.length - solved.length });
});

// 删除题目默认保留磁盘目录(解题现场);purgeDir=1 时连目录一起删。
// 只删 tasks/ 下的真实同名目录:目录不存在、被重定向或本身是链接(junction)时一律不删。
function purgeTaskDir(c) {
  let dir;
  try { dir = checkedTaskDir(c); } catch { return; }
  const original = path.resolve(challengeDir(c));
  const entry = fs.lstatSync(original, { throwIfNoEntry: false });
  const sameOnDisk = process.platform === 'win32'
    ? original.toLowerCase() === dir.toLowerCase() : original === dir;
  if (!entry || entry.isSymbolicLink() || !sameOnDisk) { log('[delete] 跳过目录清理(目录被链接或重定向):', c.dir); return; }
  try { fs.rmSync(dir, { recursive: true, force: true }); log('[delete] 已删除题目目录:', c.dir); }
  catch (e) { console.error('[delete] 清理题目目录失败:', dir, e.message); }
}
route('DELETE', /^\/api\/challenges\/(c_[0-9a-f]+)$/, async (req, res, m, urlObj) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  if (turnActive(c) || dispatches.has(c.id) || hasPendingUploads(c) || artifactPulls.has(c.id)) throw httpError(409, '派发、回合、上传或产物回收进行中，请结束后删除');
  for (const [sid, s] of sessions) if (s.challengeId === c.id) {
    flushLogBuf(c, sid);
    if (s.logBuf) throw httpError(503, '日志尚未保存，请修复磁盘写入后再删除');
  }
  const remaining = store.challenges.filter(x => x !== c);
  if (!store._save('challenges.json', remaining)) throw httpError(507, '删除状态保存失败，题目与目录均已保留；请检查磁盘后重试');
  const qi = queue.indexOf(c.id); if (qi >= 0) queue.splice(qi, 1);
  indexer.deleteTask(c);
  if (!isAntigravityHistory(c)) zc.desktop?.forget?.(c.sessionId)?.catch(error => log('[zc] 订阅清理失败:', error.message));
  for (const [sid, s] of sessions) if (s.challengeId === c.id) sessions.delete(sid);
  deleteLogTailCache(c.id);
  slotWaiters.delete(c.id);
  store.challenges = remaining;
  if (c.sessionId) sidIndex.delete(c.sessionId); // 数组删除点之一:重派发时也会清旧 sid(见 startSession),幽灵条目必须清干净
  if (urlObj.searchParams.get('purgeDir') === '1') purgeTaskDir(c);
  sseSend({ type: 'refresh' });
  json(res, 200, { ok: true });
});
