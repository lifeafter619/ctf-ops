'use strict';
const taskGraph = require('./task-graph.cjs');
function graphPath(c, suffix = '') {
  if (!/^c_[0-9a-f]+$/.test(c.id)) throw httpError(400, 'Invalid task identity');
  const directory = path.join(stateDir(), 'task-graphs');
  fs.mkdirSync(directory, { recursive: true });
  if (fs.lstatSync(directory).isSymbolicLink()) throw httpError(403, '执行图目录不能是链接');
  const file = path.join(directory, c.id + '.json' + suffix), entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink > 1)) throw httpError(403, '执行图文件不能是链接');
  return file;
}
function readTaskGraph(c) {
  const file = graphPath(c), size = fs.statSync(file, { throwIfNoEntry: false })?.size;
  if (size === undefined) return { revision: 0, nodes: [] };
  if (size > 1048576) throw httpError(507, '执行图文件超出上限，请人工检查');
  try { return taskGraph.validateStored(JSON.parse(fs.readFileSync(file, 'utf8'))); }
  catch { throw httpError(507, '执行图文件损坏，请人工检查'); }
}
function checkGraphEvidence(c, evidence) {
  for (const relative of evidence) {
    taskGraph.evidencePath(relative);
    let file = checkedTaskDir(c);
    for (const segment of relative.split('/')) {
      file = path.join(file, segment);
      const entry = fs.lstatSync(file, { throwIfNoEntry: false });
      if (entry?.isSymbolicLink() || entry?.nlink > 1 && entry.isFile()) throw httpError(403, '证据路径不允许链接');
    }
    const entry = fs.statSync(file, { throwIfNoEntry: false });
    if (entry && !entry.isFile()) throw httpError(400, '证据引用必须是文件');
    // Remote evidence may not have been pulled yet; existence is displayed, never assumed.
  }
}
function saveTaskReport(c, body, source, sessionId) {
  if (!body || typeof body !== 'object' || body.targetKey !== preparation.targetKey(c)) throw httpError(409, '靶机标识已变化，请刷新执行图');
  if (c.archived) throw httpError(409, '已归档题目不可修改执行图');
  const graph = readTaskGraph(c);
  if (source !== 'agent' && body.revision !== graph.revision) throw httpError(409, '执行图版本已变化，请刷新');
  const next = taskGraph.report(graph, body.node, { targetKey: body.targetKey, sessionId, source, at: now() });
  checkGraphEvidence(c, next.nodes.find(n => n.id === body.node.id).evidence);
  if (next !== graph) {
    const serialized = JSON.stringify(next);
    if (Buffer.byteLength(serialized) > 1048576) throw httpError(409, '执行图达到 1 MiB 上限，请压缩摘要和证据引用');
    const file = graphPath(c), temp = graphPath(c, '.' + rid(12) + '.tmp');
    try { fs.writeFileSync(temp, serialized, { encoding: 'utf8', flag: 'wx' }); fs.renameSync(temp, file); }
    catch (e) { try { fs.unlinkSync(temp); } catch {} throw httpError(507, '执行图保存失败：' + e.message); }
    c.graphSummary = { revision: next.revision, nodes: next.nodes.length, updatedAt: now() };
    saveChallenges(); sseSend({ type: 'refresh' });
  }
  return taskGraph.view(next, body.targetKey);
}
function explorationPrompt(c) {
  return `\n\n执行图进度（可选，仅在关键里程碑报告，不写推理过程、flag 或凭据）：\n`
    + `独占一行输出 CTF_PROGRESS: {"targetKey":"${preparation.targetKey(c)}","node":{"id":"stable_id","kind":"intent","summary":"简短目标","status":"open","parents":[],"evidence":[]}}\n`
    + `kind 可为 intent/fact/finding；status 为 open/active/blocked/done/rejected。parents 引用已报告节点；evidence 是本题相对文件路径。finding 必须引用证据；intent 完成时加 outcome。更新同一节点保留 kind/parents，带 version（首次创建后为 1，每次变更加 1）。只报告自己的节点，子 Agent 结果由主会话核对后汇总；图节点不创建会话，也不判 flag。`;
}
function ingestTaskProgress(c, s, delta, partId, agent, separator) {
  if (agent || separator || !s.turnOpen || s.turnPurpose === 'writeup') return;
  if (!s.progress || s.progressGeneration !== s.turnGeneration) {
    s.progress = new taskGraph.ProgressLines(); s.progressGeneration = s.turnGeneration; s.progressPartId = partId;
    s.progressWindow = 0; s.progressCount = 0;
  }
  const reject = message => {
    c.graphWarning = String(message).slice(0, 240);
    if (now() - (s.progressWarningAt || 0) >= 30000) { s.progressWarningAt = now(); sseSend({ type: 'refresh' }); }
  };
  const accept = body => {
    if (now() - s.progressWindow > 60000) { s.progressWindow = now(); s.progressCount = 0; }
    if (++s.progressCount > 30) throw httpError(429, '每分钟最多接收 30 条执行图进度');
    saveTaskReport(c, body, 'agent', c.sessionId); delete c.graphWarning;
  };
  if (partId !== s.progressPartId) { s.progress.feed('\n', accept, reject); s.progressPartId = partId; }
  s.progress.feed(delta, accept, reject);
}
function observeChild(c, agent, status) {
  if (!agent || !['started', 'completed', 'failed', 'unavailable'].includes(status)) return;
  const entries = c.observedAgents ||= [], prior = entries.find(a => a.sessionId === agent.sessionId && a.parentSessionId === c.sessionId);
  if (prior?.status === status) return;
  const row = { ...agent, status, parentSessionId: c.sessionId, updatedAt: now() };
  if (prior) Object.assign(prior, row); else { entries.push(row); if (entries.length > 32) entries.shift(); }
  saveChallenges(); sseSend({ type: 'refresh' });
}
route('GET', /^\/api\/challenges\/(c_[0-9a-f]+)\/graph$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const graph = taskGraph.view(readTaskGraph(c), preparation.targetKey(c));
  if (c.graphSummary?.revision !== graph.revision) {
    c.graphSummary = { revision: graph.revision, nodes: graph.nodes.length, updatedAt: graph.nodes.reduce((at, n) => Math.max(at, n.updatedAt), 0) };
    saveChallenges();
  }
  for (const node of graph.nodes) node.evidenceAvailable = node.evidence.map(relative => {
    try { checkGraphEvidence(c, [relative]); return fs.statSync(path.join(checkedTaskDir(c), relative), { throwIfNoEntry: false })?.isFile() === true; } catch { return false; }
  });
  json(res, 200, { ...graph, sessionId: c.sessionId || null, agents: c.observedAgents || [], warning: c.graphWarning || null });
});
route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/graph$/, async (req, res, m) => {
  const body = await readJsonBody(req), c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  json(res, 200, saveTaskReport(c, body, 'operator', c.sessionId));
});
