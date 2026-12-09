'use strict';
const $ = id => document.getElementById(id), tabId = Number(new URL(location.href).searchParams.get('tab'));
const selectorIds = ['titleSelector', 'descSelector', 'targetSelector', 'fileSelector', 'listSelector', 'idSelector'];
const drives = new Set(['pan.baidu.com','yun.baidu.com','pan.quark.cn','www.alipan.com','www.aliyundrive.com','pan.xunlei.com','cloud.189.cn','www.123pan.com','www.123684.com']);
let pairing, snapshot, previewSource, busy = false, polling = false;
const profile = () => Object.fromEntries(selectorIds.map(id => [id, $(id).value]));
const message = value => $('status').textContent = String(value);
async function api(method, route, body, raw) {
  const response = await fetch(pairing.console + route, { method, headers: { Authorization: 'Bearer ' + pairing.token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: raw || (body ? JSON.stringify(body) : undefined), signal: AbortSignal.timeout(120000), redirect: 'error', cache: 'no-store' });
  const data = await response.json(); if (!response.ok) throw new Error(data.error || 'HTTP ' + response.status); return data;
}
async function selectedTab() {
  const tab = await chrome.tabs.get(tabId);
  if (new URL(tab.url).origin !== pairing.origin) throw new Error('当前标签页已离开配对站点');
  return tab;
}
async function extract(action = 'read') {
  await selectedTab();
  const [result] = await chrome.scripting.executeScript({ target: { tabId }, func: extractChallenge, args: [profile(), pairing.origin, action] });
  if (result.error || !result.result) throw new Error(result.error?.message || '页面提取失败');
  return result.result;
}
async function run(action) {
  if (busy) return; busy = true;
  for (const b of document.querySelectorAll('button')) b.disabled = true;
  try { await action(); } catch (e) { message(e.message); }
  finally { busy = false; for (const b of document.querySelectorAll('button')) b.disabled = false; }
}
$('connect').onclick = () => run(async () => {
  const p = JSON.parse($('pairing').value), endpoint = new URL(p.console), origin = new URL(p.origin);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash || origin.origin !== p.origin || typeof p.token !== 'string' || !/^[\w-]{43}$/.test(p.token)) throw new Error('配对码格式非法');
  const tab = await chrome.tabs.get(tabId);
  if (new URL(tab.url).origin !== origin.origin) throw new Error('配对站点与选中标签页不一致');
  if (!await chrome.permissions.request({ origins: [origin.origin + '/*', endpoint.origin + '/*'] })) throw new Error('需要允许所选站点与控制台的访问权限');
  pairing = p; snapshot = await api('GET', '/api/browser/status');
  const stored = await chrome.storage.local.get(pairing.origin);
  for (const id of selectorIds) if (stored[pairing.origin]?.[id] !== undefined) $(id).value = stored[pairing.origin][id];
  $('board').replaceChildren(...snapshot.boards.map(b => new Option(b.name, b.id)));
  $('pairing').value = ''; $('controls').hidden = false; message('已连接：' + pairing.origin + ' · ' + pairing.contest);
});
$('collect').onclick = () => run(async () => {
  const collected = await extract();
  const source = JSON.stringify([pairing.origin, pairing.contest, collected.sourceId]);
  if (source !== previewSource) {
    for (const id of ['materials', 'targetKind', 'targetState']) $(id).value = 'unknown';
    previewSource = source;
  }
  $('preview').value = JSON.stringify(collected, null, 2);
  if (collected.detectedDynamic) { $('targetKind').value = 'dynamic'; $('targetState').value = collected.target ? 'running' : 'stopped'; }
  if (collected.attachments.length) $('materials').value = 'required';
  await chrome.storage.local.set({ [pairing.origin]: profile() });
  message('已读取题面，请核对分类、附件要求和靶机状态');
});
$('list').onclick = () => run(async () => {
  const links = await extract('list'); $('links').replaceChildren();
  for (const link of links) { const b = document.createElement('button'); b.textContent = link.name || link.url; b.onclick = () => run(async () => { await selectedTab(); await chrome.tabs.update(tabId, { url: link.url }); message('已打开题目，等待页面加载后读取'); }); $('links').append(b); }
  message(`找到 ${links.length} 个链接（最多 100 个）`);
});
const hex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
async function downloadAttachment(id, link, usedNames) {
  return navigator.locks.request('ctf-ops-download', async () => {
    const directory = await navigator.storage.getDirectory();
    for await (const [name] of directory) if (name.startsWith('download-')) await directory.removeEntry(name);
    return downloadAttachmentLocked(id, link, usedNames);
  });
}
async function downloadAttachmentLocked(id, link, usedNames) {
  const url = new URL(link.url);
  if (drives.has(url.hostname)) throw new Error('网盘链接需要人工下载：' + url.hostname);
  if (url.origin !== pairing.origin || url.username || url.password) throw new Error('跨站附件需人工下载：' + url.hostname);
  const response = await fetch(url, { credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(600000), cache: 'no-store' });
  if (!response.ok || /^text\/html/i.test(response.headers.get('content-type') || '')) { await response.body?.cancel(); throw new Error('附件返回登录页或 HTTP ' + response.status); }
  if (Number(response.headers.get('content-length')) > snapshot.maxUploadBytes) { await response.body.cancel(); throw new Error('附件超过控制台上限'); }
  const directory = await navigator.storage.getDirectory(), temporary = 'download-' + tabId + '-' + crypto.randomUUID();
  let writer, reader;
  try {
    const handle = await directory.getFileHandle(temporary, { create: true }); writer = await handle.createWritable(); reader = response.body.getReader();
    let size = 0;
    for (;;) { const { value, done } = await reader.read(); if (done) break; size += value.byteLength; if (size > snapshot.maxUploadBytes) throw new Error('附件超过控制台上限'); await writer.write(value); }
    await writer.close(); writer = null;
    const file = await handle.getFile(), chunkSize = 8 * 1024 * 1024, hashes = [];
    for (let offset = 0; offset < size; offset += chunkSize) hashes.push(hex(await crypto.subtle.digest('SHA-256', await file.slice(offset, offset + chunkSize).arrayBuffer())));
    let name = (link.name || decodeURIComponent(url.pathname.split('/').pop()) || 'attachment').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 100) || 'attachment';
    const original = name; for (let n = 2; usedNames.has(name.toLowerCase()); n++) name = original + ' (' + n + ')'; usedNames.add(name.toLowerCase());
    const { upload } = await api('POST', `/api/challenges/${id}/uploads`, { name, size, hashes });
    if (!upload.done) {
      for (let offset = upload.offset; offset < size; offset += chunkSize) await api('PUT', `/api/challenges/${id}/uploads/${upload.id}?offset=${offset}`, null, file.slice(offset, offset + chunkSize));
      await api('POST', `/api/challenges/${id}/uploads/${upload.id}/complete`, {});
    }
  } finally { await reader?.cancel().catch(() => {}); await writer?.abort().catch(() => {}); await directory.removeEntry(temporary).catch(() => {}); }
}
async function importDraft(c, batch = false) {
  await selectedTab();
  if (!Array.isArray(c.attachments) || c.attachments.length > 100) throw new Error('附件清单格式非法');
  const identity = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([pairing.origin, pairing.contest, c.sourceId]))));
  const prior = snapshot.challenges.find(x => x.platformId === 'browser:' + identity);
  const result = await api('POST', '/api/browser/import', { ...c, revision: prior?.revision || 0, boardId: $('board').value,
    preparation: { materials: batch ? (c.attachments.length ? 'required' : 'unknown') : $('materials').value, target: batch ? { kind: c.detectedDynamic ? 'dynamic' : c.target ? 'static' : 'unknown', state: c.target ? 'running' : c.detectedDynamic ? 'stopped' : 'unknown' } : { kind: $('targetKind').value, state: $('targetState').value } } });
  const errors = [], used = new Set();
  if ($('downloads').checked) for (const link of c.attachments) {
    message('正在下载：' + (link.name || link.url));
    try { await downloadAttachment(result.challenge.id, link, used); } catch (e) { errors.push(e.message); }
  }
  const at = snapshot.challenges.findIndex(item => item.id === result.challenge.id);
  if (at < 0) snapshot.challenges.push(result.challenge); else snapshot.challenges[at] = result.challenge;
  message('草稿已保存，等待控制台审批。' + (errors.length ? '\n' + errors.join('\n') : ''));
  return errors;
}
$('import').onclick = () => run(() => importDraft(JSON.parse($('preview').value)));
$('batch').onclick = () => run(async () => {
  const links = await extract('list');
  if (!confirm(`按当前选择器逐页采集 ${links.length} 个题目链接？请先核对题目链接选择器，批量导入的未知条件需要在控制台确认。`)) return;
  let count = 0; const errors = [];
  for (const link of links) {
    try {
      await selectedTab(); await chrome.tabs.update(tabId, { url: link.url });
      let loaded = false;
      for (let n = 0; n < 100; n++) { await new Promise(r => setTimeout(r, 200)); const tab = await selectedTab(); if (tab.status === 'complete' && tab.url === link.url) { loaded = true; break; } }
      if (!loaded) throw new Error('页面加载超时或跳转到其他地址');
      errors.push(...await importDraft(await extract(), true)); count++;
    } catch (e) { errors.push(link.url + ': ' + e.message); }
  }
  message(`已导入 ${count}/${links.length} 题` + (errors.length ? '\n' + errors.join('\n') : ''));
});
async function poll() {
  if (!pairing || !$('agent').checked || busy || polling) return;
  polling = true;
  try {
    await selectedTab(); const { command } = await api('GET', '/api/browser/poll'); if (!command) return;
    let result;
    try {
      const tab = await selectedTab();
      if (command.expiresAt <= Date.now()) throw new Error('命令已过期');
      if (command.action === 'open') { if (new URL(command.url).origin !== pairing.origin) throw new Error('超出授权站点'); await chrome.tabs.update(tabId, { url: command.url }); result = 'Navigation requested; wait for loading then read.'; }
      else {
        if (tab.url !== command.url) throw new Error('页面已变化，请重新读取 URL');
        if (command.action === 'click') {
          if (!confirm('Agent 请求点击：' + command.selector + '\n页面：' + command.url)) throw new Error('操作员拒绝点击');
          const [clicked] = await chrome.scripting.executeScript({ target: { tabId }, args: [command.url, command.selector], func: (url, selector) => {
            if (location.href !== url) throw new Error('Page changed');
            const nodes = document.querySelectorAll(selector); if (nodes.length !== 1) throw new Error('Selector must match one element');
            nodes[0].click(); return 'Clicked';
          } });
          result = clicked.result || clicked.error?.message || 'Click failed';
        } else result = JSON.stringify(await extract()).slice(0, 32768);
      }
    } catch (e) { result = 'Error: ' + e.message; }
    $('command').textContent = command.action + ': ' + result.slice(0, 300);
    await api('POST', '/api/browser/result', { id: command.id, result });
  } catch (e) { $('command').textContent = e.message; }
  finally { polling = false; }
}
setInterval(poll, 1500);
