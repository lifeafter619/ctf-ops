'use strict';
// SSE、HTTP 基础(响应/请求体/令牌)、题目字段校验
// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------
const sseClients = new Set();
const SSE_MAX_BUFFERED = 4 * 1024 * 1024; // 单客户端写缓冲上限:半死连接(TCP 零窗口)不会触发 close,靠此兜底防内存无限增长
function sseDrop(res) { sseClients.delete(res); try { res.destroy(); } catch {} }
function sseSend(obj) {
  if (!sseClients.size) return;
  const d = `data: ${JSON.stringify(obj)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(d);
      if (res.writableLength > SSE_MAX_BUFFERED || res.socket?.writableLength > SSE_MAX_BUFFERED) sseDrop(res);
    } catch { sseDrop(res); }
  }
}
setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(': ping\n\n');
      if (res.writableLength > SSE_MAX_BUFFERED || res.socket?.writableLength > SSE_MAX_BUFFERED) sseDrop(res);
    } catch { sseDrop(res); }
  }
}, 25000);

// ---------------------------------------------------------------------------
// HTTP 服务
// ---------------------------------------------------------------------------
function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(b);
}
async function downloadTaskFile(req, res, c, file, name, type) {
  const disk = checkedTaskFile(c, file);
  const filename = encodeURIComponent(String(name).toWellFormed()).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const stream = fs.createReadStream(disk);
  await new Promise((resolve, reject) => { stream.once('open', resolve); stream.once('error', reject); });
  res.writeHead(200, { 'Content-Type': type, 'Content-Disposition': "attachment; filename*=UTF-8''" + filename,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  if (req.method === 'HEAD') { stream.destroy(); res.end(); return; }
  await pipeline(stream, res);
}
const httpError = (status, message, extra) => Object.assign(new Error(message), { status, ...(extra || {}) });
const maxUploadBytes = () => Math.max(1, Number(store.config.maxUploadMB) || 4096) * 1024 * 1024;

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, over = false;
    req.on('data', d => {
      if (over) return;
      size += d.length;
      if (size > limit) { over = true; req.resume(); reject(httpError(413, '请求体过大')); return; } // 排空剩余数据,413 才能送达客户端
      chunks.push(d);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('aborted', () => reject(httpError(400, '请求已中断')));
    req.on('error', reject);
  });
}
async function readJsonBody(req) {
  const buf = await readBody(req);
  if (!checkToken(req, new URL(req.url, 'http://x'))) throw httpError(401, '未授权：token 已失效');
  if (!buf.length) return {};
  let body;
  // 孤立的代理项(被别处截成半个的表情)在入口换成 U+FFFD:它一旦进了提示词,模型接口会拒收整条请求
  try { body = JSON.parse(buf.toString('utf8'), (key, value) => typeof value === 'string' ? value.toWellFormed() : value); } catch { throw httpError(400, 'JSON 解析失败'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, '请求体必须为 JSON 对象');
  return body;
}

let tokenHash = null, linkTokenValue = null; // 常驻缓存:token 仅在启动/reset-token 时变,免每请求重复计算
const invalidateTokenHash = () => { tokenHash = null; linkTokenValue = null; };
// 浏览器无法带请求头的链接(EventSource、日志/附件下载)只携带派生的只读令牌:它只能打开这些 GET 路由,
// 理论题截图同理;下载记录或文件来源信息泄露后不能写入、派发或读取配置;主令牌只走 Authorization 头
const LINK_ROUTES = /^\/api\/(stream|challenges\/c_[0-9a-f]+\/(log|attachments\/\d+)|quiz\/q_[0-9a-f]+\/images\/\d+)$/;
const linkToken = () => linkTokenValue ||= crypto.createHmac('sha256', store.config.token).update('ctf-ops-link').digest('base64url');
// 双方先哈希成定长再 timingSafeEqual:常数时间比较,防逐字节定时推测 token
const sha256 = value => crypto.createHash('sha256').update(value, 'utf8').digest();
function checkToken(req, urlObj) {
  if (!store.config.token) return false;
  if (browserScope(req, urlObj)) return true;
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) {
    tokenHash ||= sha256(store.config.token);
    return crypto.timingSafeEqual(sha256(h.slice(7)), tokenHash);
  }
  const q = urlObj.searchParams.get('token') || '';
  return !!q && (req.method === 'GET' || req.method === 'HEAD') && LINK_ROUTES.test(urlObj.pathname)
    && crypto.timingSafeEqual(sha256(q), sha256(linkToken()));
}

// --- 题目 CRUD ---
function addTimeline(c, event, note) {
  c.timeline.push({ t: timelineStamp(), event, note: note || '' });
  if (c.timeline.length > 120) c.timeline.splice(0, c.timeline.length - 120); // 防无限增长
}
function uniqueId(prefix, items) {
  let id;
  do { id = prefix + rid(24); } while (items.some(item => item.id === id));
  return id;
}
function newChallenge(boardId, title) {
  const dirBase = sanitizeTitle(title);
  return {
    id: uniqueId('c_', store.challenges), boardId, title: String(title).trim(), dir: dirBase,
    contest: '', platformId: '', archived: false,
    workspace: store.config.workspace, tasksRoot: path.join(store.config.workspace, 'tasks'),
    desc: '', url: '', attachments: [], mode: store.config.defaultMode || 'yolo',
    model: null, extra: {}, variantId: null, status: 'draft', executor: 'local',
    sessionId: null, flag: null, candidates: [], pendingAction: null, verdictRevision: 0,
    solveMs: 0, solveStartedAt: null, createdAt: now(), dispatchedAt: 0, engine: null,
    timeline: [{ t: timelineStamp(), event: 'created', note: '' }],
  };
}
function validateContest(value) {
  if (typeof value !== 'string' || value.length > 120 || /[\x00-\x1f\x7f]/.test(value))
    throw httpError(400, '比赛名称需为不超过 120 字的单行文本');
  return value.trim();
}
// 题目在比赛平台上的标识:上层 Agent 同步题目时用它去重和回查。只存不用——不进提示词,
// 也不写进题目录的 meta.json(解题 Agent 读得到题目录,平台地址不该被它当成目标)
function validatePlatformId(value) {
  if (typeof value !== 'string' || value.length > 200 || /[\x00-\x1f\x7f]/.test(value))
    throw httpError(400, 'platformId 需为不超过 200 字的单行文本');
  return value.trim();
}
// onlySubmitted:编辑时只校验本次提交的字段。板块新增多个必填字段后,旧卡片逐个补填不能互相卡住
function validateExtra(board, extra, onlySubmitted = false) {
  const out = Object.create(null);
  for (const f of (board.fields || [])) {
    if (onlySubmitted && !(extra && Object.hasOwn(extra, f.key))) continue;
    const v = extra && Object.hasOwn(extra, f.key) && extra[f.key] != null ? String(extra[f.key]).trim() : '';
    if (f.required && !v) throw httpError(400, `字段「${f.label}」必填`);
    out[f.key] = v;
  }
  return out;
}
