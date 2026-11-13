/* ================= go ================= */
(async function init() {
  applyTheme(); renderSoundButton();
  if (!TOKEN) { showBoot(); return; }
  const token = TOKEN;
  try {
    loadModels();
    await fetchState();
    if (TOKEN !== token) return;
    localStorage.setItem('ops-token', token);
    connectSSE();
  } catch (e) { if (e.message !== '未授权') { startupError = e.message; updateHealth(); toast('初始化失败: ' + e.message, 'err'); } }
})();
