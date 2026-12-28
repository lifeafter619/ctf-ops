/* ================= 统一下拉 ================= */
// 页面上所有下拉(原生 select 与比赛输入框)共用 #combo-pop 这一个弹层:外观一致,选项多时可输入筛选。
// select 仍是真实控件——取值、change 事件、禁用态都不变,这里只接管"点开";触屏设备保留系统原生选择器。
const comboPop = $('#combo-pop');
let combo = null; // { anchor, items, pick, note, query, active }
const comboFine = () => matchMedia('(pointer:fine)').matches;
const comboOptions = () => [...comboPop.querySelectorAll('.combo-opt:not([aria-disabled])')];
const fireChange = control => { for (const type of ['input', 'change']) control.dispatchEvent(new Event(type, { bubbles: true })); };
function openCombo(anchor, { items, pick, note, search = false }) {
  closeCombo();
  // showModal 会让弹窗外的节点不可交互,共享菜单必须跟随控件进入同一个弹窗。
  const dialog = anchor.closest('dialog[open]');
  if (dialog) {
    dialog.append(comboPop);
    dialog.addEventListener('close', closeDialogCombo);
  }
  combo = { anchor, items, pick, note, dialog, query: '', active: -1 };
  comboPop.replaceChildren();
  if (search) {
    const q = el('input', 'combo-q'); q.type = 'search'; q.placeholder = '输入关键字筛选'; q.autocomplete = 'off'; q.setAttribute('aria-label', '筛选选项');
    q.oninput = () => { combo.query = q.value; combo.active = -1; renderCombo(); };
    comboPop.append(q);
  }
  const list = el('div', 'combo-list'); list.id = 'combo-listbox'; list.setAttribute('role', 'listbox');
  comboPop.append(list); comboPop.hidden = false;
  anchor.setAttribute('aria-expanded', 'true');
  anchor.setAttribute('aria-controls', 'combo-listbox');
  renderCombo();
  if (search) comboPop.querySelector('.combo-q').focus({ preventScroll: true });
}
function closeDialogCombo() { closeCombo(); }
function closeCombo(refocus) {
  if (!combo) return;
  const { anchor, dialog } = combo; combo = null;
  comboPop.hidden = true; comboPop.replaceChildren();
  anchor.removeAttribute('aria-expanded'); anchor.removeAttribute('aria-controls'); anchor.removeAttribute('aria-activedescendant');
  if (dialog) {
    dialog.removeEventListener('close', closeDialogCombo);
    document.body.append(comboPop);
  }
  if (refocus && anchor.isConnected) anchor.focus({ preventScroll: true });
}
function renderCombo() {
  const needle = combo.query.trim().toLowerCase(), rows = [];
  let group = '', header = null;
  for (const item of combo.items) {
    if (item.group != null) { group = item.group.toLowerCase(); header = item; continue; }
    if (needle && !item.label.toLowerCase().includes(needle) && !group.includes(needle)) continue;
    if (header) { rows.push(header); header = null; }
    rows.push(item);
  }
  const list = comboPop.querySelector('.combo-list');
  let optionIndex = 0;
  list.replaceChildren(...rows.map(row => {
    if (row.group != null) return el('div', 'combo-g', esc(row.group));
    const option = el('div', 'combo-opt', esc(row.label)); option.id = 'combo-opt-' + (optionIndex++);
    option.setAttribute('role', 'option'); option._item = row;
    if (row.disabled) option.setAttribute('aria-disabled', 'true');
    if (row.on) { option.dataset.on = 'true'; option.setAttribute('aria-selected', 'true'); }
    return option;
  }));
  const note = combo.note?.(combo.query) || (rows.length ? '' : '没有匹配的选项');
  if (note) list.append(el('div', 'combo-note', note));
  // 贴着控件展开;下方放不下且上方更宽裕时向上展开
  const rect = combo.anchor.getBoundingClientRect(), width = Math.min(Math.max(rect.width, 220), innerWidth - 16);
  const below = innerHeight - rect.bottom - 12, above = rect.top - 12, up = below < 200 && above > below;
  Object.assign(comboPop.style, { width: width + 'px', left: Math.max(8, Math.min(rect.left, innerWidth - width - 8)) + 'px',
    maxHeight: Math.max(120, Math.min(380, up ? above : below)) + 'px',
    top: up ? '' : rect.bottom + 4 + 'px', bottom: up ? innerHeight - rect.top + 4 + 'px' : '' });
  markCombo();
}
function markCombo() {
  let activeId = '';
  comboOptions().forEach((option, index) => {
    if (index !== combo.active) { delete option.dataset.active; return; }
    option.dataset.active = 'true'; activeId = option.id; option.scrollIntoView({ block: 'nearest' });
  });
  const target = comboPop.querySelector('.combo-q') || combo.anchor;
  if (activeId) target.setAttribute('aria-activedescendant', activeId);
  else target.removeAttribute('aria-activedescendant');
}
function chooseCombo(item) {
  const { anchor, pick } = combo;
  closeCombo(true);
  if (anchor.isConnected) pick(item.value);
}
// 收起的下拉会截断长选项:悬停时用完整文字作提示(已有说明性 title 的不覆盖)
document.addEventListener('mouseover', e => {
  const select = e.target;
  if (select.tagName !== 'SELECT' || (select.title && select.dataset.autoTitle === undefined)) return;
  select.title = select.selectedOptions[0]?.textContent || ''; select.dataset.autoTitle = '';
});
function openSelectCombo(select) {
  select._prepareOptions?.();
  const item = option => ({ value: option.value, label: option.textContent, disabled: option.disabled, on: option.selected });
  const items = [...select.children].flatMap(node => node.tagName === 'OPTGROUP' ? [{ group: node.label }, ...[...node.children].map(item)] : [item(node)]);
  const choices = items.filter(entry => entry.group == null && !entry.disabled);
  openCombo(select, { items, search: choices.length > 8, pick: value => { if (select.value !== value) { select.value = value; fireChange(select); } } });
  combo.active = choices.findIndex(entry => entry.on); markCombo();
}
// 比赛输入框:点开列出全部比赛,打字后按名称筛选;不在列表里的名称就是新比赛
function openContestCombo(input, query = '') {
  if (!ST) return;
  const quiz = input.id === 'quiz-contest', names = quiz ? quizContests() : contestNames(), current = input.value.trim();
  openCombo(input, { items: [{ value: '', label: '未分组', on: !current }, ...names.map(name => ({ value: name, label: name, on: name === current }))],
    pick: value => { input.value = value; fireChange(input); },
    note: text => { const name = text.trim(); return name && !names.includes(name) ? `新比赛 <b>${esc(name)}</b> · ${quiz ? '发送题目' : '保存题目'}时自动创建` : ''; } });
  if (query) { combo.query = query; renderCombo(); }
}
comboPop.addEventListener('mousedown', e => { if (!e.target.matches('.combo-q')) e.preventDefault(); }); // 点选项不让控件失焦
comboPop.addEventListener('click', e => { const option = e.target.closest('.combo-opt:not([aria-disabled])'); if (option) chooseCombo(option._item); });
document.addEventListener('mousedown', e => { if (combo && e.target !== combo.anchor && !comboPop.contains(e.target)) closeCombo(); }, true);
document.addEventListener('mousedown', e => {
  if (e.button || e.defaultPrevented) return;
  const select = e.target.closest?.('select');
  if (select && !select.disabled && !select.multiple && comboFine()) {
    e.preventDefault(); // 不弹系统原生列表
    if (combo?.anchor === select) closeCombo(true); else { select.focus({ preventScroll: true }); openSelectCombo(select); }
  } else if (e.target.matches?.('.combo-input') && !e.target.disabled && combo?.anchor !== e.target) openContestCombo(e.target);
});
document.addEventListener('input', e => {
  if (!e.isTrusted || !e.target.matches?.('.combo-input')) return;
  if (combo?.anchor === e.target) { combo.query = e.target.value; combo.active = -1; renderCombo(); } else openContestCombo(e.target, e.target.value);
});
document.addEventListener('focusin', e => { if (combo && e.target !== combo.anchor && !comboPop.contains(e.target)) closeCombo(); });
document.addEventListener('scroll', e => { if (combo && e.target.contains?.(combo.anchor)) closeCombo(); }, true);
window.addEventListener('resize', () => closeCombo());
document.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return;
  if (!combo) {
    if (e.ctrlKey || e.metaKey) return;
    const open = e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === ' ' || e.key === 'F4';
    if (e.target.tagName === 'SELECT' && open && !e.target.disabled && !e.target.multiple && comboFine()) { e.preventDefault(); openSelectCombo(e.target); }
    else if (e.key === 'ArrowDown' && e.target.matches?.('.combo-input')) { e.preventDefault(); openContestCombo(e.target); }
    return;
  }
  const options = comboOptions(), isSelect = combo.anchor.tagName === 'SELECT';
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeCombo(true); }
  else if (e.key === 'Tab') closeCombo(true);
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault(); e.stopPropagation();
    if (!options.length) return;
    const down = e.key === 'ArrowDown';
    combo.active = combo.active < 0 ? (down ? 0 : options.length - 1) : (combo.active + (down ? 1 : options.length - 1)) % options.length;
    markCombo();
  } else if (e.key === 'Enter') {
    const option = options[combo.active] || (isSelect && combo.query.trim() ? options[0] : null);
    if (option) { e.preventDefault(); e.stopPropagation(); chooseCombo(option._item); }
    else if (isSelect) { e.preventDefault(); e.stopPropagation(); closeCombo(true); }
    else closeCombo(); // 比赛输入框未选中任何项:回车仍按原快捷键处理(如创建并开跑)
  } else if (isSelect && e.target === combo.anchor && e.key.length === 1) e.preventDefault(); // 原生首字母跳选会绕过弹层悄悄改值
}, true);

let TOKEN = new URLSearchParams(location.search).get('token');
if (TOKEN) history.replaceState(null, '', location.pathname);
TOKEN = TOKEN || localStorage.getItem('ops-token') || '';
let authVersion = 0;

let ST = null;                 // /api/state 结果
const challengesById = new Map();
const liveRevisions = new Map();
const beats = new Map();        // cid → { at, textAt }:最近一次收到事件 / 文字的本地时刻,见 updateBeat
function beat(cid, text) {
  const entry = beats.get(cid) || {};
  entry.at = Date.now(); if (text) entry.textAt = entry.at;
  beats.set(cid, entry);
}
const pendingEdits = new Map(), savedEdits = new Map();
const pendingUploads = new Map(), failedUploads = new Map();
let activeUploads = 0;
const uploadWaiters = [];
const unsavedEdits = new Map(); // shortcut: drafts live in this tab; persist them if reload recovery is required.
let liveRevision = 0, stateRequest = null, refreshAgain = false, refreshTimer = 0;
const terms = new Map();       // cid → 终端状态 {items, rendered, follow, open, inited, seedDone}
const els = new Map();         // cid → 卡片 DOM
const panelSplitter = $('#panel-splitter'), appPanel = $('#app');
let entryRatio = Number(localStorage.getItem('ops-entry-ratio')) || 0;
function sizeEntry(pixels, save = false) {
  const width = appPanel.clientWidth;
  if (width < 1000) return;
  const value = Math.max(320, Math.min(width - 372, pixels));
  appPanel.style.setProperty('--entry-width', value + 'px');
  panelSplitter.setAttribute('aria-valuemax', String(width - 372));
  panelSplitter.setAttribute('aria-valuenow', String(Math.round(value)));
  if (save) { entryRatio = value / width; localStorage.setItem('ops-entry-ratio', String(entryRatio)); }
}
sizeEntry(entryRatio ? entryRatio * appPanel.clientWidth : 420);
window.addEventListener('resize', () => sizeEntry(entryRatio ? entryRatio * appPanel.clientWidth : 420));
panelSplitter.onpointerdown = event => {
  if (event.button !== 0) return;
  event.preventDefault(); panelSplitter.focus(); panelSplitter.setPointerCapture(event.pointerId);
  panelSplitter.classList.add('dragging'); document.body.classList.add('resizing');
};
panelSplitter.onpointermove = event => {
  if (panelSplitter.hasPointerCapture(event.pointerId)) sizeEntry(event.clientX - appPanel.getBoundingClientRect().left);
};
panelSplitter.onlostpointercapture = () => {
  panelSplitter.classList.remove('dragging'); document.body.classList.remove('resizing');
  sizeEntry($('#entry').getBoundingClientRect().width, true);
};
panelSplitter.onpointerup = event => { if (panelSplitter.hasPointerCapture(event.pointerId)) panelSplitter.releasePointerCapture(event.pointerId); };
panelSplitter.ondblclick = () => { entryRatio = 0; localStorage.removeItem('ops-entry-ratio'); sizeEntry(420); };
panelSplitter.onkeydown = event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  sizeEntry(event.key === 'Home' ? 320 : event.key === 'End' ? appPanel.clientWidth : $('#entry').getBoundingClientRect().width + (event.key === 'ArrowLeft' ? -20 : 20), true);
};
let MODELS = [];
let modelsVersion = 0;
let modelsLoadedAt = 0, modelsLoading = null;
const MODELS_TTL = 10000;
function loadModels() {
  // 失败保留旧清单:modelsLoadedAt 不前进,下一次 refreshModels 会自动重试
  return modelsLoading ||= api('GET', '/api/models').then(result => {
    MODELS = result.providers || []; modelsLoadedAt = Date.now(); modelsVersion++;
    if (ST) { syncBoards(); syncCards(); }
  }).catch(() => {}).finally(() => { modelsLoading = null; });
}
// zcode 渠道/模型随时会在桌面端增改:只在页面启动拉一次的话,下拉永远读启动时的旧快照;
// 打开选择器的时机按 TTL 补拉,更新后 syncBoards/syncCards 会重建派发器与卡片选项
function refreshModels() {
  if (modelsLoading || (MODELS.length && Date.now() - modelsLoadedAt < MODELS_TTL)) return modelsLoading || Promise.resolve();
  return loadModels();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && ST) refreshModels(); });
let soundOn = localStorage.getItem('ops-sound') === '1';

function toast(msg, kind) {
  const box = $('#toasts'), t = el('div', 'toast' + (kind ? ' ' + kind : ''));
  const icon = el('span', 'toast-icon', kind === 'ok' ? '✓' : kind === 'err' ? '!' : 'i'); icon.setAttribute('aria-hidden', 'true');
  const body = el('div'), title = el('div', 'toast-title', ({ err: '操作未完成', ok: '操作成功', warn: '请留意' })[kind] || '提示');
  const message = el('div', 'toast-message'); message.textContent = msg; body.append(title, message);
  const close = el('button', 'toast-close', '×'); close.setAttribute('aria-label', '关闭通知');
  t.append(icon, body, close); t.setAttribute('role', kind === 'err' ? 'alert' : 'status');
  while (box.childElementCount >= 4) box.firstElementChild.remove(); // 批量上传/疑似 flag 刷屏时只留最近几条
  box.append(t);
  let timer;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => { if (!t.matches(':focus-within')) t.remove(); }, kind === 'err' ? 8000 : 4000); };
  close.onclick = () => { clearTimeout(timer); t.remove(); };
  t.onmouseenter = t.onfocusin = () => clearTimeout(timer);
  t.onmouseleave = t.onfocusout = arm; arm();
}

// 链接(SSE/下载)只带服务端派生的只读令牌;旧版服务端未提供时回退主令牌
const linkAuth = () => encodeURIComponent(ST?.linkToken || TOKEN);
async function api(method, path, body, raw, headers, signal) {
  const token = TOKEN;
  const opt = { method, headers: { 'Authorization': 'Bearer ' + token, ...headers }, signal };
  if (body !== undefined && !raw) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  else if (raw) {
    opt.body = raw;
    if (raw instanceof File) opt.headers['X-File-Name'] = encodeURIComponent(raw.name);
  }
  const r = await fetch(path, opt);
  if (r.status === 401) { if (TOKEN === token) showBoot(); throw Object.assign(new Error('未授权'), { status: 401 }); }
  let j = null; try { j = await r.json(); } catch {}
  if (!r.ok) throw Object.assign(new Error((j && j.error) || r.statusText), { status: r.status, precheck: j && j.precheck });
  return j;
}
async function uploadAttachment(id, file) {
  const limit = Math.max(1, Number(ST?.config.maxUploadMB) || 4096) * 1048576;
  if (file.size > limit) throw new Error(`附件超过上限 ${fmtSize(limit)}：${file.name}`);
  if (activeUploads >= 4) await new Promise(resolve => uploadWaiters.push(resolve));
  else activeUploads++;
  try {
    if (!ST?.config.resumableUploads) return await api('PUT', `/api/challenges/${id}/attachments`, file, file);
    const hashes = await new Promise((resolve, reject) => {
      const worker = new Worker('/upload-hash.js');
      worker.onerror = event => { worker.terminate(); reject(new Error(event.message || '附件校验失败')); };
      worker.onmessage = ({ data }) => {
        if (data.error || data.hashes) {
          worker.terminate(); data.error ? reject(new Error(data.error)) : resolve(data.hashes);
        } else if (composer._createdChallenge === id) showComposerUpload({ name: file.name, stage: 'hashing', loaded: data.loaded, total: file.size });
      };
      worker.postMessage(file);
    });
    const base = `/api/challenges/${id}/uploads`;
    const request = async (method, url, body, raw) => {
      for (let attempt = 0; ; attempt++) {
        const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 20 * 60000);
        try { return await api(method, url, body, raw, undefined, controller.signal); }
        catch (e) {
          if (attempt >= 3 || (e.status && ![408, 409, 429, 500, 502, 503, 504].includes(e.status))) throw e;
          await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
        } finally { clearTimeout(timer); }
      }
    };
    const { upload } = await request('POST', base, { name: file.name, size: file.size, hashes });
    fileUploadSessions.set(file, upload.id);
    let offset = upload.offset;
    while (offset < file.size) {
      const end = Math.min(file.size, offset + upload.chunkSize);
      const result = await request('PUT', `${base}/${upload.id}?offset=${offset}`, null, file.slice(offset, end));
      if (result.upload.offset < end || result.upload.offset > file.size) throw new Error('服务器续传位置无效');
      offset = result.upload.offset;
    }
    return await request('POST', `${base}/${upload.id}/complete`, {});
  }
  finally { const next = uploadWaiters.shift(); if (next) next(); else activeUploads--; }
}
const fileUploadSessions = new WeakMap();
async function cancelFileUpload(challengeId, file) {
  const id = fileUploadSessions.get(file);
  if (!id || !challengeId) return;
  try {
    if ((await api('DELETE', `/api/challenges/${challengeId}/uploads/${id}`)).remoteCleanupPending)
      toast('上传已取消，远端临时文件将在恢复连接后自动清理', 'warn');
  } catch (e) { if (e.status !== 404) throw e; }
}
function uploadProgressText(progress) {
  if (!progress) return '';
  if (progress.items) return progress.items.map(uploadProgressText).join('；');
  const stage = { receiving: '上传到本机', waiting: '等待远程同步', hashing: '校验本机附件', checking: '核对远端附件', sending: '同步到远端', verifying: '等待远端校验并保存' }[progress.stage] || '处理中';
  const bytes = progress.total > 0 ? ` · ${Math.min(100, Math.floor(progress.loaded / progress.total * 100))}% · ${fmtSize(progress.loaded)} / ${fmtSize(progress.total)}` : '';
  return `${progress.name} · ${stage}${bytes}`;
}
function showComposerUpload(progress) {
  const node = composer.querySelector('.upload-progress');
  node.hidden = !progress; node.textContent = uploadProgressText(progress);
}

