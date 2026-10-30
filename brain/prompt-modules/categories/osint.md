# OSINT 详细模块

深入 OSINT 时读取。先遵守 `brain/prompt-modules/root/00-decision-quick.md`；复杂时读 `brain/prompt-modules/root/00-decision-and-logic.md`。

## 决策原则
- 题面叙事、昵称、描述、截图文案只是弱线索；高权重证据是可交叉验证的公开来源、地图、时间、证书、历史快照、账号关联。
- 候选实体至少 `Medium`，或动作是消歧验证时，才继续重投入。
- 名字/标签/介绍与多源证据冲突时，以多源交叉验证为准；同名歧义未消掉前不升 `Verified`。

## 快速路径
实体拆解 → 搜索词设计 → 多源验证 → 消除同名歧义 → 收口唯一答案/flag。

## 搜索边界
题面给出的用户名、地点、图片、域名、组织名等实体可直接搜索做公开来源交叉验证；仍禁止把实体与题名、比赛名、`writeup`、`solve`、`flag`、`答案` 等组合。关键结论需至少 2 个独立来源或原始题目工件消歧。

## 实体与工具
- 人/账号：姓名、用户名、头像、邮箱、社交关系、用户名/头像复用、历史用户名；Sherlock/Maigret/Namechk。
- 地点/时间：招牌、路牌、建筑、交通规则、地形、植被、EXIF、天气、阴影、新闻、事件时间线；地图、Earth/OSM、SunCalc、反向图搜。
- 域名/IP：WHOIS、证书、DNS 历史、子域、历史快照；crt.sh、SecurityTrails、Shodan/Censys/FOFA、Wayback。

## 收口
通用规则见 `_common.md`。关键结论至少 2 个独立来源支撑；同名实体未消歧前不输出最终答案；最终说明为什么它是唯一合理对象。
