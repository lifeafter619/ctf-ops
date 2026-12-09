function refreshPreparation(c, card) {
  let panel = card.querySelector('.preparation');
  if (!c.preparation) { panel?.remove(); return; }
  if (!panel) { panel = el('details', 'preparation'); card.querySelector('.card-b').prepend(panel); }
  const p = c.preparation, state = c.preparationState || { phases: [], reasons: [] };
  const signature = JSON.stringify([p, state, c.cloudDrives, c.sourceAttachments, c.routeManual, c.turnActive, c.status, c.archived, c.attachments]);
  if (panel._signature === signature || panel.contains(document.activeElement)) return;
  panel._signature = signature;
  panel.replaceChildren(el('summary', '', esc(state.approved ? `已审批：${state.phase === 'analysis' ? '附件分析' : '完整解题'}` : state.reasons.join(' · ') || '材料已就绪，等待审批')));
  const form = el('div', 'preparation-fields');
  form.innerHTML = `<div class="row3"><label>附件要求<select name="materials"><option value="unknown">待确认</option><option value="none">无需附件</option><option value="required">待补齐</option><option value="ready">已齐全</option></select></label>
    <label>靶机类型<select name="kind"><option value="unknown">待确认</option><option value="none">无需靶机</option><option value="static">固定靶机</option><option value="dynamic">动态靶机</option></select></label>
    <label>实例状态<select name="state"><option value="unknown">待确认</option><option value="stopped">未创建</option><option value="starting">启动中</option><option value="running">运行中</option><option value="expired">已过期</option></select></label></div>
    <label>到期时间（可选）<input name="expires" type="datetime-local" step="any"></label>
    <label>实例标识（重建靶机后更换，可选）<input name="instanceId" maxlength="200"></label>
    <label class="checkrow"><input name="partial" type="checkbox">允许先分析现有附件</label>
    <label class="checkrow"><input name="automatic" type="checkbox">按比赛和题型规则选择执行位置</label>
    <button class="btn" name="save-preparation">确认并保存材料要求</button><div class="preparation-actions"></div>`;
  for (const [name, value] of [['materials', p.materials], ['kind', p.target.kind], ['state', p.target.state]]) form.querySelector(`[name=${name}]`).value = value;
  const expiry = form.querySelector('[name=expires]');
  if (p.target.expiresAt != null) {
    const date = new Date(p.target.expiresAt);
    expiry.valueAsNumber = date.getTime() - date.getTimezoneOffset() * 60000;
  }
  const displayedExpiry = expiry.value;
  form.querySelector('[name=partial]').checked = p.allowPartial;
  form.querySelector('[name=instanceId]').value = p.target.instanceId || '';
  form.querySelector('[name=automatic]').checked = !c.routeManual;
  form.querySelector('[name=save-preparation]').onclick = async () => {
    try {
      await waitForEdits(c);
      if (!expiry.reportValidity()) return;
      // Keep the original instant for an unchanged wall time during a daylight-saving overlap.
      const expiresAt = expiry.value === displayedExpiry ? p.target.expiresAt : Date.parse(expiry.value);
      await api('PUT', `/api/challenges/${c.id}`, { confirmMaterials: true, routeManual: !form.querySelector('[name=automatic]').checked,
        preparation: { ...p, materials: form.querySelector('[name=materials]').value, allowPartial: form.querySelector('[name=partial]').checked,
          target: { kind: form.querySelector('[name=kind]').value, state: form.querySelector('[name=state]').value, instanceId: form.querySelector('[name=instanceId]').value, ...(expiry.value ? { expiresAt } : {}) } } });
      form.querySelector('[name=save-preparation]').blur(); panel._signature = null;
      await fetchState(true); toast('材料要求已保存');
    } catch (e) { toast(e.message, 'err'); }
  };
  for (const phase of ['analysis', 'full']) {
    const button = el('button', 'btn acc', phase === 'analysis' ? '审批并分析附件' : '审批并完整解题');
    button.name = 'approve-' + phase;
    button.disabled = !state.phases.includes(phase) || !!c.turnActive || ['running', 'queued'].includes(c.status) || c.archived || attachmentsPending(c);
    button.onclick = async () => {
      button.disabled = true;
      try { await waitForEdits(c); requireAttachmentsReady(c); await api('POST', `/api/challenges/${c.id}/approve`, { phase, start: true }); await fetchState(true); }
      catch (e) { toast(e.message, 'err'); button.disabled = false; }
    };
    form.querySelector('.preparation-actions').append(button);
  }
  if (c.approval) {
    const revoke = el('button', 'btn', '撤销审批（重派前使用）');
    revoke.disabled = !!c.turnActive || c.status === 'running';
    revoke.onclick = async () => { try { await api('DELETE', `/api/challenges/${c.id}/approve`); await fetchState(true); } catch (e) { toast(e.message, 'err'); } };
    form.append(revoke);
  }
  for (const link of [...new Set([...(c.cloudDrives || []), ...(c.sourceAttachments || []).map(a => a.url)])]) {
    const a = el('a'); a.textContent = '人工下载：' + link; a.href = link; a.target = '_blank'; a.rel = 'noreferrer noopener'; form.append(a);
  }
  form.append(el('p', 'hint', '网盘附件需人工下载并拖入本题，再确认已齐全。动态靶机由操作员在原平台创建；填写地址及状态后审批继续。'));
  panel.append(form);
}
function renderRoutingSettings() {
  const section = el('div', 'sec'); section.append(el('div', 'sec-t', '材料审批后的自动派发'));
  const rules = structuredClone(ST.config.dispatchRouting || { default: 'local', byBoard: {}, contests: {} });
  const scope = el('input'); scope.placeholder = '比赛名称；留空为全局规则'; scope.setAttribute('aria-label', '路由规则比赛');
  const rows = el('div');
  const render = () => {
    rows.replaceChildren(); const rule = scope.value ? rules.contests[scope.value] || { byBoard: {} } : rules;
    for (const [key, label] of [['default', '默认位置'], ...ST.boards.map(b => [b.id, b.name])]) {
      const row = el('label'); row.textContent = label; const select = el('select'); select.dataset.board = key;
      select.add(new Option('继承默认', '')); select.add(new Option('本机', 'local'));
      for (const e of ST.config.executors || []) select.add(new Option(e.id + ' · ' + e.host, e.id));
      select.value = (key === 'default' ? rule.default : rule.byBoard?.[key]) || ''; select.onchange = persist; row.append(select); rows.append(row);
    }
  };
  scope.onchange = render;
  async function persist() {
    const rule = { byBoard: {} };
    for (const s of rows.querySelectorAll('select')) if (s.value) { if (s.dataset.board === 'default') rule.default = s.value; else rule.byBoard[s.dataset.board] = s.value; }
    if (scope.value) rules.contests[scope.value] = rule; else { delete rules.default; rules.byBoard = {}; Object.assign(rules, rule); }
    try { await saveSetting({ dispatchRouting: rules }); } catch (e) { toast(e.message, 'err'); }
  }
  render();
  section.append(el('p', 'hint', '优先级：本题手动选择 → 比赛题型 → 比赛默认 → 全局题型 → 全局默认 → 本机。可将 Misc 设为本机，默认设为远端。'), scope, rows);
  return section;
}
function renderBrowserPairing() {
  const section = el('div', 'sec');
  section.innerHTML = `<div class="sec-t">浏览器 Linker 配对</div><p class="hint">安装仓库 browser-linker 扩展，打开已登录的平台页面。配对码只允许采集及附件上传，有效期 12 小时，重启控制台后失效。</p>
    <label>平台地址<input name="origin" type="url" placeholder="https://ctf.example.com"></label><label>比赛名称<input name="contest" maxlength="120"></label>
    <button class="btn" name="pair">生成配对码</button><textarea name="pairing" aria-label="浏览器配对码" readonly hidden></textarea><div class="paired-links"></div>`;
  const refresh = async () => {
    const { links } = await api('GET', '/api/browser/links'); const list = section.querySelector('.paired-links'); list.replaceChildren();
    for (const p of links) { const row = el('div'); row.textContent = p.origin + ' · ' + p.contest + ' '; const revoke = el('button', 'btn', '撤销'); revoke.onclick = async () => { try { await api('DELETE', '/api/browser/links/' + p.id); await refresh(); } catch (e) { toast(e.message, 'err'); } }; row.append(revoke); list.append(row); }
  };
  section.querySelector('[name=pair]').onclick = async () => {
    try {
      const pairing = await api('POST', '/api/browser/pair', { origin: section.querySelector('[name=origin]').value, contest: section.querySelector('[name=contest]').value.trim() });
      const output = section.querySelector('[name=pairing]'); output.hidden = false; output.value = JSON.stringify({ ...pairing, console: location.origin }); output.select(); await refresh();
    } catch (e) { toast(e.message, 'err'); }
  };
  refresh().catch(e => toast(e.message, 'err')); return section;
}
