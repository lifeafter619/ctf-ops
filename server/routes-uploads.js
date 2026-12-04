'use strict';
// 路由:附件上传(断点续传与旧协议)、派发/停止/续喂
function uploadDestination(c, rawName) {
  let name = sanitizeFileName(rawName);
  name = c.attachments.find(a => a.origName.toLowerCase() === name.toLowerCase())?.origName || name;
  if (/^(meta\.json|session\.log|agents\.md|\.?ctf-ops-owner)$/i.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))
    throw httpError(400, '文件名为系统保留名称，请改名后上传');
  if (executorIdOf(c) !== 'local') remoteSafeName(name);
  checkedTaskDir(c, true);
  const disk = checkedTaskWrite(c, name);
  const onDisk = fs.existsSync(disk) && path.basename(fs.realpathSync.native(disk));
  if (onDisk && onDisk.toLowerCase() !== name.toLowerCase()) throw httpError(400, '文件名指向已有的其他文件，请改名后上传');
  return { name, disk };
}
function uploadAllowed(c) {
  if (uploadCleanups.has(c.id)) throw httpError(409, '正在清理已取消的远端附件，请稍后重试');
  if (preparationChecks.has(c.id) || (c.preparation && turnActive(c)) || dispatches.has(c.id) || starting.has(c.id) || c.status === 'queued') throw httpError(409, '派发或排队中，请初始化完成后上传');
  if (artifactPulls.has(c.id)) throw httpError(409, '正在回收远程产物，请稍后重试上传');
  if (uploads.has(c.id) && !resumableGroups.has(c.id)) throw httpError(409, '旧版附件上传进行中，请稍后重试');
}
const cleanupRoute = ex => JSON.stringify([ex.cfg.host, ex.cfg.user, ex.cfg.port ?? 22, ex.cfg.remoteRoot, ex.cfg.keyPath || '']);
let cleaningUploads = false;
async function cleanupCancelledUploads() {
  if (cleaningUploads) return;
  cleaningUploads = true;
  try {
    uploadStore.load();
    for (const s of uploadStore.sessions.values()) {
      if (!s.cancelled || !s.cleanup) continue;
      if (uploads.has(s.owner) || uploadStore.pending(s.owner).length) continue;
      const c = challengeById(s.owner);
      if (dispatches.has(s.owner) || artifactPulls.has(s.owner) || (c && (turnActive(c) || c.status === 'queued'))) continue;
      const ex = remoteExecutors.get(s.cleanup.executor);
      if (!ex || ex.down || ex.stopped || cleanupRoute(ex) !== s.cleanup.route) continue;
      uploadCleanups.add(s.owner);
      try {
        await ex.cancelUpload({ id: s.owner, dir: s.cleanup.dir, executor: ex.id, engine: 'zcode' }, s);
        uploadStore.cancel(s);
      } catch (e) { logFailure('远端临时附件清理待重试', e); }
      finally { uploadCleanups.delete(s.owner); }
    }
  } finally { cleaningUploads = false; }
}
setInterval(() => cleanupCancelledUploads().catch(e => logFailure('临时附件清理失败', e)), 60000);
const uploadReply = s => ({ id: s.id, name: s.name, size: s.size, offset: s.offset, chunkSize: CHUNK_SIZE, done: !!s.done });
async function withResumableUpload(c, s, action) {
  uploadAllowed(c);
  if (s.dir !== checkedTaskDir(c)) throw httpError(409, '附件目录已变化');
  if (resumableActive.has(s.id)) throw httpError(409, '该附件正在处理，请稍后重试');
  if (resumableActive.size + uploads.size - resumableGroups.size >= 16) throw httpError(503, '附件上传繁忙，请稍后重试');
  let group = resumableGroups.get(c.id);
  if (!group) {
    group = { count: 0 };
    uploads.set(c.id, new Promise(resolve => group.release = resolve));
    resumableGroups.set(c.id, group);
    uploadProgress.set(c.id, { data: { items: [] }, items: new Map(), sentAt: 0 });
  }
  group.count++; resumableActive.add(s.id);
  const progress = uploadProgress.get(c.id);
  progress.items.set(s.name, { name: s.name });
  try { return await action(); }
  finally {
    resumableActive.delete(s.id); progress.items.delete(s.name);
    if (--group.count === 0) {
      resumableGroups.delete(c.id); uploads.delete(c.id); group.release(); uploadProgress.delete(c.id);
      sseSend({ type: 'upload', challengeId: c.id, data: null });
      Promise.resolve().then(() => autoWriteup(c));
    } else {
      progress.data = { items: [...progress.items.values()] };
      sseSend({ type: 'upload', challengeId: c.id, data: progress.data });
    }
  }
}
route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/uploads$/, async (req, res, m) => {
  const input = await readJsonBody(req);
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  uploadAllowed(c);
  // 执行器用不了(新存的配置尚未启用、引擎已暂停)就在建立任何上传状态之前拒绝:否则文件落了盘却完成不了,题卡被未完成上传一直锁住
  if (executorIdOf(c) !== 'local') resolveExecutor(c);
  const { name } = uploadDestination(c, input.name);
  const s = uploadStore.init(c.id, { ...input, name }, checkedTaskDir(c), maxUploadBytes());
  sseSend({ type: 'refresh' }); json(res, 200, { upload: uploadReply(s) });
});
route('GET', /^\/api\/challenges\/(c_[0-9a-f]+)\/uploads\/([0-9a-f]{64})$/, (req, res, m) => {
  json(res, 200, { upload: uploadReply(uploadStore.get(m[1], m[2])) });
});
route('PUT', /^\/api\/challenges\/(c_[0-9a-f]+)\/uploads\/([0-9a-f]{64})$/, async (req, res, m, urlObj) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const s = uploadStore.get(c.id, m[2]), offset = Number(urlObj.searchParams.get('offset'));
  if (Number(req.headers['content-length']) > CHUNK_SIZE) throw httpError(413, '附件分块超过上限');
  await withResumableUpload(c, s, async () => {
    updateUpload(c, 'receiving', s.offset, s.size, s.name);
    req.setTimeout(120000, () => req.destroy(new Error('附件上传连续 2 分钟没有进展')));
    try { await uploadStore.chunk(s, offset, req); } finally { req.setTimeout(0); }
    if (!checkToken(req, urlObj)) throw httpError(401, '未授权：token 已失效');
    json(res, 200, { upload: uploadReply(s) });
  });
});
route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/uploads\/([0-9a-f]{64})\/complete$/, async (req, res, m, urlObj) => {
  await readJsonBody(req);
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const s = uploadStore.get(c.id, m[2]);
  await withResumableUpload(c, s, async () => {
    if (executorIdOf(c) !== 'local') resolveExecutor(c);
    const { disk } = uploadDestination(c, s.name);
    updateUpload(c, 'hashing', 0, s.size, s.name);
    const authorized = () => { if (!checkToken(req, urlObj)) throw httpError(401, '未授权：token 已失效'); };
    await uploadStore.install(s, disk, true, authorized);
    const entry = { origName: s.name, diskPath: path.relative(ROOT, disk), size: s.size, signature: preparationFileSignature(disk), sha256: s.sha256 };
    const prior = c.attachments.find(a => a.origName.toLowerCase() === s.name.toLowerCase());
    if (prior) Object.assign(prior, entry); else c.attachments.push(entry);
    // 内容重复检测(2026-11 实战:浏览器重复下载产生 "GhostPlatoon (1).zip" 这类脏副本):
    // 同名覆盖不算重复；复用校验过的 hash，仅在旧附件变化后重算，超过 512MB 跳过重复提示。
    let duplicateOf = '';
    if (!prior && s.size <= 512 * 1048576) {
      const sameSize = c.attachments.filter(a => a !== entry && a.size === s.size);
      if (sameSize.length) {
        const newHex = entry.sha256;
        for (const a of sameSize) {
          try {
            const file = checkedTaskFile(c, path.resolve(ROOT, a.diskPath)), signature = preparationFileSignature(file);
            if (!a.sha256 || a.signature !== signature) {
              const hash = crypto.createHash('sha256');
              for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
              if (signature !== preparationFileSignature(file)) continue;
              a.sha256 = hash.digest('hex'); a.signature = signature;
            }
            if (a.sha256 === newHex) { duplicateOf = a.origName; break; }
          } catch {}
        }
      }
    }
    invalidatePreparation(c);
    mirrorMeta(c);
    if (!store._save('challenges.json', store.challenges)) throw httpError(507, '附件已保存，清单保存失败，请重试');
    authorized();
    const ex = executorIdOf(c) === 'local' ? null : resolveExecutor(c);
    if (ex?.engineOf(c) === 'zcode') {
      try {
        updateUpload(c, 'waiting', 0, 0, s.name);
        await ex.prepareWorkspace(c, [s.name], s.sha256);
        delete c.attachmentSyncError;
      } catch (e) {
        c.attachmentSyncError = String(e.message || e).slice(0, 500);
        throw httpError(502, '附件已保存在本机，可继续同步远端：' + c.attachmentSyncError);
      } finally { mirrorMeta(c); saveChallenges(); }
    }
    uploadStore.finish(s);
    json(res, 200, { ok: true, remote: !!ex, attachments: c.attachments, ...(duplicateOf ? { duplicateOf } : {}) });
  });
  sseSend({ type: 'refresh' });
});
route('DELETE', /^\/api\/challenges\/(c_[0-9a-f]+)\/uploads\/([0-9a-f]{64})$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const s = uploadStore.get(c.id, m[2]);
  await withResumableUpload(c, s, async () => {
    // 取消永远放行:执行器不可用时没有远端可清,只释放本机题卡
    const ex = remoteExecutors.get(executorIdOf(c));
    let remoteCleanupPending = false;
    if (s.sha256 && !s.done && ex?.cancelUpload) {
      try { await ex.cancelUpload(c, s); }
      catch {
        uploadStore.deferCancel(s, { executor: ex.id, dir: c.dir, route: cleanupRoute(ex) });
        remoteCleanupPending = true;
      }
    }
    if (!remoteCleanupPending) uploadStore.cancel(s);
    json(res, 200, { ok: true, remoteCleanupPending });
  });
  sseSend({ type: 'refresh' });
});

// 附件上传(流式落盘，保留旧客户端兼容)
route('PUT', /^\/api\/challenges\/(c_[0-9a-f]+)\/attachments$/, async (req, res, m, urlObj) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  if (preparationChecks.has(c.id) || (c.preparation && turnActive(c)) || dispatches.has(c.id) || starting.has(c.id) || c.status === 'queued') throw httpError(409, '派发、附件同步或排队中，请初始化完成后上传');
  if (hasPendingUploads(c)) throw httpError(409, '本题附件仍在上传，请等待完成');
  if (resumableActive.size + uploads.size - resumableGroups.size >= 16) { res.setHeader('Connection', 'close'); throw httpError(503, '附件上传繁忙，请稍后重试'); }
  const ex = executorIdOf(c) === 'local' ? null : resolveExecutor(c);
  if (ex) assertRemoteSessionRoute(c, ex.cfg);
  const queryName = urlObj.searchParams.get('name');
  let rawName = queryName;
  if (rawName == null) {
    try { rawName = decodeURIComponent(String(req.headers['x-file-name'] || '')); }
    catch { throw httpError(400, '文件名编码非法'); }
  }
  if (!rawName) throw httpError(400, '文件名必填');
  const { name, disk } = uploadDestination(c, rawName);
  const limit = maxUploadBytes();
  if (Number(req.headers['content-length']) > limit) { res.setHeader('Connection', 'close'); throw httpError(413, `附件超过上限 ${Math.round(limit / 1048576)}MB`); }
  const dir = checkedTaskDir(c, true);
  const temporary = path.join(dir, '.upload-' + rid(12) + '.tmp');
  const priorPull = artifactPulls.get(c.id);
  let releaseUpload;
  uploads.set(c.id, new Promise(resolve => releaseUpload = resolve));
  const contentLength = Number(req.headers['content-length']) || 0;
  uploadProgress.set(c.id, { data: { name }, sentAt: 0 });
  updateUpload(c, 'receiving', 0, contentLength);
  // JSON 请求体有 2MB 上限,附件走流式落盘必须单独计量,否则持有 token 者能把磁盘写满。
  // 超限后停止落盘但把请求体读干净:直接 destroy 会让 413 送不到客户端
  let received = 0, over = false;
  const contentHash = crypto.createHash('sha256');
  const meter = new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length;
      if (received > limit) { over = true; callback(null, Buffer.alloc(0)); return; }
      contentHash.update(chunk);
      updateUpload(c, 'receiving', received, contentLength);
      callback(null, chunk);
    },
  });
  try {
    req.setTimeout(120000, () => req.destroy(new Error('附件上传连续 2 分钟没有进展')));
    try { await pipeline(req, meter, fs.createWriteStream(temporary, { flags: 'wx' })); }
    finally { req.setTimeout(0); }
    if (over) throw httpError(413, `附件超过上限 ${Math.round(limit / 1048576)}MB`);
    if (!checkToken(req, urlObj)) throw httpError(401, '未授权：token 已失效');
    checkedTaskWrite(c, name);
    fs.renameSync(temporary, disk);
    const existing = c.attachments.find(a => a.origName.toLowerCase() === name.toLowerCase());
    const entry = { origName: name, diskPath: path.relative(ROOT, disk), size: received, signature: preparationFileSignature(disk), sha256: contentHash.digest('hex') };
    if (existing) Object.assign(existing, entry); else c.attachments.push(entry);
    invalidatePreparation(c);
    mirrorMeta(c);
    if (!store._save('challenges.json', store.challenges)) { saveChallenges(); throw httpError(507, '附件已保存，清单保存失败，请重试'); }
    if (ex?.engineOf(c) === 'zcode') {
      try {
        updateUpload(c, 'waiting');
        if (priorPull) await priorPull;
        await ex.prepareWorkspace(c, [name]);
        delete c.attachmentSyncError;
      } catch (error) {
        c.attachmentSyncError = String(error.message || error).slice(0, 500);
        throw httpError(502, '附件已保存在本机，远程同步失败：' + c.attachmentSyncError);
      } finally { mirrorMeta(c); saveChallenges(); }
    }
    json(res, 200, { ok: true, remote: ex?.engineOf(c) === 'zcode', attachments: c.attachments });
  } finally {
    try { fs.unlinkSync(temporary); } catch {}
    uploads.delete(c.id); releaseUpload();
    uploadProgress.delete(c.id);
    sseSend({ type: 'upload', challengeId: c.id, data: null });
    Promise.resolve().then(() => autoWriteup(c)); // Run after a successful upload updates the attachment list.
    sseSend({ type: 'refresh' });
  }
});

route('DELETE', /^\/api\/challenges\/(c_[0-9a-f]+)\/attachments\/(\d+)$/, async (req, res, m, urlObj) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const idx = Number(m[2]);
  if (hasPendingUploads(c)) throw httpError(409, '附件上传进行中，请稍后删除');
  if (preparationChecks.has(c.id) || (c.preparation && turnActive(c)) || dispatches.has(c.id) || starting.has(c.id) || c.status === 'queued') throw httpError(409, '派发、附件同步或排队中，请结束后删除附件');
  const a = c.attachments[idx];
  if (!a) throw httpError(404, '附件不存在');
  if (urlObj.searchParams.has('name') && urlObj.searchParams.get('name') !== a.origName) throw httpError(409, '附件列表已变化，请刷新后重试');
  const disk = path.resolve(ROOT, a.diskPath);
  try { checkedTaskFile(c, disk); } catch (e) { if (e.status !== 404 && e.code !== 'ENOENT') throw e; }
  const prior = c.attachments, approval = c.approval;
  c.attachments = prior.filter((_, i) => i !== idx); invalidatePreparation(c);
  if (!store._save('challenges.json', store.challenges)) { c.attachments = prior; c.approval = approval; throw httpError(507, '删除清单保存失败，附件已保留'); }
  try { fs.unlinkSync(disk); } catch (e) {
    if (e.code !== 'ENOENT') { c.attachments = prior; c.approval = approval; saveChallenges(); throw httpError(500, '附件删除失败: ' + e.message); }
  }
  mirrorMeta(c);
  sseSend({ type: 'refresh' });
  json(res, 200, { ok: true, attachments: c.attachments });
});

route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/dispatch$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const body = await readJsonBody(req);
  if (challengeById(c.id) !== c) throw httpError(404, '题目已删除');
  if (preparationChecks.has(c.id)) throw httpError(409, '材料审批进行中');
  if (c.preparation && (body.executor !== undefined || body.engine !== undefined)) throw httpError(409, '请先编辑执行位置并重新审批');
  assertDispatchable(c); // Before the executor switch below, which discards the current session.
  releaseExecutorSession(c, applyExecutorSelection(c, validateExecutorSelection(c, body)));
  saveChallenges();
  const r = await dispatchChallenge(c, !!(body && body.force));
  json(res, 200, r);
});

route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/stop$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const body = await readJsonBody(req);
  if (body.note !== undefined && typeof body.note !== 'string') throw httpError(400, 'note 需为字符串');
  await stopChallenge(c, body.note);
  json(res, 200, { ok: true });
});

route('POST', /^\/api\/challenges\/(c_[0-9a-f]+)\/message$/, async (req, res, m) => {
  const c = challengeById(m[1]); if (!c) throw httpError(404, '题目不存在');
  const body = await readJsonBody(req);
  if (challengeById(c.id) !== c) throw httpError(404, '题目已删除');
  if (preparationChecks.has(c.id)) throw httpError(409, '材料审批进行中');
  const text = String(body.text || '').trim();
  if (!text) throw httpError(400, '内容为空');
  await feedChallenge(c, text);
  json(res, 200, { ok: true });
});
