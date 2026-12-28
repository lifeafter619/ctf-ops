'use strict';
// 理论题模式:与 CTF 题目完全独立。题目(文字 + 截图)发给模型,回复原样回显:带 API Key 的渠道直连模型接口,账号渠道经 zcode 桌面。
// 渠道、密钥、每个模型支持的思考档位都读 zcode 自己的配置(只取带 API Key 的渠道);密钥只在服务端使用,任何接口都不返回。
const QUIZ_DIR = path.join(DATA_DIR, 'quiz');
const QUIZ_IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const QUIZ_MAX_IMAGES = 8, QUIZ_MAX_IMAGE_BYTES = 5 * 1024 * 1024, QUIZ_MAX_CONCURRENT = 6;
const quizRunning = new Map(); // item.id → { abort() }
// 题型不由操作员选:模型按固定的「答案：」行作答,parseQuizAnswers 从这一行判断题型
const QUIZ_PROMPT = `你是答题助手。直接作答用户给出的题目（文字或截图），题型自行判断：单选、多选、判断、填空、简答等。
每道题先单独一行输出「答案：…」：选择题只写选项字母，多选连写（如 ACD）；判断题写「正确」或「错误」；填空、简答直接写内容。
随后用一两句话说明依据。有多道题时按题号逐题作答，每题的答案行写成「第N题 答案：…」。`;

function quizStore() {
  if (store.quiz) return store.quiz;
  let data = { items: [] };
  try { data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'quiz.json'), 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw httpError(500, '无法读取 data/quiz.json，请修复文件后重试: ' + e.message); }
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw httpError(500, 'data/quiz.json 格式非法');
  // 上次运行中断的请求不会再有结果
  for (const item of data.items) if (item.status === 'running') { item.status = 'failed'; item.error = '控制台重启时请求被中断，请重试'; }
  return store.quiz = data;
}
const quizSave = () => store._save('quiz.json', quizStore());
const quizItem = id => quizStore().items.find(item => item.id === id);

// --- 渠道与模型能力:zcode 个人渠道配置 + 安装目录里的内置规则,这里不另存一份 ---
// 某个模型在某个渠道上的思考档位、档位对应的请求参数、能否看图。合并方式与 zcode 的 ModelConfigRules.resolve 一致:
// 内置规则按 模型名 → 协议 → 站点 → 模板 → 渠道 逐层覆盖,最后是个人配置里逐模型的规则
function quizModelSpec(rules, channel, modelId) {
  const test = (pattern, value, flags) => { try { return new RegExp(`^(?:${pattern})$`, flags).test(value); } catch { return false; } };
  const base = channel.baseUrl.replace(/\/+$/, ''), spec = { levels: [], map: '', image: false };
  for (const rule of rules) {
    if (!rule?.config) continue;
    if (rule.providerId !== undefined ? rule.providerId !== channel.providerId || rule.modelId !== modelId
      : rule.templateId !== undefined ? rule.templateId !== channel.templateId || rule.modelId !== modelId
      : !test(rule.modelMatch, modelId, 'i') || (rule.apiTypeMatch !== undefined && !test(rule.apiTypeMatch, channel.type))
        || (rule.baseUrlMatch !== undefined && !test(rule.baseUrlMatch, base))) continue;
    const level = rule.config.optionSpecs?.reasoningLevel, image = rule.config.properties?.inputFormat?.supportsImage;
    if (level && 'values' in level) spec.levels = Array.isArray(level.values) ? level.values.filter(value => typeof value === 'string' && value) : [];
    if (typeof level?.map === 'string') spec.map = level.map;
    if (typeof image === 'boolean') spec.image = image;
  }
  return spec;
}
// 档位 → 请求参数。zcode 规则里的 map 是一小段表达式(对象字面量、三元、比较)。去掉字符串字面量后只剩白名单里的符号才求值:
// 没有点号、方括号和其他标识符,取不到任何属性,也调用不了任何函数;不合规的一律当作"不带思考参数"
function quizLevelParams(map, level) {
  if (!map || !level || !/^(?:[\s{}:,?!=&|()]|reasoningLevel|true|false|null|\d+)*$/.test(map.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, ''))) return {};
  try {
    const params = new Function('reasoningLevel', '"use strict"; return (' + map + ');')(level);
    return params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  } catch { return {}; }
}
// 默认思考档位取"中":模型有 medium 就用它,否则在开启思考的各档里取居中的一档(只有开/关两档时即"开")
function quizDefaultLevel(levels) {
  if (levels.includes('medium')) return 'medium';
  const on = levels.filter(level => level !== 'disabled' && level !== 'none');
  return on[Math.floor((on.length - 1) / 2)] ?? levels[0] ?? '';
}
// 两类渠道:带 API Key 的直连模型接口;其余(Start Plan 等账号登录渠道,凭据在 zcode 登录态里、请求还要过它的安全校验)
// 标 via:'zcode',由已连接的 zcode 桌面代为作答。后一类以桌面给出的模型清单为准,桌面没连上时只保留已选中的那一个
async function quizChannels() {
  const read = file => { try { const data = JSON.parse(fs.readFileSync(file, 'utf8')); return data.config || data; } catch { return {}; } };
  const builtin = read(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
    || path.resolve(path.dirname(path.resolve(store.config.zcodeCli)), '../config/provider/zcode-builtin.json')), personal = read(PROVIDER_CONFIG);
  const templates = new Map((builtin.providerConfigRules?.templateRules || []).map(rule => [rule.templateId, rule]));
  const layers = builtin.modelConfigRules || {}, own = personal.modelConfigRules || {};
  const rules = [layers.modelRules, layers.modelApiRules, layers.providerSiteRules, layers.templateModelRules, layers.builtinProviderModelRules,
    own.providerModelRules, own.manualProviderModelRules].flatMap(list => Array.isArray(list) ? list : []);
  const channels = [];
  for (const rule of Object.values(personal.providerConfigRules || {}).flatMap(value => Array.isArray(value) ? value : [])) {
    if (!rule?.providerId || channels.some(channel => channel.providerId === rule.providerId)) continue;
    const template = templates.get(rule.templateId), base = template?.config || {}, config = rule.config || {};
    const channel = { providerId: rule.providerId, templateId: rule.templateId ?? undefined,
      providerName: rule.providerName || template?.templateNameMap?.['zh-CN'] || rule.providerId,
      type: config.api?.type || base.api?.type, baseUrl: config.api?.baseUrl || base.api?.baseUrl, apiKey: config.access?.apiKey };
    const models = [...new Set([...(config.modelOrder || []), ...(config.personalModelIds || []), ...(base.builtinModelIds || [])])];
    // ponytail: 只接 Anthropic Messages 与 OpenAI Chat Completions 两种协议;要用 openai-responses 渠道时在 quizRequest 里加一个分支
    if (!channel.apiKey || !channel.baseUrl || !models.length || !['anthropic-messages', 'openai-chat-completions'].includes(channel.type)) continue;
    channel.models = models.map(id => ({ id, ...quizModelSpec(rules, channel, id) }));
    channels.push(channel);
  }
  const saved = store.config.quizModel;
  if (zc.desktop && !zc.down) try {
    const view = await zc.desktop.models({ workspacePath: store.config.workspace });
    if (view?.error) throw new Error(view.error.message);
    const known = new Map((builtin.providerConfigRules?.providerRules || []).map(rule => [rule.providerId, rule]));
    for (const provider of view?.result?.providers || []) {
      if (!provider?.providerId || channels.some(channel => channel.providerId === provider.providerId)) continue;
      const api = known.get(provider.providerId)?.config?.api || {};
      const channel = { providerId: provider.providerId, via: 'zcode', type: api.type, baseUrl: api.baseUrl || '',
        providerName: provider.providerName || provider.name || known.get(provider.providerId)?.providerName || provider.providerId };
      channel.models = (provider.models || []).map(model => {
        const id = typeof model === 'string' ? model : model?.modelId, levels = model?.config?.optionSpecs?.reasoningLevel?.values;
        const image = model?.config?.properties?.inputFormat?.supportsImage;
        // 桌面清单里带了档位/看图能力就以它为准,没带的按内置规则推
        return { id, ...quizModelSpec(rules, channel, id), ...(Array.isArray(levels) ? { levels } : {}), ...(typeof image === 'boolean' ? { image } : {}) };
      }).filter(model => model.id);
      if (channel.models.length) channels.push(channel);
    }
  } catch (error) { log('[quiz] 读取 zcode 桌面模型清单失败:', String(error.message || error).slice(0, 200)); }
  // 选中的账号渠道此刻读不到(桌面没连上):留着这个选择,作答时报"桌面未连接",不悄悄换到别的(可能计费的)渠道
  if (saved?.via === 'zcode' && !channels.some(channel => channel.providerId === saved.providerId))
    channels.push({ providerId: saved.providerId, providerName: saved.providerName || saved.providerId, via: 'zcode', offline: true,
      models: [{ id: saved.modelId, levels: saved.reasoningLevel ? [saved.reasoningLevel] : [], map: '', image: saved.image === true }] });
  return channels;
}
const quizFind = (channels, model) => channels.find(channel => channel.providerId === model?.providerId)?.models.find(entry => entry.id === model.modelId);
const quizDemo = () => store.config.demo?.enabled === true;
// 当前答题模型:保存的选择仍可用就用它,否则回落到 CTF 默认模型所在渠道,再否则第一个可用渠道。
// 思考档位只能是该模型在 zcode 里支持的档位;没保存过、或换模型后原档位不再支持时取默认(中)
function quizModel(channels) {
  const saved = store.config.quizModel, fallback = store.config.defaultModel;
  if (quizDemo()) {
    const spec = quizFind(channels, fallback);
    if (!spec) return null;
    return { ...fallback, reasoningLevel: spec.levels.includes(fallback.reasoningLevel) ? fallback.reasoningLevel : quizDefaultLevel(spec.levels) };
  }
  const pick = quizFind(channels, saved) ? saved : quizFind(channels, fallback) ? fallback
    : channels[0] ? { providerId: channels[0].providerId, modelId: channels[0].models[0].id } : null;
  if (!pick) return null;
  const levels = quizFind(channels, pick).levels;
  return { providerId: pick.providerId, modelId: pick.modelId,
    reasoningLevel: pick === saved && levels.includes(saved.reasoningLevel) ? saved.reasoningLevel : quizDefaultLevel(levels) };
}

// --- 题型识别:只看回复里的「答案：」行 ---
function quizKind(value) {
  const letters = value.match(/^([A-Ha-h](?:\s*(?:[,，、\/]\s*)?[A-Ha-h])*)(?=$|[\s.．。、:：;；)）(（])/)?.[1].replace(/[^A-Ha-h]/g, '').toUpperCase();
  // 字母须不重复且按序:CBC、BAD 这类填空答案不算选项
  if (letters && [...letters].every((letter, index) => index === 0 || letter > letters[index - 1])) return { kind: letters.length > 1 ? '多选' : '单选', value: letters };
  const verdict = value.match(/^(正确|错误|对|错|是|否|[√✓✔✅☑⭕○×✗✘✖❌❎]|true|false|T)\uFE0F?(?=$|[\s.．。，,、:：;；)）(（])/iu)?.[1];
  if (verdict) return { kind: '判断', value: /^(正确|对|是|[√✓✔✅☑⭕○]|true|T)$/iu.test(verdict) ? '正确' : '错误' };
  return { kind: value.length > 30 ? '简答' : '填空', value };
}
// 行首容忍 markdown 修饰和表情(✅ 答案：A);取值随后会 trim,尾部写成 (.+?)\s*$ 在长空白行上是平方级回溯
const QUIZ_ANSWER_LINE = new RegExp(`^[\\s>#*${EMOJI_CHARS}-]*(?:第?\\s*(\\d+)\\s*[题、.．)）:：]?\\s*)?\\**\\s*(?:正确)?答案\\s*\\**\\s*[:：]\\s*(.+)$`, 'u');
function parseQuizAnswers(reply) {
  const answers = [];
  for (const line of String(reply || '').split(/\r?\n/)) {
    const match = line.match(QUIZ_ANSWER_LINE);
    let value = match?.[2].replace(/\*\*|`/g, '').trim();
    // 首尾用空白隔开的装饰表情不算答案(✅ A、正确 🎉);通篇只有表情的答案(✅、❌)原样交给题型识别
    if (value && NOT_DECOR.test(value)) value = value.replace(DECOR_WORDS, '');
    if (value) answers.push({ no: match[1] || '', ...quizKind(value) });
  }
  return answers;
}

// --- 模型调用 ---
function quizRequest(channel, modelId, params, text, images) {
  const base = channel.baseUrl.replace(/\/+$/, ''), prompt = text || '请作答图中的题目。';
  if (channel.type === 'anthropic-messages') return { url: base + (/\/v1$/.test(base) ? '' : '/v1') + '/messages',
    headers: { 'x-api-key': channel.apiKey, 'anthropic-version': '2023-06-01' },
    body: { model: modelId, max_tokens: 16000, system: QUIZ_PROMPT, ...params, messages: [{ role: 'user', content: [
      ...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.type, data: image.data } })), { type: 'text', text: prompt }] }] },
    read: data => (data.content || []).filter(block => block.type === 'text').map(block => block.text).join('') || (data.stop_reason === 'refusal' ? '模型拒绝作答' : '') };
  return { url: base + '/chat/completions', headers: { Authorization: 'Bearer ' + channel.apiKey },
    body: { model: modelId, ...params, messages: [{ role: 'system', content: QUIZ_PROMPT },
      // 纯文字题用字符串正文:部分兼容网关不接受数组正文
      { role: 'user', content: images.length ? [...images.map(image => ({ type: 'image_url', image_url: { url: `data:${image.type};base64,${image.data}` } })), { type: 'text', text: prompt }] : prompt }] },
    read: data => { const content = data.choices?.[0]?.message?.content; return Array.isArray(content) ? content.map(part => part.text || '').join('') : content || ''; } };
}
async function quizAsk(channel, modelId, params, text, images, signal) {
  const send = async levelParams => {
    const request = quizRequest(channel, modelId, levelParams, text, images);
    const timeout = AbortSignal.timeout(300000);
    // ponytail: 非流式,整段答案一次返回;思考很久被中间网关掐断时改成流式读取
    const response = await fetch(request.url, { method: 'POST', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { 'Content-Type': 'application/json', ...request.headers }, body: JSON.stringify(request.body) });
    const raw = await response.text();
    let data = null; try { data = JSON.parse(raw); } catch {}
    return { response, raw, data, request };
  };
  let result = await send(params);
  // 第三方网关不一定认 zcode 规则里的思考参数:被 400 拒绝时不带思考参数再发一次
  if (result.response.status === 400 && Object.keys(params).length) result = await send({});
  const { response, raw, data, request } = result;
  if (!response.ok) throw new Error(`模型接口返回 HTTP ${response.status}：` + String(data?.error?.message || data?.error || data?.message || raw).slice(0, 300));
  const reply = data && request.read(data).trim();
  if (!reply) throw new Error('模型没有返回文字内容');
  return reply;
}
// --- 经 zcode 桌面作答(账号渠道):开一个只读(plan 模式)的 zcode 会话问一轮,收完公开文本就关掉 ---
const quizTurns = new Map(); // 会话 id → 正在收答案的回合
function quizSessionEvent(p) { // sessions.js 的通知入口先问这里;理论题的会话不属于任何 CTF 题目
  const turn = quizTurns.get(p.sessionId);
  if (!turn) return false;
  if (p.agent) return true;
  if (p.type === 'model.streaming' && p.payload?.kind === 'text_delta' && typeof p.payload.delta === 'string') turn.text += p.payload.delta;
  else if (p.type === 'turn.completed') turn.resolve();
  else if (p.type === 'turn.failed') turn.reject(new Error(p.payload?.message || p.payload?.error?.message || 'zcode 回合失败'));
  return true;
}
async function quizAskDesktop(model, text, images, cancel) {
  const desktop = zc.desktop;
  if (!desktop || zc.down) throw new Error('这个渠道用的是 zcode 账号登录（如 Start Plan），要经 zcode 桌面作答，但桌面没有连接：请完全退出 zcode 后用「启动控制台.cmd」启动，或改选带 API Key 的渠道');
  if (cancel?.aborted) throw Object.assign(new Error('题目已删除，作答已取消'), { name: 'AbortError' });
  fs.mkdirSync(QUIZ_DIR, { recursive: true });
  // 会话工作区就是截图目录;放一份规则文件,免得 zcode 沿目录向上读到仓库根的 CTF 解题规则
  const rules = path.join(QUIZ_DIR, 'AGENTS.md');
  if (!fs.existsSync(rules)) fs.writeFileSync(rules, '# 理论题作答\n本目录只用于回答理论题：直接给出答案，不读写文件、不运行命令、不搜索、不委派。上级目录的规则与本目录无关。\n');
  const workspace = { workspacePath: QUIZ_DIR, workspaceKey: QUIZ_DIR };
  const call = async (method, params, timeout) => {
    const response = await desktop.request(method, params, workspace, timeout);
    if (response?.error) throw new Error(`${method}: ${response.error.message || response.error.code}`);
    return response?.result;
  };
  const level = model.reasoningLevel;
  const created = await call('session/create', { workspace, mode: 'plan', ...(level ? { thoughtLevel: level } : {}),
    model: { providerId: model.providerId, modelId: model.modelId, options: level ? { reasoningLevel: level } : {} } }, 30000);
  const sid = created?.session?.sessionId;
  if (!sid) throw new Error('session/create 未返回 sessionId');
  const turn = { text: '' }, ended = new Promise((resolve, reject) => { turn.resolve = resolve; turn.reject = reject; });
  ended.catch(() => {}); // 发送阶段先失败时,这个回合不会再有人等
  quizTurns.set(sid, turn);
  const timer = setTimeout(() => turn.reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), 300000);
  const dropped = () => turn.reject(new Error('zcode 桌面连接中断，答案没有收完，请重试'));
  const aborted = () => turn.reject(Object.assign(new Error('题目已删除，作答已取消'), { name: 'AbortError' }));
  desktop.socket?.addEventListener?.('close', dropped, { once: true });
  if (cancel) cancel.onAbort = aborted;
  let finished = false;
  try {
    if (cancel?.aborted) throw Object.assign(new Error('题目已删除，作答已取消'), { name: 'AbortError' });
    await call('session/subscribe', { sessionId: sid, deliveryKind: 'desktop-continuous' }, 15000);
    if (cancel?.aborted) throw Object.assign(new Error('题目已删除，作答已取消'), { name: 'AbortError' });
    await call('session/send', { sessionId: sid, content: QUIZ_PROMPT + '\n不要使用任何工具，直接作答。\n\n题目：\n' + (text || '见附图。'),
      // 字段名以 zcode 自己的写法为准(kind / filename / mimeType / localPath):session/send 只认这一种,
      // 写成 { type, path } 会被整条丢掉且不报错,模型只收到「见附图」三个字
      ...(images.length ? { attachments: images.map(image => ({ kind: 'image', filename: path.basename(image.file), mimeType: image.type, localPath: image.file })) } : {}) }, 30000);
    await ended; finished = true;
    const reply = turn.text.trim();
    if (!reply) throw new Error('模型没有返回文字内容');
    return reply;
  } finally {
    clearTimeout(timer); quizTurns.delete(sid); desktop.socket?.removeEventListener?.('close', dropped);
    if (cancel && cancel.onAbort === aborted) cancel.onAbort = null;
    // 尽力收尾:没答完的先停掉回合,再释放会话运行时;会话记录留在 zcode 里
    (async () => {
      try {
        if (!finished) await desktop.request('session/stop', { sessionId: sid }, workspace, 10000);
        await desktop.request('session/close', { sessionId: sid }, workspace, 10000);
      } finally { await desktop.forget(sid); } // 停止或关闭失败也要退订,否则监听器和映射一直留在桌面里
    })().catch(() => {});
  }
}
function quizStart(item) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const cancel = { aborted: false, onAbort: null, signal: controller?.signal,
    abort() { this.aborted = true; controller?.abort(); this.onAbort?.(); } };
  quizRunning.set(item.id, cancel);
  return cancel;
}
async function quizRun(item, cancel) {
  const started = now();
  try {
    if (cancel.aborted) return;
    const channel = (await quizChannels()).find(value => value.providerId === item.model.providerId), spec = channel?.models.find(entry => entry.id === item.model.modelId);
    if (!spec) throw new Error('所选渠道或模型已不可用，请重新选择模型');
    if (cancel.aborted) return;
    const files = item.images.map(image => path.join(QUIZ_DIR, image.file));
    item.reply = channel.via === 'zcode'
      ? await quizAskDesktop(item.model, item.text, item.images.map((image, index) => ({ file: files[index], type: image.type })), cancel)
      : await quizAsk(channel, item.model.modelId, quizLevelParams(spec.map, item.model.reasoningLevel), item.text,
        await Promise.all(item.images.map(async (image, index) => ({ type: image.type, data: (await fs.promises.readFile(files[index])).toString('base64') }))),
        cancel.signal);
    item.answers = parseQuizAnswers(item.reply); item.status = 'done'; item.error = '';
  } catch (error) {
    if (cancel.aborted) return;
    item.status = 'failed';
    item.error = error.name === 'TimeoutError' ? '模型 5 分钟内没有答复' : String(error.cause?.message || error.message).slice(0, 400);
  } finally {
    if (quizRunning.get(item.id) === cancel) quizRunning.delete(item.id);
  }
  item.ms = now() - started; item.rev = (item.rev || 0) + 1;
  if (!quizStore().items.includes(item)) return; // 作答期间已被删除
  quizSave(); sseSend({ type: 'quiz', item });
}
// 只登记为作答中(选不出模型就抛错);真正作答由调用方接着调 quizRun
async function quizBegin(item, cancel) {
  const channels = await quizChannels();
  if (cancel.aborted) return false;
  const model = quizModel(channels);
  if (!model) throw httpError(503, quizDemo() ? '演示模式需要可直连的默认模型，请在设置中选择带 API Key 的渠道。'
    : '没有可用的模型渠道：请连接 zcode 桌面（Start Plan 等账号渠道经它作答），或在 zcode 里添加带 API Key 的渠道');
  // rev:页面据此丢弃晚到的旧快照(发题的 HTTP 应答可能比「已失败」的 SSE 事件晚到)
  Object.assign(item, { model, status: 'running', reply: '', answers: [], error: '', ms: 0, rev: (item.rev || 0) + 1 });
  quizSave(); sseSend({ type: 'quiz', item });
  return true;
}

// --- 路由 ---
route('GET', /^\/api\/quiz$/, async (req, res) => {
  const demo = quizDemo(), channels = await quizChannels();
  json(res, 200, { items: quizStore().items, model: quizModel(channels), desktop: !!zc.desktop && !zc.down,
    ...(demo ? { demoModels: store.config.demo.models } : {}),
    channels: channels.map(({ providerId, providerName, via, offline, models }) => ({ providerId, providerName, ...(via ? { via } : {}), ...(offline ? { offline } : {}),
      models: models.map(({ id, levels, image }) => ({ id, levels, image })) })) });
});
route('POST', /^\/api\/quiz$/, async (req, res, m, urlObj) => {
  if (quizRunning.size >= QUIZ_MAX_CONCURRENT) throw httpError(429, `同时作答的理论题已达上限（${QUIZ_MAX_CONCURRENT}），请稍后再试`);
  const buffer = await readBody(req, Math.ceil(QUIZ_MAX_IMAGES * QUIZ_MAX_IMAGE_BYTES * 4 / 3) + 1048576); // 截图以 base64 随请求体提交:上限按「张数 × 单张」算
  if (!checkToken(req, urlObj)) throw httpError(401, '未授权：token 已失效');
  let body; try { body = JSON.parse(buffer.toString('utf8'), (key, value) => typeof value === 'string' ? value.toWellFormed() : value); } catch { throw httpError(400, 'JSON 解析失败'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, '请求体必须为 JSON 对象');
  if (quizRunning.size >= QUIZ_MAX_CONCURRENT) throw httpError(429, `同时作答的理论题已达上限（${QUIZ_MAX_CONCURRENT}），请稍后再试`);
  const text = body.text === undefined ? '' : body.text, images = body.images === undefined ? [] : body.images;
  if (typeof text !== 'string' || text.length > 100000) throw httpError(400, 'text 需为不超过 10 万字的文本');
  if (!Array.isArray(images) || images.length > QUIZ_MAX_IMAGES) throw httpError(400, `截图最多 ${QUIZ_MAX_IMAGES} 张`);
  if (!text.trim() && !images.length) throw httpError(400, '题目为空：请粘贴文字或截图');
  const contest = validateContest(body.contest === undefined ? '' : body.contest);
  const decoded = images.map(image => {
    const match = typeof image === 'string' && image.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match) throw httpError(400, '截图需为 PNG / JPEG / WebP / GIF 图片');
    const bytes = Buffer.from(match[2], 'base64');
    if (!bytes.length || bytes.length > QUIZ_MAX_IMAGE_BYTES) throw httpError(400, '单张截图不能超过 5 MB，请缩小后再粘贴');
    return { type: match[1], bytes };
  });
  const item = { id: uniqueId('q_', quizStore().items), contest, text: text.trim(), images: [], createdAt: now() };
  fs.mkdirSync(QUIZ_DIR, { recursive: true });
  try {
    decoded.forEach((image, index) => {
      const file = `${item.id}-${index}.${QUIZ_IMAGE_TYPES[image.type]}`;
      item.images.push({ type: image.type, file });
      fs.writeFileSync(path.join(QUIZ_DIR, file), image.bytes);
    });
  } catch (error) { quizRemove(item, true); throw error; } // 写到一半失败(磁盘满):已写的截图一并清掉
  quizStore().items.push(item);
  const cancel = quizStart(item);
  try {
    if (!await quizBegin(item, cancel)) {
      if (quizRunning.get(item.id) === cancel) quizRunning.delete(item.id);
      json(res, 200, { ok: true, removed: item.id }); return;
    }
  }
  catch (error) {
    if (quizRunning.get(item.id) === cancel) quizRunning.delete(item.id);
    quizRemove(item, true); throw error;
  }
  const done = quizRun(item, cancel);
  if (body.wait === true) await done; // MCP 等整段答案;页面不等,靠 SSE 回显
  json(res, 200, { ok: true, item });
});
function quizRemove(item, rollback = false) {
  const data = quizStore(), previous = data.items;
  data.items = previous.filter(value => value !== item);
  if (!rollback && !quizSave()) {
    data.items = previous;
    throw httpError(507, '理论题保存失败，未删除；请检查磁盘后重试');
  }
  if (rollback) quizSave();
  for (const image of item.images) try { fs.unlinkSync(path.join(QUIZ_DIR, image.file)); } catch {}
}
route('POST', /^\/api\/quiz\/(q_[0-9a-f]+)\/retry$/, async (req, res, m) => {
  await readJsonBody(req);
  const item = quizItem(m[1]); if (!item) throw httpError(404, '题目不存在');
  if (item.status === 'running') throw httpError(409, '正在作答，请稍候');
  if (quizRunning.size >= QUIZ_MAX_CONCURRENT) throw httpError(429, `同时作答的理论题已达上限（${QUIZ_MAX_CONCURRENT}），请稍后再试`);
  // 先占位再等桌面:否则两个并发的重试都能通过上面的检查,同一题跑两次模型
  const prior = item.status; item.status = 'running';
  const cancel = quizStart(item);
  try {
    if (!await quizBegin(item, cancel)) {
      if (quizRunning.get(item.id) === cancel) quizRunning.delete(item.id);
      json(res, 200, { ok: true, removed: item.id }); return;
    }
  }
  catch (error) {
    if (quizRunning.get(item.id) === cancel) quizRunning.delete(item.id);
    item.status = prior; throw error;
  }
  quizRun(item, cancel);
  json(res, 200, { ok: true, item });
});
route('DELETE', /^\/api\/quiz\/(q_[0-9a-f]+)$/, async (req, res, m) => {
  const item = quizItem(m[1]); if (!item) throw httpError(404, '题目不存在');
  quizRemove(item);
  quizRunning.get(item.id)?.abort();
  sseSend({ type: 'quiz', removed: item.id });
  json(res, 200, { ok: true });
});
route('GET', /^\/api\/quiz\/(q_[0-9a-f]+)\/images\/(\d+)$/, async (req, res, m) => {
  const image = quizItem(m[1])?.images[Number(m[2])]; if (!image) throw httpError(404, '截图不存在');
  const file = path.join(QUIZ_DIR, image.file); // 文件名由服务端生成,不含请求输入
  let stat;
  try { stat = await fs.promises.stat(file); } catch (e) { if (e.code === 'ENOENT') throw httpError(404, '截图不存在'); throw e; }
  if (!stat.isFile()) throw httpError(404, '截图不存在');
  const stream = fs.createReadStream(file);
  try { await new Promise((resolve, reject) => { stream.once('open', resolve); stream.once('error', reject); }); }
  catch (e) { stream.destroy(); if (e.code === 'ENOENT') throw httpError(404, '截图不存在'); throw e; }
  res.writeHead(200, { 'Content-Type': image.type, 'Content-Length': stat.size, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
  if (req.method === 'HEAD') { stream.destroy(); res.end(); return; }
  await pipeline(stream, res);
});
route('PUT', /^\/api\/quiz\/model$/, async (req, res) => {
  if (quizDemo()) throw httpError(409, '演示模式使用设置中的默认模型');
  const body = await readJsonBody(req), channels = await quizChannels(), current = quizModel(channels) || {};
  const next = { providerId: body.providerId ?? current.providerId, modelId: body.modelId ?? current.modelId, reasoningLevel: body.reasoningLevel ?? current.reasoningLevel };
  const spec = quizFind(channels, next), channel = channels.find(value => value.providerId === next.providerId);
  if (!spec) throw httpError(400, '该渠道或模型不可用');
  if (body.reasoningLevel !== undefined && !spec.levels.includes(body.reasoningLevel))
    throw httpError(400, spec.levels.length ? `该模型在 zcode 里支持的思考档位：${spec.levels.join(' / ')}` : '该模型在 zcode 里没有可选的思考档位');
  // 账号渠道多记几项:桌面没连上时仍能认出这个选择(见 quizChannels)
  // 就地改:换掉 store.config 对象会让进行中的派发预检误判「配置已改变」而失败
  store.config.quizModel = channel.via === 'zcode' ? { ...next, via: 'zcode', providerName: channel.providerName, image: spec.image } : next;
  const model = quizModel(channels); // 换模型后原档位不再支持时,这里已落到该模型的默认档
  saveConfig(); sseSend({ type: 'quiz', model });
  json(res, 200, { ok: true, model });
});
