'use strict';
const browserLinks = new Map();
function browserScope(req, url) {
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  const pair = browserLinks.get(token);
  if (!pair || pair.expiresAt <= now() || pair.ownerToken !== store.config.token) return null;
  if (/^\/api\/browser\/(status|import|poll|result)$/.test(url.pathname)) return pair;
  const match = url.pathname.match(/^\/api\/challenges\/(c_[0-9a-f]+)\/(uploads(?:\/[0-9a-f]{64}(?:\/complete)?)?|attachments)$/);
  const c = match && challengeById(match[1]);
  return c && c.browserOrigin === pair.origin && c.contest === pair.contest ? pair : null;
}
const browserBrief = c => ({ id: c.id, title: c.title, platformId: c.platformId, revision: c.source?.revision || 0,
  preparation: c.preparation, preparationState: preparationView(c), attachments: c.attachments.map(a => ({ name: a.origName, size: a.size })) });
function requireBrowser(req) {
  const pair = browserScope(req, new URL(req.url, 'http://x'));
  if (!pair) throw httpError(401, '浏览器配对已失效，请重新配对');
  return pair;
}
route('POST', /^\/api\/browser\/pair$/, async (req, res) => {
  const body = await readJsonBody(req), url = new URL(preparation.webUrl(body.origin));
  const contest = validateContest(body.contest || '');
  for (const [token, pair] of browserLinks) if (pair.expiresAt <= now() || pair.ownerToken !== store.config.token) browserLinks.delete(token);
  if (browserLinks.size >= 8) throw httpError(409, '最多同时配对 8 个浏览器，请先撤销旧配对');
  const token = crypto.randomBytes(32).toString('base64url'), id = rid(12), expiresAt = now() + 12 * 3600000;
  browserLinks.set(token, { id, origin: url.origin, contest, expiresAt, ownerToken: store.config.token, jobs: new Map(), seenAt: 0 });
  json(res, 200, { id, token, origin: url.origin, contest, expiresAt });
});
route('GET', /^\/api\/browser\/links$/, (req, res) => json(res, 200, { links: [...browserLinks.values()].filter(p => p.ownerToken === store.config.token && p.expiresAt > now()).map(p => ({ id: p.id, origin: p.origin, contest: p.contest, seenAt: p.seenAt, expiresAt: p.expiresAt })) }));
route('DELETE', /^\/api\/browser\/links\/([0-9a-f]+)$/, (req, res, m) => {
  for (const [token, p] of browserLinks) if (p.id === m[1]) browserLinks.delete(token);
  json(res, 200, { ok: true });
});
route('GET', /^\/api\/browser\/status$/, (req, res) => {
  const p = requireBrowser(req);
  json(res, 200, { origin: p.origin, contest: p.contest, maxUploadBytes: maxUploadBytes(), boards: store.boards.map(b => ({ id: b.id, name: b.name })),
    challenges: store.challenges.filter(c => c.browserOrigin === p.origin && c.contest === p.contest).map(browserBrief) });
});
route('POST', /^\/api\/browser\/import$/, async (req, res) => {
  const body = await readJsonBody(req), p = requireBrowser(req);
  const sourceUrl = preparation.webUrl(body.url);
  if (new URL(sourceUrl).origin !== p.origin) throw httpError(403, '采集地址超出配对站点');
  if (typeof body.sourceId !== 'string' || !body.sourceId || body.sourceId.length > 4096) throw httpError(400, '来源题目 ID 非法');
  const platformId = 'browser:' + crypto.createHash('sha256').update(JSON.stringify([p.origin, p.contest, body.sourceId])).digest('hex');
  const existing = store.challenges.find(c => c.platformId === platformId && c.contest === p.contest);
  if (existing) {
    if (existing.browserOrigin !== p.origin) throw httpError(403, '题目归属不匹配');
    const result = syncChallengeSource(existing, { ...body, attachmentLinks: body.attachments });
    return json(res, 200, { ...result, challenge: browserBrief(existing) });
  }
  if (typeof body.title !== 'string' || body.title.length > 500 || typeof body.desc !== 'string' || body.desc.length > 262144 || (body.target !== undefined && (typeof body.target !== 'string' || body.target.length > 4096))) throw httpError(400, '采集字段非法或过长');
  const preparationData = preparation.validate({ ...(body.preparation || {}), sourceUrl });
  const result = createChallenge({ title: body.title, desc: body.desc, extra: { target: body.target || '' }, boardId: body.boardId,
    contest: p.contest, platformId, preparation: preparationData, attachmentLinks: body.attachments || [] }, p.origin);
  const c = result.challenge;
  json(res, 200, { ok: true, challenge: browserBrief(c) });
});
route('POST', /^\/api\/browser\/links\/([0-9a-f]+)\/commands$/, async (req, res, m) => {
  const body = await readJsonBody(req), p = [...browserLinks.values()].find(p => p.id === m[1] && p.ownerToken === store.config.token && p.expiresAt > now());
  if (!p) throw httpError(404, '浏览器未配对');
  for (const [id, job] of p.jobs) if (job.expiresAt <= now()) p.jobs.delete(id);
  if (p.jobs.size >= 32) throw httpError(429, '浏览器命令过多，请读取结果后重试');
  if (!['read', 'open', 'click'].includes(body.action)) throw httpError(400, '浏览器操作仅支持 read/open/click');
  const url = preparation.webUrl(body.url);
  if (new URL(url).origin !== p.origin) throw httpError(403, '浏览器操作超出授权站点');
  if (body.selector !== undefined && (typeof body.selector !== 'string' || body.selector.length > 1000)) throw httpError(400, '选择器非法');
  const id = rid(16), job = { id, action: body.action, url, selector: body.selector || '', expiresAt: now() + 60000, status: 'pending' };
  p.jobs.set(id, job); json(res, 200, { id, status: job.status });
});
route('GET', /^\/api\/browser\/links\/([0-9a-f]+)\/commands\/([0-9a-f]+)$/, (req, res, m) => {
  const p = [...browserLinks.values()].find(p => p.id === m[1] && p.ownerToken === store.config.token && p.expiresAt > now()), job = p?.jobs.get(m[2]);
  if (!job) throw httpError(404, '命令不存在');
  json(res, 200, job.expiresAt <= now() && job.status !== 'done' ? { ...job, status: 'expired' } : job);
});
route('GET', /^\/api\/browser\/poll$/, (req, res) => {
  const p = requireBrowser(req); p.seenAt = now();
  const job = [...p.jobs.values()].find(j => j.status === 'pending' && j.expiresAt > now());
  if (job) job.status = 'delivered';
  json(res, 200, { command: job || null });
});
route('POST', /^\/api\/browser\/result$/, async (req, res) => {
  const body = await readJsonBody(req), p = requireBrowser(req), job = p.jobs.get(body.id);
  if (!job || job.status !== 'delivered' || job.expiresAt <= now()) throw httpError(409, '命令已失效');
  if (typeof body.result !== 'string' || body.result.length > 32768) throw httpError(400, '结果过长或非法');
  job.result = body.result; job.status = 'done'; json(res, 200, { ok: true });
});
