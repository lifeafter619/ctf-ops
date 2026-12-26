'use strict';
const preparationChecks = new Set();
const preparationFileSignature = disk => { const s = fs.statSync(disk); return [s.size, s.mtimeMs, s.ctimeMs, s.ino].join(':'); };
async function verifyPreparationFiles(c) {
  if (!c.preparation) return;
  for (const a of c.attachments) {
    const disk = checkedTaskFile(c, path.resolve(ROOT, a.diskPath));
    const before = preparationFileSignature(disk);
    if (a.sha256 && a.signature === before) continue;
    const hash = crypto.createHash('sha256');
    let size = 0;
    const file = await fs.promises.open(disk, 'r'), buffer = Buffer.allocUnsafe(1048576);
    try {
      for (;;) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        size += bytesRead; hash.update(buffer.subarray(0, bytesRead));
      }
    } finally { await file.close(); }
    if (before !== preparationFileSignature(disk)) throw httpError(409, '附件在校验期间变化，请重试');
    a.sha256 = hash.digest('hex'); a.size = size; a.signature = before;
  }
}
function markPreparationSent(c) {
  if (!c.preparation) return;
  assertPrepared(c);
  const previous = c.approval.sentAt;
  c.approval.sentAt = now();
  if (!store._save('challenges.json', store.challenges)) {
    if (previous === undefined) delete c.approval.sentAt; else c.approval.sentAt = previous;
    throw httpError(507, '无法保存派发状态，消息尚未发送');
  }
}
function preparationRoute(c) {
  const id = executorIdOf(c);
  return { id, engine: isLocalExecutorId(id) ? null : selectedRemoteEngine(c, executorConfig(id) || {}), linux: store.config.linux, rule: c.routeManual ? null : preparation.route(c, store.config.dispatchRouting), config: isLocalExecutorId(id) ? store.config.workspace : executorConfig(id), model: requestModel(c),
    templates: [store.templates.global, (store.templates.byBoard[c.boardId] || []).find(v => v.id === c.variantId) || store.templates.byBoard[c.boardId]?.[0]] };
}
function preparationKey(c, phase) { return preparation.fingerprint(c, phase, preparationRoute(c)); }
function invalidatePreparation(c) {
  if (!c.preparation) return;
  c.approval = null;
  delete c.preparedContinue;
}
function assertPrepared(c) {
  if (!c.preparation) return;
  const ready = preparation.readiness(c), a = c.approval;
  if (!a || a.key !== preparationKey(c, a.phase)) throw httpError(409, '解题材料或派发配置已改变，请重新审批');
  if (!ready.phases.includes(a.phase)) throw httpError(409, ready.reasons.join('；') || '解题条件未满足');
  if (hasPendingUploads(c)) throw httpError(409, '附件仍在上传，请上传完成后审批');
}
function preparationPrompt(c) {
  if (!c.preparation) return '';
  const t = c.preparation.target;
  return c.approval?.phase === 'analysis'
    ? '\n\n当前阶段：附件分析。仅分析已提供的附件和题面，保存发现及脚本；尚未授权访问靶机。不要创建平台实例、猜测目标地址或等待靶机占用回合。分析结束汇报待验证步骤并结束本轮，等待操作员补齐条件。'
    : `\n\n当前阶段：完整解题。当前授权靶机：${c.extra?.target || '本题无需靶机'}。${t.expiresAt ? '实例到期时间：' + new Date(t.expiresAt).toISOString() + '；过期后停止使用旧地址。' : ''}`;
}
function preparationView(c) {
  let approved = false;
  if (c.approval) try { assertPrepared(c); approved = true; } catch {}
  return c.preparation ? { ...preparation.readiness(c), phase: c.approval?.phase || null, approved,
    completedPhase: c.completedPhase || null } : null;
}
function applyPreparation(c, body, draft = c) {
  const old = JSON.stringify([c.preparation, c.cloudDrives]);
  const drives = [...new Set([...preparation.driveLinks(draft.desc), ...(c.sourceAttachments || []).flatMap(a => preparation.driveLinks(a.url))])].slice(0, 32);
  if (!(body.preparation !== undefined || c.preparation || drives.length)) return;
  c.preparation = preparation.validate(body.preparation ?? c.preparation ?? { materials: 'required' });
  if (JSON.stringify(drives) !== JSON.stringify(c.cloudDrives || []) && body.confirmMaterials !== true) c.preparationConfirmed = false;
  c.cloudDrives = drives;
  if (drives.length && !c.preparationConfirmed) c.preparation.materials = 'required';
  if (old !== JSON.stringify([c.preparation, c.cloudDrives])) invalidatePreparation(c);
}
async function startPrepared(c) {
  assertPrepared(c);
  if (!c.preparedContinue) return startSession(c);
  const qi = queue.indexOf(c.id); if (qi >= 0) queue.splice(qi, 1);
  if (c.status === 'queued') c.status = queuedReturnStatus(c);
  delete c.preparedContinue;
  return feedChallenge(c, '操作员已批准下一阶段。请沿用当前会话的分析与脚本继续。' + preparationPrompt(c) + explorationPrompt(c));
}
const expiryStops = new Map();
async function stopExpiredTargets() {
  for (const c of store.challenges) {
    if (sessions.get(c.sessionId)?.turnPurpose === 'writeup' || !turnActive(c) || c.approval?.phase !== 'full' || !c.preparation?.target.expiresAt || c.preparation.target.expiresAt > now()) continue;
    if (expiryStops.get(c.id) > now()) continue;
    expiryStops.set(c.id, now() + 15000);
    try { await stopChallenge(c, '靶机已过期，停止当前回合；续期并重新审批后继续'); }
    catch (e) { logFailure('停止过期靶机回合失败', e); }
  }
  for (const [id, until] of expiryStops) if (until <= now()) expiryStops.delete(id);
}
setInterval(() => stopExpiredTargets().catch(e => logFailure('靶机到期检查失败', e)), 5000);
