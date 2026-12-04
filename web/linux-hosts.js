/* Linux tool hosts: assignment controls shared by settings, composer and cards. */
function syncLinuxSelection(box, value, inherited, changed, config = ST.config.linux) {
  const hosts = config?.hosts || [], signature = JSON.stringify([hosts.map(h => [h.id, h.name, h.enabled]), value, inherited]);
  if (box.dataset.signature === signature) return;
  box.dataset.signature = signature;
  const selected = value ?? inherited ?? [], names = selected.map(id => hosts.find(h => h.id === id)).filter(h => h?.enabled).map(h => h.name);
  let summary = box.querySelector('summary');
  if (!summary) { summary = el('summary'); box.append(summary); }
  summary.textContent = 'SSH Linux 工具机：' + (value == null ? '跟随默认 · ' : '') + (names.join('、') || '不使用');
  box.querySelector('.linux-options')?.remove();
  const options = el('div', 'linux-options');
  if (inherited !== undefined) {
    const label = el('label'), input = el('input'); input.type = 'checkbox'; input.name = 'inherit'; input.checked = value == null;
    label.append(input, document.createTextNode('跟随题型 / 全局默认')); options.append(label);
    input.onchange = () => changed(input.checked ? null : [...selected]);
  }
  for (const host of hosts) {
    const label = el('label'), input = el('input'); input.type = 'checkbox'; input.dataset.host = host.id;
    input.checked = selected.includes(host.id); input.disabled = inherited !== undefined && value == null;
    label.append(input, document.createTextNode(host.name + (host.enabled ? '' : '（已停用）'))); options.append(label);
    input.onchange = () => changed([...options.querySelectorAll('[data-host]:checked')].map(input => input.dataset.host));
  }
  if (!hosts.length) options.append(el('p', 'hint', '先在设置 → 连接中添加 Linux 环境。'));
  options.append(el('p', 'hint', '可选一台或多台；取消所有选择表示不使用 Linux。选择将在下次新派发时写入提示词。'));
  box.append(options);
}
function linuxInherited(boardId) { return ST.config.linux?.byBoard?.[boardId] ?? ST.config.linux?.defaults ?? []; }
function syncComposerLinux(board) {
  const box = composer.querySelector('.linux-selection');
  if (box.dataset.board !== board.id) { box.dataset.board = board.id; box._value = null; }
  syncLinuxSelection(box, box._value ?? null, linuxInherited(board.id), value => { box._value = value; syncComposerLinux(board); });
}

let linuxSettingsDraft = null, linuxSaveChain = Promise.resolve(), linuxSaveCount = 0, linuxDeleting = false;
const linuxConnectionVersions = new Map();
const linuxConnectionKey = host => JSON.stringify([host.source, host.alias, host.host, host.user, host.port, host.enabled]);
function renderLinuxSettings(body, config = linuxSaveCount || linuxDeleting ? linuxSettingsDraft : structuredClone(ST.config.linux || { hosts: [], defaults: [], byBoard: {} })) {
  linuxSettingsDraft = config;
  const section = el('div', 'sec linux-settings');
  section.innerHTML = '<div class="sec-t">SSH Linux 工具机</div><p class="hint">AI 按提示词连接的辅助机器，与运行会话的 zcode 原生远程项目分别配置；无需在工具机安装 AI。写入限定本题目录，普通 SSH 不提供强制隔离。可选连接检测使用本机 SSH 身份，首次使用请先在终端登录并核对主机指纹。</p><div class="row3"><button class="btn ghost" name="import-ssh">读取本机 SSH config</button><button class="btn ghost" name="add-linux">+ 手动添加</button></div><div name="ssh-import" role="status"></div><div class="linux-host-rows"></div><div class="linux-assignments"></div><p class="hint" name="linux-save-status" role="status" aria-live="polite"></p>';
  const rows = section.querySelector('.linux-host-rows'), assignments = section.querySelector('.linux-assignments'), note = section.querySelector('[name=linux-save-status]');
  const addAlias = el('button', 'btn ghost', '+ 填写 SSH 别名'); addAlias.name = 'add-linux-alias';
  section.querySelector('.row3').append(addAlias);
  const save = () => {
    if (config.hosts.some(h => !h.name.trim() || h.source === 'ssh' && !h.alias?.trim() || h.source === 'manual' && (!h.host?.trim() || !h.user?.trim() || !h.port))) {
      note.textContent = '请填写主机名称及 SSH 别名，或主机地址、用户和端口。'; return Promise.resolve(false);
    }
    const snapshot = structuredClone(config);
    linuxSettingsDraft = config; linuxSaveCount++;
    return linuxSaveChain = linuxSaveChain.catch(() => {}).then(async () => {
      note.textContent = '正在保存…';
      try {
        await api('PUT', '/api/config', { linux: snapshot });
        ST.config.linux = snapshot; note.textContent = '已保存 · 下次新派发生效'; savedNote(); fetchStateSoon(); return true;
      } catch (error) { note.textContent = error.message; toast(error.message, 'err'); return false; }
      finally { linuxSaveCount--; }
    });
  };
  const renderAssignments = () => {
    assignments.replaceChildren(el('div', 'sec-t', '默认分配'));
    const global = el('details', 'linux-selection');
    syncLinuxSelection(global, config.defaults, undefined, value => { config.defaults = value; renderAssignments(); save(); }, config);
    assignments.append(global);
    for (const board of ST.boards) {
      const row = el('div', 'fld'), title = el('span', 'hint', esc(board.name)), box = el('details', 'linux-selection');
      syncLinuxSelection(box, config.byBoard[board.id] ?? null, config.defaults, value => {
        if (value === null) delete config.byBoard[board.id]; else config.byBoard[board.id] = value;
        renderAssignments(); save();
      }, config);
      row.append(title, box); assignments.append(row);
    }
  };
  const healthText = host => {
    const h = host.health;
    return !h ? '尚未检测；系统版本为手动配置，未验证。'
      : `${h.sshOk ? 'SSH 可连接' : 'SSH 不可连接'} · ${h.systemOk ? `${h.os} · ${h.arch} · ${h.kernel}` : '系统未识别'} · ${new Date(h.checkedAt).toLocaleString()}${h.error ? ' · ' + h.error : ''}`;
  };
  const renderHost = host => {
    const row = el('div', 'exrow'); row.dataset.linuxHost = host.id;
    row.innerHTML = `<div class="ex-head"><label><input type="checkbox" name="enabled" ${host.enabled ? 'checked' : ''}> 启用</label><span>${host.source === 'ssh' ? 'SSH config 别名' : '手动主机'}</span><button class="iconbtn" name="delete-linux" aria-label="删除 Linux 主机">删除</button></div><div class="ex-fields"></div><div class="row3"><button class="btn ghost" name="probe-linux">检查连接并识别系统</button></div><p class="hint" role="status" aria-live="polite"></p>`;
    const fields = row.querySelector('.ex-fields'), status = row.querySelector('[role=status]'), probe = row.querySelector('[name=probe-linux]');
    status.textContent = healthText(host); probe.disabled = !host.enabled;
    for (const [key, label, placeholder] of [['name', '名称', '如 Web 实验机'], ...(host.source === 'ssh' ? [['alias', 'SSH 别名', '如 lab-pwn']] : [['host', 'IP / 域名', '192.0.2.10'], ['user', 'SSH 用户', 'ctf'], ['port', 'SSH 端口', '22']]), ['os', '系统与版本（预设或自填）', '未检测 / 未知']]) {
      const field = el('div', 'fld'), lab = el('label', '', label), input = el('input'); input.name = key; input.value = host[key] ?? ''; input.placeholder = placeholder;
      if (key === 'port') { input.type = 'number'; input.min = '1'; input.max = '65535'; input.step = '1'; }
      if (key === 'os') input.setAttribute('list', 'linux-os-presets');
      input.onchange = () => {
        if (!input.reportValidity()) return;
        host[key] = key === 'port' ? Number(input.value) : input.value.trim();
        if (['alias', 'host', 'user', 'port'].includes(key)) {
          linuxConnectionVersions.set(host.id, (linuxConnectionVersions.get(host.id) || 0) + 1);
          delete host.health; status.textContent = healthText(host);
        }
        renderAssignments(); save();
      };
      field.append(lab, input); fields.append(field);
    }
    row.querySelector('[name=enabled]').onchange = e => {
      host.enabled = e.target.checked; linuxConnectionVersions.set(host.id, (linuxConnectionVersions.get(host.id) || 0) + 1);
      delete host.health; status.textContent = healthText(host); probe.disabled = !host.enabled; renderAssignments(); save();
    };
    row.querySelector('[name=delete-linux]').onclick = async () => {
      if (!confirm(`删除 Linux 主机「${host.name || host.id}」？`)) return;
      // Pause edits until deletion is accepted, so queued saves cannot repeat a rejected deletion.
      linuxDeleting = true; section.inert = true;
      const previous = { ...config, byBoard: { ...config.byBoard } };
      config.hosts = config.hosts.filter(h => h.id !== host.id); config.defaults = config.defaults.filter(id => id !== host.id);
      for (const key of Object.keys(config.byBoard)) config.byBoard[key] = config.byBoard[key].filter(id => id !== host.id);
      if (!await save()) Object.assign(config, previous);
      linuxDeleting = false;
      const current = document.querySelector('.linux-settings'), parent = current?.parentElement;
      if (parent) {
        current.remove(); renderLinuxSettings(parent, config);
        parent.querySelector('[name=linux-save-status]').textContent = note.textContent;
      }
    };
    probe.onclick = () => runAction(probe, async () => {
      const key = linuxConnectionKey(host), version = linuxConnectionVersions.get(host.id) || 0;
      const unchanged = () => key === linuxConnectionKey(host) && version === (linuxConnectionVersions.get(host.id) || 0) && config.hosts.includes(host);
      if (!await save()) return;
      if (!unchanged()) return;
      status.textContent = '检测中…';
      try {
        const result = await api('POST', `/api/linux/hosts/${encodeURIComponent(host.id)}/probe`, {});
        if (!unchanged()) { status.textContent = '主机配置已改变，旧检测结果已丢弃，请重新检测。'; return; }
        host.health = result.health; status.textContent = healthText(host); fetchStateSoon();
      }
      catch (error) { status.textContent = error.message; throw error; }
    });
    rows.append(row); labelFields(row);
  };
  const add = host => {
    if (config.hosts.length >= 32) { toast('最多添加 32 台 Linux 主机', 'err'); return; }
    host.id = 'linux_' + [...crypto.getRandomValues(new Uint8Array(8))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    config.hosts.push(host);
    if (config.hosts.length === 1) config.defaults = [host.id];
    renderHost(host); renderAssignments();
  };
  for (const host of config.hosts) renderHost(host);
  section.querySelector('[name=add-linux]').onclick = () => add({ name: '', source: 'manual', host: '', user: 'ctf', port: 22, os: 'Ubuntu 24.04 LTS', enabled: true });
  addAlias.onclick = () => add({ name: '', source: 'ssh', alias: '', os: '', enabled: true });
  const importButton = section.querySelector('[name=import-ssh]');
  importButton.onclick = () => runAction(importButton, async () => {
    const result = await api('GET', '/api/linux/ssh-hosts'), target = section.querySelector('[name=ssh-import]');
    target.replaceChildren(el('p', 'hint', esc(result.configPath)), el('p', 'hint', esc((result.warnings || []).join(' '))));
    if (!result.hosts.length) target.append(el('p', 'hint', '没有找到可导入的主机；可手动添加 IP/域名，或编辑本机 SSH config 后重试。'));
    for (const { alias } of result.hosts) {
      const button = el('button', 'btn ghost', esc(alias)); button.dataset.alias = alias;
      button.disabled = config.hosts.some(host => host.source === 'ssh' && host.alias === alias);
      button.onclick = async () => { add({ name: alias, alias, source: 'ssh', os: '', enabled: true }); button.disabled = true; await save(); };
      target.append(button);
    }
  });
  const presets = el('datalist'); presets.id = 'linux-os-presets';
  for (const value of ['Ubuntu 24.04 LTS', 'Ubuntu 22.04 LTS', 'Kali Linux', 'Debian 13', 'Debian 12', 'Fedora Linux', 'Arch Linux', 'Rocky Linux']) presets.append(new Option(value, value));
  section.inert = linuxDeleting;
  if (linuxDeleting) note.textContent = '正在删除主机…';
  section.append(presets); renderAssignments(); body.append(section);
}
