#!/usr/bin/env node
'use strict';
// 并行跑全部离线测试。regression-test.cjs 一个文件里的用例只能串行,这里按 CTF_TEST_SHARD 拆成 n 份各起一个进程,
// 其余测试文件各一个进程;总并发最多核数-1。任一进程失败则打印它的完整输出并以 1 退出;单个进程超过 3 分钟按失败处理。
// 用法: node probe/run-tests.cjs [n]      n 默认 min(8, 核数-1)
const { spawn, spawnSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const TIMEOUT_MS = 180000;
const parallelism = Math.max(1, os.availableParallelism() - 1);
const shards = Math.max(1, Math.trunc(Number(process.argv[2])) || Math.min(8, parallelism));
const FILES = ['task-graph-test', 'task-monitor-test', 'submission-journal-test', 'preparation-test', 'browser-linker-test', 'brain-check', 'desktop-client-test', 'remote-cli-test', 'archive-test', 'mcp-test', 'upload-test', 'upload-hash-test', 'launcher-test', 'resume-store-test', 'linux-hosts-test', 'fresh-install-test', 'linker-test', 'linker-check-test', 'provider-test'];
const jobs = [
  ...Array.from({ length: shards }, (_, i) => ({ name: `regression ${i + 1}/${shards}`, file: 'regression-test.cjs', env: { CTF_TEST_SHARD: `${i}/${shards}` } })),
  ...FILES.map(name => ({ name, file: name + '.cjs', env: {} })),
];

function run(job) {
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn(process.execPath, ['--test', '--test-reporter=spec', path.join(__dirname, job.file)],
      { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...job.env }, windowsHide: true });
    let output = '';
    child.stdout.on('data', data => output += data); child.stderr.on('data', data => output += data);
    // Windows 上 kill() 只结束 node --test 本身,它起的测试文件进程会留下来空转:连同子进程一起结束
    const timer = setTimeout(() => {
      output += '\n超过 3 分钟未结束，已终止\n';
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); else child.kill();
    }, TIMEOUT_MS);
    child.on('close', code => {
      clearTimeout(timer);
      const count = label => Number(new RegExp(`^ℹ ${label} (\\d+)`, 'm').exec(output)?.[1] || 0);
      resolve({ ...job, ok: code === 0, ms: Date.now() - started, tests: count('tests'), passed: count('pass'), skipped: count('skipped'), failed: count('fail'), output });
    });
  });
}

(async () => {
  const started = Date.now();
  const results = [], workers = Math.min(parallelism, jobs.length);
  let next = 0;
  // Leave CPU headroom for child processes and the bounded custom-regex checks.
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < jobs.length) {
      const index = next++;
      results[index] = await run(jobs[index]);
    }
  }));
  for (const r of results) console.log(`${r.ok ? '✔' : '✖'} ${r.name.padEnd(22)} ${String(r.tests).padStart(4)} 用例  ${(r.ms / 1000).toFixed(1)}s`);
  const failed = results.filter(r => !r.ok);
  for (const r of failed) console.log(`\n===== ${r.name} 失败 =====\n${r.output}`);
  console.log(`\n共 ${results.reduce((n, r) => n + r.tests, 0)} 用例，${results.reduce((n, r) => n + r.passed, 0)} 通过，${results.reduce((n, r) => n + r.skipped, 0)} 跳过，${failed.length ? failed.length + ' 个进程失败' : '无失败'}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s（最多 ${workers} 个进程并行）`);
  process.exit(failed.length ? 1 : 0);
})();
