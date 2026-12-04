'use strict';
// 服务端源码分片,按此顺序加载。分片不是独立模块:它们像同一页面里的多个 <script>,
// 共享同一个顶层作用域(一个分片里的 const / function 后面的分片直接可用),所以顺序有意义,
// 顶层代码只能调用前面分片里的声明;函数体内部的引用不受顺序限制。
const fs = require('fs');
const path = require('path');
const PARTS = ['core.js', 'paths.js', 'zcclient.js', 'remote-executor.js', 'indexer.js', 'flags.js', 'sessions.js', 'queue.js', 'preparation.js', 'dispatch.js', 'reconcile.js', 'http.js', 'routes-challenges.js', 'task-observation.js', 'routes-preparation.js', 'routes-source.js', 'browser-linker.js', 'routes-uploads.js', 'routes-settings.js', 'quiz.js', 'boot.js'];
const partFile = (root, name) => path.join(root, 'server', name);
// 整份源码拼成一个字符串:只给按旧单文件方式取源码的性能探针用
const source = root => PARTS.map(name => fs.readFileSync(partFile(root, name), 'utf8')).join('\n');
module.exports = { PARTS, partFile, source };
