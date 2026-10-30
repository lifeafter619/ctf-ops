# Crypto 技术记忆

> 格式：触发条件 → 技术手法 → 验证闭环。AI 自主做题时按触发条件匹配。

## LCG 状态恢复 + PRNG 重放 + Hidden Number 格攻击
- **触发**：题目把关键 seed 喂给 LCG 并泄露连续状态；或出现 `c_i = (r_i*x + e_i) mod p` 且 `e_i` 上界远小于 `p`
- **手法**：(1) 从连续 LCG 状态差分恢复 `(n, a, b)` → 反推初始 seed (2) 若 seed 对应 `random.Random(seed)` 则全重放，不在未知参数上硬做不完全攻击 (3) 对小误差模线性式按 Hidden Number / Boneh-Venkatesan 风格建格，`LLL + Babai` 求解
- **闭环**：先取少量样本（如 8 组）做格攻击，再用全部样本验证误差界；最终 `enc ^ x` 解出 flag

## 小公钥指数 e 无填充：完全 e 次方判定 + 无依赖整数开方
- **触发**：RSA `e` 很小（典型 `e=3`），单条密文，无填充，明文短（flag/短消息），`n` 远大于明文。怀疑 `m^e < n`、加密时根本没取模（题名 Baby RSA、描述反讽 "RSA is safe... right?"）
- **手法**：直接对 `c` 开整数 e 次根，判据是 `root**e == c` 是否**精确成立**——成立即说明 `c` 从未约简、`root` 就是 `m`。开方用 `gmpy2.iroot` / `sympy.integer_nthroot`，缺依赖时用纯 Python 二分整数开方（**禁用浮点 `c**(1/e)`**，大整数丢精度）。若不精确（`m^e ≥ n`）：单条无解，升级到多模数 Håstad 广播 / 仿射 padding 的 CRT+Coppersmith / 已知部分明文 stereotyped-message
- **闭环**：`root**e == c` 精确 + `long_to_bytes(root)` 干净可打印 flag；最小脚本仅依赖 pycryptodome
