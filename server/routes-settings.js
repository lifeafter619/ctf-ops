'use strict';
// 路由:提示词模板、板块、配置、MCP 导入、模型清单
// --- 模板 ---
route('GET', /^\/api\/templates$/, async (req, res) => json(res, 200, store.templates));
route('PUT', /^\/api\/templates$/, async (req, res) => {
  const body = await readJsonBody(req);
  if (typeof body.global !== 'string') throw httpError(400, 'global 必须为字符串');
  if (!body.byBoard || typeof body.byBoard !== 'object' || Array.isArray(body.byBoard)) throw httpError(400, 'byBoard 非法');
  for (const [k, arr] of Object.entries(body.byBoard)) {
    if (!Array.isArray(arr)) throw httpError(400, `byBoard.${k} 非法`);
    const ids = new Set();
    for (const v of arr) {
      if (!v || typeof v.body !== 'string' || typeof v.name !== 'string' || typeof v.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v.id))
        throw httpError(400, '变体需合法且唯一的 id、name 和 body');
      if (ids.has(v.id)) throw httpError(400, `变体 id 重复: ${v.id}`);
      ids.add(v.id);
    }
  }
  store.templates = { global: body.global, byBoard: body.byBoard };
  saveTemplates(); sseSend({ type: 'refresh' });
  json(res, 200, { ok: true });
});

// --- 板块 ---
route('GET', /^\/api\/boards$/, async (req, res) => json(res, 200, store.boards));
route('POST', /^\/api\/boards$/, async (req, res) => {
  const body = await readJsonBody(req);
  const name = String(body.name || '').trim();
  if (!name) throw httpError(400, '板块名必填');
  const id = uniqueId('b_', store.boards);
  store.boards.push({ id, name, order: store.boards.length + 1, fields: [{ ...DEFAULT_TARGET_FIELD }] });
  store.templates.byBoard[id] = [{ id: 'default', name: '默认解题', body: `题目描述：{{描述}}\n{{附件清单}}\n` }];
  saveBoards(); saveTemplates(); sseSend({ type: 'refresh' });
  json(res, 200, { ok: true, board: store.boards[store.boards.length - 1] });
});
route('PUT', /^\/api\/boards\/([a-z0-9_]+)$/, async (req, res, m) => {
  const b = boardById(m[1]); if (!b) throw httpError(404, '板块不存在');
  const body = await readJsonBody(req);
  if (boardById(b.id) !== b) throw httpError(404, '板块已删除');
  const next = { ...b };
  if (body.order !== undefined && (!Number.isInteger(Number(body.order)) || Number(body.order) < 1 || Number(body.order) > store.boards.length))
    throw httpError(400, 'order 非法(1 到板块数量)');
  if (body.name !== undefined) { const n = String(body.name).trim(); if (!n) throw httpError(400, '名不能为空'); next.name = n; }
  if (body.fields !== undefined && !Array.isArray(body.fields)) throw httpError(400, 'fields 必须为数组');
  if (Array.isArray(body.fields)) {
    for (const f of body.fields) {
      if (!f || typeof f.key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,30}$/.test(f.key)) throw httpError(400, '字段 key 非法(字母开头,字母数字下划线)');
    }
    const seen = new Set();
    for (const f of body.fields) { if (seen.has(f.key)) throw httpError(400, `字段 key 重复: ${f.key}`); seen.add(f.key); }
    next.fields = body.fields.map(f => ({ key: f.key, label: String(f.label || f.key), type: 'text', required: !!f.required, placeholder: String(f.placeholder || '') }));
  }
  if (body.slots !== undefined) {
    const n = Number(body.slots);
    if (!Number.isInteger(n) || n < 0 || n > 8) throw httpError(400, 'slots 非法(0-8)');
    next.slots = n;
  }
  if (body.visible !== undefined) next.visible = body.visible !== false;
  Object.assign(b, next);
  if (body.order !== undefined) {
    const others = store.boards.filter(x => x.id !== b.id).sort((x, y) => (x.order || 0) - (y.order || 0));
    others.splice(Math.max(0, Math.min(others.length, Number(body.order) - 1)), 0, b);
    store.boards = others.map((x, i) => (x.order = i + 1, x));
  }
  saveBoards(); sseSend({ type: 'refresh' });
  json(res, 200, { ok: true, board: b });
});
route('DELETE', /^\/api\/boards\/([a-z0-9_]+)$/, async (req, res, m) => {
  const b = boardById(m[1]); if (!b) throw httpError(404, '板块不存在');
  if (store.challenges.some(c => c.boardId === b.id)) throw httpError(409, '板块内仍有题目，先删除或转移题目');
  store.boards = store.boards.filter(x => x.id !== b.id).map((x, i) => (x.order = i + 1, x));
  delete store.templates.byBoard[b.id];
  if (store.config.linux.byBoard[b.id] !== undefined) { delete store.config.linux.byBoard[b.id]; saveConfig(); }
  saveBoards(); saveTemplates(); sseSend({ type: 'refresh' });
  json(res, 200, { ok: true });
});

// --- 配置 ---
const linuxProbes = new Set();
const linuxVersions = new Map();
route('GET', /^\/api\/linux\/ssh-hosts$/, async (req, res) => {
  json(res, 200, linuxHosts.discoverSshHosts(os.homedir()));
});
route('POST', /^\/api\/linux\/hosts\/([A-Za-z0-9_-]{1,40})\/probe$/, async (req, res, m) => {
  const host = store.config.linux.hosts.find(host => host.id === m[1]);
  if (!host) throw httpError(404, 'Linux 主机不存在，请先保存');
  if (!host.enabled) throw httpError(400, '请先启用此主机再检测');
  if (linuxProbes.has(host.id)) throw httpError(409, '此主机正在检测');
  if (linuxProbes.size >= 4) throw httpError(429, '同时最多检测 4 台主机，请稍后再试');
  const version = linuxVersions.get(host.id) || 0;
  linuxProbes.add(host.id);
  try {
    const health = await linuxHosts.probeLinuxHost(host);
    const current = store.config.linux.hosts.find(item => item.id === host.id);
    if (!current || (linuxVersions.get(host.id) || 0) !== version || linuxHosts.connectionKey(current) !== linuxHosts.connectionKey(host))
      throw httpError(409, '主机配置已改变，旧检测结果已丢弃，请重新检测');
    const previous = current.health;
    current.health = health;
    if (!store._save('config.json', store.config)) { current.health = previous; throw httpError(507, '检测结果保存失败，请检查磁盘'); }
    sseSend({ type: 'refresh' });
    json(res, 200, { health });
  } finally { linuxProbes.delete(host.id); }
});
route('GET', /^\/api\/config$/, async (req, res) => {
  const cfg = store.config;
  json(res, 200, { ...cfg, token: undefined, tokenMasked: cfg.token.slice(0, 4) + '…' + cfg.token.slice(-4) });
});
route('PUT', /^\/api\/config$/, async (req, res) => {
  const body = await readJsonBody(req);
  const cfg = { ...store.config };
  if (body.monitoring !== undefined) cfg.monitoring = taskMonitor.validateSettings(body.monitoring);
  if (body.port !== undefined) { const p = Number(body.port); if (!Number.isInteger(p) || p < 1 || p > 65535) throw httpError(400, 'port 非法'); cfg.port = p; }
  for (const key of ['zcodeCli', 'workspace']) if (body[key] !== undefined) {
    if (typeof body[key] !== 'string' || !body[key].trim()) throw httpError(400, `${key} 不能为空`);
    cfg[key] = body[key].trim();
  }
  if (body.workspace !== undefined && (!path.isAbsolute(cfg.workspace) || !fs.statSync(cfg.workspace, { throwIfNoEntry: false })?.isDirectory()))
    throw httpError(400, 'workspace 必须是已存在的本地绝对目录');
  if (body.maxConcurrent !== undefined) { const n = Number(body.maxConcurrent); if (!Number.isInteger(n) || n < 1 || n > 16) throw httpError(400, 'maxConcurrent 非法'); cfg.maxConcurrent = n; }
  if (body.flagRegex !== undefined) {
    if (typeof body.flagRegex !== 'string' || body.flagRegex.length > 512) throw httpError(400, 'flagRegex 需为至多 512 字符的正则');
    try { new RegExp(body.flagRegex); } catch (e) { throw httpError(400, '正则非法: ' + e.message); }
    cfg.flagRegex = body.flagRegex;
  }
  if (body.flagFormats !== undefined) cfg.flagFormats = validateFlagFormats(body.flagFormats);
  if (body.flagAuto !== undefined) { if (typeof body.flagAuto !== 'boolean') throw httpError(400, 'flagAuto 必须为布尔值'); cfg.flagAuto = body.flagAuto; }
  if (body.ringBufferKB !== undefined) { const n = Number(body.ringBufferKB); if (!Number.isInteger(n) || n < 16 || n > 4096) throw httpError(400, 'ringBufferKB 非法'); cfg.ringBufferKB = n; }
  if (body.maxUploadMB !== undefined) { const n = Number(body.maxUploadMB); if (!Number.isInteger(n) || n < 1 || n > 1048576) throw httpError(400, 'maxUploadMB 非法'); cfg.maxUploadMB = n; }
  if (body.defaultModel !== undefined && body.defaultModel) {
    const d = body.defaultModel;
    if (typeof d.providerId !== 'string' || !d.providerId.trim() || typeof d.modelId !== 'string' || !d.modelId.trim()
      || (d.reasoningLevel != null && typeof d.reasoningLevel !== 'string')) throw httpError(400, 'defaultModel 需有效的 providerId/modelId/reasoningLevel');
    cfg.defaultModel = { providerId: d.providerId.trim(), modelId: d.modelId.trim(), reasoningLevel: d.reasoningLevel || 'high' };
  }
  if (body.defaultModels !== undefined) {
    if (!body.defaultModels || typeof body.defaultModels !== 'object' || Array.isArray(body.defaultModels))
      throw httpError(400, 'defaultModels 需为对象');
    const next = { ...(cfg.defaultModels || {}) };
    for (const key of Object.keys(body.defaultModels)) {
      if (!['codex', 'antigravity'].includes(key)) throw httpError(400, `defaultModels 不支持的应用: ${key}`);
      const d = body.defaultModels[key];
      if (!d || typeof d !== 'object' || typeof d.providerId !== 'string' || d.providerId.trim() !== key
        || typeof d.modelId !== 'string' || !d.modelId.trim()
        || (d.reasoningLevel != null && typeof d.reasoningLevel !== 'string'))
        throw httpError(400, `defaultModels.${key} 需有效的 providerId(${key})/modelId`);
      next[key] = {
        providerId: key,
        modelId: d.modelId.trim(),
        ...(key === 'codex' ? { reasoningLevel: d.reasoningLevel || 'high' } : {}),
      };
    }
    cfg.defaultModels = next;
  }
  if (body.demo !== undefined) {
    const demo = body.demo;
    const validText = (value, max) => typeof value === 'string' && value.length <= max && !/[\r\n]/.test(value);
    if (typeof demo?.enabled !== 'boolean' || !validText(demo.title, 120) || !Array.isArray(demo.models) || demo.models.length > 20)
      throw httpError(400, '演示设置需有效的开关、页面标题和最多 20 条展示项');
    const models = demo.models.map(entry => {
      if (!validText(entry?.provider, 120) || !entry.provider.trim() || !validText(entry.model, 120) || !entry.model.trim() || !validText(entry.address, 240))
        throw httpError(400, '每条展示项需有效的渠道名、模型名和展示地址');
      return { provider: entry.provider.trim(), model: entry.model.trim(), address: entry.address.trim() };
    });
    cfg.demo = { enabled: demo.enabled, title: demo.title.trim(), models };
  }
  if (body.defaultMode !== undefined) { if (!['yolo', 'build', 'plan'].includes(body.defaultMode)) throw httpError(400, 'defaultMode 非法'); cfg.defaultMode = body.defaultMode; }
  if (body.autoWriteup !== undefined) { if (typeof body.autoWriteup !== 'boolean') throw httpError(400, 'autoWriteup 必须为布尔值'); cfg.autoWriteup = body.autoWriteup; }
  if (body.executors !== undefined) {
    cfg.executors = validateExecutors(body.executors);
    for (const c of store.challenges) if (!isLocalExecutor(c) && !cfg.executors.some(e => e.id === c.executor))
      throw httpError(409, `执行器仍被题目「${c.title}」使用，请先明确调整题目归属`);
  }
  if (body.dispatchRouting !== undefined) {
    cfg.dispatchRouting = preparation.validateRouting(body.dispatchRouting);
  }
  if (body.dispatchRouting !== undefined || body.executors !== undefined) {
    for (const rule of [cfg.dispatchRouting, ...Object.values(cfg.dispatchRouting.contests)]) {
      for (const id of [rule.default, ...Object.values(rule.byBoard)].filter(Boolean))
        if (!isLocalExecutorId(id) && !cfg.executors.some(e => e.id === id)) throw httpError(400, '派发规则引用未配置的执行器');
      if (Object.keys(rule.byBoard).some(id => !boardById(id))) throw httpError(400, '派发规则引用不存在的题型');
    }
  }
  if (body.linux !== undefined) {
    cfg.linux = linuxHosts.validateLinux(body.linux, cfg.linux);
    if (Object.keys(cfg.linux.byBoard).some(id => !boardById(id))) throw httpError(400, 'Linux 分配包含不存在的题型');
    for (const c of store.challenges) {
      if (c.linuxHostIds?.some(id => !cfg.linux.hosts.some(host => host.id === id)))
        throw httpError(409, `主机仍被题目「${c.title}」选择，请先修改该题的 Linux 分配或停用主机`);
    }
  }
  if (body.shortcuts !== undefined) {
    const keys = defaultConfig().shortcuts;
    if (!body.shortcuts || typeof body.shortcuts !== 'object' || Array.isArray(body.shortcuts)) throw httpError(400, '快捷键格式无效');
    for (const [action, shortcut] of Object.entries(body.shortcuts)) {
      if (!Object.hasOwn(keys, action) || typeof shortcut !== 'string'
        || !/^(Ctrl\+)?(Alt\+)?(Shift\+)?(Meta\+)?(Enter|F([1-9]|1\d|2[0-4])|[A-Z0-9])$/.test(shortcut)
        || (/^(Shift\+)?[A-Z0-9]$/.test(shortcut)) || shortcut === 'Shift+Enter' || /^Alt\+[1-9]$/.test(shortcut)) throw httpError(400, '快捷键需为 Enter、功能键或修饰键组合；Shift+Enter 和 Alt+数字为保留按键');
    }
    cfg.shortcuts = { ...keys, ...cfg.shortcuts, ...body.shortcuts };
    const shared = ['dispatch', 'save', 'nextField', 'search'].map(key => cfg.shortcuts[key]);
    if (new Set(shared).size !== shared.length || cfg.shortcuts.feed === cfg.shortcuts.search || cfg.shortcuts.bulk === cfg.shortcuts.search)
      throw httpError(400, '同一区域的快捷键不能重复，请重新录制');
  }
  if (!store._save('config.json', cfg)) throw httpError(507, '配置保存失败，请检查磁盘；本次修改未生效');
  if (['defaultModel', 'defaultModels', 'executors', 'workspace'].some(key => JSON.stringify(cfg[key]) !== JSON.stringify(store.config[key]))) {
    zc.readiness = null; cx.readiness = null; ag.readiness = null;
    for (const ex of remoteExecutors.values()) ex.readiness = null;
  }
  const flagRegexChanged = cfg.flagRegex !== store.config.flagRegex || cfg.flagAuto !== store.config.flagAuto || JSON.stringify(cfg.flagFormats) !== JSON.stringify(store.config.flagFormats);
  if (body.linux !== undefined) {
    for (const id of new Set([...store.config.linux.hosts, ...cfg.linux.hosts].map(host => host.id))) {
      const before = store.config.linux.hosts.find(host => host.id === id), after = cfg.linux.hosts.find(host => host.id === id);
      if (!before || !after || linuxHosts.connectionKey(before) !== linuxHosts.connectionKey(after)) linuxVersions.set(id, (linuxVersions.get(id) || 0) + 1);
    }
  }
  store.config = cfg;
  if (flagRegexChanged) {
    flagRegexWarnings.clear();
    for (const s of sessions.values()) s.flagwin = makeFlagWindow(cfg.flagRegex, cfg.flagFormats, cfg.flagAuto);
  }
  sseSend({ type: 'refresh' });
  pump();
  json(res, 200, { ok: true, note: 'port/zcodeCli/executors 变更后需重启；workspace 对新题立即生效，已有题保留原目录' });
});
// 格式自检:用当前生效的识别规则扫一段文本,返回会被报为候选的值(设置页与 MCP 共用,规则只有服务端这一份)
route('POST', /^\/api\/flags\/test$/, async (req, res) => {
  const text = (await readJsonBody(req)).text;
  if (typeof text !== 'string' || !text.trim() || text.length > 4096) throw httpError(400, 'text 需为 1–4096 字符');
  const cfg = store.config;
  json(res, 200, { hits: makeFlagWindow(cfg.flagRegex, cfg.flagFormats, cfg.flagAuto !== false).feed('\n' + text + '\n').map(hit => hit.value) });
});
route('POST', /^\/api\/config\/reset-token$/, async (req, res) => {
  const config = { ...store.config, token: crypto.randomBytes(24).toString('base64url') };
  if (!store._save('config.json', config)) throw httpError(507, '令牌保存失败，原令牌仍有效；请检查磁盘后重试');
  store.config = config;
  invalidateTokenHash();
  json(res, 200, { ok: true, token: store.config.token, linkToken: linkToken() });
  for (const client of sseClients) client.end();
  sseClients.clear();
  for (const reader of stateReaders) reader.destroy();
  stateReaders.clear();
});

// --- MCP 接入 ---
// 一键把本仓库的 MCP 服务登记到本机 Agent 工具。命令与参数都是固定值加本机路径,不含请求输入
const MCP_SERVER = path.join(ROOT, 'mcp-server.cjs');
const MCP_CLIENTS = {
  claude: { bin: 'claude', add: ['mcp', 'add', '-s', 'user', 'ctf-ops', '--'], remove: ['mcp', 'remove', '-s', 'user', 'ctf-ops'] },
  codex: { bin: 'codex', add: ['mcp', 'add', 'ctf-ops', '--'], remove: ['mcp', 'remove', 'ctf-ops'] },
};
const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
function runProcess(file, args, options, timeout = 30000) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(file, args, { windowsHide: true, ...options }); }
    catch (error) { return resolve({ code: -1, output: error.message }); }
    // 输出只用于错误提示,有界即够:异常 CLI 刷屏 30 秒不能撑大内存
    const OUTPUT_CAP = 2 * 1024 * 1024;
    const outputChunks = [];
    let outputStart = 0, outputLength = 0, done = false;
    const finish = code => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ code, output: outputChunks.slice(outputStart).join('').trim() });
    };
    const timer = setTimeout(() => {
      // Windows 上经 shell 启动时 kill 只结束 cmd 包装,真正的子进程会成孤儿继续写配置;整棵结束
      try { if (process.platform === 'win32') runProcess(path.join(SYSTEM32, 'taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], {}, 10000); else child.kill('SIGKILL'); }
      catch {}
      finish(-1);
    }, timeout);
    const append = d => {
      const chunk = String(d);
      if (!chunk) return;
      outputChunks.push(chunk); outputLength += chunk.length;
      let excess = outputLength - OUTPUT_CAP;
      while (excess > 0) {
        const first = outputChunks[outputStart];
        if (first.length <= excess) { outputStart++; outputLength -= first.length; excess -= first.length; }
        else { outputChunks[outputStart] = first.slice(excess); outputLength -= excess; excess = 0; }
      }
      if (outputStart > 1024 && outputStart * 2 > outputChunks.length) {
        outputChunks.splice(0, outputStart); outputStart = 0;
      }
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', error => { append(error.message); finish(-1); });
    child.on('close', code => finish(code));
  });
}
// npm 安装的 CLI 在 Windows 上是 .cmd,直接 spawn 会 EINVAL,只能经 cmd 执行;路径里有 cmd 会当成命令的字符就拒绝
const winQuoted = arg => /["%^&|<>\r\n]/.test(arg) ? null : `"${arg}"`;
function runCli(bin, args) {
  if (process.platform !== 'win32') return runProcess(bin, args);
  const parts = [bin, ...args].map(winQuoted);
  if (parts.includes(null)) return Promise.resolve({ code: -1, output: '路径含命令特殊字符，无法安全执行；请按页面提示手动添加。' });
  return runProcess(parts.join(' '), [], { shell: true });
}
// cmd 找不到命令时的退出码和提示随系统语言变化,先让系统查找工具确认 CLI 是否装好
const cliExists = async bin => (await (process.platform === 'win32'
  ? runProcess(path.join(SYSTEM32, 'where.exe'), [bin]) : runProcess('/bin/sh', ['-c', 'command -v ' + bin]))).code === 0;
// cc-switch 没有 CLI,但注册了 ccswitch:// 深链接:把配置交给它自己的导入确认框,由它写库并同步到 Claude / Codex。
// 不经 shell 启动系统的协议处理器;已有同名条目时 cc-switch 只合并启用的应用,不覆盖原配置
async function openCcSwitchImport() {
  const missing = () => httpError(503, '没有找到 cc-switch：请先安装并启动一次，或改用 Claude Code / Codex 导入。');
  const win = process.platform === 'win32';
  if (win && (await runProcess(path.join(SYSTEM32, 'reg.exe'), ['query', 'HKCR\\ccswitch\\shell\\open\\command'])).code !== 0) throw missing();
  const config = Buffer.from(JSON.stringify({ mcpServers: { 'ctf-ops': { type: 'stdio', command: process.execPath, args: [MCP_SERVER] } } })).toString('base64');
  const url = 'ccswitch://v1/import?resource=mcp&apps=claude,codex&enabled=true&config=' + encodeURIComponent(config);
  const [file, args] = win ? [path.join(SYSTEM32, 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  if ((await runProcess(file, args)).code !== 0) throw missing();
}
route('POST', /^\/api\/mcp\/install$/, async (req, res) => {
  const client = String((await readJsonBody(req)).client || '');
  if (client === 'cc-switch') { await openCcSwitchImport(); return json(res, 200, { ok: true, client }); }
  const cli = MCP_CLIENTS[client];
  if (!cli) throw httpError(400, 'client 需为 claude、codex 或 cc-switch');
  if (!(await cliExists(cli.bin))) throw httpError(503, `没有找到 ${cli.bin} 命令：请先安装并确认它在 PATH 中，或按页面提示手动添加。`);
  const removed = await runCli(cli.bin, cli.remove); // 非零退出码可表示尚无同名条目;超时或启动失败时不能与新配置并发
  if (removed.code === -1) throw httpError(502, `${cli.bin} 移除旧配置失败：` + removed.output.slice(-500));
  const result = await runCli(cli.bin, [...cli.add, process.execPath, MCP_SERVER]);
  if (result.code !== 0) throw httpError(502, `${cli.bin} 导入失败：` + result.output.slice(-500));
  json(res, 200, { ok: true, client });
});

// --- 渠道/模型清单(读 provider_config.json,不含密钥) ---
route('GET', /^\/api\/models$/, async (req, res) => {
  try {
    const connected = [zc, cx, ag].filter(client => client.desktop && !client.down);
    const providers = [];
    const errors = [];
    if (connected.length) {
      const results = await Promise.allSettled(connected.map(async client => {
        const native = await client.desktop.models({ workspacePath: store.config.workspace });
        if (native.error) throw new Error(native.error.message);
        return (native.result?.providers || []).map(p => ({
          providerId: p.providerId, providerName: p.providerName || p.name || p.providerId,
          models: (p.models || []).map(m => typeof m === 'string' ? m : m.modelId),
          modelNames: Object.fromEntries((p.models || []).filter(m => typeof m === 'object').map(m => [m.modelId, m.modelName || m.name || m.modelId])),
          reasoningLevels: Object.fromEntries((p.models || []).filter(m => typeof m === 'object').map(m => [m.modelId, m.config?.optionSpecs?.reasoningLevel?.values || []])),
        }));
      }));
      for (const r of results) {
        if (r.status === 'fulfilled') providers.push(...r.value);
        else errors.push(r.reason?.message || String(r.reason));
      }
    }
    if (!zc.desktop || zc.down) {
      try {
        const raw = JSON.parse(fs.readFileSync(PROVIDER_CONFIG, 'utf8'));
        const cfgAll = raw.config || raw;
        const order = cfgAll.providerOrder || [];
        const ruleEntries = [];
        const rules = cfgAll.providerConfigRules || {};
        for (const v of Object.values(rules)) {
          if (v && typeof v === 'object' && (v.providerId !== undefined)) ruleEntries.push(v);
          else for (const v2 of Object.values(v || {})) if (v2 && v2.providerId !== undefined) ruleEntries.push(v2);
        }
        const byId = new Map();
        const names = new Map();
        for (const r of ruleEntries) {
          const models = new Set((r.config && r.config.personalModelIds) || []);
          byId.set(r.providerId, models);
          names.set(r.providerId, r.providerName || r.displayName || r.name || r.providerId);
        }
        for (const r of Object.values((cfgAll.modelConfigRules || {}).providerModelRules || {})) {
          if (r && r.providerId && r.modelId) {
            if (!byId.has(r.providerId)) byId.set(r.providerId, new Set());
            byId.get(r.providerId).add(r.modelId);
          }
        }
        const out = [];
        const pushProvider = pid => {
          if (out.some(x => x.providerId === pid)) return;
          out.push({ providerId: pid, providerName: names.get(pid) || pid, models: [...(byId.get(pid) || [])].sort() });
        };
        for (const pid of order) pushProvider(pid);
        for (const pid of byId.keys()) pushProvider(pid);
        providers.push(...out.filter(p => p.models.length || p.providerId === 'zai-api'));
      } catch (e) { if (!providers.length) errors.push(e.message); }
    }
    json(res, 200, { providers, ...(errors.length ? { error: errors.join('; ') } : {}) });
  } catch (e) { json(res, 200, { providers: [], error: e.message }); }
});
