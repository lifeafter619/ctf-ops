/* Task graph is loaded only while the operator opens it. */
function refreshTaskGraph(c, card) {
  let panel = card.querySelector('.task-graph');
  if (!panel) {
    panel = el('details', 'task-graph');
    const summary = el('summary'); summary.textContent = '执行图 · 展开查看';
    const body = el('div', 'preparation-fields'); panel.append(summary, body); card.querySelector('.card-b').append(panel);
    panel.ontoggle = () => { if (panel.open) loadTaskGraph(c.id, panel); else { panel._request = (panel._request || 0) + 1; panel._graph = null; body.replaceChildren(); } };
  }
  panel.querySelector('summary').textContent = `执行图 · ${c.graphSummary?.nodes || 0} 个节点${c.graphWarning ? ' · 有报告未接收' : ''}`;
  if (panel.open && panel._graph && c.graphTargetKey && panel._graph.targetKey !== c.graphTargetKey) {
    panel.querySelector('summary').textContent += ' · 靶机已变化，请刷新';
    const note = panel.querySelector('[name=graph-status]');
    if (note) note.textContent = '靶机已变化，以下是旧快照；请刷新后核对过期记录。';
    panel.querySelectorAll('form input,form select,form textarea,form button,li button').forEach(control => control.disabled = true);
  }
  if (panel.open && panel._graph && panel._graph.revision !== c.graphSummary?.revision)
    panel.querySelector('summary').textContent += ' · 有更新，点击刷新';
}
async function loadTaskGraph(id, panel) {
  const request = panel._request = (panel._request || 0) + 1, body = panel.querySelector('.preparation-fields');
  body.textContent = '读取执行图…';
  try {
    const graph = await api('GET', `/api/challenges/${id}/graph`);
    if (!panel.isConnected || !panel.open || panel._request !== request) return;
    panel._graph = graph; body.replaceChildren();
    const refresh = el('button', 'btn ghost', '刷新执行图'); refresh.name = 'refresh-graph'; refresh.onclick = () => loadTaskGraph(id, panel); body.append(refresh);
    const info = document.createElement('p'); info.className = 'hint';
    info.textContent = '节点是报告的目标、事实与发现，不代表独立会话或已验证结论。证据引用需人工核对；远端文件可能尚未回收。'; body.append(info);
    const timing = document.createElement('p'); timing.className = 'hint'; timing.setAttribute('name', 'graph-status');
    const coverage = challengesById.get(id)?.toolTiming;
    timing.textContent = coverage === 'observed' ? '工具计时：已收到调用标识，仅覆盖已观察调用。' : coverage === 'partial' ? '工具计时记录不完整（事件不兼容、重连或达到上限），无提醒不代表无长任务。' : '工具计时尚不可用，当前只根据活动和文字输出监视。'; body.append(timing);
    if (graph.warning) { const warning = document.createElement('p'); warning.textContent = graph.warning; body.append(warning); }
    const owner = document.createElement('p'); owner.textContent = '当前主会话：' + (graph.sessionId || '尚未派发'); body.append(owner);
    for (const agent of graph.agents || []) {
      const row = document.createElement('p'); row.textContent = `已观察子会话 ${agent.name} · ${agent.status} · ${agent.sessionId}${agent.parentSessionId !== graph.sessionId ? '（历史主会话）' : ''}`; body.append(row);
    }
    const labels = { intent: '目标', fact: '事实报告', finding: '发现报告' }, statuses = { open: '待处理', active: '进行中', blocked: '受阻', done: '完成', rejected: '已排除' };
    const list = document.createElement('ol');
    for (const node of graph.nodes) {
      const row = document.createElement('li'), title = document.createElement('p'), detail = document.createElement('p');
      title.textContent = `${node.id} · ${labels[node.kind] || node.kind} · ${statuses[node.status] || node.status}${node.stale ? ' · 旧靶机记录' : ''}：${node.summary}`;
      detail.className = 'hint'; detail.textContent = `依赖：${node.parents.join(', ') || '无'} · ${node.source} · ${node.confidence} · 会话 ${node.sessionId || '无'}${node.outcome ? ' · 结果：' + node.outcome : ''}`;
      row.append(title, detail);
      node.evidence.forEach((file, i) => { const p = document.createElement('p'); p.textContent = `证据：${file}${node.evidenceAvailable?.[i] ? '' : '（本机尚无可核验文件）'}`; row.append(p); });
      const edit = el('button', 'btn ghost', '编辑节点'); edit.disabled = node.stale; edit.onclick = () => fill(node); row.append(edit); list.append(row);
    }
    body.append(list);
    const form = document.createElement('form'); form.className = 'preparation-fields';
    form.innerHTML = `<label>节点 ID<input name="nodeId" required pattern="[A-Za-z0-9_-]{1,64}" maxlength="64"></label>
      <label>类型<select name="kind"><option value="intent">目标</option><option value="fact">事实报告</option><option value="finding">发现报告</option></select></label>
      <label>摘要<input name="summary" required maxlength="500"></label>
      <label>状态<select name="status"><option value="open">待处理</option><option value="active">进行中</option><option value="blocked">受阻</option><option value="done">完成</option><option value="rejected">已排除</option></select></label>
      <label>依据程度<select name="confidence"><option>Reported</option><option>Low</option><option>Medium</option><option>High</option><option>Verified</option></select></label>
      <label>父节点（逗号分隔，最多 8 项）<input name="parents" maxlength="519"></label>
      <label>证据相对路径（每行一个，最多 8 项）<textarea name="evidence" rows="2" maxlength="1927"></textarea></label>
      <label>结果（目标完成时必填）<input name="outcome" maxlength="500"></label>
      <div><button class="btn" type="submit">保存节点</button> <button class="btn ghost" type="button" name="new-node">新节点</button></div><p role="status" name="result"></p>`;
    const fields = form.elements, fill = node => {
      fields.nodeId.value = node.id || ''; fields.nodeId.readOnly = !!node.id; fields.kind.value = node.kind || 'intent'; fields.kind.disabled = !!node.id;
      fields.summary.value = node.summary || ''; fields.status.value = node.status || 'open'; fields.confidence.value = node.confidence || 'Reported';
      fields.parents.value = (node.parents || []).join(', '); fields.parents.readOnly = !!node.id;
      fields.evidence.value = (node.evidence || []).join('\n'); fields.outcome.value = node.outcome || ''; fields.summary.focus();
    };
    fields['new-node'].onclick = () => fill({});
    form.onsubmit = async event => {
      event.preventDefault(); if (!form.reportValidity()) return;
      const button = form.querySelector('[type=submit]'); button.disabled = true;
      try {
        await api('POST', `/api/challenges/${id}/graph`, { revision: graph.revision, targetKey: graph.targetKey, node: {
          id: fields.nodeId.value, kind: fields.kind.value, summary: fields.summary.value, status: fields.status.value, confidence: fields.confidence.value,
          parents: fields.parents.value.split(',').map(v => v.trim()).filter(Boolean), evidence: fields.evidence.value.split('\n').map(v => v.trim()).filter(Boolean), outcome: fields.outcome.value,
        } });
        await loadTaskGraph(id, panel); fetchStateSoon();
      } catch (e) { form.querySelector('[name=result]').textContent = e.message; button.disabled = false; }
    };
    body.append(form);
  } catch (e) {
    if (panel._request !== request || !panel.isConnected) return;
    body.textContent = e.message; const retry = el('button', 'btn', '重试'); retry.onclick = () => loadTaskGraph(id, panel); body.append(retry);
  }
}
