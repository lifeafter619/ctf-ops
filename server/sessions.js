'use strict';
// 会话跟踪:判定与自动收尾、输出缓冲与日志落盘、状态流转、回合边界、事件入口
function restoreWorkflow(c) {
  if (!Array.isArray(c.candidates)) {
    c.candidates = c.flag ? [{ value: c.flag, confidence: null, verdict: 'pending', observedAt: c.dispatchedAt || c.createdAt || now(), sessionId: c.sessionId }] : [];
    if (c.flag) { c.flag = null; c.status = 'review'; }
    c.pendingAction = null;
  }
  // 已确认 flag 的题目里,旧版本记下的正文误报(占位符/省略/拼接)重启时清掉,不再占着「待确认」;
  // 未解出的题一条不动:候选没有记录来源,带这些字符的也可能是 FLAG: 行报上来的真值,留给操作员判定
  if (c.flag) c.candidates = c.candidates.filter(x => x.verdict !== 'pending' || !isProseFlag(String(x.value)));
  c.solveMs = Math.max(0, Number(c.solveMs) || 0);
  c.solveStartedAt = null; // Last persisted checkpoint excludes unobserved downtime after a crash.
  c.verdictRevision = Number(c.verdictRevision) || 0;
  c.pendingAction ||= null;
  if (c.pendingAction?.status === 'sending') {
    c.pendingAction.status = 'uncertain';
    c.pendingAction.error = '控制台在发送期间重启；送达情况未知，请检查原生会话，不会自动重发';
  }
}

function pauseSolve(c) {
  if (c.solveStartedAt != null) c.solveMs = (Number(c.solveMs) || 0) + Math.max(0, now() - c.solveStartedAt);
  c.solveStartedAt = null;
}

function pauseNativeSessions() {
  for (const c of store.challenges) if (executorIdOf(c) === 'local' || c.remoteSession?.native) {
    pauseSolve(c);
    const s = sessions.get(c.sessionId);
    if (s) s.connectionLost = true;
  }
  saveChallenges();
}

function startSolve(c, s) {
  if (s?.turnOpen && !s.connectionLost && s.turnPurpose !== 'writeup' && c.status === 'running' && c.solveStartedAt == null) {
    c.solveStartedAt = now();
    saveChallenges();
    sseSend({ type: 'refresh' });
  }
}

const idleStatus = c => c.flag ? 'solved' : c.candidates?.some(x => x.sessionId === c.sessionId && x.verdict === 'pending') ? 'review' : 'idle';

function resetWorkflow(c) {
  pauseSolve(c);
  c.flag = null; c.wpFed = false; c.pendingAction = null; c.flaggedAt = null;
  c.verdictRevision = (c.verdictRevision || 0) + 1;
  c.solveMs = 0;
}

function recordCandidate(c, hit) {
  c.candidates ||= [];
  const prior = c.candidates.find(x => x.sessionId === c.sessionId && x.value === hit.value);
  if (prior) {
    if (prior.verdict !== 'pending' || hit.confidence == null || hit.confidence <= (prior.confidence ?? -1)) return;
    prior.confidence = hit.confidence;
  } else {
    if (c.candidates.length >= FLAG_SEEN_CAP) {
      const removable = c.candidates.findIndex(x => x.sessionId !== c.sessionId || x.verdict === 'pending');
      // shortcut: retain all 256 decided values; redispatch starts another session if this limit is reached.
      if (removable < 0) return;
      c.candidates.splice(removable, 1);
    }
    c.candidates.push({ value: hit.value, confidence: hit.confidence ?? null, verdict: 'pending', observedAt: now(), sessionId: c.sessionId });
    addTimeline(c, 'candidate', hit.value);
  }
  c.candidates.sort((a, b) => (b.confidence ?? -1) - (a.confidence ?? -1) || a.observedAt - b.observedAt);
  if (!c.flag) setStatus(c, 'review');
  else saveChallenges();
  if (!prior) sseSend({ type: 'candidate', challengeId: c.id, sessionId: c.sessionId, value: hit.value });
  sseSend({ type: 'refresh' });
}

function applyVerdict(c, body) {
  if (typeof body.correct !== 'boolean' || !flagValueOk(body.value))
    throw httpError(400, 'verdict 需 value 与布尔值 correct');
  if (!c.sessionId || body.sessionId !== c.sessionId) throw httpError(409, '会话已改变，请刷新候选列表');
  const candidate = c.candidates?.find(x => x.value === body.value && x.sessionId === c.sessionId);
  if (!candidate) throw httpError(404, '该会话没有此候选值');
  const next = body.correct ? 'correct' : 'incorrect';
  if (candidate.verdict === next) {
    const action = c.pendingAction;
    if (c.status === 'queued' || action?.status !== 'failed' || action.value !== candidate.value
      || action.kind !== (body.correct ? 'writeup' : 'correction') || action.sessionId !== c.sessionId
      || action.revision !== c.verdictRevision || (body.correct ? c.flag !== candidate.value : !!c.flag)) return;
    action.status = 'pending'; delete action.error;
    autoWriteup(c);
    return;
  }
  if (c.status === 'queued') throw httpError(409, '排队中不能更改判定，请先取消排队');
  const previous = { candidates: c.candidates.map(x => ({ ...x })), flag: c.flag, pendingAction: c.pendingAction,
    verdictRevision: c.verdictRevision, wpFed: c.wpFed, status: c.status, solveMs: c.solveMs, solveStartedAt: c.solveStartedAt, flaggedAt: c.flaggedAt };
  const priorAction = c.pendingAction, priorRevision = priorAction?.revision;
  c.verdictRevision = (c.verdictRevision || 0) + 1;
  candidate.verdict = next;
  if (body.correct) {
    for (const other of c.candidates) if (other !== candidate && other.verdict === 'correct') other.verdict = 'pending';
    c.flag = candidate.value;
    // 派发→确认 flag 的墙钟耗时:复盘口径(solveMs 只累计回合运行时间,续喂等待会失真)
    c.flaggedAt = timelineStamp();
  } else if (c.flag === candidate.value) c.flag = null;
  // Rejecting another candidate while a flag stands changes nothing about that flag: its writeup follow-up stays
  // (same object, so a send in flight keeps tracking it) and only moves to the new revision.
  if (!body.correct && c.flag && priorAction?.kind === 'writeup' && priorAction.value === c.flag) priorAction.revision = c.verdictRevision;
  else c.pendingAction = (!body.correct && c.flag) || (body.correct && !store.config.autoWriteup) ? null : {
    kind: body.correct ? 'writeup' : 'correction', sessionId: c.sessionId,
    revision: c.verdictRevision, value: candidate.value, status: 'pending',
  };
  if (body.correct) c.wpFed = false;
  pauseSolve(c);
  c.status = c.flag ? 'solved' : 'review';
  if (!store._save('challenges.json', store.challenges)) {
    Object.assign(c, previous);
    if (priorAction) priorAction.revision = priorRevision;
    throw httpError(500, '判定保存失败，未派发后续指令');
  }
  setStatus(c, c.status, body.correct ? 'flag-correct' : 'flag-incorrect', candidate.value);
  if (body.correct) sseSend({ type: 'flag', challengeId: c.id, sessionId: c.sessionId, data: c.flag, active: turnActive(c) });
  sseSend({ type: 'refresh' });
  autoWriteup(c);
}

function trackSession(sessionId, challenge) {
  if (zc.desktop && (executorIdOf(challenge) === 'local' || challenge.remoteSession?.native)) challenge.nativeSession = true;
  let s = sessions.get(sessionId);
  if (!s) {
    s = { challengeId: challenge.id, rb: new RingBuf(store.config.ringBufferKB * 1024),
      flagwin: makeFlagWindow(store.config.flagRegex, store.config.flagFormats, store.config.flagAuto), turnOpen: false, seenEventAt: now(), streamId: rid(12),
      remoteSid: challenge.remoteSession?.id || null, executorId: executorIdOf(challenge) };
    try {
      const disk = diskLogTailCached(challenge);
      s.rb.push(disk.tail);
      // Continue the stream the browser already holds (released tracker or disk snapshot) instead of resetting its scrollback.
      if (disk.tail) { s.streamId = disk.streamId; s.rb.total = disk.logOffset ?? disk.tail.length; deleteLogTailCache(challenge.id); }
    }
    catch (e) { s.logError = '日志读取失败: ' + e.message; console.error('[log]', challenge.id, s.logError); }
    sessions.set(sessionId, s);
  }
  return s;
}

function captureTurnGuard(c) {
  const sid = c.sessionId, flag = c.flag, status = c.status, s = sessions.get(sid), generation = s?.turnGeneration;
  return () => {
    const current = sessions.get(sid);
    return c.sessionId === sid && c.flag === flag && c.status === status && (!current
      || (current.turnGeneration === generation && (current === s || !current.turnGeneration)));
  };
}

// Only a persisted operator verdict can schedule a continuation.
function writeupArtifactStamp(c) {
  try {
    const dir = checkedTaskDir(c), file = findWriteup(dir);
    if (!file) return { file: null };
    const stat = fs.statSync(file);
    return { file: path.relative(dir, file), size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino };
  } catch { return null; }
}

// Filesystem mtimes come from a coarse clock on Linux (and 2 s resolution on FAT-like mounts), so a file written right
// after attemptedAt can carry an mtime slightly below it. Tolerate that rounding here; older drafts stay far outside it.
// Deliberately mtime only: utimes can backdate mtime, while ctime would be refreshed by such a touch and bless an old draft.
const WRITEUP_CLOCK_TOLERANCE_MS = 2000;
function isCurrentWriteup(c, action, file) {
  if (!file) return false;
  const stat = fs.statSync(file), before = action.artifactBefore;
  if (before && before.file === null) return true;
  if (before && typeof before.file === 'string') {
    const dir = checkedTaskDir(c);
    return path.relative(dir, file) !== before.file || stat.size !== before.size || stat.mtimeMs !== before.mtimeMs
      || stat.ctimeMs !== before.ctimeMs || stat.ino !== before.ino;
  }
  const attemptedAt = Number(action.attemptedAt);
  return attemptedAt > 0 && stat.mtimeMs >= attemptedAt - WRITEUP_CLOCK_TOLERANCE_MS;
}

function autoWriteup(c) {
  const action = c.pendingAction;
  if (c.archived || !action || action.status !== 'pending' || isAntigravityHistory(c) || action.sessionId !== c.sessionId || action.revision !== c.verdictRevision
    || !c.sessionId || ['failed', 'interrupted', 'draft', 'queued'].includes(c.status)
    || ((executorIdOf(c) === 'local' || c.remoteSession?.native) && zc.down) || turnActive(c) || dispatches.has(c.id) || hasPendingUploads(c)) return;
  if (action.kind === 'writeup' && !store.config.autoWriteup) return;
  if (action.kind === 'writeup' && c.flag !== action.value) return;
  // A full pool leaves the action pending; pump() retries it as soon as a slot frees.
  if (poolFull(c)) { slotWaiters.add(c.id); return; }
  slotWaiters.delete(c.id);
  const current = () => challengeById(c.id) === c && c.sessionId === action.sessionId
    && c.pendingAction === action && c.verdictRevision === action.revision;
  const remote = executorIdOf(c) !== 'local';
  // 远程会话的 cwd 在远端,本地题目录对 agent 不可见;收尾必须明确给远端本题目录,
  // 并要求回贴 writeup 全文,否则文件落在远端、本地核验永远失败(2026-11 实战:Pm-android/转轮机 收尾 sent 但本地无 writeup.md)
  let remoteDirText = '';
  if (remote) {
    try { remoteDirText = remoteExecutors.get(executorIdOf(c))?.remoteDir(c) || challengeDir(c); }
    catch { remoteDirText = challengeDir(c); }
  }
  const prompt = action.kind === 'correction'
    ? `操作员判定候选值 ${action.value} 不正确。保留已拒绝记录，不再重复提交此值；在本会话中依据现有证据继续解题，给出新的候选及置信度。不要写 writeup。`
    : remote
    ? `控制台收尾指令：Verified flag 已记录，解题回合已结束。只整理现有证据，不重新扫描或验证。
1. 在本题目录写 writeup.md（本题目录绝对路径：${remoteDirText}），引用原始证据路径、关键命令和最终验证；无法复现的部分明确标注。
2. 新增 exp/payload/解题脚本仅放本题 artifacts/，不要搬动、删除或覆盖原始附件与已有工件；关键结论同步写 artifacts/notes.md。
3. 不再输出 FLAG: 协议行，不派生子 Agent。
4. writeup.md 写完后，把它的完整内容原样放进四个反引号的 \`\`\`\`writeup 围栏输出在回复末尾，围栏之后只给一句技术总结（控制台据此核验落盘；writeup 正文里的代码块照常用三个反引号）。`
    : `控制台收尾指令：Verified flag 已记录，解题回合已结束。只整理现有证据，不重新扫描或验证。
本题实际目录：${challengeDir(c)}
1. 按 brain/prompt-modules/root/05-memory-writeup-env.md，在本题目录写 writeup.md，引用原始证据路径、关键命令和最终验证；无法复现的部分明确标注。
2. 新增 exp/payload/解题脚本仅放本题 artifacts/，不要搬动、删除或覆盖原始附件与已有工件。
3. 不再输出 FLAG: 协议行，不派生子 Agent。
4. writeup.md 写完后，把它的完整内容原样放进四个反引号的 \`\`\`\`writeup 围栏输出在回复末尾，围栏之后只给一句技术总结（控制台据此核验落盘；writeup 正文里的代码块照常用三个反引号）。`;
  action.inputId ||= 'ctf-ops-' + rid(24);
  action.prompt = prompt + `\n<!-- ctf-ops-action:${action.inputId} -->`;
  if (action.kind === 'writeup') action.artifactBefore = writeupArtifactStamp(c);
  action.status = 'sending'; action.attemptedAt = now(); delete action.completedAt;
  if (!store._save('challenges.json', store.challenges)) {
    action.status = 'failed'; action.error = '发送状态保存失败，未发送'; sseSend({ type: 'refresh' }); return;
  }
  if (action.kind === 'writeup') c.wpFed = true;
  feedChallenge(c, action.prompt, { purpose: action.kind === 'writeup' ? 'writeup' : 'solve', action })
    .then(() => {
      if (!current() || action.status !== 'sending') return;
      action.status = 'sent'; delete action.error;
      addTimeline(c, action.kind === 'writeup' ? 'auto-wp' : 'verdict-correction', '已派发操作员判定后的指令');
      store._save('challenges.json', store.challenges); sseSend({ type: 'refresh' });
    })
    .catch(e => {
      if (!current()) return;
      action.status = e.turnObserved ? 'sent' : e.deliveryUncertain ? 'uncertain' : 'failed';
      action.error = action.status === 'uncertain' ? '送达情况未知，请检查原生会话；不会自动重发。' + (e.message || '') : String(e.message || e.code || e);
      if (action.kind === 'writeup') c.wpFed = action.status !== 'failed';
      store._save('challenges.json', store.challenges); sseSend({ type: 'refresh' });
    });
}

// 取回复里最后一个 writeup 围栏的内容。收尾指令要求四个反引号的围栏:正文里三个反引号的代码块关不掉它,
// 取其后第一个等长(或更长)的收尾。模型仍用三个反引号时,围栏和正文代码块同形,取其后最后一个独占一行的 ```
// (按第一个 ``` 截断会只存下第一段代码块之前的内容,还被当成落盘成功)。
// 围栏可以带缩进(模型常把它缩在编号条目下面),也可以直接跟在编号条目同一行
// (收尾指令本身是第 4 条,模型常写 "4. ````writeup" 后换行开围栏);收尾行仍须独占一行。
function extractWriteupBlock(text) {
  text = String(text || '');
  const opener = [...text.matchAll(/(`{3,})[ \t]*writeup[ \t]*\r?\n/g)].at(-1);
  if (!opener) return '';
  const body = text.slice(opener.index + opener[0].length - 1); // keep the opener's newline: an empty body closes right after it
  const fences = [...body.matchAll(new RegExp('\\n[ \\t]*`{' + opener[1].length + ',}[ \\t]*(?=\\r?\\n|$)', 'g'))];
  const close = opener[1].length > 3 ? fences[0] : fences.at(-1);
  const content = close ? body.slice(0, close.index).replace(/\r\n/g, '\n').trim() : '';
  return content ? content + '\n' : ''; // 空围栏不算 writeup:否则会落一个只有换行的 writeup.md 并记为成功
}
// 收尾回合结束后的落盘核验(2026-11 实战教训:remote 会话把 writeup 写到远端,sent 但本地永远没有文件):
// 本轮写出的 writeup 已在则通过;没有时从回复尾部的 writeup 围栏兜底落盘;两者皆无则把收尾指令
// 标记为 failed,操作员用已有的「重试发送」闭环,而不是等导出 WP 时才发现缺文件
function verifyWriteupArtifact(c, action, reply) {
  if (challengeById(c.id) !== c || c.pendingAction !== action || action.kind !== 'writeup'
    || action.sessionId !== c.sessionId || action.revision !== c.verdictRevision || action.value !== c.flag) return false;
  try {
    const file = checkedTaskWrite(c, 'writeup.md');
    const found = findWriteup(checkedTaskDir(c));
    if (isCurrentWriteup(c, action, found)) return true;
    const text = extractWriteupBlock(reply);
    if (!text) throw new Error('writeup.md 未落盘或仍是旧稿，回复中也没有本轮 writeup 围栏；可点「重试发送」重新收尾，或人工保存');
    fs.writeFileSync(file, text);
    addTimeline(c, 'writeup-saved', 'writeup.md 已从本轮回复围栏兜底落盘');
    saveChallenges(); sseSend({ type: 'refresh' });
    return true;
  } catch (error) {
    action.status = 'failed'; action.error = String(error.message || error);
    delete action.completedAt; c.wpFed = false;
    addTimeline(c, 'writeup-missing', action.error);
    saveChallenges(); sseSend({ type: 'refresh' });
    return false;
  }
}

// Read only public replies after this action's exact input receipt. Logs may contain previous rounds.
async function recoverWriteupArtifact(c, action, current) {
  const ex = remoteExecutors.get(executorIdOf(c));
  if (ex) {
    await artifactPulls.get(c.id);
    if (!current()) return;
    await pullRemoteArtifacts(c, ex);
    if (!current()) return;
  }
  let reply = '';
  const found = findWriteup(checkedTaskDir(c));
  if (!isCurrentWriteup(c, action, found) && action.prompt) {
    try {
      const response = await zc.req('session/messages', { sessionId: action.sessionId, limit: 200 });
      if (!current()) return;
      if (response.error) throw new Error(response.error.message || '无法读取本轮回复');
      const messages = response.result?.messages;
      if (!Array.isArray(messages)) throw new Error('原生回复格式不兼容');
      const input = messages.findIndex(message => message?.info?.role === 'user' && Array.isArray(message.parts)
        && message.parts.filter(part => part.type === 'text').map(part => part.text).join('') === action.prompt);
      if (input >= 0) {
        const receipt = messages[input].info.id;
        for (const message of messages.slice(input + 1)) {
          if (message?.info?.role === 'user') break;
          const parent = message?.info?.parentID ?? message?.info?.parentId;
          if (message?.info?.role !== 'assistant' || message.info.agent || (parent && parent !== receipt) || !Array.isArray(message.parts)) continue;
          reply += message.parts.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('') + '\n';
        }
      }
    } catch (error) {
      if (!current()) return;
      log('[writeup] 恢复回复失败:', error.message);
    }
  }
  if (!current()) return;
  if (verifyWriteupArtifact(c, action, reply)) { action.completedAt = now(); saveChallenges(); }
}

async function reconcileActionDelivery(c) {
  const action = c.pendingAction;
  if (!action || action.status !== 'uncertain' || !action.prompt || action.sessionId !== c.sessionId) return false;
  if (executorIdOf(c) !== 'local' && !c.remoteSession?.native) return false;
  const response = await zc.req('session/messages', { sessionId: c.sessionId, limit: 200 });
  if (response.error) throw httpError(502, response.error.message || '无法读取原生输入回执');
  if (c.pendingAction !== action || action.sessionId !== c.sessionId || action.revision !== c.verdictRevision) return false;
  const messages = response.result?.messages;
  if (!Array.isArray(messages)) throw httpError(502, '原生输入回执格式不兼容');
  const receipt = messages.find(message => message?.info?.role === 'user' && Array.isArray(message.parts)
    && message.parts.filter(part => part.type === 'text').map(part => part.text).join('') === action.prompt);
  if (!receipt) return false;
  action.status = 'sent'; action.receiptMessageId = String(receipt.info.id); delete action.error;
  if (action.kind === 'writeup') c.wpFed = true;
  saveChallenges(); sseSend({ type: 'refresh' });
  return true;
}

class RingBuf {
  // flat + chunks 两段攒批:流式热路径 push 只做数组 append(均摊 O(1)),
  // Leave one cap of headroom before retaining two caps, so saturated streams still amortize copying.
  constructor(cap) { this.cap = Math.max(4096, cap); this.flat = ''; this.chunks = []; this.chunkLen = 0; this.total = 0; }
  push(x) {
    if (!x) return;
    this.total += x.length;
    this.chunks.push(x); this.chunkLen += x.length;
    if (this.flat.length + this.chunkLen > this.cap * 3) {
      this.flat = copyText((this.flat + this.chunks.join('')).slice(-this.cap * 2));
      this.chunks = []; this.chunkLen = 0;
    }
  }
  tail(n) {
    if (this.chunks.length) { this.flat += this.chunks.length === 1 ? this.chunks[0] : this.chunks.join(''); this.chunks = []; this.chunkLen = 0; }
    return this.flat.slice(-n);
  }
}

const LOG_PENDING_CAP = 4 * 1024 * 1024;
const LOG_RETRY_MAX_MS = 30000;
function bufferLog(c, s, text) {
  s.logBuf = (s.logBuf || '') + text;
  if (s.logBuf.length <= LOG_PENDING_CAP) return;
  flushLogBuf(c);
  if (s.logBuf.length > LOG_PENDING_CAP) {
    const removed = s.logBuf.slice(0, -LOG_PENDING_CAP);
    s.logDropped = (s.logDropped || 0) + removed.length;
    s.logWrittenBytes = Math.max(0, (s.logWrittenBytes || 0) - Buffer.byteLength(removed));
    s.logBuf = copyText(s.logBuf.slice(-LOG_PENDING_CAP));
    sseSend({ type: 'refresh' });
  }
}
function publicAgent(agent) {
  if (!agent || typeof agent.sessionId !== 'string' || !agent.sessionId) return undefined;
  return { id: String(agent.id || agent.sessionId).slice(0, 200), name: String(agent.name || 'subagent').slice(0, 100), sessionId: agent.sessionId.slice(0, 200) };
}
function outputMessage(s, kind, partId, agent) {
  if (s.outputMessage?.kind === kind && s.outputMessage?.agent?.sessionId === agent?.sessionId && (partId == null || s.outputPartId === partId)) return s.outputMessage;
  const message = s.outputMessage = { id: s.rb.total, kind, t: now(), ...(agent ? { agent } : {}) };
  s.outputPartId = partId;
  const messages = s.outputMessages ||= [];
  messages.push(message);
  while (messages.length > 4000 || (messages.length > 1 && messages[1].id < s.rb.total - 8000)) messages.shift();
  return message;
}
function appendDelta(c, delta, partId, origin, separator = false) {
  const s = sessions.get(c.sessionId); if (!s) return;
  if (!delta) return;
  const agent = publicAgent(origin), changedAgent = s.outputMessage?.agent?.sessionId !== agent?.sessionId;
  if ((partId != null && s.flagPartId !== partId) || changedAgent) {
    // Public text parts are separate messages even when the preceding part has no trailing newline.
    if (s.flagPartId != null && s.turnPurpose !== 'writeup') for (const hit of s.flagwin.feed('\n')) recordCandidate(c, hit);
    if ((s.lastOutputChar || s.rb.total) && s.lastOutputChar !== '\n') appendDelta(c, '\n', s.flagPartId, s.outputMessage?.agent, true);
    s.flagwin.reset(); s.flagPartId = partId;
  }
  const message = outputMessage(s, 'assistant', partId, agent);
  // Only actual parent output can acknowledge the next parent prompt.
  if (!agent && !separator) { delete s.awaitingTurnStart; s.eventCount = (s.eventCount || 0) + 1; }
  s.seenEventAt = now();
  if (!separator) s.workSeen = true; // 子 Agent 的文字不经过 touchSession,同样算已经在干活
  startSolve(c, s);
  s.rb.push(delta);
  s.lastOutputChar = delta.slice(-1);
  bufferLog(c, s, delta);
  sseSend({ type: 'delta', challengeId: c.id, sessionId: c.sessionId, streamId: s.streamId, offset: s.rb.total - delta.length, data: delta, message });
  if (s.turnPurpose !== 'writeup') for (const hit of s.flagwin.feed(delta)) recordCandidate(c, hit);
}

// 回合边界/续喂等 UI 横幅:进内存环 + SSE,同时走日志缓冲持久化(重启后 diskLogTail 恢复时仍在)
function pushLine(c, line, kind = 'system', agent) {
  const s = sessions.get(c.sessionId); if (!s) return;
  const message = outputMessage(s, kind, s.rb.total, publicAgent(agent));
  s.rb.push(line);
  s.lastOutputChar = line.slice(-1);
  bufferLog(c, s, line);
  sseSend({ type: 'delta', challengeId: c.id, sessionId: c.sessionId, streamId: s.streamId, offset: s.rb.total - line.length, data: line, message });
}

// Failed batches stay buffered for the next flush; bufferLog bounds memory during prolonged disk failures.
// atSid:重新派发等场景旧会话的 sessionId(此时 c.sessionId 已指向新会话)
// final closes a split surrogate; force bypasses retry backoff for shutdown persistence.
function flushLogBuf(c, atSid, final = false, force = false) {
  const sid = atSid || (c && c.sessionId);
  const s = sid && sessions.get(sid);
  if (!s || !s.logBuf) return;
  if (!force && s.logRetryAt > Date.now()) return;
  // Deltas may split a surrogate pair; keep the high surrogate until the next delta or final flush.
  const last = s.logBuf.charCodeAt(s.logBuf.length - 1);
  const end = s.logBuf.length - (!final && s.turnOpen && last >= 0xd800 && last <= 0xdbff ? 1 : 0);
  if (!end) return;
  const bytes = Buffer.from(s.logBuf.slice(0, end));
  let fd, written = s.logWrittenBytes || 0;
  try {
    fd = fs.openSync(checkedTaskWrite(c, 'session.log'), 'a');
    while (written < bytes.length) {
      const count = fs.writeSync(fd, bytes, written, bytes.length - written);
      if (count <= 0) throw new Error('日志写入未前进');
      written += count;
    }
    s.logBuf = s.logBuf.slice(end); s.logWrittenBytes = 0;
    delete s.logRetryAt; delete s.logRetryMs;
    if (sid === c.sessionId) markReleasable(c); // Periodic retries also release terminal trackers after recovery.
    if (s.logWriteError) { delete s.logWriteError; sseSend({ type: 'refresh' }); }
  } catch (e) {
    // Remove fully written UTF-8 characters; retain any partial character's byte offset for retry.
    let boundary = written;
    while (boundary > 0 && boundary < bytes.length && (bytes[boundary] & 0xc0) === 0x80) boundary--;
    if (boundary) s.logBuf = copyText(s.logBuf.slice(bytes.subarray(0, boundary).toString('utf8').length));
    s.logWrittenBytes = written - boundary;
    const retryMs = s.logRetryMs || 200;
    s.logRetryAt = Date.now() + retryMs;
    s.logRetryMs = Math.min(retryMs * 2, LOG_RETRY_MAX_MS);
    if (s.logWriteError !== e.message) {
      s.logWriteError = e.message; console.error('session.log 写入失败:', e.message); sseSend({ type: 'refresh' });
    }
  } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (e) { console.error('日志句柄关闭失败:', e.message); } }
}
function flushAllLogs(final = false) {
  let challenges;
  for (const [sid, s] of sessions) {
    if (!s.logBuf) {
      // 终态卡片释放 ring buffer(单题最大 4MB,整场赛事几十题会累积上百 MB):
      // setStatus/flushLogBuf 在终态且无待写日志时打 _releasable 标记,这里只查带标记的条目,
      // 其余条目保持零扫描 fast-path(见 regression "idle log flush avoids reading challenge entries")
      if (s._releasable) {
        challenges ||= new Map(store.challenges.map(c => [c.id, c]));
        const c0 = challenges.get(s.challengeId);
        if (c0 && sid === c0.sessionId && !turnActive(c0)
          && (c0.status === 'solved' || c0.status === 'failed' || c0.status === 'interrupted')) releaseSession(sid, c0);
        else if (c0 && sid !== c0.sessionId) sessions.delete(sid);
        else s._releasable = false; // 条件暂不满足(如已续喂复活):清标记,回到零扫描路径
      }
      continue;
    }
    // Build one lookup only when logs are pending; idle sessions need no challenge scans.
    challenges ||= new Map(store.challenges.map(c => [c.id, c]));
    const c = challenges.get(s.challengeId);
    if (c) flushLogBuf(c, sid, final || sid !== c.sessionId, final); else s.logBuf = ''; // 卡片已删:丢弃,防缓冲泄漏
    if (c && sid !== c.sessionId && !s.logBuf && !starting.has(c.id)) sessions.delete(sid);
  }
}
addInterval(flushAllLogs, 200);
addInterval(() => {
  let changed = false;
  const t = now();
  for (const c of store.challenges) if (c.solveStartedAt != null && !isAntigravityHistory(c) && t - c.solveStartedAt >= 60000) {
    pauseSolve(c); c.solveStartedAt = t; changed = true;
  }
  if (changed) saveChallenges();
}, 15000);

// 终态且无回合无待写日志的会话条目可安全释放(内存治理,见 flushAllLogs 的 _releasable 分支)。
// 只打标记不直接删:stopChallenge 在 setStatus 之后还要 pushLine 停止横幅,当场删会丢输出。
function markReleasable(c) {
  const s = sessions.get(c.sessionId);
  if (!s) return;
  s._releasable = !s.turnOpen && !s.logBuf
    && (c.status === 'solved' || c.status === 'failed' || c.status === 'interrupted');
}

// 不是操作者触发的停止:留一条提醒,直到继续/重新派发/解出或操作者手动关闭
const ALERT_EVENTS = new Set(['turn-failed', 'session-dead', 'reconcile-dead', 'reconcile-restart', 'proc-dead', 'remote-exit-error', 'remote-proc-error', 'dispatch-failed']);
let lastAlertAt = 0;
function setStatus(c, status, event, note) {
  if (status !== 'running') pauseSolve(c);
  else { const s = sessions.get(c.sessionId); if (s) s.stall = null; } // 新回合重新计算卡住
  c.status = status;
  if (event) addTimeline(c, event, note);
  if (status !== 'solved' && status !== 'running' && (ALERT_EVENTS.has(event) || (event === 'turn-completed' && status === 'idle')))
    c.alert = { event, note: note || '', t: lastAlertAt = Math.max(now(), lastAlertAt + 1, (c.alert?.t || 0) + 1) };
  else if (['running', 'queued', 'solved', 'review'].includes(status) || event === 'stopped') c.alert = null;
  indexer.updateTask(c);
  sseSend({ type: 'status', challengeId: c.id, sessionId: c.sessionId, data: status, active: c.status === 'running' || !!sessions.get(c.sessionId)?.turnOpen, alert: c.alert || null });
  markReleasable(c);
  mirrorMeta(c);
  saveChallenges();
}

// --- 回合边界(多信号合并去重) ---
function turnStarted(c) {
  if (!c.sessionId) return;
  const s = sessions.get(c.sessionId) || trackSession(c.sessionId, c);
  delete s.awaitingTurnStart;
  s.seenEventAt = now();
  if (s.turnOpen) { startSolve(c, s); return; }
  s.turnPurpose = 'solve';
  delete s.writeupStartOffset;
  // A restored turn may acquire its writeup purpose after the start event.
  s.writeupAction = c.pendingAction?.kind === 'writeup' && ['sending', 'sent', 'uncertain'].includes(c.pendingAction.status)
    ? c.pendingAction : null;
  s.turnGeneration = (s.turnGeneration || 0) + 1;
  s.turnOpen = true;
  if (c.status === 'queued') {
    const qi = queue.indexOf(c.id); if (qi >= 0) queue.splice(qi, 1);
  }
  if (c.status !== 'running') {   // 桌面端人工接手等场景
    setStatus(c, 'running', 'external-turn');
  }
  startSolve(c, s);
}
function takeWriteupAction(c, s) {
  const action = s.writeupAction;
  delete s.writeupAction;
  return s.turnPurpose === 'writeup' && action && action === c.pendingAction && action.sessionId === c.sessionId
    && action.revision === c.verdictRevision && action.value === c.flag ? action : null;
}
function turnCompleted(c, payload) {
  const s = sessions.get(c.sessionId); if (!s) return;
  s.seenEventAt = now();
  if (!s.turnOpen || (s.awaitingTurnStart && s.awaitingTurnStart === s.turnGeneration)) return;
  pauseSolve(c);
  s.turnOpen = false;
  appendDelta(c, '\n');
  delete s.connectionRetried;
  const dur = payload && payload.duration ? ` (${Math.round(payload.duration / 1000)}s)` : '';
  const line = `\n— 回合结束${dur} —\n`;
  pushLine(c, line);
  flushLogBuf(c); // 回合边界立即落盘:崩溃恢复时日志完整到回合末尾
  const action = takeWriteupAction(c, s);
  const startOffset = s.writeupStartOffset;
  delete s.writeupStartOffset;
  if (action) {
    const tail = s.rb.tail(Math.min(s.rb.cap, 200000)), base = s.rb.total - tail.length, ex = remoteExecutors.get(executorIdOf(c));
    // 优先按发送收尾指令前记录的缓冲偏移截取本轮输出(避免 session/send 回显晚于首字到达时截断回复);
    // 其次按 inputId 回显定位;若本轮起始已被环形缓冲挤出或重连丢失,且桌面在线并保留了 prompt,则通过原生历史恢复本轮回复,
    // 绝不拿上一轮残留的围栏冒充本轮 writeup。
    const from = action.inputId ? tail.lastIndexOf('ctf-ops-action:' + action.inputId) : -1;
    const hasStart = Number.isFinite(startOffset) && startOffset >= base;
    const needHistory = !hasStart && from < 0 && !!action.inputId && !!action.prompt && !!zc.desktop && !zc.down;
    if (needHistory) {
      const sid = c.sessionId, generation = s.turnGeneration;
      const current = () => challengeById(c.id) === c && c.sessionId === sid && c.pendingAction === action
        && action.sessionId === sid && action.revision === c.verdictRevision && !action.completedAt
        && sessions.get(sid) === s && s.turnGeneration === generation && !s.turnOpen;
      recoverWriteupArtifact(c, action, current).catch(e => log('[writeup] 历史恢复失败:', e.message));
    } else {
      const reply = hasStart ? tail.slice(startOffset - base) : from >= 0 ? tail.slice(from) : (action.inputId ? '' : tail);
      action.completedAt = now();
      // 远程写的 writeup 要等产物拉回本机才看得到:拉完再核验,否则每次都误判成未落盘。
      // 原生远程题上一回合结束时发起的拉取可能还没完,它早于本轮的 writeup:等它结束后再拉一次,不拿它的结果下结论
      if (ex) Promise.resolve(c.remoteSession?.native ? artifactPulls.get(c.id) : null).then(() => pullRemoteArtifacts(c, ex))
        .then(() => verifyWriteupArtifact(c, action, reply));
      else verifyWriteupArtifact(c, action, reply);
    }
  }
  s.turnPurpose = null;
  if (['running', 'solved', 'review'].includes(c.status)) setStatus(c, idleStatus(c), 'turn-completed');
  if (c.remoteSession?.native) pullRemoteArtifacts(c, remoteExecutors.get(executorIdOf(c)));
  autoWriteup(c);
  pump(); // 有槽位空出则出队下一个
}

// boundary:回合开始/结束这类确认事件。它们证明连接是通的,但不代表模型或工具已经在干活(见 armStartupWatch)。
// opening:其中「回合已开始」的确认。child:子 Agent 的活动信号,算动静,但不计入主回合的事件数(送达判断只认主回合)
const touchSession = (sid, boundary = false, opening = false, child = false) => {
  const s = sessions.get(sid);
  if (!s) return;
  s.seenEventAt = now(); if (!child) s.eventCount = (s.eventCount || 0) + 1;
  if (!boundary) s.workSeen = true;
  const c = challengeBySession(sid); if (!c) return;
  if (s.connectionLost && zc.desktop && !zc.down) delete s.connectionLost; // An event through the live connection proves it.
  if (s.unpersisted) { delete s.unpersisted; indexer.updateTask(c); }
  startSolve(c, s);
  // 卡片上的「最近活动」:工具调用、推理这类不出文字的事件,每 3 秒最多推一条(文字增量本身就是活动信号)
  // 确认事件不推:只收到确认时卡片不该显示「处理中」
  if (!boundary && s.turnOpen && now() - (s.aliveSentAt || 0) >= 3000) { s.aliveSentAt = now(); sseSend({ type: 'alive', challengeId: c.id }); }
  // 迟到的「回合已开始」不撤「疑似未启动」:它之后仍可能什么都不做,而启动检查只有一次,撤掉就只剩 5 分钟后不带重派按钮的提醒
  if (s.stall && !(opening && s.stall.kind === 'startup')) { s.stall = null; sseSend({ type: 'stall', challengeId: c.id, data: null }); }
};
const STALL_SILENT_MS = 5 * 60000;
function setStall(c, s, kind) {
  // 「派发后无输出」比「5 分钟无事件」更具体(卡片上带「停止并重派」),不被后者顶掉
  if (s.stall?.kind === kind || (kind === 'silent' && s.stall?.kind === 'startup')) return;
  s.stall = { kind, since: s.seenEventAt };
  sseSend({ type: 'stall', challengeId: c.id, data: s.stall });
}

// 派发后 90 秒没有任何文字输出、也没有工具或推理活动 → startup stall:比 5 分钟 silent 扫描更早介入,
// 给操作员卡片上的「重派」入口。只收到「回合已开始」的确认不算数:2026-11 决赛-ColdChain 派发后 16 分钟
// 没有一行输出,解题计时却从派发那一刻就在走,说明至少收到过一条事件;按事件条数判断时这种情况不会提醒
const STARTUP_WATCH_MS = 90000;
function armStartupWatch(c, delayMs = STARTUP_WATCH_MS) {
  const sid = c.sessionId;
  setTimeout(() => {
    const s = sessions.get(sid);
    if (!s || !s.turnOpen || s.workSeen || challengeById(c.id) !== c || c.sessionId !== sid
      || c.status !== 'running' || starting.has(c.id) || stopping.has(c.id)) return;
    setStall(c, s, 'startup');
    addTimeline(c, 'dispatch-stalled', `派发后 ${Math.round(STARTUP_WATCH_MS / 1000)} 秒无任何输出，疑似未启动`);
    saveChallenges();
  }, delayMs);
}

// 只对明确的连接中断补一次；桌面接手、改判、关闭提醒都会使定时任务失效。
function scheduleConnectionRetry(c, s, message) {
  if (store.config.retryConnection !== true || c.status !== 'failed' || !c.alert || s.connectionRetried
      || !/Cannot connect to API|ECONNRESET|ETIMEDOUT/i.test(message)) return;
  const { sessionId, alert } = c, generation = s.turnGeneration, model = JSON.stringify(requestModel(c));
  setTimeout(async function retryConnection() {
    if (store.config.retryConnection !== true || challengeById(c.id) !== c || c.archived || c.flag || c.status !== 'failed'
        || c.sessionId !== sessionId || sessions.get(sessionId) !== s || s.turnOpen || s.turnGeneration !== generation
        || c.alert !== alert || s.connectionRetried || JSON.stringify(requestModel(c)) !== model || c.pendingAction || hasPendingUploads(c)) return;
    s.connectionRetried = true;
    try {
      await feedChallenge(c, '上一回合连接中断，请从已有进度继续，不重复已完成的操作。');
    } catch (error) {
      if (c.sessionId === sessionId && challengeById(c.id) === c) {
        addTimeline(c, 'connection-retry-failed', clipText(error.message || '恢复失败', 160));
        saveChallenges(); sseSend({ type: 'refresh' });
      }
    }
  }, 15000 + Math.floor(Math.random() * 15000));
}
function turnFailed(c, payload) {
  const s = sessions.get(c.sessionId);
  if (!s?.turnOpen) return;
  pauseSolve(c); s.turnOpen = false; delete s.awaitingTurnStart; delete s.writeupStartOffset;
  const message = String(payload?.error?.message || payload?.error || payload?.message || '模型回合失败');
  const action = takeWriteupAction(c, s);
  if (action && ['sending', 'sent'].includes(action.status)) {
    action.status = 'failed'; action.error = message; c.wpFed = false;
  }
  s.turnPurpose = null;
  setStatus(c, c.flag ? 'solved' : idleStatus(c) === 'review' ? 'review' : 'failed', 'turn-failed', message);
  if (c.remoteSession?.native) pullRemoteArtifacts(c, remoteExecutors.get(executorIdOf(c)));
  if (!action) scheduleConnectionRetry(c, s, message);
  flushLogBuf(c); sseSend({ type: 'refresh' }); autoWriteup(c); pump();
}

zc.notifyHandler = j => {
  const p = j.params || {};
  if (typeof p !== 'object' || Array.isArray(p)) return;
  if (j.method === 'session/event' && quizSessionEvent(p)) return; // 理论题经桌面作答的会话(server/quiz.js),不属于任何题目
  const s = sessions.get(p.sessionId);
  const ending = (j.method === 'session/event' && p.type === 'turn.completed')
    || (j.method === 'state.updated' && p.reason === 'prompt_completed')
    || (j.method === 'computer-use/operation-event' && p.kind === 'turn-completed');
  if (ending && s?.awaitingTurnStart && s.awaitingTurnStart === s.turnGeneration) return;
  const failed = (j.method === 'session/event' && p.type === 'turn.failed')
    || (j.method === 'state.updated' && p.reason === 'prompt_failed')
    || (j.method === 'computer-use/operation-event' && p.kind === 'turn-failed');
  if (failed && s?.awaitingTurnStart === s?.turnGeneration && starting.has(s?.challengeId)) return;
  if (s && !ending && ((j.method === 'session/event' && (/tool/i.test(p.type || '') || (p.type === 'activity' && !p.agent)))
    || (j.method === 'computer-use/operation-event' && p.kind))) delete s.awaitingTurnStart;
  if (j.method === 'session/event') {
    const c = challengeBySession(p.sessionId); if (!c) return;
    if (p.type === 'settings') { if (s) delete s.nativeSettings; return; } // Changed elsewhere: the next send re-reads.
    if (!publicAgent(p.agent)) touchSession(p.sessionId, /^turn\./.test(p.type || ''), p.type === 'turn.started');
    else if (p.type === 'activity') touchSession(p.sessionId, false, false, true); // 子 Agent 在跑工具或推理:不出文字也不是静默
    if (p.type === 'model.streaming') {
      const pl = p.payload || {};
      // Current runtimes identify each speech segment by assistantMessageId (not partId); either key must start a new section.
      if (pl.kind === 'text_delta' && typeof pl.delta === 'string') appendDelta(c, pl.delta, pl.assistantMessageId ?? pl.partId, p.agent);
      else if (typeof pl.delta === 'string') { const s = sessions.get(c.sessionId); if (s) delete s.awaitingTurnStart; }
    } else if (p.type === 'agent.status' && publicAgent(p.agent)) {
      const status = { started: '开始执行', completed: '本轮完成', failed: '本轮失败', unavailable: '实时订阅不可用，可在结束后查看历史摘要' }[p.payload?.status];
      if (status) pushLine(c, '\n' + status + '\n', 'subagent', p.agent);
    } else if (p.type === 'turn.started') turnStarted(c);
    else if (p.type === 'turn.completed') turnCompleted(c, p.payload);
    else if (p.type === 'turn.failed') turnFailed(c, p.payload);
    return;
  }
  if (j.method === 'state.updated' && p.sessionId) {
    const c = challengeBySession(p.sessionId); if (!c) return;
    touchSession(p.sessionId, /^prompt_/.test(p.reason || ''), p.reason === 'prompt_started');
    if (p.reason === 'prompt_started') turnStarted(c);
    else if (p.reason === 'prompt_completed') turnCompleted(c, null);
    else if (p.reason === 'prompt_failed') turnFailed(c, p);
    return;
  }
  if (j.method === 'computer-use/operation-event' && p.sessionId) {
    const c = challengeBySession(p.sessionId); if (!c) return;
    touchSession(p.sessionId, /^turn-/.test(p.kind || ''), p.kind === 'turn-started');
    if (p.kind === 'turn-started') turnStarted(c);
    else if (p.kind === 'turn-completed') turnCompleted(c, null);
    else if (p.kind === 'turn-failed') turnFailed(c, p);
  }
};

// 事件热路径(每条文本增量都查一次)的 O(1) 索引;命中校验 sessionId 归属,漏删自愈
const sidIndex = new Map();
const challengeBySession = sid => {
  if (!sid) return undefined;
  const hit = sidIndex.get(sid);
  if (hit && hit.sessionId === sid) return hit;
  if (hit) sidIndex.delete(sid);
  const c = store.challenges.find(x => x.sessionId === sid);
  if (c) sidIndex.set(sid, c);
  return c;
};
