'use strict';
// flag 识别:自定义格式、通用前缀{...}、FLAG:/CANDIDATE: 协议行、流式窗口
// ---------------------------------------------------------------------------
// 调度器:会话跟踪/环形缓冲/flag 双通道/队列/派发/续喂/对账
// ---------------------------------------------------------------------------
const FLAG_SEEN_CAP = 256; // flag 去重集合上限,防止长会话内存无界增长
const DEFAULT_FLAG_SOURCE = 'flag\\{[^}\\s]{1,64}\\}';
const flagRegexWarnings = new Map();
const flagVm = require('node:vm');
let flagRegexContext;
// Only this fixed code executes in the VM; operator patterns and log text are data.
const flagRegexScan = new flagVm.Script(`(() => {
  const regex = new RegExp(source, 'g'), values = new Set();
  let match;
  while ((match = regex.exec(text))) {
    if (!match[0]) { regex.lastIndex++; continue; }
    if (trimmed && match.index === 0) continue;
    if (match[0].length <= 512) values.add(match[0]);
  }
  return [...values];
})()`);
const flagRegexRelease = new flagVm.Script("/^/.test('')");
function matchCustomFlags(source, text, trimmed = false) {
  if (flagRegexWarnings.has(source)) return [];
  flagRegexContext ||= flagVm.createContext({ source: '', text: '', trimmed: false });
  const context = flagRegexContext;
  context.source = source; context.text = text; context.trimmed = trimmed;
  try {
    return flagRegexScan.runInContext(context, { timeout: 25 });
  } catch (error) {
    flagRegexWarnings.set(source, 'Flag 正则已停用（' + (error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
      ? '执行超过 25 ms' : '匹配失败') + '），请修改匹配配置后重试：' + source);
    flagRegexContext = null;
    sseSend({ type: 'refresh' });
    return [];
  } finally {
    context.source = ''; context.text = '';
    if (flagRegexContext === context) try { flagRegexRelease.runInContext(context); } catch {} // Release V8's legacy last-match input as well.
  }
}
const sessions = new Map(); // sessionId → {challengeId, rb, flagwin, turnOpen, seenEventAt, _lastEnd}
// Detach bounded tails from large V8 backing strings without changing surrogate code units.
const copyText = text => Buffer.from(text, 'utf16le').toString('utf16le');

function flagPatternSource(format) {
  const parts = format.split(/\{(?:\.\.\.|…)\}/);
  return parts.length === 2
    ? parts.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\{[^}\\s]{1,512}\\}')
    : format;
}

// 通用识别:比赛的 flag 前缀事先未知,任何 前缀{内容} 都先报为候选,由操作员判定。
// 前缀含 flag/ctf 时内容放宽(可带空格标点);其余前缀要求内容像 flag(无空白与代码标点)且前缀不是代码关键字,
// 以压低 CSS / 结构体 / 压缩 JS 的误报。
// ponytail: 启发式,漏报靠 FLAG: 行与「额外格式」兜底,误报多时在设置里关掉 flagAuto。
const GENERIC_FLAG = /(?<![\w\\$.#@%-])([A-Za-z0-9][\w-]{1,31})\{([^{}\r\n]{1,256})\}/g;
const FLAG_CODE_WORDS = /^(?:import|export|return|else|try|catch|finally|do|struct|interface|class|enum|union|namespace|function|switch|while|if|for|new|typeof|void|delete|case|default|async|await|yield|static|get|set|var|let|const|fn|impl|trait|mod|use|match|loop|unsafe|def|lambda|with|map|dict|list|object|array|style|script|body|html|div|span|media|root|keyframes|supports|font-face)$/i;
// 内容里的表情照认(hgame{🎉_x_🎉}):代码和样式表里不会出现表情,放开它不增加误报
const FLAG_LIKE_BODY = new RegExp(`^[\\w!@#$%^&*+=/.?~${EMOJI_CHARS}-]{4,}$`, 'u');
const flagLike = (prefix, body) => /flag|ctf/i.test(prefix) ? !!body.trim()
  : /[A-Za-z]/.test(prefix) && !FLAG_CODE_WORDS.test(prefix) && FLAG_LIKE_BODY.test(body);
function genericFlags(text, trimmed = false) {
  const values = [];
  GENERIC_FLAG.lastIndex = 0;
  for (let m; (m = GENERIC_FLAG.exec(text));) if (!(trimmed && m.index === 0) && flagLike(m[1], m[2])) values.push(m[0]);
  return values;
}
// FLAG:/CANDIDATE: 行的取值:去掉 markdown 包裹;带空白时若只含一个 前缀{...} 就取它(容忍行尾附注)。
// flag 之外的装饰不算值:贴着 flag 的表情(flag{x}✅、🚩flag{x})、用空白隔开的首尾表情(3f2a9c ✅)、两端看不见的零宽字符。
// 花括号里的表情属于 flag,通篇只有表情的值也原样保留;要逐字上报带装饰的值,用 FLAG: {"value": "..."}
const unwrapValue = value => value.replace(/^[\s\p{Cf}`*]+|[\s\p{Cf}`*]+$/gu, '');
function protocolValue(raw) {
  let value = unwrapValue(raw).replace(/(\})_+$/, '$1');
  const quoted = /^(["'])(.+)\1$/.exec(value) || /^(“)(.+)”$/.exec(value);
  if (quoted) value = quoted[2].trim();
  const tokens = [...value.matchAll(/[A-Za-z0-9][\w-]{1,31}\{[^{}\r\n]{1,256}\}/g)];
  if (tokens.length === 1 && !NOT_DECOR.test(value.replace(tokens[0][0], ''))) return tokens[0][0];
  if (!tokens.length && NOT_DECOR.test(value)) value = unwrapValue(value.replace(DECOR_WORDS, ''));
  if (!/\s/.test(value)) return value;
  return tokens.length === 1 ? tokens[0][0] : tokens.length ? '' : value;
}
const flagValueOk = value => typeof value === 'string' && value.length >= 1 && value.length <= 512 && !/[\r\n\t]/.test(value) && value === value.trim();
// 占位符不进候选:模型复述题目示例(flag{...}/flag{xxx})或写说明文字时会被正则命中,
// 每次都排队等操作员判定(2026-11 决赛 ret2text/ColdChain111 都抓到过 "flag{...}")
const PLACEHOLDER_FLAG = /^(?:flag|ctf)\{(?:\.{2,}|…+|\*{2,}|x{2,}|X{2,}|〇+|○+|××+|你的\s*flag|flag\s*值|示例|占位|placeholder|example|sample|xxxx?|XXXX?|\{+\}?|_+)\}$/i;
const isPlaceholderFlag = value => PLACEHOLDER_FLAG.test(value);
// 正文里顺带提到的 flag 不是新候选(2026-11 奇安信杯:四道题在 FLAG: 行之外各多出一条待判定):
// 省略写法 flag{Modbus_...} / flag{0d6f…94d7},以及被行内代码拼接打断的 flag{Modbus_` + `502_2026_Ah}。
// 只认这三种形状:开头或结尾的 ...、省略号字符 …、反引号;中间带 ... 的值(flag{wait...what})照常报为候选。
// 只用于自动识别与正则命中;显式的 FLAG:/CANDIDATE: 行照收,真带这些字符的 flag 仍报得上来。
const isProseFlag = value => isPlaceholderFlag(value) || /…|`|\{\.{3}|\.{3}\}$/.test(value);

function validateFlagFormats(formats) {
  if (!Array.isArray(formats) || formats.length > 16) throw httpError(400, 'flagFormats 需为至多 16 个格式的数组');
  return [...new Set(formats.map(format => {
    if (typeof format !== 'string' || !format.trim() || format.length > 512) throw httpError(400, 'Flag 格式需为 1–512 字符');
    try { new RegExp(flagPatternSource(format.trim())); } catch (e) { throw httpError(400, 'Flag 正则非法: ' + e.message); }
    return format.trim();
  }))];
}

const PROTOCOL_LINE = new RegExp(`(?:^|\\n)[ \\t>*_\`#${EMOJI_CHARS}-]*(FLAG|CANDIDATE)[*_\`]*[ \\t]*[:：][*_\`]*[ \\t]*([^\\r\\n]{1,2048})(?=\\r?\\n)`, 'gu');
function makeFlagWindow(regexStr, formats = [], auto = false) {
  // trimmed: the window lost its head, so it may begin inside a token. Whatever matches at its first character was
  // either reported while still whole or is the tail of a longer token ("lag{...}" of "flag{...}"); skip it.
  let win = '', atLineStart = true, trimmed = false;
  const real = new Set(), sus = new Set();
  // 去重集合上限:被模型输出撑爆会让会话内存无界增长;超限按插入序淘汰最旧值
  // (代价:极久会话里很旧的 flag 可能被重复上报一次)
  const remember = (set, value) => {
    if (set.size >= FLAG_SEEN_CAP) for (const oldest of set) { set.delete(oldest); break; }
    set.add(value);
  };
  const patterns = [regexStr, ...formats.map(flagPatternSource)].filter(Boolean).map(source => {
    // Only the exact built-in and our escaped templates bypass the execution limit.
    const safe = source === DEFAULT_FLAG_SOURCE || formats.some(format => flagPatternSource(format) === source && source !== format);
    try { const regex = new RegExp(source, 'g'); return { source, regex: safe ? regex : null }; }
    catch { return { source: DEFAULT_FLAG_SOURCE, regex: /flag\{[^}\s]{1,64}\}/g }; }
  });
  return {
    reset() { win = ''; atLineStart = true; trimmed = false; },
    feed(delta) {
      win += delta;
      const out = [];
      let m;
      // 行首容忍 markdown 修饰(> - * # `)、表情和零宽字符,以及全角冒号:模型常把协议行写成 **FLAG:** x、`FLAG: x` 或 🚩 FLAG: x
      PROTOCOL_LINE.lastIndex = 0;
      while ((m = PROTOCOL_LINE.exec(win))) {
        if (m.index === 0 && !atLineStart && win[0] !== '\n') continue;
        let value = m[2].trim(), confidence = null;
        if (value.startsWith('{')) {
          try {
            const candidate = JSON.parse(value);
            value = candidate.value;
            if (typeof candidate.confidence === 'number' && Number.isFinite(candidate.confidence) && candidate.confidence >= 0 && candidate.confidence <= 1)
              confidence = candidate.confidence;
          } catch { continue; }
        } else value = protocolValue(value);
        if (!flagValueOk(value) || isPlaceholderFlag(value)) continue;
        const confirmed = m[1] === 'FLAG', seen = confirmed ? real : sus;
        if (!seen.has(value) || confidence !== null) {
          value = copyText(value); remember(seen, value);
          out.push({ kind: confirmed ? 'flag' : 'suspect', value, ...(confidence === null ? {} : { confidence }) });
        }
      }
      // 显式归零,让"每 feed 从头全量扫"不依赖 exec 匹配失败时 lastIndex 自动归零的隐式语义
      // (未来若在循环内提前退出仍安全);跨 delta 的匹配靠 win 保留尾 1024 字符衔接,重复命中由 Set 去重。
      const suspect = match => {
        if (isProseFlag(match)) return;
        if (!sus.has(match) && !real.has(match)) { const value = copyText(match); remember(sus, value); out.push({ kind: 'suspect', value }); }
      };
      if (auto) for (const value of genericFlags(win, trimmed)) suspect(value);
      for (const { source, regex: r2 } of patterns) {
        if (!r2) { for (const value of matchCustomFlags(source, win, trimmed)) suspect(value); continue; }
        r2.lastIndex = 0;
        while ((m = r2.exec(win))) {
          if (!m[0]) { r2.lastIndex++; continue; }
          if (m[0].length > 512 || (trimmed && m.index === 0)) continue;
          suspect(m[0]);
        }
      }
      const start = Math.max(0, win.length - 1024);
      if (start) {
        const newline = win.lastIndexOf('\n', start - 1);
        atLineStart = (newline >= 0 || atLineStart) && /^[ \t]*$/.test(win.slice(newline + 1, start));
      }
      if (start) {
        trimmed = true;
        const large = win.length > 4096;
        win = large ? copyText(win.slice(start)) : win.slice(start);
        if (large) /^/.test(''); // V8's legacy RegExp last-match state also retains large inputs.
      }
      return out;
    },
  };
}
