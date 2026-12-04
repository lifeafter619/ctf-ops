#!/usr/bin/env node
// ============================================================================
// CTF 控制台 —— zcode 调度台（零 npm 依赖，Node ≥ 24）
// 设计文档: docs/console-design.md   协议细节: docs/zcode-integration.md
// 启动: node console.js   → http://0.0.0.0:7891
// ============================================================================
// 本文件只是入口:逻辑在 server/ 下按职责分片(清单与加载顺序见 server/parts.cjs)。
'use strict';
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('需要 Node.js 24 或更高版本，请更新 Node.js 后重新打开终端。');
  process.exit(1);
}
const fs = require('fs');
const vm = require('vm');
const { PARTS, partFile } = require('./server/parts.cjs');
// 分片共享顶层作用域,按顺序各自作为一段脚本执行(报错栈指向具体分片的文件和行)。
// 脚本没有模块包装,require / __dirname 由这里提供;__dirname 即仓库根目录。
globalThis.require = require;
globalThis.__dirname = __dirname;
for (const name of PARTS) {
  const file = partFile(__dirname, name);
  new vm.Script(fs.readFileSync(file, 'utf8'), { filename: file }).runInThisContext();
}
