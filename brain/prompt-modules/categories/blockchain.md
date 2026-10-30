# Blockchain 详细模块

深入 Blockchain 时读取。先遵守 `brain/prompt-modules/root/00-decision-quick.md`；复杂时读 `brain/prompt-modules/root/00-decision-and-logic.md`。

## 决策原则
- 业务故事、前端文案、挑战描述只是弱线索；高权重证据是链上状态、合约代码、storage、events、RPC 能力和真实 solved 条件。
- 路线至少 `Medium`，或动作是链指纹/状态读取时，才上重交易链。
- 题面强推私钥/重入/价格操纵时，也要先查开发链暴露、storage 可写、角色可模拟、源码直读等更短路径。
- 链上结论最终回到目标 RPC/目标链复核；本地模拟只辅助。

## 快速路径
过关条件抽象 → 合约状态机 → 可控入口 → 最短交易序列 → 脚本化验证。首轮看链类型、RPC、Chain ID、玩家地址/私钥、合约地址、源码/字节码、编译器版本、Foundry/Hardhat/Brownie。

## 高频漏洞
访问控制（`onlyOwner` 缺失、`tx.origin`、重复初始化）、重入（跨函数/只读/状态顺序）、整数/类型（`unchecked`、截断、旧版溢出）、存储/代理（`delegatecall`、碰撞、UUPS）、签名重放/`ecrecover`/permit/Merkle、DeFi 预言机/闪电贷/滑点、随机数 `timestamp/blockhash`。

## 无源码
`cast 4byte` 识别选择器 → 反编译辅助 → `cast storage` 读 slot → `cast call/send` 探测状态变化。题面叙事与链上状态冲突时，以链上状态为准。

## 收口
通用规则见 `_common.md`。目标是最短交易序列过题；关键步骤在目标链/RPC 复核，不把本地模拟当最终事实。
