'use strict';
// console.html 用普通的 <link> / <script src> 引用 web/ 下的样式和脚本;发给浏览器前在这里内联成一个文档:
// 页面仍是一次请求,不需要为静态文件另开免令牌路由。脚本各自成段并带 sourceURL,开发者工具里按文件显示。
const fs = require('fs');
const path = require('path');
const REF = /<link rel="stylesheet" href="(web\/[\w.-]+\.css)">|<script src="(web\/[\w.-]+\.js)"><\/script>/g;
const pageFile = root => path.join(root, 'console.html');
// 页面及其引用的全部文件(用于按修改时间缓存)
const pageFiles = root => [pageFile(root), ...[...fs.readFileSync(pageFile(root), 'utf8').matchAll(REF)].map(m => path.join(root, m[1] || m[2]))];
const renderPage = root => fs.readFileSync(pageFile(root), 'utf8').replace(REF, (tag, css, js) => css
  ? '<style>\n' + fs.readFileSync(path.join(root, css), 'utf8') + '</style>'
  : '<script>\n' + fs.readFileSync(path.join(root, js), 'utf8') + '//# sourceURL=' + js + '\n</script>');
module.exports = { renderPage, pageFiles };
