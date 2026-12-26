/* ================= 设置抽屉 ================= */
$('#btn-set').onclick = openDrawer;
$('#drawer-x').onclick = closeDrawer;
$('#drawer-backdrop').onclick = closeDrawer;
document.querySelectorAll('.d-tabs button').forEach(b => b.onclick = () => {
  renderDrawer(b.dataset.tab);
});
document.querySelectorAll('.d-tabs button').forEach((button, index) => button.onkeydown = event => {
  const tabs = [...document.querySelectorAll('.d-tabs button')];
  const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
    : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
  if (next < 0) return;
  event.preventDefault(); tabs[next].focus(); tabs[next].click();
});
let drawerReturnFocus = null, drawerVersion = 0;
const drawerBackground = () => document.querySelectorAll('#top,#workspace-nav,#app,#health');
function closeDrawer() {
  drawerVersion++;
  $('#drawer').classList.remove('open'); $('#drawer-backdrop').hidden = true;
  drawerBackground().forEach(element => element.inert = false);
  (drawerReturnFocus?.isConnected ? drawerReturnFocus : $('#btn-set')).focus();
}
document.addEventListener('keydown', event => {
  if (!$('#drawer').classList.contains('open')) return;
  if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); return; }
  if (event.key !== 'Tab') return;
  const controls = [...$('#drawer').querySelectorAll('button,input,textarea,select,a[href],[tabindex]')]
    .filter(element => !element.disabled && element.tabIndex >= 0 && element.getBoundingClientRect().width);
  const first = controls[0], last = controls[controls.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});
let drawerTab = 'disp', TPL = null;
async function openDrawer() {
  const version = ++drawerVersion;
  if (!$('#drawer').classList.contains('open')) drawerReturnFocus = document.activeElement;
  $('#drawer').classList.add('open');
  $('#drawer-backdrop').hidden = false; drawerBackground().forEach(element => element.inert = true);
  $('#drawer-x').focus(); $('#d-body').replaceChildren(el('div', 'hint', '正在读取设置…'));
  try {
    const templates = await api('GET', '/api/templates');
    if (version === drawerVersion && $('#drawer').classList.contains('open')) { TPL = templates; await renderDrawer(drawerTab); }
    else if (!TPL) TPL = templates;
  } catch (error) { if (version === drawerVersion) drawerError($('#d-body'), error, openDrawer); }
}
function drawerError(body, error, retry) {
  const button = el('button', 'btn ghost', '重新读取'); button.onclick = retry;
  body.replaceChildren(el('div', 'hint', esc('设置读取失败：' + error.message)), button);
}
async function renderDrawer(tab) {
  drawerTab = tab;
  const version = ++drawerVersion;
  document.querySelectorAll('.d-tabs button').forEach(button => {
    const active = button.dataset.tab === tab;
    button.classList.toggle('on', active); button.setAttribute('aria-selected', String(active)); button.tabIndex = active ? 0 : -1;
  });
  $('#d-body').setAttribute('aria-labelledby', 'tab-' + tab);
  const body = el('div', 'd-content'); $('#d-body').replaceChildren(body);
  try {
    if (tab === 'tpl') {
      const templates = TPL || await api('GET', '/api/templates');
      if (version !== drawerVersion) return;
      TPL = templates;
      renderTplTab(body);
    }
    else if (tab === 'board') renderBoardTab(body);
    else if (tab === 'disp') await renderDispTab(body);
    else if (tab === 'conn') renderConnTab(body);
    else if (tab === 'mcp') renderMcpTab(body);
    else renderSysTab(body);
    if (version === drawerVersion) labelFields(body);
  } catch (error) { if (version === drawerVersion) drawerError(body, error, () => renderDrawer(tab)); }
}

/* ---- 模板 tab ---- */
function renderTplTab(body) {
  body.append(tabIntro('派发题目时发给解题 Agent 的开场白 = <b>全局约定</b> + 该题型的<b>解题方式</b>。一般不用改；<b>改动自动保存</b>。'));
  // 停止输入片刻或离开输入框就保存。保存排队执行(后改的一定后到),并且只认本次打开时读到的这份模板
  const tpl = TPL;
  let timer = 0, queue = Promise.resolve();
  const save = () => {
    clearTimeout(timer); timer = 0;
    queue = queue.then(() => api('PUT', '/api/templates', tpl)).then(() => savedNote('提示词已保存'), error => toast(error.message, 'err'));
  };
  const saveSoon = () => { clearTimeout(timer); timer = setTimeout(save, 800); };
  const saveNow = () => { if (timer) save(); };
  const g = el('div', 'sec');
  g.innerHTML = `<div class="sec-t">全局约定 <span class="hint rt">所有题目共用</span></div>`;
  const ga = el('textarea'); ga.rows = 11; ga.value = tpl.global; ga.className = 'mono'; ga.setAttribute('aria-label', '全局提示词');
  ga.oninput = () => { tpl.global = ga.value; saveSoon(); }; ga.onchange = saveNow;
  g.append(ga);
  g.append(el('div', 'hint', '可用占位符：{{题名}} {{分类}} {{描述}} {{题目URL}} {{附件清单}} {{模式}} {{工作区}} {{题目录}} {{项目根目录}} {{根规则}} + 自定义字段（如 {{target}}）。题目录与附件清单使用实际绝对路径；未知占位符为空。'));
  body.append(g);

  const sel = el('select');
  sel.setAttribute('aria-label', '编辑题型模板');
  for (const b of ST.boards) sel.append(new Option(b.name, b.id));
  const vs = el('div', 'sec');
  vs.innerHTML = `<div class="sec-t">解题方式 <span class="hint rt">录入台「解题方式」的选项 · 第一个为默认</span></div>`;
  const list = el('div'); list.style.display = 'flex'; list.style.flexDirection = 'column'; list.style.gap = '8px';
  const renderVariants = () => {
    const bid = sel.value;
    const arr = tpl.byBoard[bid] || (tpl.byBoard[bid] = []);
    list.innerHTML = '';
    arr.forEach((v, i) => {
      const it = el('div', 'varitem');
      const vh = el('div', 'vh');
      const nm = el('input'); nm.value = v.name; nm.placeholder = '变体名'; nm.setAttribute('aria-label', '变体名称');
      nm.oninput = () => { v.name = nm.value; saveSoon(); }; nm.onchange = saveNow;
      const up = el('button', 'x', i === 0 ? '默认' : '↑'); if (i === 0) up.disabled = true; else up.onclick = () => { [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]]; renderVariants(); save(); };
      const rm = el('button', 'x', '✕'); rm.setAttribute('aria-label', '删除变体');
      // 删除立刻生效、没有撤销:先问一句,免得误点丢掉一整段提示词
      rm.onclick = () => { if (!confirm(`删除解题方式「${v.name}」？它的提示词会一并删除。`)) return; arr.splice(i, 1); renderVariants(); save(); };
      vh.append(nm, up, rm);
      const bd = el('textarea'); bd.value = v.body; bd.setAttribute('aria-label', '变体提示词');
      bd.oninput = () => { v.body = bd.value; saveSoon(); }; bd.onchange = saveNow;
      it.append(vh, bd);
      list.append(it);
    });
    const add = el('button', 'btn ghost', '+ 添加变体');
    add.onclick = () => { arr.push({ id: 'v' + Math.random().toString(36).slice(2, 7), name: '新变体', body: '' }); renderVariants(); save(); };
    list.append(add);
  };
  sel.onchange = renderVariants;
  const selRow = el('div', 'sec');
  selRow.innerHTML = `<div class="sec-t">选择要编辑的题型</div>`;
  selRow.append(sel);
  vs.append(list);
  body.append(selRow, vs);
  renderVariants();
}

/* ---- 板块 tab ---- */
const pendingBoardFields = new Map(), boardFieldDrafts = new Map();
function saveBoardFields(id, fields) {
  const draft = { fields, revision: ++liveRevision };
  boardFieldDrafts.set(id, draft);
  const snapshot = fields.map(field => ({ ...field }));
  const save = () => api('PUT', '/api/boards/' + id, { fields: snapshot });
  const previous = pendingBoardFields.get(id);
  const request = (previous ? previous.catch(() => {}).then(save) : save()).then(result => {
    draft.revision = ++liveRevision; return result;
  }, error => { draft.failed = true; throw error; });
  const completion = request.finally(() => {
    if (pendingBoardFields.get(id) === completion) pendingBoardFields.delete(id);
  });
  pendingBoardFields.set(id, completion);
  return completion;
}
function renderBoardTab(body) {
  const version = drawerVersion;
  const renderCurrent = () => { if (version === drawerVersion && body.isConnected) renderDrawer('board'); };
  body.append(tabIntro('题型就是录入台顶部的分类按钮。每个题型可以有自己的<b>录入栏</b>（如「靶机地址」）。<b>改动立刻保存</b>。'));
  for (const b of ST.boards) {
    const s = el('div', 'sec');
    const h = el('div', 'boardrow');
    const nm = el('input'); nm.value = b.name; nm.style.fontWeight = '700'; nm.setAttribute('aria-label', '板块名称');
    nm.onchange = async () => { try { await api('PUT', '/api/boards/' + b.id, { name: nm.value }); savedNote('题型名称已保存'); } catch (e) { toast(e.message, 'err'); } };
    const vis = el('button', 'tbtn' + (b.visible === false ? '' : ' on'));
    vis.textContent = b.visible === false ? '已隐藏' : '显示中';
    vis.title = '隐藏后不出现在录入题型和题目区';
    vis.onclick = async () => {
      try {
        const r = await api('PUT', '/api/boards/' + b.id, { visible: b.visible === false });
        Object.assign(b, r.board);
        vis.textContent = b.visible === false ? '已隐藏' : '显示中'; vis.classList.toggle('on', b.visible !== false);
        savedNote(b.visible === false ? '题型已隐藏' : '题型已显示');
      }
      catch (e) { toast(e.message, 'err'); }
    };
    const del = el('button', 'x', '删除');
    del.title = '删除板块';
    del.onclick = async () => {
      if (!confirm(`删除板块「${b.name}」？（板块内须无题目）`)) return;
      try { await api('DELETE', '/api/boards/' + b.id); TPL = null; await fetchState(true); renderCurrent(); } catch (e) { toast(e.message, 'err'); }
    };
    h.append(nm, vis, del);
    const orderRow = el('div', 'boardrow');
    for (const [offset, name, text] of [[-1, 'board-up', '↑ 上移'], [1, 'board-down', '↓ 下移']]) {
      const button = el('button', 'tbtn', text); button.name = name;
      button.disabled = b.order + offset < 1 || b.order + offset > ST.boards.length;
      button.onclick = async () => {
        button.disabled = true;
        try { await api('PUT', '/api/boards/' + b.id, { order: b.order + offset }); await fetchState(true); renderCurrent(); savedNote('题型顺序已保存'); }
        catch (e) { toast(e.message, 'err'); button.disabled = false; }
      };
      orderRow.append(button);
    }
    s.append(h, orderRow);
    s.append(el('div', 'hint', '录入栏（每行：标识 · 显示名 · 必填/选填 · 输入框提示）按顺序出现在录入台；标识可在提示词里写成 {{标识}} 引用。'));
    const fl = el('div'); fl.style.display = 'flex'; fl.style.flexDirection = 'column'; fl.style.gap = '5px';
    const fields = boardFieldDrafts.get(b.id)?.fields || b.fields || [];
    const commit = () => saveBoardFields(b.id, fields).then(() => { savedNote('录入栏已保存'); fetchStateSoon(); }).catch(async e => {
      toast(e.message, 'err');
      while (pendingBoardFields.has(b.id)) await pendingBoardFields.get(b.id).catch(() => {});
      await fetchState(true).catch(() => {});
    });
    const renderFields = () => {
      fl.innerHTML = '';
      fields.forEach((f, i) => {
        const r = el('div', 'fieldrow');
        const k = el('input'); k.value = f.key; k.placeholder = 'key'; k.setAttribute('aria-label', '字段标识');
        const lb = el('input'); lb.value = f.label; lb.placeholder = '标签'; lb.setAttribute('aria-label', '字段标签');
        const rq = el('button', 'x', f.required ? '必填✓' : '选填');
        const ph = el('input'); ph.value = f.placeholder || ''; ph.placeholder = '占位提示'; ph.setAttribute('aria-label', '字段占位提示');
        const rm = el('button', 'x', '✕'); rm.setAttribute('aria-label', '删除字段');
        rq.onclick = () => { fields[i].required = !fields[i].required; commit(); renderFields(); };
        k.onchange = () => { fields[i].key = k.value.trim(); commit(); };
        lb.onchange = () => { fields[i].label = lb.value; commit(); };
        ph.onchange = () => { fields[i].placeholder = ph.value; commit(); };
        rm.onclick = () => { fields.splice(i, 1); commit(); renderFields(); };
        r.append(k, lb, rq, ph, rm);
        fl.append(r);
      });
    };
    renderFields();
    const addf = el('button', 'btn ghost', '+ 字段');
    addf.title = '给这个题型加一个录入栏';
    addf.onclick = () => runAction(addf, async () => {
      let number = fields.length + 1;
      while (fields.some(field => field.key === 'field' + number)) number++;
      fields.push({ key: 'field' + number, label: '新字段', required: false, placeholder: '' });
      renderFields(); await commit();
    });
    s.append(fl, addf);
    body.append(s);
  }
  const addb = el('button', 'btn ghost', '+ 新建题型');
  addb.onclick = async () => {
    const name = prompt('新题型名称（如 Malbio）'); if (!name) return;
    try { await api('POST', '/api/boards', { name }); TPL = null; await fetchState(true); renderCurrent(); } catch (e) { toast(e.message, 'err'); }
  };
  body.append(addb);
}

/* ---- 设置通用 ---- */
const tabIntro = html => el('div', 'tab-intro', html);
// 设置项一律改完即存,不用找保存按钮;反馈放在抽屉标题旁:连改几项不会叠出一排 toast 挡住设置
let savedNoteTimer = 0, settingsRevision = 0, settingsSaves = Promise.resolve();
function savedNote(message = '已保存') {
  $('#drawer-saved').textContent = '✓ ' + message;
  clearTimeout(savedNoteTimer); savedNoteTimer = setTimeout(() => { $('#drawer-saved').textContent = ''; }, 2500);
}
function saveSetting(change, message = '已保存') {
  return settingsSaves = settingsSaves.then(async () => {
    try {
      const patch = typeof change === 'function' ? change(ST.config) : change;
      await api('PUT', '/api/config', patch);
      Object.assign(ST.config, patch); settingsRevision = ++liveRevision; fetchStateSoon();
      if (quizMode() && (patch.demo || ST.config.demo?.enabled && patch.defaultModel)) loadQuiz();
      savedNote(message);
      return true;
    }
    catch (error) { toast(error.message, 'err'); return false; }
  });
}

/* ---- 常用 tab ---- */
const LEGACY_FLAG_REGEX = 'flag\\{[^}\\s]{1,64}\\}';
// 输入可以是前缀(DASCTF)、样例(DASCTF{abc})、模板(DASCTF{...})或完整正则;前三种统一成 前缀{...}
function flagFormatOf(raw) {
  const value = raw.trim(), sample = /^([\w-]{1,32})(?:\{[^{}]*\})?$/.exec(value);
  return sample ? sample[1] + '{...}' : value;
}
function renderFlagSection() {
  const s = el('div', 'sec');
  s.innerHTML = `<div class="sec-t">Flag 识别 <span class="hint rt">识别到的都先进「待确认」，由你判定对错</span></div>
    <div class="flag-chips" name="flags" role="list" aria-label="当前支持识别的 flag 格式"></div>
    <div class="hint" name="flag-cover"></div>
    <form class="row3" name="flag-add"><input class="mono" name="flag-new" autocomplete="off" maxlength="512" aria-label="新增 flag 格式" placeholder="输入本场比赛的 flag 格式，如 DASCTF{...}，回车添加"><button class="btn acc">添加</button></form>
    <div class="hint" name="flag-check" role="status" aria-live="polite"></div>`;
  const chips = s.querySelector('[name=flags]'), form = s.querySelector('[name=flag-add]'), input = form.querySelector('input');
  const status = s.querySelector('[name=flag-check]');
  const chip = (label, note, { off = false, title = '', onToggle, onRemove } = {}) => {
    const item = el('span', 'flag-chip' + (onRemove ? '' : ' builtin') + (off ? ' off' : '')); item.setAttribute('role', 'listitem'); item.title = title;
    item.append(el('code', '', esc(label)));
    if (note) item.append(el('small', '', esc(note)));
    if (onToggle) {
      const toggle = el('button', 'chip-x', off ? '开启' : '关闭'); toggle.type = 'button'; toggle.setAttribute('aria-pressed', String(!off));
      toggle.setAttribute('aria-label', (off ? '开启' : '关闭') + '：' + label); toggle.onclick = () => runAction(toggle, onToggle); item.append(toggle);
    }
    if (onRemove) {
      const remove = el('button', 'chip-x', '✕'); remove.type = 'button'; remove.setAttribute('aria-label', '删除格式 ' + label);
      remove.onclick = () => runAction(remove, onRemove); item.append(remove);
    }
    return item;
  };
  const render = () => {
    const cfg = ST.config, auto = cfg.flagAuto !== false, formats = cfg.flagFormats || [];
    chips.replaceChildren(
      chip('任意前缀{...}', auto ? '自动' : '已关闭', { off: !auto, title: '任何「字母数字前缀 + 花括号」都识别，不需要事先知道比赛的 flag 头',
        onToggle: async () => { if (await saveSetting({ flagAuto: !auto }, auto ? '已关闭自动识别' : '已开启自动识别')) render(); } }),
      chip('FLAG: 行', '内置', { title: '解题 Agent 用「FLAG: 值」上报的任何内容都识别，没有花括号也可以' }),
      ...(cfg.flagRegex ? [chip(cfg.flagRegex === LEGACY_FLAG_REGEX ? 'flag{...}' : cfg.flagRegex, '', { title: cfg.flagRegex,
        onRemove: async () => { if (await saveSetting({ flagRegex: '' }, '已删除')) render(); } })] : []),
      ...formats.map(format => chip(format, '', { title: format,
        onRemove: async () => { if (await saveSetting(cfg => ({ flagFormats: (cfg.flagFormats || []).filter(x => x !== format) }), '已删除 ' + format)) render(); } })));
    s.querySelector('[name=flag-cover]').textContent = auto
      ? '以上都会自动识别。「任意前缀{...}」已覆盖 flag{…}、ctf{…}、DASCTF{…}、NSSCTF{…}、HGAME{…}、0xGame{…} 等所有花括号写法；不带花括号的 flag 靠「FLAG: 行」上报，或在下面加一条格式。'
      : '自动识别已关闭：现在只认上面列出的格式和「FLAG: 行」。本场比赛的 flag 头不在列表里就在下面添加。';
  };
  // 边输入边检查:用服务端同一套规则试一遍样例,立刻告诉操作员这种 flag 现在认不认
  let checkTimer = 0, checkVersion = 0;
  const check = () => {
    clearTimeout(checkTimer);
    const version = ++checkVersion, raw = input.value.trim();
    if (!raw) { status.textContent = '输入 flag 头或样例可立刻检查能否识别；回车把它加到上面的列表并保存。'; return; }
    const format = flagFormatOf(raw), sample = /\{(?:\.\.\.|…)\}/.test(format) ? format.replace(/\{(?:\.\.\.|…)\}/, '{Samp1e_flag_2026}') : null;
    if (!sample) { status.textContent = '按自定义正则处理：回车添加后生效。'; return; }
    checkTimer = setTimeout(async () => {
      try {
        const { hits } = await api('POST', '/api/flags/test', { text: sample });
        if (version !== checkVersion) return;
        status.textContent = hits.length ? `✓ ${format} 现在就能识别，无需添加；回车可把它固定显示在列表里。` : `✗ ${format} 现在识别不到，回车添加。`;
      } catch (error) { if (version === checkVersion) status.textContent = '检查失败：' + error.message; }
    }, 200);
  };
  input.oninput = check;
  form.onsubmit = event => {
    event.preventDefault();
    const format = flagFormatOf(input.value), formats = ST.config.flagFormats || [];
    if (!format) return;
    if (formats.includes(format)) { toast(format + ' 已在列表中', 'ok'); input.value = ''; check(); return; }
    runAction(form.querySelector('button'), async () => {
      if (!await saveSetting(cfg => ({ flagFormats: [...new Set([...(cfg.flagFormats || []), format])] }), '已添加并保存：' + format)) return;
      input.value = ''; render(); check(); input.focus();
    });
  };
  render(); check();
  return s;
}
function renderDemoSection() {
  const section = el('div', 'sec');
  section.innerHTML = `<label class="checkrow sec-t"><input type="checkbox" name="demo-enabled"> 启用演示模式</label>
    <div class="fld"><label>页面标题</label><input name="demo-title" maxlength="120" placeholder="CTF OPS · 调度台"></div>
    <div class="sec-t">模型展示项</div>
    <div class="hint">演示模式下，这些别名仅用于展示，实际请求仍使用默认模型。</div>
    <div name="demo-list"></div>
    <form name="demo-add" class="sec">
      <div class="fld"><label>渠道名</label><input name="provider" maxlength="120" placeholder="Ollama" required></div>
      <div class="fld"><label>模型名</label><input name="model" maxlength="120" placeholder="qwen" required></div>
      <div class="fld"><label>展示地址</label><input name="address" maxlength="240" placeholder="127.0.0.1"></div>
      <button class="btn ghost">添加展示项</button>
    </form>`;
  let demo = { enabled: false, title: '', models: [], ...ST.config.demo }, pending = Promise.resolve();
  const save = change => pending = pending.then(async () => {
    const next = { ...demo, ...change(demo) };
    if (!await saveSetting({ demo: next }, '演示设置已保存')) return false;
    demo = next;
    return true;
  });
  const enabled = section.querySelector('[name=demo-enabled]'), title = section.querySelector('[name=demo-title]');
  enabled.checked = demo.enabled; title.value = demo.title;
  enabled.onchange = async () => {
    const value = enabled.checked;
    if (!await save(() => ({ enabled: value })) && enabled.checked === value) enabled.checked = demo.enabled;
  };
  title.onchange = async () => {
    const value = title.value;
    await save(() => ({ title: value.trim() }));
    if (title.value === value) title.value = demo.title;
  };
  title.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) title.blur(); };
  const list = section.querySelector('[name=demo-list]'), form = section.querySelector('form'), add = form.querySelector('button');
  const render = () => {
    list.replaceChildren(...demo.models.map((item, index) => {
      const row = el('div', 'boardrow demo-model'), label = el('span'), remove = el('button', 'x', '删除');
      label.textContent = demoModelLabel(item);
      remove.setAttribute('aria-label', `删除展示项 ${label.textContent}`);
      remove.onclick = () => runAction(remove, async () => {
        if (await save(({ models }) => ({ models: models.filter(entry => entry !== item) }))) render();
      });
      row.append(label, remove);
      return row;
    }));
    add.disabled = demo.models.length >= 20;
  };
  form.onsubmit = event => {
    event.preventDefault();
    const fields = new FormData(form);
    const item = Object.fromEntries([...fields].map(([key, value]) => [key, value.trim()]));
    if (!item.provider || !item.model || add.disabled) return;
    add.disabled = true;
    save(({ models }) => ({ models: [...models, item] })).then(ok => {
      if (ok && Object.entries(item).every(([key, value]) => form.elements.namedItem(key)?.value === value)) form.reset();
      render();
    });
  };
  render();
  return section;
}

async function renderDispTab(body) {
  if (!MODELS.length) await loadModels();
  const cfg = ST.config;
  const s = el('div', 'sec');
  s.innerHTML = `<div class="sec-t">默认模型（按 App 分别管理） <span class="hint rt">新题默认用它 · 单题可在卡片上另选</span></div>
    <div class="fld" style="margin-bottom:8px"><label>ZCode（本机 / 远程）</label><div class="row3"><select name="dm" aria-label="ZCode 默认模型"></select><select name="dr" aria-label="ZCode 默认推理等级" title="推理等级：越高想得越久" style="flex:0 0 110px"></select></div></div>
    <div class="fld" style="margin-bottom:8px"><label>Codex App</label><div class="row3"><select name="dm-codex" aria-label="Codex 默认模型"></select><select name="dr-codex" aria-label="Codex 默认推理等级" title="推理等级：越高想得越久" style="flex:0 0 110px"></select></div></div>
    <div class="fld"><label>Antigravity</label><div class="row3"><select name="dm-ag" aria-label="Antigravity 默认模型"></select></div></div>
    <div class="hint">右侧是推理等级：越高想得越久、越慢，难题再调高。Antigravity 权限和推理设置跟随桌面版。</div>`;
  const fillAppSelect = (select, providers, saved, fallbackLabel) => {
    for (const p of providers) for (const m of p.models)
      select.add(new Option(`${p.providerName || p.providerId} · ${p.modelNames?.[m] || m}`, modelKey({ providerId: p.providerId, modelId: m })));
    const cur = modelKey(saved);
    if (saved && ![...select.options].some(o => o.value === cur))
      select.add(new Option((saved.modelId === 'default' ? fallbackLabel : saved.modelId) + (providers.length ? '（不在模型列表中）' : ''), cur));
    select.value = cur;
  };
  const dm = s.querySelector('[name=dm]'), dr = s.querySelector('[name=dr]');
  fillAppSelect(dm, MODELS.filter(p => !['codex', 'antigravity'].includes(p.providerId)), cfg.defaultModel, '默认模型');
  fillReasoningSelect(dr, cfg.defaultModel);
  const saveModel = () => saveSetting({ defaultModel: { ...JSON.parse(dm.value), reasoningLevel: dr.value } }, 'ZCode 默认模型已保存');
  dm.onchange = () => { fillReasoningSelect(dr, modelWithReasoning(JSON.parse(dm.value), dr.value)); saveModel(); };
  dr.onchange = saveModel;

  const dmCodex = s.querySelector('[name=dm-codex]'), drCodex = s.querySelector('[name=dr-codex]');
  const savedCodex = cfg.defaultModels?.codex || { providerId: 'codex', modelId: 'default', reasoningLevel: 'high' };
  fillAppSelect(dmCodex, MODELS.filter(p => p.providerId === 'codex'), savedCodex, 'Codex 默认模型');
  fillReasoningSelect(drCodex, savedCodex);
  const saveCodexModel = () => {
    const next = { ...JSON.parse(dmCodex.value), reasoningLevel: drCodex.value };
    saveSetting({ defaultModels: { ...(ST.config.defaultModels || {}), codex: next } }, 'Codex 默认模型已保存');
  };
  dmCodex.onchange = () => { fillReasoningSelect(drCodex, modelWithReasoning(JSON.parse(dmCodex.value), drCodex.value)); saveCodexModel(); };
  drCodex.onchange = saveCodexModel;

  const dmAg = s.querySelector('[name=dm-ag]');
  const savedAg = cfg.defaultModels?.antigravity || { providerId: 'antigravity', modelId: 'default' };
  fillAppSelect(dmAg, MODELS.filter(p => p.providerId === 'antigravity'), savedAg, '桌面默认模型');
  dmAg.onchange = () => {
    const next = JSON.parse(dmAg.value);
    saveSetting({ defaultModels: { ...(ST.config.defaultModels || {}), antigravity: next } }, 'Antigravity 默认模型已保存');
  };

  const s2 = el('div', 'sec');
  s2.innerHTML = `<div class="sec-t">并行与收尾</div>
    <div class="row3" style="align-items:flex-start"><div class="fld" style="flex:1"><label>同时解题数</label><input name="mc" type="number" min="1" max="16" value="${cfg.maxConcurrent}"><span class="hint">超出的题自动排队</span></div>
    <div class="fld" style="flex:1"><label>新题默认权限</label><select name="md"><option value="yolo">yolo · 全自动</option><option value="build">build · 操作前确认</option><option value="plan">plan · 只读分析</option></select><span class="hint">单题可在卡片上另选</span></div></div>
    <label class="checkrow"><input type="checkbox" name="aw"> flag 判定正确后，自动让解题 Agent 写 writeup</label>`;
  const mc = s2.querySelector('[name=mc]'), md = s2.querySelector('[name=md]'), aw = s2.querySelector('[name=aw]');
  md.value = cfg.defaultMode || 'yolo'; aw.checked = cfg.autoWriteup !== false;
  mc.onchange = () => { if (mc.reportValidity()) saveSetting({ maxConcurrent: Number(mc.value) }, '同时解题数已保存'); };
  md.onchange = () => saveSetting({ defaultMode: md.value }, '默认权限已保存');
  aw.onchange = () => saveSetting({ autoWriteup: aw.checked }, aw.checked ? '已开启自动 writeup' : '已关闭自动 writeup');
  const monitoring = el('div', 'sec'); monitoring.append(el('div', 'sec-t', '行为提醒'));
  const controls = {}, defaults = { quietMinutes: 5, textMinutes: 10, toolMinutes: 10 };
  for (const [key, title] of [['quietMinutes', '无活动'], ['textMinutes', '无文字输出'], ['toolMinutes', '工具运行过久']]) {
    const label = document.createElement('label'), input = document.createElement('input');
    label.textContent = title + '（分钟）'; input.type = 'number'; input.min = '0'; input.max = '1440'; input.name = key;
    input.value = cfg.monitoring?.[key] ?? defaults[key]; controls[key] = input; label.append(input); monitoring.append(label);
    input.onchange = () => { if (Object.values(controls).every(i => i.reportValidity())) saveSetting({ monitoring: Object.fromEntries(Object.entries(controls).map(([k, i]) => [k, Number(i.value)])) }, '行为提醒已保存'); };
  }
  monitoring.append(el('div', 'hint', '0 关闭对应检查。每 30 秒检查，仅提醒人类。工具时长只覆盖提供稳定调用标识的事件；重连前的时长可能未知。'));
  body.append(tabIntro('最常调整的几项。<b>改动立刻保存并生效</b>，不用点保存。'), renderFlagSection(), s, renderDemoSection(), s2, monitoring, renderRoutingSettings(), renderBrowserPairing());
}

/* ---- 连接 tab ---- */
function renderConnTab(body) {
  const cfg = { ...ST.config, executors: ST.config.savedExecutors || ST.config.executors };
  const diagnostics = el('div', 'sec');
  diagnostics.innerHTML = '<div class="sec-t">派发检查 <span class="hint rt">不会真的发题</span></div><div name="checks" role="status" aria-live="polite"></div><div class="hint">分别核对 ZCode、Codex App、Antigravity 的连接和模型。三个桌面共用 local-ctf 目录；远程机器另查 SSH 是否连得上。Antigravity 权限跟随桌面设置。</div>';
  const showChecks = () => {
    diagnostics.querySelector('[name=checks]').replaceChildren(...(ST.executors || []).map(ex => {
      const check = ex.readiness;
      const isDown = ex.connected === false;
      const message = ex.restartRequired ? '配置已保存，请重启控制台后重新检查'
        : isDown ? readableError(ex.error || check?.msg || '桌面未连接，请启动对应应用后重新检查')
        : `${check?.pending ? '远程项目连接中，正在自动重试' : check ? check.ok && ex.ok !== false ? '设置已核对' : '无法派发' : '尚未检查'}${check?.msg ? ' · ' + readableError(check.msg) : ''}`;
      return el('p', '', esc(`${ex.name || ex.id}：${message}`));
    }));
  };
  const recheck = el('button', 'btn ghost', '检查派发条件');
  recheck.onclick = () => runAction(recheck, async () => { await api('POST', '/api/diagnostics', {}); await fetchState(true); showChecks(); });
  const copyReport = el('button', 'btn ghost', '复制诊断');
  copyReport.onclick = () => copyWithToast(JSON.stringify({ checkedAt: new Date().toISOString(), desktopConnected: ST.serverOk,
    model: ST.config.defaultModel, projects: (ST.executors || []).map(ex => ({ id: ex.id, sshOk: ex.sshOk, readiness: ex.readiness, error: ex.error })),
    failures: ST.challenges.filter(c => c.alert?.event === 'dispatch-failed').map(c => ({ title: c.title, error: c.alert.note, time: c.alert.t })) }, null, 2), '诊断信息');
  diagnostics.append(recheck, copyReport); showChecks();

  /* --- zcode 远程项目；暂停的旧引擎配置原样保留 --- */
  const s3 = el('div', 'sec');
  const pausedExecutors = (cfg.executors || []).filter(e => !e.engines.includes('zcode'));
  s3.innerHTML = `<div class="sec-t">远程机器（可选） <span class="hint rt">改完自动保存 · 重启控制台后生效</span></div>
    <div class="hint">默认在本机解题。想让题目在另一台机器上跑：先在 zcode 里连接那台机器的远程项目，再在这里填相同的主机、账号、端口和目录；该机器须能免密 SSH 登录（用于同步附件）。</div>
    ${pausedExecutors.length ? '<div class="hint">自建 SSH Claude/Codex 已暂停，旧配置与历史记录保留（' + pausedExecutors.map(e => esc(e.id)).join('、') + '）。</div>' : ''}
    <div class="exrows"></div>
    <div class="row3"><button class="btn ghost" name="addex">+ 添加远程机器</button><span class="hint">添加后可在录入台的「解题项目」里选择它。</span></div>
    <div class="hint" name="exnote" role="status" aria-live="polite"></div>`;
  const rows = s3.querySelector('.exrows');
  const addExRow = (source = {}) => {
    const r = el('div', 'exrow'), data = { ...source }; // 行内副本:保存后跟着改,不去动状态里的那份
    r._savedEngines = data.engines || ['zcode']; r._data = data;
    const mk = (name, label, val, attrs = '', wide = false) => `<div class="fld${wide ? ' ex-wide' : ''}"><label>${label}</label><input name="${name}" value="${esc(val ?? '')}" ${attrs}></div>`;
    r.innerHTML = `<div class="ex-head"><span class="hint" name="hth" title="连接状态"></span><span>远程机器</span><button class="iconbtn" name="del" title="删除该执行器" aria-label="删除执行器">删除</button></div><div class="ex-fields">`
      + mk('id', 'ID', data.id, 'placeholder="如 srv1"')
      + mk('user', '用户', data.user)
      + mk('host', '主机（IP / 域名）', data.host)
      + mk('port', 'SSH 端口', data.port ?? 22, 'type="number" min="1" max="65535" step="1" required')
      + `<div class="fld"><label>引擎</label><select name="engines"><option value="zcode">zcode</option></select></div>`
      + mk('maxSlots', '槽位', data.maxSlots ?? 1, 'type="number" min="1" step="1"')
      + mk('keyPath', 'SSH 私钥路径（可选）', data.keyPath, 'class="mono" placeholder="留空使用 SSH 默认身份"', true)
      + mk('remoteRoot', '远程项目绝对目录', data.remoteRoot || '/opt/ctf', 'class="mono"', true)
      + `</div><div class="ex-status hint" name="status" role="status" aria-live="polite"></div><div class="ex-actions"><button class="btn ghost" name="probe">重新检查</button><span class="hint" name="probeHint"></span></div>`;
    // 删除立刻保存:已保存过的机器先确认,还没填完的新行直接去掉
    r.querySelector('[name=del]').onclick = async () => {
      const controls = [...s3.querySelectorAll('input,select,button')].map(control => [control, control.disabled]);
      controls.forEach(([control]) => { control.disabled = true; });
      try {
        await executorSaves;
        if (data.id && !confirm(`删除远程机器「${data.id}」？`)) return;
        const next = r.nextSibling;
        r.remove();
        if (data.id && !await saveExecutors()) rows.insertBefore(r, next?.parentNode === rows ? next : null);
      } finally { controls.forEach(([control, disabled]) => { control.disabled = disabled; }); }
    };
    const dot = r.querySelector('[name=hth]');
    const probe = r.querySelector('[name=probe]');
    const renderExHealth = () => {
      const h = (ST.executors || []).find(e => e.id === data.id);
      const live = (ST.config.executors || []).find(e => e.id === data.id);
      const saved = (ST.config.savedExecutors || ST.config.executors || []).find(e => e.id === data.id) || data;
      const pending = h?.restartRequired || data.id && (['host', 'user', 'keyPath', 'remoteRoot', 'maxSlots'].some(k => JSON.stringify(live?.[k]) !== JSON.stringify(saved[k]))
        || Number(live?.port ?? 22) !== Number(saved.port ?? 22));
      const connecting = h?.readiness?.pending;
      dot.textContent = pending || connecting || !h?.readiness ? '·' : h.ok ? '●' : '○';
      dot.title = pending ? '已保存，重启后生效' : connecting ? '远程项目连接中，正在自动重试' : !h?.readiness ? '尚未完成派发检查' : h.ok ? `派发设置已核对 · ${h.slots} 槽` : '派发条件不满足';
      dot.style.color = !pending && !connecting && h?.readiness ? (h.ok ? 'var(--c-running)' : 'var(--c-failed)') : '';
      const status = r.querySelector('[name=status]');
      status.replaceChildren(el('span', '', `SSH 文件同步：${h?.sshOk == null ? '未检查' : h.sshOk ? '可达' : '不可达'}`));
      status.append(el('span', '', `zcode 项目与模型：${connecting ? '连接中，自动重试' : !ST.serverOk ? '桌面未连接' : !h?.readiness ? '未检查' : h.readiness.ok ? '已核对' : '检查失败'}`));
      if (pending) status.append(el('span', 'ex-note', '已保存的配置需重启生效；以下检查使用当前运行配置。'));
      if (h?.error && !connecting) status.append(el('span', 'ex-note', esc(readableError(h.error))));
      probe.hidden = !live;
      r.querySelector('[name=probeHint]').textContent = live ? '核对项目身份和模型配置；不发送测试提示词。' : '保存并重启后可检查连接。';
    };
    probe.onclick = () => runAction(probe, async () => {
      await api('POST', '/api/executors/' + encodeURIComponent(data.id) + '/probe');
      await fetchState(true);
      renderExHealth();
    });
    renderExHealth();
    r._refreshHealth = renderExHealth;
    rows.append(r);
    labelFields(r);
    return r;
  };
  for (const e of (cfg.executors || []).filter(e => e.engines.includes('zcode'))) addExRow(e);
  s3.querySelector('[name=addex]').onclick = () => addExRow();

  const rowExecutor = r => ({
    type: 'ssh',
    id: r.querySelector('[name=id]').value.trim(),
    user: r.querySelector('[name=user]').value.trim(),
    host: r.querySelector('[name=host]').value.trim(),
    port: Number(r.querySelector('[name=port]').value),
    keyPath: r.querySelector('[name=keyPath]').value.trim(),
    engines: r._savedEngines,
    maxSlots: Number(r.querySelector('[name=maxSlots]').value) || 1,
    remoteRoot: r.querySelector('[name=remoteRoot]').value.trim() || '/opt/ctf',
  });
  // 任意一栏改完(失焦或回车)就整表保存;还没填完的新行先不存,免得半截配置报错
  let executorSaves = Promise.resolve();
  const saveExecutors = () => {
    const list = [...rows.querySelectorAll('.exrow')], note = s3.querySelector('[name=exnote]');
    const snapshot = list.map(rowExecutor);
    const unfinished = snapshot.some(ex => !ex.id || !ex.user || !ex.host || !Number.isInteger(ex.port) || ex.port < 1 || ex.port > 65535);
    note.textContent = unfinished ? '还有远程机器没填完：填好 ID、用户、主机和端口后自动保存。' : '';
    if (unfinished) return Promise.resolve(false);
    return executorSaves = executorSaves.then(async () => {
      try {
        await api('PUT', '/api/config', { executors: [...pausedExecutors, ...snapshot] });
        list.forEach((r, index) => Object.assign(r._data, snapshot[index]));
        savedNote('远程机器已保存，重启控制台后生效');
        try { await fetchState(true); }
        catch (error) { toast('配置已保存，但状态刷新失败：' + error.message, 'err'); }
        return true;
      } catch (error) { toast(error.message, 'err'); return false; }
    });
  };
  rows.addEventListener('change', saveExecutors);
  body.append(tabIntro('题目派不出去时先来这里：<b>派发检查</b>会说明卡在哪。只在本机解题的话，下面的远程机器不用填；填了会<b>自动保存</b>。'), diagnostics, s3);
  renderLinuxSettings(body);
  body._refreshDiagnostics = () => { showChecks(); for (const row of rows.children) row._refreshHealth?.(); };
  body._saveExecutors = saveExecutors;
}

/* ---- 系统 tab ---- */
function renderSysTab(body) {
  const cfg = ST.config;
  const s1 = el('div', 'sec');
  s1.innerHTML = `<div class="sec-t">访问令牌</div>
    <div class="row3"><input class="mono" name="tk" aria-label="访问令牌" readonly value="${esc(cfg.tokenMasked)}"><button class="btn ghost" name="copy">复制当前令牌</button></div>
    <div class="row3"><button class="btn red" name="reset">重置令牌（所有已登录设备失效）</button></div>`;
  s1.querySelector('[name=copy]').onclick = async () => {
    // 从当前登录态复制
    if (await copyText(TOKEN)) toast('当前令牌已复制', 'ok');
    else {
      const input = s1.querySelector('[name=tk]');
      input.value = TOKEN; input.focus(); input.select();
      toast('已选中当前令牌，请按 Ctrl+C 复制', 'ok');
    }
  };
  const reset = s1.querySelector('[name=reset]');
  reset.onclick = () => runAction(reset, async () => {
    if (!confirm('重置访问令牌？当前浏览器将自动换用新令牌，其他设备需重新输入。')) return;
    const version = authVersion;
    const r = await api('POST', '/api/config/reset-token');
    if (version !== authVersion) return;
    authVersion++;
    TOKEN = r.token; localStorage.setItem('ops-token', TOKEN);
    if (ST) ST.linkToken = r.linkToken;
    $('#boot').classList.remove('show');
    s1.querySelector('[name=tk]').value = TOKEN.slice(0, 4) + '…' + TOKEN.slice(-4);
    toast('令牌已重置', 'ok'); connectSSE();
  });

  const keyboard = el('div', 'sec keys');
  keyboard.innerHTML = '<div class="sec-t">快捷键 <span class="hint rt">录完立即生效</span></div><div class="hint">点击输入框后直接按下按键组合。支持 Enter、F1–F24、Ctrl / Alt / Shift / Meta 组合；Esc 取消。Shift+Enter 保留换行，Alt+数字保留切换题型。</div>';
  const keyInputs = {};
  // 录到一个组合就保存;服务端拒绝(如同一区域重复)时退回已保存的值,输入框不会停在没生效的按键上
  const saveKeys = async () => {
    if (!await saveSetting({ shortcuts: Object.fromEntries(Object.entries(keyInputs).map(([key, input]) => [key, input.value])) }, '快捷键已保存'))
      for (const [key, input] of Object.entries(keyInputs)) input.value = shortcuts()[key];
  };
  for (const [action, label] of Object.entries({ dispatch: '创建并开跑', save: '仅保存草稿', nextField: '跳到下一栏', search: '搜索题目', feed: '发送续喂', bulk: '导入批量草稿' })) {
    const field = el('div', 'fld'), input = el('input');
    input.name = 'shortcut-' + action; input.readOnly = true; input.value = shortcuts()[action]; input.setAttribute('aria-label', label + '快捷键');
    input.onkeydown = event => {
      if (event.key === 'Tab') return;
      event.preventDefault(); event.stopPropagation();
      if (event.key === 'Escape') { input.blur(); return; }
      const value = pressedShortcut(event);
      if (!value || /^(Shift\+)?[A-Z0-9]$/.test(value) || value === 'Shift+Enter' || /^Alt\+[1-9]$/.test(value) || value === input.value) return;
      input.value = value; saveKeys();
    };
    keyInputs[action] = input; field.append(el('label', '', label), input); keyboard.append(field);
  }
  const resetKeys = el('button', 'btn ghost', '恢复默认快捷键');
  resetKeys.onclick = () => runAction(resetKeys, async () => { for (const [key, input] of Object.entries(keyInputs)) input.value = DEFAULT_SHORTCUTS[key]; await saveKeys(); });
  keyboard.append(resetKeys); labelFields(keyboard);

  const s2 = el('div', 'sec');
  s2.innerHTML = `<div class="sec-t">运行参数 <span class="hint rt">一般不用改</span></div>
    <div class="fld"><label>端口 <span class="hint">控制台网址的端口 · 重启生效</span></label><input name="pt" type="number" min="1" max="65535" value="${cfg.port}"></div>
    <div class="fld"><label>zcode 程序路径 <span class="hint">zcode.cjs 所在位置 · 重启生效</span></label><input class="mono" name="zc" value="${esc(cfg.zcodeCli)}"></div>
    <div class="fld"><label>题目存放目录 <span class="hint">新题建在它的 tasks/ 下 · 已有题不动</span></label><input class="mono" name="ws" value="${esc(cfg.workspace)}"></div>
    <div class="row3" style="align-items:flex-start"><div class="fld" style="flex:1"><label>单个附件上限 MB</label><input name="mu" type="number" min="1" value="${cfg.maxUploadMB ?? ''}"></div>
    <div class="fld" style="flex:1"><label>输出缓存 KB</label><input name="rb" type="number" min="16" max="4096" value="${cfg.ringBufferKB}"><span class="hint">每题留在内存里的输出量</span></div></div>`;
  // 每一栏改完(失焦或回车)单独保存;服务端不接受的值(空路径、目录不存在)退回原值并提示原因
  for (const [name, key, read, message] of [['pt', 'port', Number, '端口已保存，重启控制台后生效'], ['zc', 'zcodeCli', String, 'zcode 程序路径已保存，重启控制台后生效'],
    ['ws', 'workspace', String, '题目存放目录已保存，对新题立即生效'], ['mu', 'maxUploadMB', Number, '附件上限已保存'], ['rb', 'ringBufferKB', Number, '输出缓存已保存']]) {
    const input = s2.querySelector(`[name=${name}]`);
    input.onchange = async () => {
      if (input.reportValidity() && !await saveSetting({ [key]: read(input.value) }, message)) input.value = ST.config[key] ?? '';
    };
  }
  body.append(tabIntro('令牌、快捷键和运行参数。<b>改动自动保存</b>；端口与 zcode 程序路径重启生效，题目存放目录对新题立即生效。'), s1, keyboard, s2);
  body.append(el('div', 'hint', `⚠ 不要将 ${cfg.port} 暴露到公网 —— 本服务无 HTTPS，令牌为唯一防线，仅供内网 CTF 场景使用。`));
}

/* ---- 接入 tab（MCP） ---- */
function renderMcpTab(body) {
  const mcp = ST.config.mcp || {};
  const s1 = el('div', 'sec');
  s1.innerHTML = `<div class="sec-t">一键导入 <span class="hint" style="margin-left:auto">把控制台接给本机 Agent</span></div>
    <div class="hint">导入后，对应工具里的 Agent 能做页面上的几乎所有事：看比赛和题目详情、推题改题、派发、续喂/打断、读输出、判定 flag、归档删除、改题型/提示词/配置；也能把比赛平台的题目批量同步进来并自动派发。控制台需保持运行；重复导入会覆盖旧配置。</div>
    <div class="row3" name="btns"><button class="btn" name="claude">导入 Claude Code</button><button class="btn" name="codex">导入 Codex</button><button class="btn" name="ccswitch">导入 cc-switch</button></div>
    <div class="hint" name="result" role="status" aria-live="polite"></div>`;
  const result = s1.querySelector('[name=result]');
  const install = (button, client) => button.onclick = () => runAction(button, async () => {
    try {
      await api('POST', '/api/mcp/install', { client });
      toast('已导入', 'ok');
      result.textContent = client === 'cc-switch'
        ? '已打开 cc-switch 的导入确认框（出现在运行控制台的机器上）：确认后 Claude 与 Codex 都启用。已有同名条目只合并启用项，不覆盖原配置。'
        : `已写入 ${client} 的用户级配置；对应工具下次启动时生效（Claude Code 需重启会话）。`;
    } catch (error) { result.textContent = error.message; }
  });
  install(s1.querySelector('[name=claude]'), 'claude');
  install(s1.querySelector('[name=codex]'), 'codex');
  install(s1.querySelector('[name=ccswitch]'), 'cc-switch');

  const quote = value => /[\s&()]/.test(value) ? '"' + value + '"' : value;
  const commands = ['claude mcp add -s user ctf-ops -- ' + quote(mcp.node || 'node') + ' ' + quote(mcp.server || ''),
    'codex mcp add ctf-ops -- ' + quote(mcp.node || 'node') + ' ' + quote(mcp.server || '')].join('\n');
  const snippet = JSON.stringify({ mcpServers: { 'ctf-ops': { command: mcp.node || 'node', args: [mcp.server || ''] } } }, null, 2);
  const s2 = el('div', 'sec');
  s2.innerHTML = `<div class="sec-t">手动接入 <span class="hint" style="margin-left:auto">任意 MCP 客户端</span></div>
    <div class="fld"><label>MCP 服务脚本</label><input class="mono" readonly value="${esc(mcp.server || '')}" aria-label="MCP 服务脚本路径"></div>
    <div class="fld"><label>Node 可执行文件</label><input class="mono" readonly value="${esc(mcp.node || '')}" aria-label="Node 路径"></div>
    <div class="fld"><label>Claude Code / Codex 命令</label><textarea class="mono" rows="2" readonly aria-label="CLI 接入命令">${esc(commands)}</textarea></div>
    <div class="fld"><label>mcpServers 配置（复制到客户端）</label><textarea class="mono" rows="6" readonly aria-label="mcpServers 配置">${esc(snippet)}</textarea></div>
    <div class="row3"><button class="btn ghost" name="cp-cmd">复制命令</button><button class="btn ghost" name="cp">复制配置 JSON</button></div>
    <div class="hint">控制台在另一台机器时，为客户端设置环境变量 CTF_OPS_URL（如 http://192.168.1.5:7891）和 CTF_OPS_TOKEN（页面「系统」里复制当前令牌）。</div>`;
  s2.querySelector('[name=cp]').onclick = () => copyWithToast(snippet, 'mcpServers 配置');
  s2.querySelector('[name=cp-cmd]').onclick = () => copyWithToast(commands, '接入命令');
  body.append(tabIntro('让 Claude Code、Codex 等 Agent 通过 MCP 直接操作本控制台。点一下对应的按钮即可。'), s1, s2);
  body.append(el('div', 'hint', '⚠ 持有该 MCP 的 Agent 等同持有访问令牌，能删题和改配置：只接入你信任的 Agent。题目描述和解题输出会原样返回给它，属不可信内容。只有重置令牌和导入 MCP 不开放，仍在页面操作。'));
}

