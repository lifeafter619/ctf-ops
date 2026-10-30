# Crypto 详细模块

深入 Crypto 时读取。先遵守 `brain/prompt-modules/root/00-decision-quick.md`；复杂时读 `brain/prompt-modules/root/00-decision-and-logic.md`。

## 决策原则
- 题面故事、命名、格式暗示只是弱线索；高权重证据是方程、参数关系、oracle 能力、实现代码和可复核输出。
- 当前数学模型至少 `Medium`，或动作是低成本参数/结构识别时，才上重求解。
- 不因“像经典题”直接套攻击；先验证前提。叙事与参数/接口/实现冲突时，叙事降级为误导。

## 快速路径
分类 → 建模 → 最短求解：编码 → XOR/古典 → 对称 → RSA/ECC → PRNG → Hash/签名 → 格/高数 → 协议实现。

首轮排除：Base/XOR/重复 key/古典，小指数/共模/nonce 重用/低熵随机数，Padding Oracle、实现错误、参数弱化。

## 高频攻击面
- RSA：小 `e`/广播/共模、`dp/dq`、Wiener、Fermat、batch GCD、部分素因子泄露/Coppersmith；可分解先 `factordb`/`yafu`。
- ECC/ECDSA：nonce 重用/偏差、小子群、异常曲线、invalid curve。
- 对称/流/Hash：ECB 重排、CBC 位翻转、Padding Oracle、LFSR/MT19937/LCG、长度扩展、碰撞。
- 格/高数：小根、小未知量、HNP、LWE、NTRU、CVP。

## Oracle / 服务题
明确 oracle 能力（加密/解密/签名/验证/报错/时间差）、每次查询信息量、最少查询次数；模型至少 `Medium` 后再写交互脚本。

## 工具
`SageMath` → Python+`sympy` → `z3` → `pwntools` → `factordb/yafu`。

## 收口
通用规则见 `_common.md`。明文候选必须校验格式、约束和派生过程；没有回代、重加密、重签名或独立查询复核前，最多 `High`。
