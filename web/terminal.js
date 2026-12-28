/* ---- 终端 ---- */
const TERM_CAP_CHARS = 256 * 1024; // 浏览器侧终端缓冲上限(与服务端环形缓冲同量级),防长会话内存无限增长
function snapshotTermItems(c, from = -Infinity) {
  const tail = c.logTail || '', end = c.logOffset ?? tail.length, base = end - tail.length;
  const items = [], messages = c.logMessages || [];
  let cursor = Math.max(base, from);
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i], start = Math.max(cursor, message.id), stop = Math.min(end, messages[i + 1]?.id ?? end);
    if (stop <= start) continue;
    if (start > cursor) items.push({ k: 'text', s: tail.slice(cursor - base, start - base) });
    items.push({ k: 'text', s: tail.slice(start - base, stop - base), message }); cursor = stop;
  }
  if (cursor < end) items.push({ k: 'text', s: tail.slice(cursor - base) });
  return items;
}
function ensureTerm(c) {
  let t = terms.get(c.id);
  if (!t) { t = { items: snapshotTermItems(c), follow: true, open: false, inited: false,
    caret: null, raf: 0, streamId: c.streamId, offset: c.logOffset || 0 }; terms.set(c.id, t); }
  return t;
}
function syncTermSnapshot(c) {
  const t = terms.get(c.id); if (!t) return;
  const tail = c.logTail || '';
  if (c.streamId && Number.isFinite(c.logOffset)) {
    if (t.streamId !== c.streamId) {
      t.streamId = c.streamId; t.offset = c.logOffset;
      t.items = snapshotTermItems(c); t.inited = false;
    } else if (c.logOffset > t.offset) {
      const start = c.logOffset - tail.length;
      if (t.offset < start) termMark(c, 'sys', '输出有缺口，已恢复最近日志；完整内容可下载日志查看');
      for (const item of snapshotTermItems(c, t.offset)) termAppend(c, item.s, item.message);
      t.offset = c.logOffset;
    }
  } else if (!t.items.length && tail) { t.items = snapshotTermItems(c); t.inited = false; }
  if (t.open) {
    if (!t.inited && els.has(c.id)) renderTermInc(t, els.get(c.id).querySelector('.term-body'));
    else scheduleTermRender(c);
  }
}
function receiveDelta(c, message) {
  const t = ensureTerm(c);
  if (!message.streamId || !Number.isFinite(message.offset)) { termAppend(c, message.data, message.message); return; }
  if (t.streamId !== message.streamId) {
    t.revision = ++liveRevision; liveRevisions.set(c.id, t.revision);
    t.streamId = message.streamId; t.offset = 0; t.items = []; t.inited = false;
    if (message.sessionId && message.sessionId !== c.sessionId) { c.sessionId = message.sessionId; c.flag = null; }
    fetchStateSoon();
  }
  c.streamId = t.streamId; c.logOffset = t.offset;
  if (message.offset > t.offset) { fetchStateSoon(); return; }
  const text = message.data.slice(Math.max(0, t.offset - message.offset));
  if (text) termAppend(c, text, message.message);
  t.offset = Math.max(t.offset, message.offset + message.data.length); c.logOffset = t.offset;
}
// 流式高频增量合帧:打开的终端每帧最多渲染一次,避免逐 delta 强制重排
function scheduleTermRender(c) {
  const t = ensureTerm(c);
  if (t.raf) return;
  t.raf = requestAnimationFrame(() => {
    t.raf = 0;
    const card = els.get(c.id);
    if (!card || terms.get(c.id) !== t) return;
    if (t.open) renderTermInc(t, card.querySelector('.term-body'));
  });
}
// 未展开的终端只有一行预览。所有在流的卡片攒到一起每 250ms 写一次:逐帧逐卡写会让整个题目区每帧重排,
// 同时跑的题越多越卡(12 条流、4 倍降速的 CPU 上,仅预览就占掉主线程约七成)
const PREVIEW_INTERVAL_MS = 250;
const dirtyPreviews = new Set();
let previewTimer = 0;
function termPreviewLine(t, fallbackTail = '') {
  if (t && t.items.length) {
    let text = '';
    for (let i = t.items.length - 1; i >= 0 && text.length < 500; i--) {
      if (t.items[i].k === 'text' && t.items[i].s) text = t.items[i].s + text;
    }
    return text.trimEnd().split('\n').pop().slice(-90);
  }
  return fallbackTail ? fallbackTail.trimEnd().split('\n').pop().slice(-90) : '';
}
function flushPreviews() {
  previewTimer = 0;
  for (const cid of dirtyPreviews) {
    const t = terms.get(cid), card = els.get(cid);
    if (!t || !card) continue;
    const live = t.liveEl?.isConnected ? t.liveEl : (t.liveEl = card.querySelector('.term-h .live'));
    const text = termPreviewLine(t);
    if (live.textContent !== text) live.textContent = text;
  }
  dirtyPreviews.clear();
}
const termItemSize = it => it.k === 'text' ? it.s.length + 64 : 16 + (it.value?.length || 0);
const CLOSED_TERM_CAP = TERM_CAP_CHARS / 8; // 未展开的终端只留最近 32K 字符,内存随展开的终端数增长而不是题数
function trimTerm(t) {
  const cap = t.open ? TERM_CAP_CHARS : CLOSED_TERM_CAP;
  let total = 0; for (const it of t.items) total += termItemSize(it);
  if (total <= cap) return;
  let cut = 0;
  while (cut < t.items.length - 1 && total - termItemSize(t.items[cut]) >= cap / 2) { total -= termItemSize(t.items[cut]); cut++; }
  if (cut) t.items.splice(0, cut);
  const first = t.items[0];
  const chopped = total > cap;
  if (chopped) {
    const key = first.k === 'text' ? 's' : 'value';
    // JSON round-trip detaches the short tail from its large backing string and preserves surrogates.
    first[key] = JSON.parse(JSON.stringify(first[key].slice(-(Math.floor(cap / 2) - (first.k === 'text' ? 64 : 16)))));
  }
  t.r = { i: 0, c: 0, atStart: true }; t.inited = false; // Rebuild DOM too, so discarded items release their rendered text.
}
function termAppend(c, delta, message) {
  const t = ensureTerm(c);
  const last = t.items[t.items.length - 1];
  if (last && last.k === 'text' && (!message || (last.message?.id === message.id && last.message?.kind === message.kind))) last.s += delta;
  else t.items.push({ k: 'text', s: delta, message });
  trimTerm(t);
  const card = els.get(c.id); if (!card) return;
  // Closed previews also batch: slicing a growing text rope and writing DOM per token blocks input.
  dirtyPreviews.add(c.id); previewTimer ||= setTimeout(flushPreviews, PREVIEW_INTERVAL_MS);
  if (t.open) scheduleTermRender(c);
}
function termMark(c, kind, value) {
  const t = ensureTerm(c);
  t.items.push({ k: 'mark', kind, value });
  trimTerm(t);
  const card = els.get(c.id);
  if (card && t.open) scheduleTermRender(c);
}
function toggleTerm(c) {
  const card = els.get(c.id); const t = ensureTerm(c);
  const dialog = card.querySelector('.output-dialog'), box = card.querySelector('.term-body');
  if (t.open) { dialog.close(); t.open = false; termCaret(c, false); return; }
  document.querySelectorAll('.output-dialog[open]').forEach(other => { if (other !== dialog) other.close(); });
  setWorkspace('work');
  t.open = true; card.querySelector('.tg').setAttribute('aria-expanded', 'true');
  if (!t.items.length && c.logTail) t.items = snapshotTermItems(c);
  if (!dialog.open) dialog.showModal();
  renderTermInc(t, box);
  termCaret(c, isRunning(c));
  if (t.follow) box.scrollTop = box.scrollHeight;
  if (!isRunning(c) && (c.nativeSession || c.remoteSession?.native) && t.items.some(item => item.k === 'text' && !item.message)) loadTermHistory(c, t);
}
async function loadTermHistory(c, t) {
  if (t.historyLoading || isRunning(c) || c.historyDesktop) return;
  const sid = c.sessionId, stream = t.streamId, offset = t.offset;
  t.historyLoading = true;
  try {
    const result = await api('GET', `/api/challenges/${c.id}/messages`);
    if (isRunning(c) || c.sessionId !== sid || result.sessionId !== sid || terms.get(c.id) !== t || t.streamId !== stream || t.offset !== offset
      || result.streamId !== stream || result.logOffset !== offset || !result.messages?.length) return;
    t.items = result.messages.map(message => ({ k: 'text', s: message.text, message: { id: 'history:' + message.id, kind: 'assistant', agent: message.agent } }));
    t.inited = false; trimTerm(t); if (t.open) scheduleTermRender(c);
  } catch (error) {
    if (error.status !== 409 && t.open && terms.get(c.id) === t) termMark(c, 'sys', '消息历史读取失败，保留已有日志：' + error.message);
  } finally { t.historyLoading = false; }
}
function renderTermInc(t, box) {
  if (!t.inited) { box.innerHTML = ''; box._rows = 0; t.r = { i: 0, c: 0, atStart: true }; t.inited = true; }
  const ph = box.querySelector('.ph'); if (ph) ph.remove();
  const caret = t.caret?.parentElement; if (caret) caret.remove();
  for (let i = t.r.i; i < t.items.length; i++) {
    const it = t.items[i];
    if (it.k === 'mark') {
      const d = el('div', it.kind === 'sys' ? 'ln sys' : 'ln mark', (it.kind === 'flag' ? 'FLAG ' : it.kind === 'sus' ? '疑似 ' : '— ') + esc(it.value));
      box.append(d); t.r = { i: i + 1, c: 0, atStart: true };
      box._rows++; trimTermRows(box);
      continue;
    }
    const s = it.s.slice(i === t.r.i ? t.r.c : 0);
    if (!s) continue;
    const parts = s.split('\n');
    // Skip rows that the display limit would immediately discard.
    const start = Math.max(0, parts.length - 4000 - (parts.at(-1) === '' ? 1 : 0));
    const hasRows = start < parts.length - 1 || Boolean(parts[start]);
    if (!hasRows) {
      if (s.endsWith('\n')) {
        t.r.atStart = true;
        const cur = t.r.content?.isConnected ? t.r.content.lastElementChild : null;
        if (cur) { cur._closed = true; releaseLineRaw(cur); }
      }
      t.r.i = i; t.r.c = it.s.length;
      continue;
    }
    let content = i === t.r.i ? t.r.content : null;
    if (!content?.isConnected) {
      const message = it.message, wrapper = el('section', 'output-message'), head = el('div', 'message-head');
      wrapper.dataset.kind = message?.kind || 'history';
      const label = el('span');
      if (message?.agent) {
        wrapper.dataset.agent = message.agent.sessionId;
        label.textContent = '子 Agent · ' + (message.agent.name || message.agent.id || 'subagent');
        label.title = '子会话：' + message.agent.sessionId;
      } else label.textContent = ({ assistant: '主 Agent', user: '续喂指令', system: '系统', history: '历史日志（无消息边界）' })[wrapper.dataset.kind] || '输出';
      head.append(label);
      if (message?.t) { const time = el('time'); time.textContent = hhmm(message.t); time.dateTime = new Date(message.t).toISOString(); head.append(time); }
      content = el('div', 'message-content'); wrapper.append(head, content); box.append(wrapper);
      t.r.atStart = true;
    }
    const batch = document.createDocumentFragment();
    let tail = content.lastElementChild;
    for (let j = start; j < parts.length; j++) {
      const frag = parts[j];
      if (!frag && j === parts.length - 1) break;
      let ln = null;
      if (j === 0 && !t.r.atStart && tail && tail.classList.contains('ln')) ln = tail;
      if (ln) setLine(ln, (lineRaw.get(ln) || '') + frag);
      else {
        if (tail) { tail._closed = true; releaseLineRaw(tail); }
        const created = makeLn(frag);
        batch.append(created); tail = created; box._rows++;
      }
      t.r.atStart = j < parts.length - 1;
      if (t.r.atStart && tail) { tail._closed = true; releaseLineRaw(tail); }
    }
    if (batch.childNodes.length) content.append(batch);
    if (s.endsWith('\n')) {
      t.r.atStart = true;
      if (tail) { tail._closed = true; releaseLineRaw(tail); }
    }
    t.r.i = i; t.r.c = it.s.length; t.r.content = content;
    trimTermRows(box);
  }
  if (caret) box.append(caret);
  if (!box.children.length) box.append(el('div', 'ph', '等待输出…'));
  if (t.follow) box.scrollTop = box.scrollHeight;
}
function trimTermRows(box) {
  while (box._rows > 4000 && box.firstElementChild) {
    const first = box.firstElementChild, content = first.querySelector('.message-content');
    if (content) {
      if (content.firstElementChild) { lineRaw.delete(content.firstElementChild); content.firstElementChild.remove(); box._rows--; }
      if (!content.children.length) first.remove();
    } else { first.remove(); box._rows--; }
  }
}
const lineRaw = new WeakMap();
function releaseLineRaw(line) {
  if (line && !flagHighlights.pending.has(line) && flagHighlights.active?.line !== line) lineRaw.delete(line);
}
function makeLn(s) { const d = el('div', 'ln'); setLine(d, s); return d; }
const DEFAULT_FLAG_SOURCE = 'flag\\{[^}\\s]{1,64}\\}';
const defaultFlagRegex = new RegExp(DEFAULT_FLAG_SOURCE, 'g');
const flagHighlights = { source: null, worker: null, ready: false, timer: null, active: null, pending: new Map(), chars: 0 };
function stopFlagHighlights() {
  clearTimeout(flagHighlights.timer);
  flagHighlights.worker?.terminate();
  const activeLine = flagHighlights.active?.line;
  const pendingLines = [...flagHighlights.pending.keys()];
  flagHighlights.worker = null; flagHighlights.active = null; flagHighlights.ready = false;
  flagHighlights.pending.clear(); flagHighlights.chars = 0;
  if (activeLine && (activeLine._closed || activeLine.nextElementSibling || !activeLine.isConnected)) lineRaw.delete(activeLine);
  for (const line of pendingLines) if (line._closed || line.nextElementSibling || !line.isConnected) lineRaw.delete(line);
}
function syncFlagHighlightSource() {
  const source = ST?.config?.flagRegex || '';
  if (source === flagHighlights.source) return;
  stopFlagHighlights(); flagHighlights.source = source; flagHighlightWarning = '';
}
function failFlagHighlights() {
  stopFlagHighlights();
  flagHighlightWarning = '自定义 Flag 高亮超时或不可用，已停用；原文仍保留，请修改正则后重试';
  updateHealth();
}
function flagHighlightWorker() {
  let source, regex;
  onmessage = ({ data }) => {
    try {
      if (source !== data.source) { source = data.source; regex = new RegExp(source, 'g'); }
      regex.lastIndex = 0;
      const ranges = [];
      let match;
      while ((match = regex.exec(data.text))) {
        if (!match[0]) { regex.lastIndex++; continue; }
        ranges.push([match.index, match.index + match[0].length]);
        if (ranges.length >= 512) break;
      }
      /^/.test('');
      postMessage({ ranges });
    } catch { postMessage({ error: true }); }
  };
  postMessage({ ready: true });
}
function pumpFlagHighlights() {
  const state = flagHighlights;
  if (!state.ready || state.active || !state.pending.size) return;
  const [line, text] = state.pending.entries().next().value;
  state.pending.delete(line); state.chars -= text.length;
  state.active = { line, text, source: state.source };
  state.timer = setTimeout(failFlagHighlights, 100);
  state.worker.postMessage({ source: state.source, text });
}
function queueFlagHighlight(line, text) {
  const state = flagHighlights;
  // shortcut: bounded presentation work; oversized or evicted lines remain readable as plain text.
  if (flagHighlightWarning || text.length > 32768) return;
  if (!state.worker) {
    let url;
    try {
      url = URL.createObjectURL(new Blob(['(' + flagHighlightWorker.toString() + ')()'], { type: 'text/javascript' }));
      const worker = state.worker = new Worker(url);
      state.timer = setTimeout(failFlagHighlights, 2000);
      worker.onerror = event => { event.preventDefault(); if (state.worker === worker) failFlagHighlights(); };
      worker.onmessage = ({ data }) => {
        if (state.worker !== worker) return;
        clearTimeout(state.timer);
        if (data.error) { failFlagHighlights(); return; }
        if (data.ready) state.ready = true;
        else {
          const job = state.active; state.active = null;
          if (job && job.source === ST?.config?.flagRegex && lineRaw.get(job.line) === job.text) {
            const box = job.line.closest('.term-body');
            const follow = box && terms.get(box.id.slice(5))?.follow;
            paintFlagLine(job.line, job.text, data.ranges);
            if (follow) box.scrollTop = box.scrollHeight;
          }
          if (job?.line && (job.line._closed || job.line.nextElementSibling || !job.line.isConnected) && !state.pending.has(job.line)) lineRaw.delete(job.line);
        }
        pumpFlagHighlights();
      };
    } catch { failFlagHighlights(); return; }
    finally { if (url) URL.revokeObjectURL(url); }
  }
  if (state.pending.has(line)) state.chars -= state.pending.get(line).length;
  state.pending.delete(line); state.pending.set(line, text); state.chars += text.length;
  while (state.pending.size > 256 || state.chars > 256 * 1024) {
    const [oldest, value] = state.pending.entries().next().value;
    state.pending.delete(oldest); state.chars -= value.length;
    if (oldest._closed || oldest.nextElementSibling || !oldest.isConnected) lineRaw.delete(oldest);
  }
  pumpFlagHighlights();
}
function paintFlagLine(ln, text, ranges) {
  if (!ranges.length) return;
  let html = '', cursor = 0;
  for (const [start, end] of ranges) {
    html += esc(text.slice(cursor, start)) + '<mark>' + esc(text.slice(start, end)) + '</mark>'; cursor = end;
  }
  ln.innerHTML = html + esc(text.slice(cursor));
}
function setLine(ln, text) {
  lineRaw.set(ln, text);
  ln._closed = false;
  ln.className = 'ln'; ln.textContent = text;
  syncFlagHighlightSource();
  if (/^\s*FLAG:/i.test(text)) { ln.className = 'ln flagline'; ln.innerHTML = '<mark>' + esc(text) + '</mark>'; return; }
  const source = flagHighlights.source;
  if (source === DEFAULT_FLAG_SOURCE) {
    const ranges = [...text.matchAll(defaultFlagRegex)].map(match => [match.index, match.index + match[0].length]);
    paintFlagLine(ln, text, ranges);
  } else if (source) {
    queueFlagHighlight(ln, text);
  }
}
function termCaret(c, running) {
  const card = els.get(c.id); if (!card) return;
  const t = ensureTerm(c);
  const box = card.querySelector('.term-body');
  if (running && t.open) {
    if (!t.caret) { t.caret = el('span', 'caret'); const wrap = el('div', 'ln sys'); wrap.append(t.caret); box.append(wrap); }
  } else if (t.caret) { const w = t.caret.parentElement; t.caret = null; if (w) w.remove(); }
}

