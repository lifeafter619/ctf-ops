'use strict';
/* ================= 基础 ================= */
const $ = s => document.querySelector(s);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const demoModelLabel = ({ provider, model, address }) => [provider, model, address].filter(Boolean).join(' · ');
const demoModelSelection = (model, index) => ({ providerId: 'demo:' + index, modelId: model.model });
const demoModelIndex = model => model?.providerId?.startsWith('demo:') ? Number(model.providerId.slice(5)) : -1;
const demoModelName = model => ST?.config?.demo?.models?.[demoModelIndex(model)] ? demoModelLabel(ST.config.demo.models[demoModelIndex(model)]) : '';
const demoModelSelections = new Map();
const fmtSize = n => n == null ? '' : n < 1024 ? n + 'B' : n < 1048576 ? (n/1024).toFixed(1) + 'K' : n < 1073741824 ? (n/1048576).toFixed(1) + 'M' : (n/1073741824).toFixed(1) + ' GiB';
// 局域网 http://192.168.x.x 不是安全上下文,navigator.clipboard 不存在;回退到 execCommand 才能一键复制 flag
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  const area = el('textarea'), active = document.activeElement;
  area.value = text; area.readOnly = true; area.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
  (document.querySelector('dialog[open]') || document.body).append(area); area.focus(); area.select();
  let copied = false; try { copied = document.execCommand('copy'); } catch {}
  area.remove(); active?.focus?.({ preventScroll: true });
  return copied;
}
async function copyWithToast(text, label) {
  if (await copyText(text)) toast(label + ' 已复制', 'ok'); else toast('浏览器禁止复制，请选中后按 Ctrl+C', 'err');
}
let fieldId = 0;
function labelFields(root) {
  for (const field of root.querySelectorAll('.fld')) {
    const label = field.querySelector('label'), control = field.querySelector('input,textarea,select');
    if (!label || !control) continue;
    control.id ||= 'field-' + (++fieldId); label.htmlFor = control.id;
  }
}
async function runAction(button, action) {
  if (button.disabled) return;
  button.disabled = true; button.setAttribute('aria-busy', 'true');
  try { return await action(); }
  catch (error) { toast(error.message, 'err'); }
  finally { button.disabled = false; button.removeAttribute('aria-busy'); }
}
function setFormBusy(form, busy) {
  form._submitting = busy;
  form.querySelectorAll('input,textarea,select,button').forEach(control => control.disabled = busy);
  form.querySelectorAll('.dropzone').forEach(zone => { zone.tabIndex = busy ? -1 : 0; zone.setAttribute('aria-disabled', String(busy)); });
}

