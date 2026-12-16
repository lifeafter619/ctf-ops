'use strict';
route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/approve$/, async (req, res, m) => {
  const body = await readJsonBody(req), c = challengeById(m[1]);
  if (!c) throw httpError(404, '题目不存在');
  if (!c.preparation) throw httpError(400, '本题未启用材料审批');
  if (!['analysis', 'full'].includes(body.phase)) throw httpError(400, 'phase 需为 analysis 或 full');
  if (body.start !== undefined && typeof body.start !== 'boolean') throw httpError(400, 'start 必须为布尔值');
  if (turnActive(c) || dispatches.has(c.id) || c.status === 'queued' || hasPendingUploads(c) || artifactPulls.has(c.id)) throw httpError(409, '本题正在运行、排队或传输，请完成后审批');
  if (c.archived) throw httpError(409, '题目已归档');
  if (preparationChecks.has(c.id)) throw httpError(409, '正在核对材料');
  preparationChecks.add(c.id);
  try {
  const readiness = preparation.readiness(c);
  if (!readiness.phases.includes(body.phase)) throw httpError(409, readiness.reasons.join('；') || '材料尚未就绪');
  await verifyPreparationFiles(c);
  if (!checkToken(req, new URL(req.url, 'http://x'))) throw httpError(401, '令牌已失效');
  if (challengeById(c.id) !== c) throw httpError(409, '题目已变化');
  if (c.archived || turnActive(c) || dispatches.has(c.id) || c.status === 'queued' || hasPendingUploads(c) || artifactPulls.has(c.id)) throw httpError(409, '材料校验期间题目状态已变化，请稍后审批');
  const selection = validateExecutorSelection(c, c.routeManual ? {} : { executor: preparation.route(c, store.config.dispatchRouting) });
  const previous = { ...c, timeline: c.timeline.slice() };
  const abandoned = applyExecutorSelection(c, selection);
  const key = preparationKey(c, body.phase);
  if (c.approval?.key === key && c.approval.sentAt && c.sessionId && ['queued', 'running', 'idle', 'solved', 'review'].includes(c.status)) return json(res, 200, { ok: true, alreadyStarted: true, status: c.status });
  c.approval = { phase: body.phase, key, at: now() };
  if (!store._save('challenges.json', store.challenges)) { Object.assign(c, previous); throw httpError(507, '审批保存失败'); }
  releaseExecutorSession(c, abandoned);
  addTimeline(c, 'preparation-approved', `${body.phase === 'analysis' ? '附件分析' : '完整解题'} → ${executorIdOf(c)}`);
  if (body.start) {
    if (c.sessionId && c.status !== 'draft' && (c.status !== 'interrupted' || zc.desktop || c.remoteSession?.id)) {
      c.preparedContinue = true;
      if (poolFull(c)) enqueue(c); else await startPrepared(c);
    } else await dispatchChallenge(c);
  }
  saveChallenges(); sseSend({ type: 'refresh' });
  json(res, 200, { ok: true, status: c.status, preparationState: preparationView(c) });
  } finally { preparationChecks.delete(c.id); }
});
route('DELETE', /^\/api\/challenges\/(c_[0-9a-f]+)\/approve$/, (req, res, m) => {
  const c = challengeById(m[1]);
  if (!c) throw httpError(404, '题目不存在');
  if (turnActive(c) || dispatches.has(c.id) || preparationChecks.has(c.id)) throw httpError(409, '先停止当前回合再撤销审批');
  const old = { approval: c.approval, preparedContinue: c.preparedContinue }; invalidatePreparation(c);
  if (!store._save('challenges.json', store.challenges)) { Object.assign(c, old); throw httpError(507, '撤销审批保存失败'); }
  sseSend({ type: 'refresh' }); json(res, 200, { ok: true });
});
