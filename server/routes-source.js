'use strict';
const sourceDigest = value => crypto.createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
const sourceFacts = c => ({ desc: c.desc, address: c.extra?.target || '', materials: c.preparation?.materials,
  'target.kind': c.preparation?.target.kind, 'target.state': c.preparation?.target.state, 'target.expiresAt': c.preparation?.target.expiresAt, 'target.instanceId': c.preparation?.target.instanceId,
  attachments: c.sourceAttachments || [] });
function syncChallengeSource(c, body) {
  if (c.archived || turnActive(c) || dispatches.has(c.id) || preparationChecks.has(c.id) || c.status === 'queued' || hasPendingUploads(c)) throw httpError(409, '回合或材料处理进行中，请稍后同步');
  const incoming = {};
  if (body.attachmentLinks !== undefined) incoming.attachments = preparation.attachmentLinks(body.attachmentLinks);
  if (body.desc !== undefined) {
    if (typeof body.desc !== 'string' || body.desc.length > 262144) throw httpError(400, '描述过长或非法');
    incoming.desc = body.desc;
  }
  if (body.target !== undefined) {
    if (typeof body.target !== 'string' || body.target.length > 4096) throw httpError(400, '目标非法');
    incoming.address = body.target;
  }
  if (body.preparation !== undefined) {
    const patch = body.preparation;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw httpError(400, 'preparation 必须为对象');
    const p = preparation.validate({ ...c.preparation, ...patch,
      ...(patch.target && typeof patch.target === 'object' && !Array.isArray(patch.target) ? { target: { ...c.preparation?.target, ...patch.target } } : {}) });
    if (patch.materials !== undefined) incoming.materials = p.materials;
    if (patch.target !== undefined) {
      for (const field of ['kind', 'state', 'expiresAt', 'instanceId']) if (patch.target && Object.hasOwn(patch.target, field)) incoming['target.' + field] = p.target[field];
      if (['stopped', 'expired'].includes(patch.target?.state)) incoming.address = '';
    }
  }
  const current = sourceFacts(c);
  const source = c.source || { revision: 0, values: {} }, values = { ...source.values }, kept = [];
  if (Object.entries(incoming).every(([key, value]) => values[key] === sourceDigest(value))) return { ok: true, unchanged: true, revision: source.revision, preparationState: preparationView(c) };
  if (!Number.isSafeInteger(body.revision) || body.revision !== source.revision) throw httpError(409, '来源版本已变化，请刷新后同步');
  for (const [key, value] of Object.entries(incoming)) {
    if (Object.hasOwn(values, key) && sourceDigest(current[key]) === values[key]) current[key] = value;
    else if (JSON.stringify(current[key]) !== JSON.stringify(value)) kept.push(key);
    values[key] = sourceDigest(value);
  }
  const previous = { ...c };
  if (JSON.stringify(c.sourceAttachments || []) !== JSON.stringify(current.attachments)) {
    c.sourceAttachments = current.attachments; c.preparationConfirmed = false;
    if (current.attachments.length) current.materials = 'required';
  }
  c.desc = current.desc; c.extra = { ...c.extra, target: current.address };
  if (c.preparation || body.preparation !== undefined) applyPreparation(c, { preparation: { ...c.preparation, materials: current.materials,
    target: { kind: current['target.kind'] || 'unknown', state: current['target.state'] || 'unknown', expiresAt: current['target.expiresAt'], instanceId: current['target.instanceId'] } } });
  c.source = { ...source, revision: source.revision + 1, values };
  if (!store._save('challenges.json', store.challenges)) {
    for (const key of Object.keys(c)) if (!Object.hasOwn(previous, key)) delete c[key];
    Object.assign(c, previous); throw httpError(507, '来源同步保存失败');
  }
  mirrorMeta(c); sseSend({ type: 'refresh' });
  return { ok: true, revision: c.source.revision, preservedManualFields: kept, preparationState: preparationView(c) };
}
function rememberSource(c) {
  c.source = { revision: 1, values: Object.fromEntries(Object.entries(sourceFacts(c)).map(([k, v]) => [k, sourceDigest(v)])) };
}
route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/sync$/, async (req, res, m) => {
  const body = await readJsonBody(req), c = challengeById(m[1]);
  if (!c) throw httpError(404, '题目不存在');
  json(res, 200, syncChallengeSource(c, body));
});
