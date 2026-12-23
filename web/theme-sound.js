/* ---- 主题 ---- */
let theme = localStorage.getItem('ops-theme') || 'auto';
const svg = path => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + path + '</svg>';
const THEME_BTN = { auto: '跟随系统', light: '浅色', dark: '深色' };
const THEME_ICON = {
  auto: svg('<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/>'),
  light: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
  dark: svg('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'),
};
const BELL = '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>';
function renderSoundButton() {
  const b = $('#btn-sound');
  b.innerHTML = svg(BELL + (soundOn ? '' : '<path d="M3 3l18 18"/>'));
  b.title = soundOn ? '提醒：开（声音 + 系统通知；flag、中断、卡住时提醒）' : '提醒：关（点击开启声音与系统通知）';
  b.setAttribute('aria-label', soundOn ? '关闭 flag 提示音与系统通知' : '开启 flag 提示音与系统通知');
  b.setAttribute('aria-pressed', String(soundOn));
  b.classList.toggle('on', soundOn);
}
function applyTheme() {
  document.documentElement.removeAttribute('data-theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  const b = $('#btn-theme');
  if (b) {
    b.innerHTML = THEME_ICON[theme];
    b.title = '主题：' + THEME_BTN[theme] + '（点击切换）';
    b.setAttribute('aria-label', '切换主题，当前：' + THEME_BTN[theme]);
    b.classList.toggle('on', theme !== 'auto');
  }
}
$('#btn-theme').onclick = () => {
  theme = theme === 'auto' ? 'light' : theme === 'light' ? 'dark' : 'auto';
  localStorage.setItem('ops-theme', theme);
  applyTheme();
};

/* ---- 声音 ---- */
function beep() {
  try {
    const ctx = beep.ctx || (beep.ctx = new (window.AudioContext || window.webkitAudioContext)());
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    [[880, 0], [1318, .16]].forEach(([f, d]) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = f; o.type = 'sine';
      g.gain.setValueAtTime(.16, ctx.currentTime + d);
      g.gain.exponentialRampToValueAtTime(.001, ctx.currentTime + d + .22);
      o.connect(g).connect(ctx.destination); o.start(ctx.currentTime + d); o.stop(ctx.currentTime + d + .24);
    });
  } catch {}
}
$('#btn-sound').onclick = () => {
  soundOn = !soundOn; localStorage.setItem('ops-sound', soundOn ? '1' : '0');
  renderSoundButton();
  if (soundOn) { beep(); if (window.Notification?.permission === 'default') Notification.requestPermission(); }
};

