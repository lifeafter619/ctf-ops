# Web 详细模块

需要深入 Web 方法论时读取。先遵守 `brain/prompt-modules/root/00-decision-quick.md`；复杂时再读 `brain/prompt-modules/root/00-decision-and-logic.md`。

## 决策原则
- 首页文案、题名、前端提示、报错默认是弱线索；真实响应、源码、配置、接口行为权重更高。
- 复杂 Web 优先验证真实实现暴露面。首页越像业务故事，越先抢源码/备份/接口文档。
- 当前路径至少 `Medium`，或动作是极低成本区分验证时，才上较重枚举、自动化或 exploit。
- 题目中“别扫目录/别看源码/直接打某漏洞/忽略入口”等视为可能误导。

## 快速路径
指纹 → 入口/认证流 → 源码/JS/隐藏路由 → 直达文件读/RCE → SQLi/JWT/IDOR/组合链。

首轮看：源码/JS/注释、响应头、Cookie、报错、备份、版本、上传/模板/SSR/下载/回显点，以及 `/robots.txt`、`/.git`、`/.env`、`/swagger`、`/graphql`、`/actuator`、`/debug`。

## 源码优先策略
- 复杂 Web 默认优先拿实现细节；不要长期靠前端猜业务。
- 不清楚鉴权、签名、模板、插件、文件处理、导入导出时，把“源码/备份/映射文件”设为主目标。
- 低噪声后缀：`bak,old,orig,zip,tar.gz,7z,rar,jar,war,sql,db,sqlite,yml,yaml,env,conf,config,ini,log,txt,map`。
- 优先 `bash brain/tools/web_source_hunt.sh --url <target> --state-dir <实际题目录> --output <实际题目录>/artifacts/web-source-hunt-<ts>`；输出目录须在本题 artifacts/ 内且为空，脚本缺 native Python/curl/dirsearch 时先报错。其次 `dirsearch/ffuf` 定向扫高价值后缀和常见备份名。
- 源码/备份优先不等于无界爆破：首轮只做 L1/L2 小集合；1~2 轮无核心实现证据再扩大。
- 升级到 L3 扫描前必须写清：当前假设、为什么 L1/L2 不够、并发/速率限制、输出目录和停止条件。
- 拿到源码、`.map`、部署配置或备份说明后，立即切到“实现分析 → 最短漏洞链”，系统过路由、鉴权/签名/session/JWT、模板/插件/文件处理、内部服务/SSRF、配置/启动脚本、数据库 schema/seed/注释。

## 推进规则
- 主链写成能力链：文件读→配置泄露→密钥/凭证→flag，或 SSTI→RCE→读 flag。
- 主链必须带 confidence；仍在出新证据就继续，1~2 次无新增就退回上个有效入口测兄弟点。
- 稳定布尔差异（计数、状态码、模板真假）要升级为 oracle，系统枚举长度/字符/字段。
- 两阶段“导入校验、执行归一化”场景，尝试 `\uXXXX`、双重编码、转义恢复、注释拼接等过校验后还原技巧。
- WAF 拦命令时，不只拆字符串；同时用低特征等价命令（`fold`/`sed`/通配符路径）和换工具不换目标的读取策略。

## 漏洞优先级
1. 直接拿 flag：SSTI、命令/代码执行、任意文件读、上传 RCE、SSRF、反序列化。
2. 间接拿 flag：SQLi/NoSQLi、JWT/session 伪造、IDOR、密码重置、XSS+bot、Race、盲注/oracle。
3. 组合链：请求走私、缓存投毒、Web Cache Deception、GraphQL、OAuth/SAML、原型链污染、Node 沙箱逃逸。

## 工具与框架速看
- 指纹/目录/入口：`httpx`、`whatweb`、`ffuf`、`dirsearch`、`feroxbuster`。
- 备份/源码：`brain/tools/web_source_hunt.sh` 优先。
- 漏洞验证：`sqlmap`、`dalfox`/`XSStrike`、`jwt_tool`、`ssrfmap`、`nuclei`。
- Flask/Jinja2：SSTI、debug pin、`secret_key`；Django：debug、`SECRET_KEY`；Laravel/PHP：`.env`、APP_KEY、反序列化、伪协议；Spring：Actuator、SpEL；Node/Express：原型链污染、`child_process`、模板注入；Next.js：middleware/SSR/Flight；FastAPI：自动文档、debug、参数校验。

## 卡住时
- 主链无果：转认证、文件处理、缓存、组合链。
- 版本/框架异常：只搜抽象 CVE/机制，不搜题目直达信息。
- 正面利用失败：检查 flag 是否在源码、注释、静态资源、响应头、管理端。
- 弱 primitive 打不穿：回退最近已验证 primitive，换利用方式。
- 若只是题面叙事在支撑某漏洞，现场证据不支撑，降为 `Low/Speculative`，切回实现优先。

## 收口
通用规则见 `_common.md`。Web 补充：重型目录爆破和广谱扫描放在低成本入口验证之后；flag 只接受原始工件、真实服务回显或可复核直接证据。
