'use strict';
// Real streaming HTTP and SSH; isolated fixtures, no model prompts or existing task reads.
// Usage: node probe/upload-load-check.cjs [--remote <executorId>] [--max-size]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { pipeline } = require('node:stream/promises');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(__dirname, 'regression-test.cjs'), 'utf8');
const harness = new Function('require', '__dirname', source.slice(0, source.indexOf("test('operator candidates")) + '\nreturn harness;')(require, __dirname);
const remote = process.argv.includes('--remote'), cleanup = [], owned = [], report = { remote, cases: [] };
const maxSize = process.argv.includes('--max-size');
const app = harness({ after: fn => cleanup.push(fn) });
const prefix = 'ops-upload-check-' + crypto.randomBytes(6).toString('hex');
const quote = value => "'" + String(value).replace(/'/g, "'\\''") + "'";
let ex, base, timer, browser, transferred = 0;
const lag = monitorEventLoopDelay({ resolution: 20 });
const headers = () => ({ Authorization: 'Bearer ' + app.store.config.token });
const hash = async file => { const value = crypto.createHash('sha256'); for await (const chunk of fs.createReadStream(file)) value.update(chunk); return value.digest('hex'); };
const manifests = new Map();
async function upload(c, file, name) {
  let hashes = manifests.get(file);
  if (!hashes) {
    hashes = [];
    for await (const chunk of fs.createReadStream(file, { highWaterMark: 8 * 1048576 })) hashes.push(crypto.createHash('sha256').update(chunk).digest('hex'));
    manifests.set(file, hashes);
  }
  const endpoint = base + `/api/challenges/${c.id}/uploads`;
  const request = async (url, options) => {
    const response = await fetch(url, { ...options, headers: headers() });
    const body = await response.json(); assert.equal(response.status, 200, JSON.stringify(body)); return body;
  };
  const size = fs.statSync(file).size;
  const { upload } = await request(endpoint, { method: 'POST', body: JSON.stringify({ name, size, hashes }) });
  for (let offset = upload.offset; offset < size; offset += upload.chunkSize) {
    await request(endpoint + '/' + upload.id + '?offset=' + offset, { method: 'PUT', duplex: 'half',
      body: fs.createReadStream(file, { start: offset, end: Math.min(size, offset + upload.chunkSize) - 1 }) });
  }
  const result = await request(endpoint + '/' + upload.id + '/complete', { method: 'POST', body: '{}' });
  if (remote) assert.equal(result.remote, true);
}
async function verifyRemote(cards, expected, name) {
  if (!remote) return;
  const code = `import hashlib,json,pathlib,sys\nroot=pathlib.Path(sys.argv[1]).resolve()/"tasks"\nfor item in json.load(sys.stdin):\n p=root/item["dir"]\n assert not p.is_symlink() and p.parent==root and (p/".ctf-ops-owner").read_text()==item["id"]\n f=p/sys.argv[2]\n h=hashlib.sha256()\n with f.open("rb") as stream:\n  while chunk:=stream.read(1048576): h.update(chunk)\n assert h.hexdigest()==sys.argv[3]\n assert (p/"AGENTS.md").is_file()\nprint("verified")`;
  assert.equal((await ex.exec(`python3 -I -c ${quote(code)} ${quote(ex.cfg.remoteRoot)} ${quote(name)} ${quote(expected)}`, 600000,
    JSON.stringify(cards.map(c => ({ id: c.id, dir: c.dir }))))).trim(), 'verified');
}
async function measure(label, count, mib) {
  const file = path.join(app.root, label + '.bin'), fd = fs.openSync(file, 'w');
  fs.ftruncateSync(fd, mib * 1048576); fs.closeSync(fd);
  const expected = await hash(file), cards = [];
  for (let i = 0; i < count; i++) { const c = app.add(prefix + '-' + label + '-' + i); c.executor = remote ? ex.id : 'local'; owned.push(c); cards.push(c); }
  const latencies = [], initialRSS = process.memoryUsage().rss; let peakRSS = initialRSS, polling = false, pollError;
  const started = performance.now(), beforeBytes = transferred;
  timer = setInterval(async () => {
    peakRSS = Math.max(peakRSS, process.memoryUsage().rss);
    if (polling) return; polling = true;
    const at = performance.now();
    try { const response = await fetch(base + '/api/state', { headers: headers() }); assert.equal(response.status, 200); await response.json(); latencies.push(performance.now() - at); }
    catch (error) { pollError = error; }
    finally { polling = false; }
  }, 50);
  try {
    if (maxSize && label === 'large') await browserFile(cards[0], file);
    else await Promise.all(cards.map(c => upload(c, file, 'input.bin')));
  }
  finally { clearInterval(timer); while (polling) await new Promise(resolve => setTimeout(resolve, 5)); }
  if (pollError) throw pollError;
  const seconds = (performance.now() - started) / 1000;
  for (const c of cards) assert.equal(await hash(path.resolve(app.root, c.attachments[0].diskPath)), expected);
  await verifyRemote(cards, expected, maxSize && label === 'large' ? path.basename(file) : 'input.bin');
  latencies.sort((a, b) => a - b);
  report.cases.push({ label, files: count, fileMiB: mib, seconds: +seconds.toFixed(3), totalMiBPerSecond: +(count * mib / seconds).toFixed(2),
    rssGrowthMiB: +((peakRSS - initialRSS) / 1048576).toFixed(2), stateRequests: latencies.length,
    stateP95ms: +(latencies[Math.floor(latencies.length * .95)] || 0).toFixed(2), stateMaxMs: +(latencies.at(-1) || 0).toFixed(2),
    transferredMiB: +((transferred - beforeBytes) / 1048576).toFixed(2), exactBytes: true });
  if (remote) {
    const before = transferred, begin = performance.now();
    await ex.prepareWorkspace(cards[0]);
    assert.equal(transferred, before, 'unchanged files must not be sent again');
    report.cases.at(-1).unchangedCheckSeconds = +((performance.now() - begin) / 1000).toFixed(3);
  }
  console.log(JSON.stringify(report.cases.at(-1)));
}
async function browserFile(c, file) {
  const playwright = require([process.env.PLAYWRIGHT_MODULE, 'playwright', require('node:path').join(require('node:os').homedir(), 'Tools/playwright-mcp/node_modules/playwright')].filter(Boolean).find(target => { try { require(target); return true; } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; return false; } }));
  browser = await playwright.chromium.launch(); const page = await browser.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(token => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', token); }, app.store.config.token);
  await page.goto(base); await page.waitForFunction(() => !!ST);
  await page.evaluate(id => { window.largeUploadDone = false; window.largeUploadId = id; }, c.id);
  await page.evaluate(() => {
    const input = document.createElement('input'); input.type = 'file'; input.id = 'large-file-fixture';
    input.onchange = () => { window.largeUpload = uploadFiles(challengesById.get(window.largeUploadId), input.files)
      .finally(() => { window.largeUploadDone = true; }); };
    document.body.append(input);
  });
  await page.locator('#large-file-fixture').setInputFiles(file);
  await page.waitForFunction(() => window.largeUploadDone, undefined, { timeout: 20 * 60000 });
  assert.equal(await page.evaluate(id => failedUploads.has(id), c.id), false, 'browser large-file upload must succeed');
  assert.equal(c.attachments.length, 1);
  assert.equal(c.attachments[0].size, fs.statSync(file).size);
  assert.deepEqual(errors, []);
  report.browserLargeFile = { fileMiB: fs.statSync(file).size / 1048576, errors };
  await browser.close(); browser = null;
}
async function browserDrop() {
  const playwright = require([process.env.PLAYWRIGHT_MODULE, 'playwright', require('node:path').join(require('node:os').homedir(), 'Tools/playwright-mcp/node_modules/playwright')].filter(Boolean).find(target => { try { require(target); return true; } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; return false; } }));
  browser = await playwright.chromium.launch(); const page = await browser.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(token => { sessionStorage.setItem('ops-contest-asked', '1'); localStorage.setItem('ops-token', token); }, app.store.config.token);
  await page.goto(base); await page.waitForFunction(() => !!ST);
  await page.evaluate(() => {
    window.observedUploadStages = [];
    const node = document.querySelector('#composer .upload-progress');
    if (node) new MutationObserver(() => window.observedUploadStages.push(node.textContent)).observe(node, { childList: true, subtree: true, characterData: true });
  });
  await page.locator('#composer [name=title]').fill(prefix + '-browser');
  if (remote) await page.locator('#composer [name=executor]').selectOption(ex.id);
  const bytes = Buffer.from('Browser drag attachment\n\0binary\xff', 'latin1');
  const dataTransfer = await page.evaluateHandle(values => {
    const transfer = new DataTransfer(); transfer.items.add(new File([new Uint8Array(values)], 'drag.bin')); return transfer;
  }, [...bytes]);
  await page.locator('#composer .dropzone').dispatchEvent('drop', { dataTransfer });
  await page.locator('#composer [name=go]').click();
  await page.waitForFunction(() => !document.querySelector('#composer')._submitting, undefined, { timeout: 120000 });
  const c = app.store.challenges.find(c => c.title === prefix + '-browser');
  assert.ok(c); owned.push(c); assert.equal(c.attachments.length, 1);
  assert.deepEqual(fs.readFileSync(path.resolve(app.root, c.attachments[0].diskPath)), bytes);
  await verifyRemote([c], crypto.createHash('sha256').update(bytes).digest('hex'), 'drag.bin');
  const progressVisible = await page.evaluate(() => window.observedUploadStages.some(text => /远端|远程/.test(text)));
  if (remote) assert.equal(progressVisible, true, 'the actual browser must receive remote progress updates');
  assert.deepEqual(errors, []); report.browserDrop = { selectedRemote: remote, exactBytes: true, progressVisible, errors };
  await browser.close(); browser = null;
}
async function interruptedRemote() {
  const c = app.add(prefix + '-interrupted'); c.executor = ex.id; owned.push(c);
  const file = path.join(app.root, 'interrupted.bin'), fd = fs.openSync(file, 'w');
  fs.ftruncateSync(fd, 64 * 1048576); fs.closeSync(fd);
  const original = ex.transfer.bind(ex), attempts = []; let interrupted = false;
  ex.transfer = async (command, args, ...rest) => {
    if (command === process.execPath && args[2].endsWith('input.bin')) {
      const offset = Number(args[3]); attempts.push(offset);
      if (!interrupted) {
        interrupted = true;
        const limited = [...args];
        limited[1] = "require('node:fs').createReadStream(process.argv[1],{start:Number(process.argv[2]),end:16*1048576-1}).pipe(process.stdout)";
        return original(command, limited, ...rest);
      }
    }
    return original(command, args, ...rest);
  };
  try {
    await upload(c, file, 'input.bin');
    assert.deepEqual(attempts, [0, 16 * 1048576], 'SSH retry must start at the verified remote prefix');
    await verifyRemote([c], await hash(file), 'input.bin');
    report.interruptedRemote = { fileMiB: 64, acceptedPrefixMiB: 16, resentRemainderMiB: 48, attempts, exactBytes: true };
    // Four independent files of one card share two remote slots.
    let active = 0, peak = 0;
    const sync = ex.syncAttachments.bind(ex);
    ex.syncAttachments = async (...args) => { peak = Math.max(peak, ++active); try { return await sync(...args); } finally { active--; } };
    const begin = performance.now();
    try { await Promise.all(Array.from({ length: 4 }, (_, i) => upload(c, file, 'parallel-' + i + '.bin'))); }
    finally { ex.syncAttachments = sync; }
    assert.equal(peak, 2);
    for (let i = 0; i < 4; i++) await verifyRemote([c], await hash(file), 'parallel-' + i + '.bin');
    report.sameCard = { files: 4, fileMiB: 64, remotePeak: peak, seconds: +((performance.now() - begin) / 1000).toFixed(3), exactBytes: true };
    console.log(JSON.stringify({ interruptedRemote: report.interruptedRemote, sameCard: report.sameCard }));
  } finally { ex.transfer = original; }
}
async function run() {
  try {
    if (remote) {
      const executorId = process.argv[process.argv.indexOf('--remote') + 1];
      assert.ok(executorId && !executorId.startsWith('--'), 'Usage: --remote <executorId>');
      const config = JSON.parse(fs.readFileSync(path.join(root, 'data/config.json'), 'utf8'));
      const cfg = (config.executors || []).find(e => e.id === executorId);
      assert.ok(cfg, 'Configured remote executor not found');
      app.store.config.executors = [cfg]; ex = new app.RemoteCliExecutor(cfg); ex.down = false; app.remoteExecutors.set(ex.id, ex);
      const transfer = ex.transfer.bind(ex);
      ex.transfer = async (command, args, ...rest) => {
        if (command === process.execPath) transferred += fs.statSync(args[2]).size - Number(args[3]);
        else if (command === 'tar') for (const name of args.slice(args.indexOf('--') + 1)) transferred += fs.statSync(path.join(args[1], name)).size;
        return transfer(command, args, ...rest);
      };
    }
    fs.copyFileSync(path.join(root, 'console.html'), path.join(app.root, 'console.html'));
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve)); base = 'http://127.0.0.1:' + app.server.address().port;
    lag.enable();
    await browserDrop();
    await measure('parallel', remote ? 4 : 8, maxSize ? 256 : remote ? 64 : 128);
    await measure('large', 1, maxSize ? 4096 : 512);
    if (remote) await interruptedRemote();
    report.eventLoopP99ms = +(lag.percentile(99) / 1e6).toFixed(2);
  } finally {
    clearInterval(timer); lag.disable(); if (browser) await browser.close();
    for (const c of app.store.challenges) if (c.title.startsWith(prefix + '-') && !owned.includes(c)) owned.push(c);
    if (ex && owned.length) {
      const script = `import json,pathlib,shutil,sys\nroot=pathlib.Path(sys.argv[1]).resolve()/"tasks"\nfor item in json.load(sys.stdin):\n p=root/item["dir"]\n assert p.parent==root and p.name.startswith(sys.argv[2]) and not p.is_symlink()\n if p.exists():\n  assert (p/".ctf-ops-owner").read_text()==item["id"]\n  shutil.rmtree(p)\nprint("cleaned")`;
      assert.equal((await ex.exec(`python3 -I -c ${quote(script)} ${quote(ex.cfg.remoteRoot)} ${quote(prefix)}`, 30000,
        JSON.stringify(owned.map(c => ({ id: c.id, dir: c.dir }))))).trim(), 'cleaned');
      report.remoteFixturesRemoved = true;
    }
    ex?.stop(); for (const fn of cleanup.reverse()) await fn();
  }
  const target = path.join(root, 'output', `upload-${remote ? 'remote' : 'local'}-resume${maxSize ? '-max' : ''}-load.json`);
  fs.writeFileSync(target, JSON.stringify(report, null, 2)); console.log(JSON.stringify(report));
}
run().catch(error => { console.error(error); process.exitCode = 1; });
