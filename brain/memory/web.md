# Web 技术记忆

> 格式：触发条件 → 技术手法 → 验证闭环。AI 自主做题时按触发条件匹配。

## SQLi + 配置表二跳凭据
- **触发**：搜索/查询接口可 UNION，后端为 SQLite/MySQL
- **手法**：UNION 直读 `settings`/配置表/`sqlite_master`，拿 JWT Secret、管理员开关、邮件配置等"二跳凭据"，不要只盯当前页面数据
- **闭环**：用拿到的 secret 伪造 token 或进后台验证

## Go Template / SSTI 上下文对象利用
- **触发**：Go 模板渲染 + WAF 拦敏感词（`cat`/`flag`/`system`）
- **手法**：先 `{{.}}` 打印上下文对象树，找非文件读的可利用对象（如 `Mailer.Configure`/`Ping`）；若程序字符串含外部命令模板（如 `echo QUIT | nc -w3 %s %d`），重点看参数位能否注入
- **闭环**：通过对象方法触发命令执行，用拆词绕过（`c'a't /f'l'ag`）或低特征替代命令（`fold /f*`、`sed -n '1p' /f*`、通配符路径）

## 关键字黑名单绕过
- **触发**：命令执行被 WAF 拦截 `cat/flag/system/open/file/getenv` 等词
- **手法**：(1) 分片拼接 `c'a't /f'l'ag` (2) 低特征替代命令 `fold`/`sed -n '1p'`/通配符路径 `/f*` (3) 换工具不换目标的读取策略
- **闭环**：确认命令输出含 flag 格式内容

## Apache Alias 路径穿越 + SSRF 组合链
- **触发**：Apache 2.4.49 + `Alias /assets/` 配置
- **手法**：`/assets/.%2e/%2e%2e/...` 任意文件读 → 先拿 `httpd.conf` + `supervisord.conf` 建内部拓扑 → 读 `/etc/hosts` 找内部别名绕过 SSRF 字符串黑名单（`127.0.0.1/localhost/internal-*`）
- **闭环**：SSRF 成功访问内部服务，获取进一步凭据或 flag

## 固定 nonce AES-CTR keystream reuse
- **触发**：KMS/密钥服务中看到固定 nonce 的 AES-CTR，且存在 chosen-plaintext/import 接口
- **手法**：用全零明文导入恢复 keystream，再 XOR 解目标密文
- **闭环**：解出的明文可验证为有效密钥/flag

## 源码泄露后的系统分析
- **触发**：拿到 jar/war/源码包/备份文件
- **手法**：本地反编译找隐藏路由、模板引用、过滤器逻辑；自定义过滤器若只要求固定请求头（如 `AccessToken: faketoken`），视为门槛提示而非安全控制
- **闭环**：从源码定位最短利用链

## Blind XXE / OOB 外带
- **触发**：XML 接口"合法 XML 成功、非法 XML 报错、实体内容不回显"
- **手法**：立刻切 Blind XXE/OOB：外部 DTD → `%file` 读本地文件 → `%eval` 拼接 exfil URL → webhook/paste 轮询
- **闭环**：webhook 收到文件内容

## 备份泄露签名算法后的精准攻击
- **触发**：`.bak`/说明文件已泄露 `deriveSigningKey(...)`、运行时结构体和授权条件
- **手法**：主任务变为"补齐唯一缺的 nonce/secret 并本地复现提权结构"，不再广撒网找洞
- **闭环**：本地伪造有效签名/token

## Unicode 转义绕过导入校验 + 盲注 oracle
- **触发**：表达式/模板导入有校验、执行时再归一化，出现"导入通过、预览差异"
- **手法**：主动试 `\uXXXX` Unicode 转义绕过；若已有稳定布尔 oracle（如 `count=5/0`），直接系统枚举表/列/目标值长度/字符
- **闭环**：盲出目标值（nonce/secret/flag）

## WASM/插件运行时越界写
- **触发**：拿到 WASM/插件运行时结构和内存布局
- **手法**：本地构造最小恶意模块验证 OOB 写的字段、字节序和校验关系；线上只负责上传和取 flag
- **闭环**：本地 PoC 验证字节布局正确后一次性线上利用
