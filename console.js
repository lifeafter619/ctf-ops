#!/usr/bin/env node
// ============================================================================
// CTF 控制台 —— zcode 调度台（零 npm 依赖，Node ≥ 24）
// 设计文档: docs/console-design.md   协议细节: docs/zcode-integration.md
// 启动: node console.js   → http://0.0.0.0:7891
// ============================================================================
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { pipeline } = require('node:stream/promises');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const TASKS_DIR = path.join(ROOT, 'tasks');
const BACKUP_DIR = path.join(DATA_DIR, 'index-backups');
const PAGE_FILE = path.join(ROOT, 'console.html');
const PROVIDER_CONFIG = path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json');
const INDEX_DB = path.join(os.homedir(), '.zcode', 'v2', 'tasks-index.sqlite');

const now = () => Date.now();
const rid = n => crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------------------------------------------------------------------------
// 出厂默认值
// ---------------------------------------------------------------------------
const DEFAULT_TARGET_FIELD = { key: 'target', label: '靶机/题目地址', type: 'text', required: false, placeholder: 'http://1.2.3.4:8000/' };

const DEFAULT_BOARDS = [
  { id: 'web', name: 'Web', order: 1, fields: [{ ...DEFAULT_TARGET_FIELD }] },
  { id: 'misc', name: 'Misc', order: 2, fields: [{ ...DEFAULT_TARGET_FIELD, placeholder: '相关地址(如有)' }] },
  { id: 'pwn', name: 'Pwn', order: 3, fields: [{ ...DEFAULT_TARGET_FIELD, placeholder: 'nc 1.2.3.4 9999' }] },
  { id: 'crypto', name: 'Crypto', order: 4, fields: [{ ...DEFAULT_TARGET_FIELD, placeholder: '相关地址(如有)' }] },
  { id: 'reverse', name: 'Reverse', order: 5, fields: [{ ...DEFAULT_TARGET_FIELD, placeholder: '相关地址(如有)' }] },
  { id: 'forensics', name: 'Forensics', order: 6, fields: [{ ...DEFAULT_TARGET_FIELD, placeholder: '相关地址(如有)' }] },
];

const T_GLOBAL = `你是一名资深 CTF 选手，正在解决一道【{{分类}}】方向的赛题「{{题名}}」。
工作区：{{工作区}}。本题附件与日志目录：tasks/{{题名}}/。

约定：
1. 先读工作区根目录的 AGENTS.md（路由大脑），遵守其中的常驻硬规则与标准流程；进入题型深水区时按需读 brain/prompt-modules/categories/ 下对应分类模块。
2. 只在工作区内操作。本题产物只写 tasks/{{题名}}/（临时文件放其 artifacts/ 子目录）；console.js、console.html、data/、docs/、probe/、client/、AGENTS.md 与 brain/ 禁止改动（brain/ 只读），tasks/ 下非本题目录也不要动。
3. 需要联网（下载工具、查资料、访问题目环境）可以直接进行，无需请示。
4. 题目环境仅限授权目标（题目给的 IP/域名），不得扩大扫描范围。
5. 找到 flag 后，立即单独一行输出：FLAG: <flag内容>，然后再继续收尾。
   ⚠ 此行格式是平台的自动判定协议（编辑本模板时必须保留该行格式，否则自动识别 flag 失效）。
6. 解出或卡住时，输出简明结论：已尝试什么、结论是什么、卡在哪。
7. 不要反复询问确认，自主推进到拿到 flag。
8. Read 工具无法内联查看图片（只返回 URL）。若关键信息在图片附件里，用本地手段提取：先元数据/strings，再装 OCR（如 rapidocr-onnxruntime）识别文字。`;

const T = (body) => ({ id: 'default', name: '默认解题', body });
const T_LOCAL = (body) => ({ id: 'local-only', name: '仅本地分析（等靶机）', body });

const DEFAULT_TEMPLATES = () => ({
  global: T_GLOBAL,
  byBoard: {
    web: [
      T(`题目地址：{{题目URL}}
靶机/附加地址：{{target}}（为空则本题无独立靶机）
题目描述：{{描述}}
{{附件清单}}
思路提示：先确认存活与指纹（server/框架/WAF），再看前端源码、注释、robots.txt、备份文件等低垂果实；按需考虑 SQL 注入、SSTI、反序列化、文件上传、SSRF、原型链污染。若给了源码附件，先本地搭起来审。`),
      T_LOCAL(`靶机暂未开放（或靶机名额受限），本轮只做离线分析：
题目描述：{{描述}}
{{附件清单}}
要求：从附件源码/配置中给出可确定的一切结论——技术栈、可疑接口、可利用点、预设 payload 与利用脚本骨架（放本题目录）；不要反复探测网络浪费时间。最后单独输出一节「靶机开放后立即执行的动作清单」。我稍后会续喂靶机地址。`),
    ],
    pwn: [
      T(`靶机：{{target}}（nc 地址，为空则先只做本地）
题目描述：{{描述}}
{{附件清单}}
思路提示：先 file 与 checksec 判断保护；IDA/Ghidra 静态找漏洞点（栈溢出/格式化字符串/UAF/堆），gdb 动态验证；用 pwntools 写 exp.py 放本题目录，本地打通过后再打远程；需要 libc 时先定位版本。`),
      T_LOCAL(`靶机暂未开放，本轮只做本地静态/动态分析：
题目描述：{{描述}}
{{附件清单}}
要求：checksec、漏洞点定位、利用链设计与 exp.py 骨架（本地可测部分测通），不要探测网络；最后单独输出一节「靶机开放后立即执行的动作清单」（含远程打法和预期交互）。我稍后会续喂 nc 地址。`),
    ],
    misc: [T(`题目描述：{{描述}}
{{附件清单}}
思路提示：先 file/binwalk 识别附件真实类型；常见套路按序排查：编码套娃、隐写（LSB/隐写工具/频域）、压缩包伪加密与明文攻击、二维码修复、流量分析；有脑洞成分时先穷举常规手段再发散。`)],
    crypto: [T(`题目描述：{{描述}}
{{附件清单}}
思路提示：先识别密码体制与参数（RSA 看 n/e 规模、共模/低指数/Wiener/Hastad；格密码看维度；古典密码看统计特征）；优先用已知攻击脚本验证，sage 可用时优先 sage；注意给出的 hint 数值关系。`)],
    reverse: [T(`题目描述：{{描述}}
{{附件清单}}
思路提示：先 file 判断平台与打包（UPX 先脱）；IDA/Ghidra 定位主逻辑与校验函数，配合 gdb/x64dbg 动态跟踪；目标是逆出 flag 或写出 keygen；混淆严重时考虑符号执行（angr）。`)],
    forensics: [T(`题目描述：{{描述}}
{{附件清单}}
思路提示：流量题用 tshark/wireshark 分协议统计，重点 http/usb/icmp/自定义协议，注意文件导出；内存镜像用 volatility3；磁盘镜像先 photorec/binwalk 恢复文件；关注时间线异常与删除痕迹。`)],
  },
});

function defaultConfig() {
  return {
    port: 7891,
    token: crypto.randomBytes(24).toString('base64url'),
    zcodeCli: 'D:/Zcode/resources/glm/zcode.cjs',
    workspace: ROOT,
    defaultModel: { providerId: 'zai-api', modelId: 'GLM-5.3-Flash', reasoningLevel: 'high' },
    defaultMode: 'yolo',
    maxConcurrent: 4,
    flagRegex: 'flag\\{[^}\\s]{1,64}\\}',
    ringBufferKB: 128,
    intelEnabled: false, // 并行情报路:派发时自动开一路检索会话,writeup 要点落 tasks/<题名>/intel.md
  };
}

// ---------------------------------------------------------------------------
// store:JSON 持久化(防抖+原子写)
// ---------------------------------------------------------------------------
const store = {
  config: null, boards: [], challenges: [], templates: null,
  _timers: {},
  load() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(TASKS_DIR, { recursive: true });
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const readJson = (f, fallback) => {
      try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8')); }
      catch (e) {
        if (e.code === 'ENOENT') return fallback;
        throw new Error(`无法读取 data/${f}，请修复文件后重启: ${e.message}`);
      }
    };
    this.config = Object.assign(defaultConfig(), readJson('config.json', {}));
    this.boards = readJson('boards.json', null) || JSON.parse(JSON.stringify(DEFAULT_BOARDS));
    this.challenges = readJson('challenges.json', []);
    this.templates = readJson('templates.json', null) || DEFAULT_TEMPLATES();
    if (!Array.isArray(this.boards) || !Array.isArray(this.challenges) || !this.templates.byBoard)
      throw new Error('data/ 中的板块、题目或模板格式非法，请修复后重启');
    if (!this.config.token) this.config.token = crypto.randomBytes(24).toString('base64url');
    // 首启落盘默认值
    if (!fs.existsSync(path.join(DATA_DIR, 'config.json'))) this._save('config.json', this.config);
    if (!fs.existsSync(path.join(DATA_DIR, 'boards.json'))) this._save('boards.json', this.boards);
    if (!fs.existsSync(path.join(DATA_DIR, 'templates.json'))) this._save('templates.json', this.templates);
    if (!fs.existsSync(path.join(DATA_DIR, 'challenges.json'))) this._save('challenges.json', this.challenges);
  },
  _save(file, data) {
    const p = path.join(DATA_DIR, file);
    const tmp = p + '.tmp';
    try { fs.writeFileSync(tmp, JSON.stringify(data, null, 1)); fs.renameSync(tmp, p); }
    catch (e) { console.error('保存失败', file, e.message); }
  },
  saveSoon(what) {
    clearTimeout(this._timers[what]);
    this._timers[what] = setTimeout(() => {
      if (what === 'challenges') this._save('challenges.json', this.challenges);
      else if (what === 'boards') this._save('boards.json', this.boards);
      else if (what === 'templates') this._save('templates.json', this.templates);
      else if (what === 'config') this._save('config.json', this.config);
    }, 500);
  },
};

const boardById = id => store.boards.find(b => b.id === id);
const challengeById = id => store.challenges.find(c => c.id === id);

// ---------------------------------------------------------------------------
// 磁盘路径工具
// ---------------------------------------------------------------------------
function sanitizeTitle(t) {
  let s = String(t || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  s = s.replace(/^[. ]+|[. ]+$/g, '').slice(0, 80).trim().toWellFormed();
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)) s = '_' + s;
  return s || 'untitled';
}
function sanitizeFileName(n) {
  let s = path.basename(String(n || 'file')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  s = s.replace(/^[. ]+|[. ]+$/g, '').slice(0, 120).replace(/[. ]+$/g, '').toWellFormed();
  return s || 'file';
}
const challengeDir = c => path.join(TASKS_DIR, c.dir);
const sessionLogPath = c => path.join(challengeDir(c), 'session.log');

function checkedTaskFile(c, file) {
  try {
    const tasks = fs.realpathSync(TASKS_DIR), dir = fs.realpathSync(challengeDir(c)), disk = fs.realpathSync(file);
    for (const [parent, child] of [[tasks, dir], [dir, disk]]) {
      const relative = path.relative(parent, child);
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw httpError(403, '文件不在题目目录内');
    }
    if (!fs.statSync(disk).isFile()) throw httpError(404, '文件不存在');
    return disk;
  } catch (e) {
    if (e.code === 'ENOENT') throw httpError(404, '文件不存在');
    throw e;
  }
}

function diskLogTail(c) {
  let fd;
  try {
    fd = fs.openSync(checkedTaskFile(c, sessionLogPath(c)), 'r');
    const size = fs.fstatSync(fd).size, offset = Math.max(0, size - 32768);
    const bytes = Buffer.alloc(Math.min(size, 32768));
    const read = fs.readSync(fd, bytes, 0, bytes.length, offset);
    let start = 0;
    if (offset) while (start < read && (bytes[start] & 0xc0) === 0x80) start++;
    return bytes.subarray(start, read).toString('utf8').slice(-8000).replace(/^[\uDC00-\uDFFF]/, '');
  } catch (e) {
    if (e.status === 404) return '';
    throw e;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// /api/state 每次刷新都会为未跟踪卡片(终态/重启后)读 32KB 日志尾,
// mtime+size 未变时直接复用上次结果,活跃期多卡场景省掉大部分同步 I/O
const logTailCache = new Map(); // challengeId → {mtimeMs, size, tail}
function diskLogTailCached(c) {
  try {
    const st = fs.statSync(sessionLogPath(c));
    const hit = logTailCache.get(c.id);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.tail;
    const tail = diskLogTail(c);
    logTailCache.set(c.id, { mtimeMs: st.mtimeMs, size: st.size, tail });
    return tail;
  } catch (e) {
    if (e.code === 'ENOENT') { logTailCache.delete(c.id); return ''; }
    throw e;
  }
}

function mirrorMeta(c) {
  try {
    const board = boardById(c.boardId);
    const meta = {
      title: c.title, board: board ? board.name : c.boardId, desc: c.desc || '',
      url: c.url || '', extra: c.extra || {}, attachments: c.attachments,
      mode: c.mode, model: c.model, status: c.status, dispatchedAt: c.dispatchedAt || null,
    };
    fs.writeFileSync(path.join(challengeDir(c), 'meta.json'), JSON.stringify(meta, null, 1));
  } catch (e) { console.error('meta.json 写入失败:', e.message); }
}

// ---------------------------------------------------------------------------
// zcclient:app-server 协议客户端(stdio 行 JSON)
// 事件形状实测结论(2026-10-28, 见 probe/capture-*.jsonl):
//  · 文本增量:须 session/subscribe{sessionId,deliveryKind:"desktop-continuous"} 后,
//    由 session/event 通知携带 type=model.streaming payload{kind:"text_delta",delta}
//  · 回合边界:type=turn.started / turn.completed;备用信号 state.updated(reason=
//    prompt_started/prompt_completed) 与 operation-event(kind=turn-started/turn-completed)
// ---------------------------------------------------------------------------
class ZcClient {
  constructor() {
    this.proc = null; this.pending = new Map(); this.nextId = 1;
    this.notifyHandler = null; this.down = true; this.wantUp = false;
    this._backoff = 2000; this._buf = '';
  }
  start() {
    this.wantUp = true;
    this._spawn();
  }
  _spawn() {
    // 孤儿清理走 powershell 查询,同步版 execSync 最坏 8s 阻塞事件循环(HTTP/SSE/日志落盘全卡);
    // 改异步回调后,一切依赖 app-server 的后续动作(reconcile)移到 _spawnProc 内部调度
    killOrphanAppServer(() => this._spawnProc());
  }
  _spawnProc() {
    if (!this.wantUp) return;
    const cli = store.config.zcodeCli;
    log('[zc] 启动 app-server:', cli);
    let p;
    try {
      p = spawn(process.execPath, [cli, 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: ROOT });
    } catch (e) {
      log('[zc] spawn 失败:', e.message); this._scheduleRestart(); return;
    }
    // reconcile 依赖 app-server 已拉起:改为成功 spawn 后安排一次,替代 listen 里的固定 3s 定时器
    if (!ZcClient._reconcileScheduled) {
      ZcClient._reconcileScheduled = true;
      setTimeout(() => { reconcile().catch(e => console.error('[reconcile]', e)); }, 3000);
    }
    try { fs.writeFileSync(path.join(DATA_DIR, 'appserver.pid'), String(p.pid)); } catch {}
    this.proc = p; this.down = false; this._backoff = 2000; this._buf = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', d => {
      this._buf += d;
      let i;
      while ((i = this._buf.indexOf('\n')) >= 0) {
        const line = this._buf.slice(0, i); this._buf = this._buf.slice(i + 1);
        if (line.trim()) this._handleLine(line);
      }
    });
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', d => { const s = String(d).trim(); if (s) console.error('[zc:stderr]', s.slice(0, 500)); });
    p.on('exit', (code, sig) => {
      log('[zc] app-server 退出 code=' + code, sig || '');
      try { fs.unlinkSync(path.join(DATA_DIR, 'appserver.pid')); } catch {}
      this.down = true; this.proc = null;
      for (const ent of this.pending.values()) { clearTimeout(ent.timer); ent.reject({ code: 'PROC_DEAD', message: 'app-server 进程退出' }); }
      this.pending.clear();
      if (this.wantUp && this.onDeath) this.onDeath();
      this._scheduleRestart();
    });
  }
  _scheduleRestart() {
    if (!this.wantUp) return;
    setTimeout(() => { if (this.wantUp) this._spawn(); }, this._backoff);
    this._backoff = Math.min(this._backoff * 2, 60000);
  }
  stop() { this.wantUp = false; if (this.proc) try { this.proc.kill(); } catch {} }
  _handleLine(line) {
    let j; try { j = JSON.parse(line); } catch { return; }
    if (j.id !== undefined && j.method) { this._autoAnswer(j); return; }   // 反向请求
    if (j.id !== undefined) {                                             // 响应
      const ent = this.pending.get(j.id);
      if (ent) { this.pending.delete(j.id); clearTimeout(ent.timer); ent.resolve(j); }
      return;
    }
    if (j.method && this.notifyHandler) this.notifyHandler(j);            // 通知
  }
  _autoAnswer(j) {
    let result = {};
    if (j.method === 'session/requestRuntimePreferences') result = { nativeSearchEnhancementsEnabled: false };
    else log('[zc] 反向请求(自动应答空对象):', j.method);
    try { this.proc.stdin.write(JSON.stringify({ id: j.id, result }) + '\n'); } catch {}
  }
  req(method, params, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (this.down || !this.proc) return reject({ code: 'PROC_DOWN', message: 'app-server 未运行' });
      const id = this.nextId++;
      const timer = setTimeout(() => { this.pending.delete(id); reject({ code: 'TIMEOUT', message: `${method} ${timeoutMs}ms 超时` }); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.proc.stdin.write(JSON.stringify({ id, method, params }) + '\n'); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject({ code: 'WRITE', message: e.message }); }
    });
  }
  async subscribe(sessionId) {
    const r = await this.req('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' }, 15000);
    if (r.error) throw Object.assign(new Error(r.error.message || '会话订阅失败'), { code: r.error.code });
    return r;
  }
}

const zc = new ZcClient();

// 上一个 console.js 被强杀时,app-server 子进程会沦为孤儿(Windows 不随父死):
// 启动前按 pid 文件清理,且校验目标命令行确属 zcode.cjs 才杀,防 PID 复用误伤。
// powershell 查询走异步 exec(查询可能秒级,同步版会卡住整个事件循环),查完回调继续
function killOrphanAppServer(done) {
  const pidFile = path.join(DATA_DIR, 'appserver.pid');
  const finish = () => { try { fs.unlinkSync(pidFile); } catch {} if (done) done(); };
  let old;
  try { old = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch { if (done) done(); return; }
  if (!old || old === process.pid) { finish(); return; }
  require('child_process').exec(
    `powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${old}').CommandLine"`,
    { encoding: 'utf8', timeout: 8000 }, (err, stdout) => {
      const out = String(stdout || '').trim();
      if (!err && /zcode\.cjs/i.test(out)) {
        try { process.kill(old); log('[zc] 已清理孤儿 app-server pid=' + old); } catch {}
      }
      finish();
    });
}

// ---------------------------------------------------------------------------
// indexer:tasks-index.sqlite 直写器(node:sqlite,即用即关)
// 红线(docs/zcode-integration.md §3.3):写前备份/只碰 sess_ 行/启动校验 schema/快进快出
// ⚠ SQLite LIKE 中 '_' 是单字符通配符:LIKE 'sess_%' 会连 session_ 原生行一起命中!
//   一切前缀过滤必须用 substr(task_id,1,N)='xxx_' 精确比较(2026-10-29 事故教训)
// ---------------------------------------------------------------------------
const INDEX_REQUIRED_COLS = ['workspace_key', 'workspace_path', 'task_id', 'title', 'task_status', 'provider', 'mode', 'model', 'last_unread_at',
  'created_at', 'updated_at', 'pinned', 'archived', 'deleted', 'title_overridden', 'searchable_text', 'meta_json',
  'host_id', 'root_path', 'project_id', 'cli_title', 'cli_title_source', 'cli_created_at', 'cli_updated_at',
  'cli_last_outcome', 'cli_deleted', 'handoff_pending'];

// 桌面端任务列表的格式化标题状态词(re-{题名}-{状态})
const INDEX_STATUS_LABEL = { draft: '未派发', queued: '排队中', running: '解题中', idle: '待续喂', solved: '已解出', failed: '失败', interrupted: '中断' };
// 控制台状态 → 桌面端 tasks 表 [task_status, cli_last_outcome](合法值实测自桌面端迁移 SQL:
// task_status ∈ completed/running/interrupted/error;cli_last_outcome ∈ completed/error/interrupted/running)
const INDEX_STATUS_MAP = {
  draft: ['interrupted', 'interrupted'],   // 有旧行但回到草稿 = 会话已死
  queued: ['running', 'running'],
  running: ['running', 'running'],
  idle: ['completed', 'completed'],        // 回合结束待续喂,按完成态显示
  solved: ['completed', 'completed'],
  failed: ['error', 'error'],
  interrupted: ['interrupted', 'interrupted'],
};

const indexer = {
  ok: null, // null=未校验 true=可用 false=禁用
  _lastBackupAt: 0,
  _validateOnce() {
    if (this.ok !== null) return this.ok;
    try {
      const db = new DatabaseSync(INDEX_DB, { readOnly: true });
      const cols = db.prepare('PRAGMA table_info(tasks)').all().map(c => c.name);
      db.close();
      const missing = INDEX_REQUIRED_COLS.filter(c => !cols.includes(c));
      if (missing.length) { console.error('[idx] schema 校验失败,缺字段:', missing.join(',')); this.ok = false; }
      else { this.ok = true; log('[idx] tasks-index schema 校验通过'); }
    } catch (e) { console.error('[idx] 索引库不可读:', e.message); this.ok = false; }
    return this.ok;
  },
  _backup() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + rid(6);
    const db = new DatabaseSync(INDEX_DB, { readOnly: true });
    try {
      // Copy through SQLite so committed WAL data is included in the snapshot.
      db.prepare('VACUUM INTO ?').run(path.join(BACKUP_DIR, `tasks-index.sqlite.bak-${stamp}`));
      const files = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.bak') || f.includes('.bak-')).sort();
      // 桌面索引实测 ~13MB/份,快照只为本控制台误写兜底(行数据可由 challenges.json 重建):
      // 留 4 份足够回溯一次事故窗口,10 份在磁盘上白占 ~90MB
      while (files.length > 4) fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
    } finally { db.close(); }
  },
  _backupIfNeeded() {
    // 30s 内连续写入复用同一快照:快照只为本控制台的自伤兜底,行数据可由 challenges.json 重建,
    // 不必每次状态变更都全量 VACUUM(桌面索引可能几十 MB,高并发回合切换时会反复阻塞事件循环)
    if (this._lastBackupAt && now() - this._lastBackupAt < 30000) return;
    this._backup();
    this._lastBackupAt = now();
  },
  _envCache: null, // env 行在 workspace 固定时不变(重启才生效),缓存免每题派发重复开库查询
  _envRow(workspaceKey) {
    if (this._envCache && this._envCache.key === workspaceKey) return this._envCache.row;
    const db = new DatabaseSync(INDEX_DB, { readOnly: true });
    try {
      const row = db.prepare(`SELECT workspace_key, workspace_path, project_id, host_id, root_path FROM tasks
        WHERE workspace_key = ? AND project_id IS NOT NULL AND substr(task_id,1,8)='session_' LIMIT 1`).get(workspaceKey)
        || db.prepare(`SELECT workspace_key, workspace_path, project_id, host_id, root_path FROM tasks
        WHERE project_id IS NOT NULL AND substr(task_id,1,8)='session_' LIMIT 1`).get() || null;
      if (row) this._envCache = { key: workspaceKey, row };
      return row;
    } finally { db.close(); }
  },
  async _retry(fn, what) {
    for (let i = 1; i <= 3; i++) {
      try { return await fn(); }
      catch (e) {
        console.error(`[idx] ${what} 第${i}次失败:`, e.message);
        if (i < 3) await new Promise(r => setTimeout(r, 200)); // 撞桌面端持锁时三连击无意义,小退避再试
      }
    }
    return undefined; // 设计§10:索引失败不影响会话本身
  },
  insertTask(c, sessionId, traceId, modelLabel) {
    if (!sessionId || !sessionId.startsWith('sess_')) return;
    if (!this._validateOnce()) return;
    const wsKey = store.config.workspace;
    this._retry(() => {
      const env = this._envRow(wsKey) || { workspace_key: wsKey, workspace_path: wsKey, project_id: null, host_id: 'local', root_path: wsKey };
      this._backupIfNeeded();
      const db = new DatabaseSync(INDEX_DB);
      try {
        const t = now();
        const title = this._title(c);
        // title_overridden=1 + cli_title_source='custom' 双保险:桌面端同步时只认 'custom' 为
        // "用户自定义标题"并永不覆盖(实测 SQL:WHEN cli_title_source='custom' ... THEN cli_title),
        // 填 'default' 会被视为无正式标题,用户一打开会话就被模型输出重新生成(2026-10-31 demo6 实测)
        // traceId 禁止空串:桌面端 meta schema 要求 ≥1 字符,空串会让 meta 整体被拒,
        // 进而在桌面端接手(resume)时因参数回退撞上 "Gen UI output root ... must be absolute" 初始化失败(2026-10-31 实测)
        const meta = JSON.stringify({ taskId: sessionId, traceId: traceId || sessionId, title: c.title,
          workspacePath: env.workspace_path, createdAt: t, updatedAt: t, mode: c.mode || 'yolo',
          model: modelLabel, thoughtLevel: (c.model && c.model.reasoningLevel) || store.config.defaultModel.reasoningLevel,
          provider: 'glm', status: 'running', target: (c.extra && c.extra.target) || null, titleOverridden: true });
        db.prepare(`INSERT INTO tasks (workspace_key, workspace_path, task_id, title, task_status,
          provider, mode, model, created_at, updated_at, last_unread_at, pinned, archived, deleted,
          title_overridden, searchable_text, meta_json, host_id, root_path, project_id, cli_title, cli_title_source,
          cli_created_at, cli_updated_at, cli_last_outcome, cli_deleted, handoff_pending)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(env.workspace_key, env.workspace_path, sessionId, title, 'running',
            'glm', c.mode || 'yolo', modelLabel, t, t, 0, 0, 0, 0, 1,
            `${c.title}\n${c.desc || ''}`.slice(0, 4000), meta,
            env.host_id, env.root_path, env.project_id, title, 'custom', t, t, 'running', 0, 0);
      } finally { db.close(); }
      log('[idx] 行已写入:', sessionId);
    }, 'INSERT');
  },
  updateTask(c) {
    if (!this._validateOnce()) return;
    if (!c.sessionId || !c.sessionId.startsWith('sess_')) return;
    this._retry(() => {
      this._backupIfNeeded();
      const db = new DatabaseSync(INDEX_DB);
      try {
        const t = now();
        const [status, outcome] = INDEX_STATUS_MAP[c.status] || ['completed', 'completed'];
        db.prepare(`UPDATE tasks SET title=?, task_status=?, cli_last_outcome=?, updated_at=?, cli_updated_at=?
          WHERE task_id = ? AND substr(task_id,1,5)='sess_'`)
          .run(this._title(c), status, outcome, t, t, c.sessionId);
      } finally { db.close(); }
    }, 'UPDATE');
  },
  deleteTask(c) {
    if (!this._validateOnce()) return;
    if (!c.sessionId || !c.sessionId.startsWith('sess_')) return;
    this._retry(() => {
      this._backupIfNeeded();
      const db = new DatabaseSync(INDEX_DB);
      try { db.prepare(`DELETE FROM tasks WHERE task_id = ? AND substr(task_id,1,5)='sess_'`).run(c.sessionId); }
      finally { db.close(); }
    }, 'DELETE');
  },
  _title(c) {
    // 桌面端任务列表统一标题格式:re-{题名}-{状态}
    const s = INDEX_STATUS_LABEL[c.status] || c.status || '准备中';
    return `re-${c.title}-${s}`;
  },
};

// ---------------------------------------------------------------------------
// 调度器:会话跟踪/环形缓冲/flag 双通道/队列/派发/续喂/对账
// ---------------------------------------------------------------------------
const sessions = new Map(); // sessionId → {challengeId, rb, flagwin, turnOpen, seenEventAt, _lastEnd}

function makeFlagWindow(regexStr) {
  let win = '';
  const real = new Set(), sus = new Set();
  let re2src = null, re2 = /flag\{[^}\s]{1,64}\}/g; // 编译结果跨 delta 复用,不能每条增量都 new RegExp
  const re2for = src => {
    if (src !== re2src) {
      re2src = src;
      try { re2 = new RegExp(src, 'g'); } catch { re2 = /flag\{[^}\s]{1,64}\}/g; }
    }
    return re2;
  };
  return {
    feed(delta) {
      win += delta;
      const out = [];
      let m;
      const re1 = /(?:^|\n)[ \t]*FLAG:[ \t]*(\S{1,128})[^\S\n]*(?=\r?\n)/g; // Complete lines only; a turn end flushes the final line.
      while ((m = re1.exec(win))) if (!real.has(m[1])) { real.add(m[1]); out.push({ kind: 'flag', value: m[1] }); }
      const r2 = re2for(regexStr);
      while ((m = r2.exec(win))) {                                              // 通道② 疑似
        if (!m[0]) { r2.lastIndex++; continue; }
        if (!sus.has(m[0]) && !real.has(m[0])) { sus.add(m[0]); out.push({ kind: 'suspect', value: m[0] }); }
      }
      win = win.slice(-200);
      return out;
    },
  };
}

function trackSession(sessionId, challenge) {
  let s = sessions.get(sessionId);
  if (!s) {
    s = { challengeId: challenge.id, rb: new RingBuf(store.config.ringBufferKB * 1024),
      flagwin: makeFlagWindow(store.config.flagRegex), turnOpen: false, seenEventAt: now() };
    try { s.rb.push(diskLogTail(challenge)); }
    catch (e) { s.logError = '日志读取失败: ' + e.message; console.error('[log]', challenge.id, s.logError); }
    sessions.set(sessionId, s);
  }
  return s;
}

// --- 情报名路(可选,config.intelEnabled):与解题路并行的一路 writeup 检索会话 ---
// 产物约定:tasks/<题名>/intel.md;完成后自动把要点续喂进空闲的主会话。
// flag 隔离:intel 会话事件不喂 flagwin(writeup 正文满是 flag 样例,会误判 solved)、
// 不驱动主卡片状态机(turn 事件在 notifyHandler 处分流);输出仍混入卡片终端与 session.log 供观察
const INTEL_MAX = 2; // 独立小闸,不占解题并发槽
const intelQueue = [];
const intelActiveCount = () => { let n = 0; for (const s of sessions.values()) if (s.intel && !s.intelDone) n++; return n; };

function intelPrompt(c) {
  const board = boardById(c.boardId);
  const att = (c.attachments && c.attachments.length) ? '附件：' + c.attachments.map(a => a.diskPath).join('、') : '无附件';
  return `你是 CTF 情报检索员，为赛题「${c.title}」做原型题检索（判断是否为公开原题、已有 writeup/exp）。
分类：${board ? board.name : c.boardId}。描述：${c.desc || '（无）'}。题目地址：${c.url || '（无）'}。${att}

任务：
1. 用「比赛名+题名」和「技术特征组合」两条路径检索；绝不检索 flag 原文或题目里的唯一敏感字符串。
2. 命中原型题：把漏洞类型、关键步骤、exp 思路写入 tasks/${c.dir}/intel.md（UTF-8，附来源链接，不确定的标注置信度）。
3. 未命中：同样写 tasks/${c.dir}/intel.md，明确"未检索到原型题"，列出已试检索词与覆盖面、最接近的相似题。
约束：只允许写 tasks/${c.dir}/intel.md 这一个文件；不要解题、不要访问题目环境、不要改动工作区其他文件；10 分钟内给出结论。`;
}

async function startIntel(c) {
  const WS = store.config.workspace;
  const r = await zc.req('session/create', { workspace: { workspacePath: WS, workspaceKey: WS } }, 30000);
  if (r.error) throw new Error('intel create: ' + (r.error.message || r.error.code));
  const sid = r.result && r.result.session && r.result.session.sessionId;
  if (!sid) throw new Error('intel create 未返回 sessionId');
  try {
    const s = trackSession(sid, c);
    s.intel = true; s.intelDone = false;
    c.intelSessionId = sid;
    await Promise.all([
      zc.subscribe(sid),
      zc.req('session/setMode', { sessionId: sid, mode: 'build' }).then(sd => {
        if (sd.error) throw new Error('intel setMode: ' + (sd.error.message || sd.error.code));
      }),
    ]);
    addTimeline(c, 'intel-started', '');
    saveChallenges();
    const se = await zc.req('session/send', { sessionId: sid, content: intelPrompt(c) }, 15000);
    if (se.error) throw new Error('intel send: ' + (se.error.message || se.error.code));
    log(`[intel] ${c.title} → ${sid}`);
  } catch (e) {
    sessions.delete(sid);
    zc.req('session/stop', { sessionId: sid }, 8000).catch(() => {});
    c.intelSessionId = null;
    throw e;
  }
}

// 主会话派发成功后触发;小闸满员排队,intel 完成后由 pumpIntel 续跑
function maybeStartIntel(c) {
  if (!store.config.intelEnabled || c.intelSessionId) return;
  if (intelActiveCount() >= INTEL_MAX) { intelQueue.push(c.id); return; }
  const run = () => startIntel(c).catch(e => {
    addTimeline(c, 'intel-failed', String(e.message || e).slice(0, 80));
    saveChallenges();
    pumpIntel();
  });
  run();
}
function pumpIntel() {
  while (intelQueue.length && intelActiveCount() < INTEL_MAX) {
    const c = challengeById(intelQueue.shift());
    if (!c || c.intelSessionId || c.status === 'draft') continue;
    startIntel(c).catch(e => {
      addTimeline(c, 'intel-failed', String(e.message || e).slice(0, 80));
      saveChallenges();
      pumpIntel();
    });
  }
}

// 情报要点注入主会话:两个触发点(intel 完成 / 主回合进入 idle)都汇到这里;
// 仅主会话空闲(idle)时注入;running 等下一回合结束,solved/failed/中断不打扰
function maybeInjectIntel(c) {
  if (!store.config.intelEnabled || c.intelInjected) return;
  const is = sessions.get(c.intelSessionId);
  if (!is || !is.intelDone) return;
  const ms = sessions.get(c.sessionId);
  if (ms && ms.turnOpen) return;
  if (c.status !== 'idle') return;
  c.intelInjected = true;
  feedChallenge(c, `情报道检已完成，产物 tasks/${c.dir}/intel.md。先读该文件：命中原型题就按其思路校正当前方案；未命中则继续自主解题，不要因此停顿。`)
    .catch(() => { c.intelInjected = false; });
}

class RingBuf {
  // flat + chunks 两段攒批:流式热路径 push 只做数组 append(均摊 O(1)),
  // 总长超 2*cap 才 join+裁剪一次;原实现每条 delta 都 buf+x,O(cap) 拷贝随会话变长线性放大
  constructor(cap) { this.cap = Math.max(4096, cap); this.flat = ''; this.chunks = []; this.chunkLen = 0; }
  push(x) {
    if (!x) return;
    this.chunks.push(x); this.chunkLen += x.length;
    if (this.flat.length + this.chunkLen > this.cap * 2) {
      this.flat = (this.flat + this.chunks.join('')).slice(-this.cap * 2);
      this.chunks = []; this.chunkLen = 0;
    }
  }
  tail(n) {
    if (this.chunks.length) { this.flat += this.chunks.length === 1 ? this.chunks[0] : this.chunks.join(''); this.chunks = []; this.chunkLen = 0; }
    return this.flat.slice(-n);
  }
}

function appendDelta(c, delta, isIntel) {
  const s = sessions.get(c.sessionId); if (!s) return;
  s.seenEventAt = now();
  s.rb.push(delta);
  s.logBuf = (s.logBuf || '') + delta; // 落盘走 flushLogBuf 批量刷:text_delta 是流式热路径,逐条 appendFileSync 每条要 open/write/close 三个系统调用
  sseSend({ type: 'delta', challengeId: c.id, data: delta });
  if (isIntel) return; // 情报会话:writeup 正文满是 flag 样例,绝不喂 flagwin,否则误判 solved
  for (const hit of s.flagwin.feed(delta)) {
    if (hit.kind === 'flag' && c.flag !== hit.value) {
      c.flag = hit.value; setStatus(c, 'solved', 'flag', hit.value);
      sseSend({ type: 'flag', challengeId: c.id, data: hit.value });
    } else if (hit.kind === 'suspect') {
      addTimeline(c, 'suspect', hit.value);
      sseSend({ type: 'suspect', challengeId: c.id, data: hit.value });
      saveChallenges();
    }
  }
}

// 情报会话回合完成:标记产物就绪,双向注入检查 + 小闸续跑;不触碰主会话状态机
function intelTurnCompleted(c) {
  const s = sessions.get(c.intelSessionId); if (!s || s.intelDone) return;
  s.intelDone = true; s.turnOpen = false;
  appendDelta(c, '\n', true);
  pushLine(c, `\n— 情报检索完成，产物 tasks/${c.dir}/intel.md —\n`);
  addTimeline(c, 'intel-ready', '');
  flushLogBuf(c);
  saveChallenges();
  maybeInjectIntel(c);
  pumpIntel();
}

// 回合边界/续喂等 UI 横幅:进内存环 + SSE,同时走日志缓冲持久化(重启后 diskLogTail 恢复时仍在)
function pushLine(c, line) {
  const s = sessions.get(c.sessionId); if (!s) return;
  s.rb.push(line);
  s.logBuf = (s.logBuf || '') + line;
  sseSend({ type: 'delta', challengeId: c.id, data: line });
}

// 把指定会话的日志缓冲落盘;失败丢弃(RingBuf/SSE 侧已有完整内容,别让写失败撑爆缓冲)
// atSid:重新派发等场景旧会话的 sessionId(此时 c.sessionId 已指向新会话)
function flushLogBuf(c, atSid) {
  const sid = atSid || (c && c.sessionId);
  const s = sid && sessions.get(sid);
  if (!s || !s.logBuf) return;
  const chunk = s.logBuf; s.logBuf = '';
  try { fs.appendFileSync(sessionLogPath(c), chunk); }
  catch (e) { console.error('session.log 写入失败:', e.message); }
}
function flushAllLogs() {
  for (const s of sessions.values()) {
    const c = challengeById(s.challengeId);
    if (c) flushLogBuf(c); else s.logBuf = ''; // 卡片已删:丢弃,防缓冲泄漏
  }
}
setInterval(flushAllLogs, 200);

function setStatus(c, status, event, note) {
  c.status = status;
  if (event) addTimeline(c, event, note);
  indexer.updateTask(c);
  sseSend({ type: 'status', challengeId: c.id, data: status, active: c.status === 'running' || !!sessions.get(c.sessionId)?.turnOpen });
  mirrorMeta(c);
  saveChallenges();
}

// --- 回合边界(多信号合并去重) ---
function turnStarted(c) {
  const s = sessions.get(c.sessionId); if (!s) return;
  s.seenEventAt = now();
  if (s.turnOpen) return;
  s.turnOpen = true;
  if (c.status === 'idle' || c.status === 'solved' || c.status === 'failed') {   // 桌面端人工接手等场景
    setStatus(c, 'running', 'external-turn');
  }
}
function turnCompleted(c, payload) {
  const s = sessions.get(c.sessionId); if (!s) return;
  s.seenEventAt = now();
  if (!s.turnOpen) return;
  s.turnOpen = false;
  appendDelta(c, '\n');
  const dur = payload && payload.duration ? ` (${Math.round(payload.duration / 1000)}s)` : '';
  const line = `\n— 回合结束${dur} —\n`;
  pushLine(c, line);
  flushLogBuf(c); // 回合边界立即落盘:崩溃恢复时日志完整到回合末尾
  if (c.status === 'running' || c.status === 'solved') setStatus(c, c.flag ? 'solved' : 'idle', 'turn-completed');
  maybeInjectIntel(c); // 回合空闲后,若情报已就绪且未注入则自动续喂
  pump(); // 有槽位空出则出队下一个
}

const touchSession = sid => { const s = sessions.get(sid); if (s) s.seenEventAt = now(); };

zc.notifyHandler = j => {
  const p = j.params || {};
  if (j.method === 'session/event') {
    const c = challengeBySession(p.sessionId); if (!c) return;
    touchSession(p.sessionId); // 任何事件都算活跃:长工具执行期没有文本增量也不被误判停滞
    const isIntel = p.sessionId === c.intelSessionId;
    if (p.type === 'model.streaming') {
      const pl = p.payload || {};
      if (pl.kind === 'text_delta' && typeof pl.delta === 'string') appendDelta(c, pl.delta, isIntel);
      else if (typeof pl.delta === 'string') { // thought 等其他通道:只落盘(同样走缓冲批量刷)
        const s = sessions.get(c.sessionId);
        if (s) s.logBuf = (s.logBuf || '') + pl.delta;
      }
    } else if (p.type === 'turn.started') { if (!isIntel) turnStarted(c); }
    else if (p.type === 'turn.completed') { if (isIntel) intelTurnCompleted(c); else turnCompleted(c, p.payload); }
    return;
  }
  if (j.method === 'state.updated' && p.sessionId) {
    const c = challengeBySession(p.sessionId); if (!c) return;
    touchSession(p.sessionId);
    if (p.sessionId === c.intelSessionId) return; // intel 会话不驱动主状态机
    if (p.reason === 'prompt_started') turnStarted(c);
    else if (p.reason === 'prompt_completed') turnCompleted(c, null);
    return;
  }
  if (j.method === 'computer-use/operation-event' && p.sessionId) {
    const c = challengeBySession(p.sessionId); if (!c) return;
    touchSession(p.sessionId);
    if (p.sessionId === c.intelSessionId) return;
    if (p.kind === 'turn-started') turnStarted(c);
    else if (p.kind === 'turn-completed') turnCompleted(c, null);
  }
};

// 事件热路径(每条文本增量都查一次)的 O(1) 索引;命中校验 sessionId 归属,漏删自愈。
// 主会话(sid)与情报名会话(intelSessionId)都归属到同一张卡片
const sidIndex = new Map();
const challengeBySession = sid => {
  if (!sid) return undefined;
  const hit = sidIndex.get(sid);
  if (hit && (hit.sessionId === sid || hit.intelSessionId === sid)) return hit;
  if (hit) sidIndex.delete(sid);
  const c = store.challenges.find(x => x.sessionId === sid || x.intelSessionId === sid);
  if (c) sidIndex.set(sid, c);
  return c;
};

// --- 队列与并发闸 ---
const queue = []; // challengeId FIFO
const dispatches = new Set();
const starting = new Set();
const uploads = new Map();
const turnActive = c => starting.has(c.id) || c.status === 'running' || !!sessions.get(c.sessionId)?.turnOpen;
const runningCount = () => store.challenges.filter(turnActive).length;

function enqueue(c) {
  c.status = 'queued';
  addTimeline(c, 'queued', `并发已满(${store.config.maxConcurrent})`);
  queue.push(c.id);
  sseSend({ type: 'status', challengeId: c.id, data: 'queued' });
  saveChallenges();
}
function pump() {
  if (zc.down) return;
  while (queue.length && runningCount() < store.config.maxConcurrent) {
    const id = queue.shift();
    const c = challengeById(id);
    if (!c || c.status !== 'queued') continue;
    startSession(c).catch(e => {
      sseSend({ type: 'error', challengeId: c.id, data: '派发失败: ' + (e.message || e.code || e) });
    });
  }
}

// --- 派发链路: create → subscribe → setModel → setMode → send → indexer ---
// 派发预检结果缓存:批量逐题派发时每题都现打一次 testModelConnectivity(1-3s),
// 同 provider/model 60s 内复用成功结论;失败不缓存,下一题仍现查
const precheckCache = { key: '', at: 0 };
async function precheckModel(c) {
  const m = c.model || store.config.defaultModel;
  const key = `${m.providerId}/${m.modelId}`;
  if (precheckCache.key === key && now() - precheckCache.at < 60000) return { ok: true, cached: true };
  try {
    // 实测(2026-10-31):该方法的 params 形状是 { workspace:{workspacePath,workspaceKey}, selection:{providerId,modelId} },
    // 成功返回 {success:true};不带 workspace 会被 -32602 拒掉导致预检永远被静默跳过
    const r = await zc.req('provider/testModelConnectivity', {
      workspace: { workspacePath: store.config.workspace, workspaceKey: store.config.workspace },
      selection: { providerId: m.providerId, modelId: m.modelId },
    }, 12000);
    const res = r.result || {};
    if (r.error) return { ok: false, msg: '模型连通性预检失败: ' + (r.error.message || r.error.code) };
    if (res.success === false || res.ok === false || res.connected === false || res.reachable === false)
      return { ok: false, msg: '模型连通性预检失败' + (res.message ? ': ' + res.message : '') };
    precheckCache.key = key; precheckCache.at = now();
    return { ok: true };
  } catch (e) { return { ok: true, skipped: true }; } // 方法不可用/超时 → 提示不阻断
}

function renderPrompt(c) {
  const board = boardById(c.boardId);
  const variants = (store.templates.byBoard && store.templates.byBoard[c.boardId]) || [];
  const v = variants.find(x => x.id === c.variantId) || variants[0];
  const map = {
    '题名': c.title, '分类': board ? board.name : c.boardId, '描述': c.desc || '',
    '题目URL': c.url || '',
    '附件清单': (c.attachments && c.attachments.length)
      ? c.attachments.map(a => '- ' + String(a.diskPath).replace(/\\/g, '/')).join('\n') : '（本题无附件）',
    '模式': c.mode || 'yolo', '工作区': store.config.workspace,
    ...((c.extra && typeof c.extra === 'object') ? c.extra : {}),
  };
  const render = s => String(s || '').replace(/\{\{([^}]+)\}\}/g, (_, k) => {
    const v = map[String(k).trim()];
    return v == null ? '' : String(v);
  });
  let out = render(store.templates.global);
  if (v && v.body && String(v.body).trim()) out += '\n\n---\n\n' + render(v.body);
  return out;
}

async function startSession(c) {
  const previous = { sessionId: c.sessionId, status: c.status, flag: c.flag, dispatchedAt: c.dispatchedAt };
  dispatches.add(c.id);
  starting.add(c.id); // Reserve a slot without overwriting the last durable session.
  sseSend({ type: 'refresh' });
  let sid;
  try {
    const WS = store.config.workspace;
    const r = await zc.req('session/create', { workspace: { workspacePath: WS, workspaceKey: WS } }, 30000);
    if (r.error) throw new Error('session/create: ' + (r.error.message || r.error.code));
    sid = r.result && r.result.session && r.result.session.sessionId;
    const traceId = (r.result && r.result.session && r.result.session.traceId) || '';
    if (!sid) throw new Error('session/create 未返回 sessionId');
    const m = c.model || store.config.defaultModel;
    const modelParam = { providerId: m.providerId, modelId: m.modelId, options: { reasoningLevel: m.reasoningLevel || 'high' } };
    // 三路互不依赖(都只等 sessionId)并行发,省 2 个串行 RTT;任一失败走统一 catch(停会话+回滚)
    await Promise.all([
      zc.subscribe(sid),
      (async () => {
        let sm = await zc.req('session/setModel', { sessionId: sid, model: modelParam });
        if (sm.error) {
          // 兼容不支持推理等级的渠道/模型(如第三方 deepseek/grok):去掉 options 重试一次
          sm = await zc.req('session/setModel', { sessionId: sid, model: { providerId: m.providerId, modelId: m.modelId } });
        }
        if (sm.error) throw new Error('setModel: ' + (sm.error.message || sm.error.code));
      })(),
      zc.req('session/setMode', { sessionId: sid, mode: c.mode || 'yolo' }).then(sd => {
        if (sd.error) throw new Error('setMode: ' + (sd.error.message || sd.error.code));
      }),
    ]);

    const prompt = renderPrompt(c);
    c.sessionId = sid; c.flag = null;
    const s = trackSession(sid, c);
    s.turnOpen = true;
    setStatus(c, 'running');
    const line = previous.sessionId ? '\n↻ 重新派发，新会话已建立…\n' : '\n⏳ 会话已建立，模型连接中…\n';
    pushLine(c, line);
    const se = await zc.req('session/send', { sessionId: sid, content: prompt });
    if (se.error) throw new Error('session/send: ' + (se.error.message || se.error.code));

    const old = previous.sessionId;
    c.dispatchedAt = now();
    if (old) { flushLogBuf(c, old); sessions.delete(old); }
    addTimeline(c, old ? 'redispatched' : 'dispatched', old ? `旧会话 ${old}` : '');
    const modelLabel = `${m.providerId}/${m.modelId}`;
    indexer.insertTask(c, sid, traceId, modelLabel);
    indexer.updateTask(c);
    mirrorMeta(c);
    maybeStartIntel(c); // 情报路与解题路并行开跑(独立小闸,不占并发槽)
    sseSend({ type: 'refresh' });
    saveChallenges();
    log(`[dispatch] ${c.title} → ${sid} (${modelLabel})`);
  } catch (e) {
    if (sid) {
      flushLogBuf(c, sid);
      sessions.delete(sid);
      try { await zc.req('session/stop', { sessionId: sid }, 10000); } catch {}
    }
    Object.assign(c, previous);
    setStatus(c, previous.status === 'queued' ? 'draft' : previous.status, 'dispatch-failed', e.message || e.code);
    throw e;
  } finally {
    starting.delete(c.id);
    dispatches.delete(c.id);
    sseSend({ type: 'refresh' });
    pump();
  }
}

async function dispatchChallenge(c, force) {
  if (turnActive(c) || dispatches.has(c.id)) throw { status: 409, message: '正在派发或回合进行中，先停止再重新派发' };
  if (c.status === 'queued') throw { status: 409, message: '已在队列中' };
  if (uploads.has(c.id)) throw httpError(409, '附件仍在上传，请上传完成后派发');
  dispatches.add(c.id);
  try {
    if (!fs.existsSync(challengeDir(c))) fs.mkdirSync(challengeDir(c), { recursive: true });
    if (runningCount() >= store.config.maxConcurrent) { enqueue(c); return { queued: true }; } // 排队不需要连通性预检,先入队省去最长 8s 等待
    if (!force) {
      const pre = await precheckModel(c);
      if (!pre.ok) throw { status: 400, precheck: true, message: pre.msg };
    }
    await startSession(c);
    return { ok: true };
  } finally { dispatches.delete(c.id); }
}

async function feedChallenge(c, text) {
  if (turnActive(c) || dispatches.has(c.id)) throw httpError(409, '回合进行中，等本轮结束后再续喂');
  if (!c.sessionId) throw { status: 409, message: '尚未派发过' };
  if (c.status === 'interrupted') throw { status: 409, message: '原会话已中断，请重新派发' };
  if (c.status === 'draft' || c.status === 'queued') throw { status: 409, message: '卡片未在会话中' };
  let s = sessions.get(c.sessionId);
  if (!s) s = trackSession(c.sessionId, c);
  const previousStatus = c.status;
  s.turnOpen = true;
  setStatus(c, 'running');
  let externalTurn = false;
  try {
    const r = await zc.req('session/send', { sessionId: c.sessionId, content: text }, 15000);
    if (r.error) {
      const code = r.error.code, msg = r.error.message || '';
      if (code === -32010 || /already running/i.test(msg)) {
        externalTurn = true; // 服务端有回合在跑 = 桌面端人工接手,内容未送达,但状态要跟上外部回合
        throw { status: 409, message: '回合进行中，等本轮结束后再续喂' };
      }
      if (/not active|no such session|not found/i.test(msg)) {
        setStatus(c, 'interrupted', 'session-dead', '会话已不存在，请重新派发');
        throw { status: 410, message: '会话已失效，已标记为中断 —— 请「重新派发」新建会话' };
      }
      throw { status: 502, message: 'session/send: ' + (msg || code) };
    }
    addTimeline(c, 'manual-message', text.slice(0, 120));
    const echo = `\n▶ 续喂: ${text}\n`;
    pushLine(c, echo);
    indexer.updateTask(c);
    mirrorMeta(c);
    sseSend({ type: 'refresh' });
    saveChallenges();
  } catch (e) {
    if (externalTurn) {
      s.turnOpen = true;
      setStatus(c, 'running', 'external-turn'); // 不能回滚成"无回合",否则外部回合的事件会被去重丢弃
    } else {
      s.turnOpen = false;
      if (c.status !== 'interrupted') setStatus(c, previousStatus);
    }
    throw e;
  } finally { pump(); }
}

async function stopChallenge(c) {
  if (dispatches.has(c.id)) throw httpError(409, '会话正在初始化，请稍后停止');
  if (c.status === 'queued') { // 取消排队
    const qi = queue.indexOf(c.id); if (qi >= 0) queue.splice(qi, 1);
    setStatus(c, 'draft', 'unqueued');
    return;
  }
  let procDown = false;
  if (c.sessionId) {
    let r;
    try { r = await zc.req('session/stop', { sessionId: c.sessionId }, 10000); }
    catch (e) {
      if (e.code !== 'PROC_DOWN') throw httpError(502, '停止失败: ' + (e.message || e.code));
      procDown = true; // app-server 不在:会话已随之死亡,本地落状态即可,不再 502 打断操作
    }
    if (r && r.error) throw httpError(502, '停止失败: ' + (r.error.message || r.error.code));
  }
  if (c.intelSessionId) { // 情报路一并停:手动停止意味着操作员不要这题继续跑
    zc.req('session/stop', { sessionId: c.intelSessionId }, 8000).catch(() => {});
    sessions.delete(c.intelSessionId);
    c.intelSessionId = null;
  }
  const s = sessions.get(c.sessionId);
  if (s) s.turnOpen = false;
  setStatus(c, 'failed', 'stopped', procDown ? 'app-server 未运行，本地停止' : '');
  if (s) { pushLine(c, '\n■ 已手动停止\n'); flushLogBuf(c); }
  pump();
}

// --- 启动对账与自愈 ---
async function reconcile() {
  log('[reconcile] 开始对账', store.challenges.filter(c => c.sessionId).length, '张有会话的卡片');
  for (const c of store.challenges) {
    if (c.status === 'running' && !c.sessionId && !starting.has(c.id)) setStatus(c, 'draft', 'dispatch-failed', '启动时会话初始化未完成，请重新派发');
  }
  // 设计§5.4:只对账 running/idle。solved/failed/interrupted 是终态,重启后死会话不应把它们改写
  // (重启必杀孤儿 app-server,全会话皆死,若纳入对账会把已解出的题回退成「已中断」)
  const jobs = store.challenges.filter(c => (c.status === 'running' || c.status === 'idle') && c.sessionId);
  // 队列恢复
  for (const c of store.challenges) if (c.status === 'queued' && !queue.includes(c.id)) { queue.push(c.id); sseSend({ type: 'status', challengeId: c.id, data: 'queued' }); }
  // 4 路并发对账:死会话最坏 3 次重试×15s 超时+间隔,串行时 N 张卡能把恢复拖到分钟级;
  // zc.req 按 id 路由,subscribe 天然并发安全
  let job = 0;
  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
    while (job < jobs.length) {
      const c = jobs[job++];
      let alive = false;
      for (let i = 0; i < 3 && !alive; i++) {
        try { await zc.subscribe(c.sessionId); alive = true; }
        catch (e) { if (i < 2) await new Promise(r => setTimeout(r, 2500)); }
      }
      if (alive) {
        const s = trackSession(c.sessionId, c);
        s.turnOpen = (c.status === 'running'); // 乐观假设;120s 无事件则校正
        c._reconciledAt = now();
        log('[reconcile] 恢复跟踪:', c.title, c.sessionId);
      } else {
        setStatus(c, 'interrupted', 'reconcile-dead', '会话已不存在');
      }
    }
  }));
  pump();
}
// 对账后 running 但长期无事件的卡片校正(回合早已结束或状态误标)。
// turnOpen=false 说明本地根本没有进行中的回合,turnCompleted 会提前返回,
// 必须直接落 idle,否则这张卡会永远停在 running。
function correctStaleRunning() {
  for (const c of store.challenges) {
    if (c.status !== 'running' || !c._reconciledAt) continue;
    const s = sessions.get(c.sessionId);
    if (s && now() - s.seenEventAt <= 120000) continue;
    if (c._reconciledAt && now() - c._reconciledAt <= 120000) continue;
    c._reconciledAt = 0;
    if (s && s.turnOpen) turnCompleted(c, null);
    else setStatus(c, 'idle', 'turn-completed');
  }
}
setInterval(correctStaleRunning, 30000);

// app-server 进程死亡 → 会话随之死亡
zc.onDeath = () => {
  for (const c of store.challenges) {
    if (c.status === 'running' || c.status === 'idle') setStatus(c, 'interrupted', 'proc-dead', 'app-server 进程退出');
  }
  flushAllLogs();
  sessions.clear();
  // 队列在进程恢复后由 restart 回调 pump
  const t = setInterval(() => { if (!zc.down) { clearInterval(t); pump(); } }, 2000);
};

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------
const sseClients = new Set();
const SSE_MAX_BUFFERED = 4 * 1024 * 1024; // 单客户端写缓冲上限:半死连接(TCP 零窗口)不会触发 close,靠此兜底防内存无限增长
function sseDrop(res) { sseClients.delete(res); try { res.destroy(); } catch {} }
function sseSend(obj) {
  const d = `data: ${JSON.stringify(obj)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(d);
      if (res.socket && res.socket.writableLength > SSE_MAX_BUFFERED) sseDrop(res);
    } catch { sseDrop(res); }
  }
}
setInterval(() => { for (const res of sseClients) { try { res.write(': ping\n\n'); } catch { sseDrop(res); } } }, 25000);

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
  if (!buf.length) return {};
  let body;
  try { body = JSON.parse(buf.toString('utf8')); } catch { throw httpError(400, 'JSON 解析失败'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, '请求体必须为 JSON 对象');
  return body;
}

let tokenHash = null; // 常驻哈希缓存:token 仅在启动/reset-token 时变,免每请求重复 sha256
const invalidateTokenHash = () => { tokenHash = null; };
function checkToken(req, urlObj) {
  const h = req.headers.authorization || '';
  const bearer = h.startsWith('Bearer ') ? h.slice(7) : '';
  const q = urlObj.searchParams.get('token') || '';
  const given = bearer || q;
  if (!given || !store.config.token) return false;
  // 双方先哈希成定长再 timingSafeEqual:常数时间比较,防逐字节定时推测 token
  if (!tokenHash) tokenHash = crypto.createHash('sha256').update(store.config.token, 'utf8').digest();
  const a = crypto.createHash('sha256').update(given, 'utf8').digest();
  return crypto.timingSafeEqual(a, tokenHash);
}

// --- 题目 CRUD ---
function addTimeline(c, event, note) {
  c.timeline.push({ t: now(), event, note: note || '' });
  if (c.timeline.length > 120) c.timeline.splice(0, c.timeline.length - 120); // 防无限增长
}
function newChallenge(boardId, title) {
  const dirBase = sanitizeTitle(title);
  return {
    id: 'c_' + rid(6), boardId, title: String(title).trim(), dir: dirBase,
    desc: '', url: '', attachments: [], mode: store.config.defaultMode || 'yolo',
    model: null, extra: {}, variantId: null, status: 'draft',
    sessionId: null, flag: null, createdAt: now(), dispatchedAt: 0,
    timeline: [{ t: now(), event: 'created', note: '' }],
  };
}
function validateExtra(board, extra) {
  const out = {};
  for (const f of (board.fields || [])) {
    const v = extra && extra[f.key] != null ? String(extra[f.key]).trim() : '';
    if (f.required && !v) throw httpError(400, `字段「${f.label}」必填`);
    out[f.key] = v;
  }
  return out;
}

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

let pageCache = { mtimeMs: NaN, html: null }; // mtime 未变直接复用;stat 失败(NaN≠NaN)强制重读,页面缺失要报错而非静默空页
route('GET', /^\/$/, async (req, res) => {
  let mtimeMs = null;
  try { mtimeMs = fs.statSync(PAGE_FILE).mtimeMs; } catch {}
  if (mtimeMs !== pageCache.mtimeMs || !pageCache.html) pageCache = { mtimeMs, html: fs.readFileSync(PAGE_FILE) };
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',          // 防点击劫持:页面按钮有派发/删除等高危操作
    'Referrer-Policy': 'no-referrer' }); // 防令牌经引用头外泄
  res.end(pageCache.html);
});
route('GET', /^\/favicon\.ico$/, async (req, res) => { res.writeHead(204); res.end(); });

route('GET', /^\/api\/stream$/, async (req, res, m, urlObj) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': hello\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

route('GET', /^\/api\/state$/, async (req, res) => {
  const challenges = store.challenges.map(c => {
    // timeline 只发 UI 实际消费的尾 8 条(console.html 的变更签名也按尾 8 条算),整场大题能省上千条 JSON 序列化
    const o = { ...c, _reconciledAt: undefined, turnActive: turnActive(c), timeline: (c.timeline || []).slice(-8) };
    const s = c.sessionId && sessions.get(c.sessionId);
    if (s?.logError) {
      try { const recovered = diskLogTail(c); if (!s.rb.tail(1)) s.rb.push(recovered); s.logError = null; }
      catch (e) { s.logError = '日志读取失败: ' + e.message; }
    }
    try { o.logTail = s ? s.rb.tail(8000) : diskLogTailCached(c); }
    catch (e) { o.logTail = ''; o.logError = '日志读取失败: ' + e.message; }
    if (s?.logError) o.logError = s.logError;
    const qi = queue.indexOf(c.id);
    if (qi >= 0) o.queuePos = qi + 1;
    return o;
  });
  const variants = {};
  for (const b of store.boards) {
    variants[b.id] = ((store.templates.byBoard || {})[b.id] || []).map(v => ({ id: v.id, name: v.name }));
  }
  const cfg = store.config;
  json(res, 200, {
    boards: store.boards, challenges, variants,
    config: { port: cfg.port, zcodeCli: cfg.zcodeCli, workspace: cfg.workspace, defaultModel: cfg.defaultModel,
      defaultMode: cfg.defaultMode, maxConcurrent: cfg.maxConcurrent, flagRegex: cfg.flagRegex, ringBufferKB: cfg.ringBufferKB,
      intelEnabled: !!cfg.intelEnabled,
      tokenMasked: cfg.token.slice(0, 4) + '…' + cfg.token.slice(-4) },
    stats: {
      total: store.challenges.length,
      running: store.challenges.filter(c => c.status === 'running' || c.status === 'queued').length,
      solved: store.challenges.filter(c => c.status === 'solved').length,
    },
    serverOk: !zc.down,
  });
});

route('POST', /^\/api\/challenges$/, async (req, res) => {
  const body = await readJsonBody(req);
  const board = boardById(body.boardId);
  if (!board) throw httpError(400, '板块不存在');
  const title = String(body.title || '').trim();
  if (!title) throw httpError(400, '题名必填');
  const dir = sanitizeTitle(title);
  const dirPath = path.join(TASKS_DIR, dir);
  if (fs.existsSync(dirPath)) throw httpError(409, `目录 tasks/${dir}/ 已存在（重名题目？）`);
  const c = newChallenge(board.id, title);
  c.dir = dir;
  c.desc = String(body.desc || '');
  c.url = String(body.url || '');
  c.extra = validateExtra(board, body.extra);
  fs.mkdirSync(dirPath, { recursive: true });
  store.challenges.push(c);
  mirrorMeta(c); saveChallenges();
  sseSend({ type: 'refresh' });
  json(res, 200, { ok: true, challenge: c });
});

route('PUT', /^\/api\/challenges\/(c_[0-9a-f]+)$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const body = await readJsonBody(req);
  const board = boardById(body.boardId ?? c.boardId);
  if (!board) throw httpError(400, '板块不存在');
  const moving = board.id !== c.boardId;
  if (moving && (turnActive(c) || c.status === 'queued' || uploads.has(c.id))) throw httpError(409, '回合、排队或上传进行中，请结束后转移');
  if (dispatches.has(c.id)) throw httpError(409, '派发初始化中，请稍后修改题目');
  const extra = moving ? { ...c.extra, ...validateExtra(board, { ...c.extra, ...(body.extra || {}) }) }
    : body.extra !== undefined ? { ...c.extra, ...validateExtra(board, body.extra) } : c.extra;
  if (body.mode !== undefined && !['yolo', 'build', 'plan'].includes(body.mode)) throw httpError(400, 'mode 非法');
  if (body.model != null && (typeof body.model !== 'object' || typeof body.model.providerId !== 'string' || !body.model.providerId.trim() || typeof body.model.modelId !== 'string' || !body.model.modelId.trim()))
    throw httpError(400, 'model 需 providerId/modelId');
  if (body.title !== undefined) {
    const title = String(body.title).trim();
    if (!title) throw httpError(400, '题名不能为空');
    const newDir = sanitizeTitle(title);
    if (newDir !== c.dir) {
      if (turnActive(c) || uploads.has(c.id)) throw httpError(409, '回合或上传进行中，请结束后改名');
      const newPath = path.join(TASKS_DIR, newDir);
      if (fs.existsSync(newPath)) throw httpError(409, `目录 tasks/${newDir}/ 已存在`);
      try { if (fs.existsSync(challengeDir(c))) fs.renameSync(challengeDir(c), newPath); else fs.mkdirSync(newPath, { recursive: true }); }
      catch (e) { throw httpError(500, '目录改名失败: ' + e.message); }
      for (const a of c.attachments) a.diskPath = `tasks/${newDir}/${path.basename(a.diskPath)}`;
      c.dir = newDir;
    }
    c.title = title;
  }
  if (body.desc !== undefined) c.desc = String(body.desc);
  if (body.url !== undefined) c.url = String(body.url);
  c.extra = extra;
  if (moving) { c.boardId = board.id; c.variantId = null; addTimeline(c, 'moved', board.name); }
  if (body.mode !== undefined) c.mode = body.mode;
  if (body.model !== undefined) c.model = body.model || null;
  if (body.variantId !== undefined && !moving) c.variantId = body.variantId || null;
  indexer.updateTask(c);
  mirrorMeta(c); saveChallenges();
  sseSend({ type: 'refresh' });
  json(res, 200, { ok: true, challenge: c });
});

route('GET', /^\/api\/challenges\/(c_[0-9a-f]+)\/log$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  await downloadTaskFile(req, res, c, sessionLogPath(c), c.title + '-session.log', 'text/plain; charset=utf-8');
});
route('GET', /^\/api\/challenges\/(c_[0-9a-f]+)\/attachments\/(\d+)$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const a = c.attachments[Number(m[2])]; if (!a) throw httpError(404, '附件不存在');
  await downloadTaskFile(req, res, c, path.resolve(ROOT, a.diskPath), a.origName, 'application/octet-stream');
});

route('DELETE', /^\/api\/challenges\/(c_[0-9a-f]+)$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  if (turnActive(c) || dispatches.has(c.id) || uploads.has(c.id)) throw httpError(409, '派发、回合或上传进行中，请结束后删除');
  const qi = queue.indexOf(c.id); if (qi >= 0) queue.splice(qi, 1);
  const iq = intelQueue.indexOf(c.id); if (iq >= 0) intelQueue.splice(iq, 1);
  indexer.deleteTask(c);
  flushLogBuf(c);
  sessions.delete(c.sessionId);
  if (c.intelSessionId) { // 情报会话同停同清
    zc.req('session/stop', { sessionId: c.intelSessionId }, 8000).catch(() => {});
    sessions.delete(c.intelSessionId);
  }
  logTailCache.delete(c.id);
  store.challenges = store.challenges.filter(x => x.id !== c.id);
  if (c.sessionId) sidIndex.delete(c.sessionId); // 唯一的数组删除点:sidIndex 不做存在性校验,幽灵条目必须在此清除
  saveChallenges();
  sseSend({ type: 'refresh' });
  json(res, 200, { ok: true });
});

// 附件上传(流式落盘)
route('PUT', /^\/api\/challenges\/(c_[0-9a-f]+)\/attachments$/, async (req, res, m, urlObj) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  if (dispatches.has(c.id) || c.status === 'queued') throw httpError(409, '派发或排队中，请取消排队或初始化完成后上传');
  const queryName = urlObj.searchParams.get('name');
  let rawName = queryName;
  if (rawName == null) {
    try { rawName = decodeURIComponent(String(req.headers['x-file-name'] || '')); }
    catch { throw httpError(400, '文件名编码非法'); }
  }
  if (!rawName) throw httpError(400, '文件名必填');
  const name = sanitizeFileName(rawName);
  if (/^(meta\.json|session\.log)$/i.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))
    throw httpError(400, '文件名为系统保留名称，请改名后上传');
  fs.mkdirSync(challengeDir(c), { recursive: true });
  const disk = path.join(challengeDir(c), name);
  const temporary = path.join(challengeDir(c), '.upload-' + rid(12) + '.tmp');
  uploads.set(c.id, (uploads.get(c.id) || 0) + 1);
  try {
    await pipeline(req, fs.createWriteStream(temporary, { flags: 'wx' }));
    fs.renameSync(temporary, disk);
  } finally {
    try { fs.unlinkSync(temporary); } catch {}
    const remaining = uploads.get(c.id) - 1;
    if (remaining) uploads.set(c.id, remaining); else uploads.delete(c.id);
  }
  const existing = c.attachments.find(a => a.origName.toLowerCase() === name.toLowerCase());
  let size = 0; try { size = fs.statSync(disk).size; } catch {}
  if (existing) { existing.size = size; }
  else c.attachments.push({ origName: name, diskPath: `tasks/${c.dir}/${name}`, size });
  mirrorMeta(c); saveChallenges();
  sseSend({ type: 'refresh' });
  json(res, 200, { ok: true, attachments: c.attachments });
});

route('DELETE', /^\/api\/challenges\/(c_[0-9a-f]+)\/attachments\/(\d+)$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const idx = Number(m[2]);
  if (uploads.has(c.id)) throw httpError(409, '附件上传进行中，请稍后删除');
  const a = c.attachments[idx];
  if (!a) throw httpError(404, '附件不存在');
  try { fs.unlinkSync(path.join(ROOT, a.diskPath)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  c.attachments.splice(idx, 1);
  mirrorMeta(c); saveChallenges();
  sseSend({ type: 'refresh' });
  json(res, 200, { ok: true });
});

route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/dispatch$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const body = await readJsonBody(req);
  const r = await dispatchChallenge(c, !!(body && body.force));
  json(res, 200, r);
});

route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/stop$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  await stopChallenge(c);
  json(res, 200, { ok: true });
});

route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/message$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const body = await readJsonBody(req);
  const text = String(body.text || '').trim();
  if (!text) throw httpError(400, '内容为空');
  await feedChallenge(c, text);
  json(res, 200, { ok: true });
});

// --- 模板 ---
route('GET', /^\/api\/templates$/, async (req, res) => json(res, 200, store.templates));
route('PUT', /^\/api\/templates$/, async (req, res) => {
  const body = await readJsonBody(req);
  if (typeof body.global !== 'string') throw httpError(400, 'global 必须为字符串');
  if (!body.byBoard || typeof body.byBoard !== 'object') throw httpError(400, 'byBoard 非法');
  for (const [k, arr] of Object.entries(body.byBoard)) {
    if (!Array.isArray(arr)) throw httpError(400, `byBoard.${k} 非法`);
    for (const v of arr) if (!v || typeof v.body !== 'string' || typeof v.name !== 'string') throw httpError(400, `变体非法`);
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
  const id = 'b_' + rid(6);
  store.boards.push({ id, name, order: store.boards.length + 1, fields: [{ ...DEFAULT_TARGET_FIELD }] });
  store.templates.byBoard[id] = [{ id: 'default', name: '默认解题', body: `题目描述：{{描述}}\n{{附件清单}}\n` }];
  saveBoards(); saveTemplates(); sseSend({ type: 'refresh' });
  json(res, 200, { ok: true, board: store.boards[store.boards.length - 1] });
});
route('PUT', /^\/api\/boards\/([a-z0-9_]+)$/, async (req, res, m) => {
  const b = boardById(m[1]); if (!b) throw httpError(404, '板块不存在');
  const body = await readJsonBody(req);
  if (body.order !== undefined && (!Number.isInteger(Number(body.order)) || Number(body.order) < 1 || Number(body.order) > store.boards.length))
    throw httpError(400, 'order 非法(1 到板块数量)');
  if (body.name !== undefined) { const n = String(body.name).trim(); if (!n) throw httpError(400, '名不能为空'); b.name = n; }
  if (Array.isArray(body.fields)) {
    for (const f of body.fields) {
      if (!f || !/^[A-Za-z_][A-Za-z0-9_]{0,30}$/.test(String(f.key || ''))) throw httpError(400, '字段 key 非法(字母开头,字母数字下划线)');
    }
    const seen = new Set();
    for (const f of body.fields) { if (seen.has(f.key)) throw httpError(400, `字段 key 重复: ${f.key}`); seen.add(f.key); }
    b.fields = body.fields.map(f => ({ key: f.key, label: String(f.label || f.key), type: 'text', required: !!f.required, placeholder: String(f.placeholder || '') }));
  }
  if (body.slots !== undefined) {
    const n = Number(body.slots);
    if (!Number.isInteger(n) || n < 0 || n > 8) throw httpError(400, 'slots 非法(0-8)');
    b.slots = n;
  }
  if (body.visible !== undefined) b.visible = body.visible !== false;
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
  saveBoards(); saveTemplates(); sseSend({ type: 'refresh' });
  json(res, 200, { ok: true });
});

// --- 配置 ---
route('GET', /^\/api\/config$/, async (req, res) => {
  const cfg = store.config;
  json(res, 200, { ...cfg, token: undefined, tokenMasked: cfg.token.slice(0, 4) + '…' + cfg.token.slice(-4) });
});
route('PUT', /^\/api\/config$/, async (req, res) => {
  const body = await readJsonBody(req);
  const cfg = { ...store.config };
  if (body.port !== undefined) { const p = Number(body.port); if (!Number.isInteger(p) || p < 1 || p > 65535) throw httpError(400, 'port 非法'); cfg.port = p; }
  if (body.zcodeCli !== undefined) cfg.zcodeCli = String(body.zcodeCli).trim();
  if (body.workspace !== undefined) cfg.workspace = String(body.workspace).trim();
  if (body.maxConcurrent !== undefined) { const n = Number(body.maxConcurrent); if (!Number.isInteger(n) || n < 1 || n > 16) throw httpError(400, 'maxConcurrent 非法'); cfg.maxConcurrent = n; }
  if (body.flagRegex !== undefined) { try { new RegExp(body.flagRegex); } catch (e) { throw httpError(400, '正则非法: ' + e.message); } cfg.flagRegex = String(body.flagRegex); }
  if (body.ringBufferKB !== undefined) { const n = Number(body.ringBufferKB); if (!Number.isInteger(n) || n < 16 || n > 4096) throw httpError(400, 'ringBufferKB 非法'); cfg.ringBufferKB = n; }
  if (body.intelEnabled !== undefined) cfg.intelEnabled = !!body.intelEnabled;
  if (body.defaultModel !== undefined && body.defaultModel) {
    const d = body.defaultModel;
    if (!d.providerId || !d.modelId) throw httpError(400, 'defaultModel 需 providerId/modelId');
    cfg.defaultModel = { providerId: String(d.providerId), modelId: String(d.modelId), reasoningLevel: String(d.reasoningLevel || 'high') };
  }
  if (body.defaultMode !== undefined) { if (!['yolo', 'build', 'plan'].includes(body.defaultMode)) throw httpError(400, 'defaultMode 非法'); cfg.defaultMode = body.defaultMode; }
  store.config = cfg;
  saveConfig(); sseSend({ type: 'refresh' });
  pump();
  json(res, 200, { ok: true, note: 'port/zcodeCli/workspace 变更后需重启 console.js 生效' });
});
route('POST', /^\/api\/config\/reset-token$/, async (req, res) => {
  store.config.token = crypto.randomBytes(24).toString('base64url');
  invalidateTokenHash();
  saveConfig();
  json(res, 200, { ok: true, token: store.config.token });
  for (const client of sseClients) client.end();
  sseClients.clear();
});

// --- 渠道/模型清单(读 provider_config.json,不含密钥) ---
route('GET', /^\/api\/models$/, async (req, res) => {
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
    for (const r of ruleEntries) {
      const models = new Set((r.config && r.config.personalModelIds) || []);
      byId.set(r.providerId, models);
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
      out.push({ providerId: pid, models: [...(byId.get(pid) || [])].sort() });
    };
    for (const pid of order) pushProvider(pid);
    for (const pid of byId.keys()) pushProvider(pid);
    json(res, 200, { providers: out.filter(p => p.models.length || p.providerId === 'zai-api') });
  } catch (e) { json(res, 200, { providers: [], error: e.message }); }
});

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
const saveChallenges = () => store.saveSoon('challenges');
const saveBoards = () => store.saveSoon('boards');
const saveTemplates = () => store.saveSoon('templates');
const saveConfig = () => store.saveSoon('config');

const server = http.createServer(async (req, res) => {
  let pathname = req.url;
  try {
    const urlObj = new URL(req.url, 'http://x');
    try { pathname = decodeURIComponent(urlObj.pathname); }
    catch { throw httpError(400, 'URL 编码非法'); }
    for (const r of routes) {
      const m = pathname.match(r.pattern);
      if (m && (r.method === req.method || (r.method === 'GET' && req.method === 'HEAD'))) {
        const isPublic = pathname === '/' || pathname === '/favicon.ico';
        if (!isPublic && !checkToken(req, urlObj)) return json(res, 401, { error: '未授权：token 缺失或错误' });
        await r.handler(req, res, m, urlObj);
        return;
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error('[http]', pathname, e);
    if (!res.headersSent) json(res, status, { error: e.message || String(e), precheck: e.precheck || undefined });
    else try { res.end(); } catch {}
  }
});

function lanAddresses(port) {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) for (const it of ifs[name] || []) {
    if (it.family === 'IPv4' && !it.internal) out.push(`http://${it.address}:${port}/?token=${store.config.token}`);
  }
  return out;
}

store.load();
// 监听失败(端口占用等)不能裸抛 uncaughtException:给出可操作的提示并安全落盘退出
server.on('error', e => {
  console.error('[fatal] 监听失败:', e.message);
  if (e.code === 'EADDRINUSE') console.error(`端口 ${store.config.port} 已被占用 —— 可能已有一份控制台在运行;改 data/config.json 的 port 或结束占用进程后重启`);
  try { zc.stop(); flushState(); } catch {}
  process.exit(1);
});
server.listen(store.config.port, '0.0.0.0', () => {
  log(`CTF 控制台已启动: http://localhost:${store.config.port}/?token=${store.config.token}`);
  for (const u of lanAddresses(store.config.port)) log('局域网:', u);
  zc.start();
});
function flushState() {
  store._save('challenges.json', store.challenges);
  store._save('boards.json', store.boards);
  store._save('templates.json', store.templates);
  store._save('config.json', store.config);
}
process.on('SIGINT', () => {
  log('退出中...');
  zc.stop();
  flushAllLogs();
  flushState();
  process.exit(0);
});
// systemd/容器/进程管理器发的都是 SIGTERM;Windows 下部分工具链也用它,漏掉会走 uncaughtException 兜底误报
process.on('SIGTERM', () => {
  log('收到 SIGTERM，退出中...');
  zc.stop();
  flushAllLogs();
  flushState();
  process.exit(0);
});
// 崩溃兜底:未捕获异常先同步落盘状态再退出(防丢最后 500ms 的防抖数据);
// 未处理的 rejection 只记录不退出——单点失败不该带走整场 CTF 的控制台
process.on('uncaughtException', e => {
  console.error('[fatal] 未捕获异常:', e && e.stack || e);
  try { zc.stop(); flushAllLogs(); flushState(); } catch {}
  process.exit(1);
});
process.on('unhandledRejection', e => {
  console.error('[warn] 未处理的 rejection:', e && (e.stack || e.message) || e);
});
