'use strict';
const { randomUUID } = require('node:crypto');

// Keep dispatch inside the desktop host, which owns both the live UI and account providers.
class DesktopClient {
  constructor({ port = 9231, onNotification = () => {}, onClose = () => {},
    targetMatches = t => t.type === 'page' && /^file:/i.test(t.url) && /(?:app\.asar|Zcode).*renderer/i.test(t.url),
    installBridge = installDesktopBridge } = {}) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid desktop port');
    this.port = port; this.onNotification = onNotification; this.onClose = onClose;
    this.targetMatches = targetMatches; this.installBridge = installBridge;
    this.pending = new Map(); this.workspaces = new Map(); this.aliases = new Map(); this.subscribed = new Set(); this.serial = 0;
    this.binding = 'ctfOps_' + randomUUID().replaceAll('-', '');
  }
  async connect() {
    const response = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error('zcode desktop debugger is unavailable');
    const targets = await response.json();
    const matching = targets.filter(this.targetMatches);
    if (matching.length > 1) throw new Error('Multiple matching desktop windows; cannot choose an account safely');
    const target = matching[0];
    if (!target) throw new Error('Desktop window is not ready');
    const url = new URL(target.webSocketDebuggerUrl);
    if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('Desktop debugger must be local');
    this.socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.socket.close(); reject(new Error('Desktop connection timed out')); }, 5000);
      this.socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      this.socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Desktop connection failed')); }, { once: true });
    });
    this.socket.addEventListener('message', event => this.receive(event.data));
    this.socket.addEventListener('close', () => {
      clearInterval(this.heartbeat);
      for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(Object.assign(new Error('zcode desktop disconnected'), { code: 'PROC_DOWN' })); }
      this.pending.clear(); this.subscribed.clear(); this.onClose();
    });
    await this.call('Runtime.enable');
    await this.call('Runtime.addBinding', { name: this.binding });
    await this.evaluate(`(${this.installBridge.toString()})(${JSON.stringify(this.binding)})`);
    this.startHeartbeat();
    return this;
  }
  // One slow renderer frame must not tear down every native session: any CDP traffic proves liveness,
  // and the connection closes only after three consecutive silent intervals with failed heartbeats.
  startHeartbeat() {
    let missed = 0;
    this.heartbeat = setInterval(() => {
      if (this.alive) missed = 0;
      this.alive = false;
      this.evaluate(`globalThis.__ctfOpsDesktopClients?.get(${JSON.stringify(this.binding)})?.touch() === true`, 5000)
        .then(present => { missed = 0; if (!present) this.socket?.close(); }, () => { if (++missed >= 3) this.socket?.close(); });
    }, 30000);
    this.heartbeat.unref();
  }
  receive(raw) {
    this.alive = true;
    let message;
    try { if (typeof raw !== 'string' || raw.length > 16 * 1024 * 1024) return; message = JSON.parse(raw); } catch { return; }
    if (message.method === 'Runtime.executionContextsCleared') {
      // A renderer reload destroys the bridge without necessarily closing its debugger socket.
      this.subscribed.clear(); this.socket?.close();
    } else if (message.id != null) {
      const request = this.pending.get(message.id); if (!request) return;
      this.pending.delete(message.id); clearTimeout(request.timer);
      if (message.error) request.reject(Object.assign(new Error(message.error.message), { code: 'CDP_ERROR', cdpCode: message.error.code }));
      else request.resolve(message.result);
    } else if (message.method === 'Runtime.bindingCalled' && message.params?.name === this.binding) {
      try {
        const event = JSON.parse(message.params.payload);
        if (event && this.workspaces.has(event.params?.sessionId)) {
          event.params.sessionId = this.aliases.get(event.params.sessionId) || event.params.sessionId;
          this.onNotification(event);
        }
      } catch {}
    }
  }
  call(method, params = {}, timeout = 30000) {
    if (this.socket?.readyState !== WebSocket.OPEN) return Promise.reject(Object.assign(new Error('zcode desktop is not connected'), { code: 'PROC_DOWN' }));
    if (this.pending.size >= 128 || this.socket.bufferedAmount > 4 * 1024 * 1024)
      return Promise.reject(Object.assign(new Error('桌面连接繁忙，请稍后重试；本次请求尚未发送'), { code: 'BUSY', status: 503 }));
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      const timer = setTimeout(() => { this.pending.delete(id); reject(Object.assign(new Error(`${method} timed out`), { code: 'TIMEOUT' })); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.socket.send(JSON.stringify({ id, method, params })); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(Object.assign(error, { code: 'WRITE' })); }
    });
  }
  async evaluate(expression, timeout = 30000) {
    const result = await this.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeout);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result?.value;
  }
  async request(method, params = {}, workspace, timeout = 30000) {
    const requestedSessionId = params.sessionId;
    workspace ||= params.workspace || this.workspaces.get(params.sessionId);
    if (!workspace?.workspacePath) throw new Error('Native request has no workspace');
    if (params.sessionId) this.workspaces.set(params.sessionId, workspace);
    if (params.sessionId && workspace.nativeSessionId && workspace.nativeSessionId !== params.sessionId) {
      this.aliases.set(workspace.nativeSessionId, params.sessionId);
      params = { ...params, sessionId: workspace.nativeSessionId };
      this.workspaces.set(params.sessionId, workspace);
    }
    const result = await this.evaluate(`globalThis.__ctfOpsDesktopClients.get(${JSON.stringify(this.binding)}).request(${JSON.stringify({ method, params, workspace })})`, timeout);
    if (result?.result?.session?.sessionId) {
      const resolved = result.result.workspace ? { ...workspace, ...result.result.workspace } : workspace;
      this.workspaces.set(result.result.session.sessionId, resolved);
      if (requestedSessionId) this.workspaces.set(requestedSessionId, resolved);
    }
    if (!result?.error && method === 'session/subscribe') this.subscribed.add(params.sessionId);
    if (!result?.error && method === 'session/unsubscribe') this.subscribed.delete(params.sessionId);
    return result;
  }
  models(workspace) { return this.request('provider/models', {}, workspace); }
  async forget(sessionId) {
    const workspace = this.workspaces.get(sessionId), nativeId = workspace?.nativeSessionId || sessionId;
    try { if (workspace && this.socket?.readyState === WebSocket.OPEN) await this.request('session/unsubscribe', { sessionId }, workspace, 3000); }
    finally {
      this.subscribed.delete(nativeId); this.workspaces.delete(sessionId); this.workspaces.delete(nativeId); this.aliases.delete(nativeId);
    }
  }
  async close() {
    clearInterval(this.heartbeat);
    try {
      if (this.socket?.readyState === WebSocket.OPEN) {
        await this.evaluate(`globalThis.__ctfOpsDesktopClients?.get(${JSON.stringify(this.binding)})?.dispose()`, 1000);
        await this.call('Runtime.removeBinding', { name: this.binding }, 1000);
      }
    } catch {} finally { this.socket?.close(); this.subscribed.clear(); this.workspaces.clear(); this.aliases.clear(); }
  }
}

async function installDesktopBridge(binding) {
  const resource = [...performance.getEntriesByType('resource').map(x => x.name),
    ...Array.from(document.querySelectorAll('script[src],link[href]'), x => x.src || x.href)]
    .find(x => /\/subagentsStore-[^/]+\.js(?:\?|$)/.test(x));
  if (!resource) throw new Error('This zcode version does not expose the native service store');
  const module = await import(resource);
  const store = Object.values(module).find(x => typeof x?.getState === 'function' && Object.hasOwn(x.getState(), 'baseServices'));
  if (!store?.getState().baseServices?.zcodeAgentService) throw new Error('zcode native services are not ready');
  globalThis.__ctfOpsDesktopClients ||= new Map();
  const clients = globalThis.__ctfOpsDesktopClients;
  clients.get(binding)?.dispose();
  const subscriptions = new Map();
  let lease;
  const root = value => typeof value === 'string' ? value.replace(/\/+$/, '') || '/' : '';
  const sameTarget = (target, wanted) => target?.kind === 'ssh' && target.host?.toLowerCase() === wanted.host.toLowerCase()
    && target.username === wanted.username && Number(target.port || 22) === Number(wanted.port || 22);
  const notReady = (message, code = 'REMOTE_PROJECT_NOT_READY') => Object.assign(new Error(message), { code });
  const findRemote = workspace => {
    const matches = Object.values(store.getState().sessionsById).filter(s => {
      if (!s.workspaceIdentity || root(s.workspacePath) !== root(workspace.workspacePath)) return false;
      if (workspace.workspaceIdentity) return s.workspaceIdentity === workspace.workspaceIdentity;
      if (s.target?.kind === 'ssh') return sameTarget(s.target, workspace.remoteTarget);
      return (workspace.remoteHostIds || []).some(id => s.workspaceIdentity === id + ':' + s.workspacePath);
    });
    if (matches.length > 1) throw new Error('多个原生项目具有相同身份，无法确定远程项目');
    return matches[0];
  };
  // The desktop connects a remote project only when its tab is first shown, so an online host can still have no
  // workspace session. Open it with the desktop's own steps (connect host, prepare, connect, bind) instead of asking for a click.
  const openRemote = async workspace => {
    const base = store.getState().baseServices, desktop = globalThis.zcode, wanted = workspace.remoteTarget;
    if (!base.remoteProjectService?.readDirectory || !desktop?.connectRemote || !desktop.bindRemoteWorkspaceSessionContext) return;
    const directory = await base.remoteProjectService.readDirectory();
    const hosts = wanted ? directory.hosts.filter(h => sameTarget(h.target, wanted)) : directory.hosts;
    const entries = directory.entries.filter(e => e.roots?.length === 1 && root(e.roots[0].rootPath) === root(workspace.workspacePath)
      && (workspace.workspaceIdentity ? workspace.workspaceIdentity === e.hostId + ':' + e.roots[0].rootPath : hosts.some(h => h.id === e.hostId)));
    if (entries.length > 1) throw new Error('多个原生项目具有相同身份，无法确定远程项目');
    if (!entries.length) throw notReady(wanted && !hosts.length
      ? `zcode 中没有 SSH 连接 ${wanted.username}@${wanted.host}:${wanted.port || 22}，无法打开远程项目 ${workspace.workspacePath}。请在 zcode 添加该连接，或核对设置里的主机、账号和端口。`
      : `zcode 的这台主机下没有远程项目 ${workspace.workspacePath}。请在 zcode 中把此目录添加为项目，或核对设置里的项目目录。`, 'REMOTE_PROJECT_MISSING');
    let sessionId;
    try {
      const host = await base.remoteProjectService.connectHost(entries[0].hostId);
      const prepared = await base.projectService.prepareSession({ projectId: entries[0].projectId, hostId: host.id });
      const ready = () => { const s = findRemote(prepared); return s?.services?.zcodeAgentService ? s : undefined; };
      if (ready()) return ready();
      const connected = await desktop.connectRemote(host.target);
      if (!connected?.success || !connected.sessionId) throw new Error(connected?.error || '未返回远程会话');
      sessionId = connected.sessionId;
      const bound = await desktop.bindRemoteWorkspaceSessionContext({ remoteSessionId: sessionId,
        workspacePath: prepared.workspacePath, workspaceIdentity: prepared.workspaceIdentity, workspacePurpose: 'project' });
      if (bound?.success === false) throw new Error(bound.error || '绑定项目目录失败');
      for (let i = 0; i < 100; i++) { if (ready()) return ready(); await new Promise(resolve => setTimeout(resolve, 50)); }
      throw new Error('项目会话未在 5 秒内就绪');
    } catch (error) {
      // Release a half-open session the way the desktop does: close it in the host, then drop its dead services from the store.
      if (sessionId) try { await desktop.disposeRemoteSession?.(sessionId); } catch {} finally {
        const stale = store.getState().sessionsById[sessionId];
        store.getState().unregisterSession?.(sessionId);
        try { stale?.dispose?.(); } catch {}
      }
      throw notReady(`zcode 打开远程项目 ${workspace.workspacePath} 失败：${error.message || error}`);
    }
  };
  // Shared by every bridge client in this renderer: one open per project, and one at a time per host, as the desktop does.
  // Hosts queue separately so a connection that never settles cannot hold up the others.
  const opens = globalThis.__ctfOpsRemoteOpens ||= { byKey: new Map() };
  opens.tails ||= new Map();
  const ensureRemote = workspace => {
    const wanted = workspace.remoteTarget;
    const host = wanted ? [wanted.host.toLowerCase(), wanted.username, Number(wanted.port || 22)].join('\n')
      : workspace.workspaceIdentity.slice(0, -root(workspace.workspacePath).length);
    const key = JSON.stringify([workspace.workspaceIdentity || wanted, root(workspace.workspacePath)]);
    let pending = opens.byKey.get(key);
    if (!pending) {
      pending = (opens.tails.get(host) || Promise.resolve()).then(() => findRemote(workspace) || openRemote(workspace));
      const tail = pending.catch(() => {});
      opens.tails.set(host, tail);
      opens.byKey.set(key, pending);
      tail.then(() => { opens.byKey.delete(key); if (opens.tails.get(host) === tail) opens.tails.delete(host); });
    }
    // A cold SSH connect can outlast the caller's timeout; report "still connecting" while the open carries on.
    let timer;
    return Promise.race([pending, new Promise((_, reject) => {
      timer = setTimeout(() => reject(notReady(`远程项目 ${workspace.workspacePath} 仍在连接，请稍后重试。`)), 12000);
    })]).finally(() => clearTimeout(timer));
  };
  const servicesFor = async workspace => {
    if (!workspace.workspaceIdentity && !workspace.remote) return store.getState().baseServices;
    if (!workspace.workspaceIdentity && !workspace.remoteTarget) throw new Error('远程项目缺少原生 workspace identity');
    const remote = findRemote(workspace) || await ensureRemote(workspace);
    if (!remote?.services?.zcodeAgentService) throw notReady('未找到已连接的远程项目：' + workspace.workspacePath + '。请在 zcode 中打开此目录，并核对 SSH 主机、账号和端口。');
    workspace.workspacePath = remote.workspacePath;
    workspace.workspaceIdentity = remote.workspaceIdentity;
    return remote.services;
  };
  const methods = {
    'session/create': 'createSession', 'session/resume': 'resumeSession', 'session/read': 'readSession',
    'session/events': 'readSessionEvents', 'session/list': 'listSessions',
    'session/send': 'sendPrompt', 'session/setModel': 'setModel', 'session/setMode': 'setMode',
    'session/close': 'closeSession', 'session/stop': 'stopSessionRuntime',
    'provider/testModelConnectivity': 'testModelConnectivity', 'session/lifecycle/ensureReady': 'ensureSessionReady',
  };
  clients.set(binding, {
    touch() { clearTimeout(lease); lease = setTimeout(() => clients.get(binding)?.dispose(), 90000); return true; },
    dispose() { clearTimeout(lease); for (const s of subscriptions.values()) s.listener.dispose(); subscriptions.clear(); clients.delete(binding); },
    async request({ method, params, workspace }) {
      this.touch();
      if (method === 'session/unsubscribe') {
        subscriptions.get(params.sessionId)?.listener.dispose(); subscriptions.delete(params.sessionId);
        return { result: {} };
      }
      try {
        const services = await servicesFor(workspace), agent = services.zcodeAgentService;
        const args = { ...workspace, ...params }; delete args.workspace; delete args.workspaceKey;
        delete args.remote; delete args.nativeSessionId; delete args.remoteTarget; delete args.remoteHostIds;
        if (workspace.workspaceIdentity && ['workspace/check', 'session/create'].includes(method)) {
          const projects = await services.projectService.readProjects();
          const matches = projects.filter(p => !p.deleted && p.roots.length === 1 && p.roots[0].rootPath === workspace.workspacePath
            && workspace.workspaceIdentity === p.hostId + ':' + workspace.workspacePath);
          if (matches.length !== 1) throw new Error('无法唯一确定远程项目：' + workspace.workspacePath + '。请在 zcode 中检查该目录所属的项目。');
          // The remote host requires its project ID as well as the workspace identity when reserving a new task.
          args.projectId = matches[0].id;
        }
        if (method === 'provider/models') return { result: await services.modelSelectionService.getView() };
        if (method === 'workspace/check') {
          const view = await services.modelSelectionService.getView();
          const selection = params.model;
          const provider = view.providers?.find(p => p.providerId === selection.providerId);
          const model = provider?.models?.find(m => m.modelId === selection.modelId);
          if (!model) throw new Error(`当前项目不可用模型 ${selection.providerId}/${selection.modelId}；请在 zcode 模型设置中启用该渠道和模型。`);
          const levels = model.config?.optionSpecs?.reasoningLevel?.values;
          const level = selection.options?.reasoningLevel;
          if (!Array.isArray(levels) || !levels.length) throw new Error('无法读取该模型支持的推理等级，检查未完成；请确认 zcode 版本和模型配置。');
          if (!levels.includes(level)) throw new Error(`推理等级 ${level || '未设置'} 不可用；该模型支持：${levels.join('、')}。`);
          return { result: { ok: true, workspaceIdentity: workspace.workspaceIdentity, workspacePath: workspace.workspacePath,
            model: selection, generationTested: false } };
        }
        if (method === 'session/rename') return { result: await services.zcodeTaskService.renameTask({ ...workspace, taskId: params.sessionId, title: params.title }) };
        if (method === 'session/messages') {
          // The installed host's legacy message schema rejects current CLI records; use its desktop history projection.
          const history = await agent.conversationRowsRangeV4({ ...args, limit: args.limit || 200 });
          const messages = history.rows.filter(row => ['userInput', 'assistantText', 'toolCall', 'subagent'].includes(row.kind)).map(row => ({
            info: { id: row.entityId, role: row.kind === 'userInput' ? 'user' : 'assistant',
              ...(row.kind === 'subagent' ? { agent: { id: row.entityId, name: row.subagentType, sessionId: row.childSessionId, status: row.status } } : {}) },
            parts: [row.kind === 'toolCall' ? { ...row, type: 'tool' } : { type: 'text', text: row.kind === 'subagent' ? row.summaryText : row.text }],
          }));
          return { result: { messages, hasMore: history.hasMore } };
        }
        if (method === 'session/subscribe') {
          const prior = subscriptions.get(args.sessionId), refresh = args.refresh;
          delete args.refresh;
          if (prior?.agent === agent && !refresh) return { result: { sessionId: args.sessionId } };
          prior?.listener.dispose();
          let activityAt = 0, timingIncomplete = false;
          const children = new Map();
          const send = (type, payload, child) => globalThis[binding](JSON.stringify({ method: 'session/event', params: {
            type, ...(payload === undefined ? {} : { payload }), sessionId: args.sessionId, ...(child ? { agent: child } : {}),
          } }));
          // The model emits one text delta per token. Each one costs this renderer a serialization and a debugger message,
          // then the console an event, a log append and a page update; with several sessions streaming that is hundreds a second.
          // Deltas of one speech segment are joined and sent at most every 100 ms. The first goes out at once. While events keep
          // arriving a batch leaves on arrival, by elapsed time; the timer only carries the last tokens of a burst, so text never
          // waits on a throttled timer (a hidden window clamps timers to a second or more) for longer than the next event.
          // Every event that is forwarded sends pending text first: order is unchanged.
          // ponytail: the trailing timer runs in the zcode renderer; in a window hidden for minutes Chromium can fire it up to a
          // minute late. Only the last 100 ms of a burst can wait on it, and only until the session's next event. If that ever
          // shows, flush from the console's 30 s heartbeat (touch()).
          const TEXT_WINDOW_MS = 100;
          let batch = null, batchTimer = 0, sentAt = 0;
          const flush = () => {
            clearTimeout(batchTimer); batchTimer = 0;
            if (!batch) return;
            const { payload, child } = batch; batch = null; sentAt = Date.now();
            send('model.streaming', payload, child);
          };
          const forward = (type, payload, child) => { flush(); send(type, payload, child); };
          // An event that is not forwarded still releases text that has waited a full window; it must not end a younger batch,
          // or a runtime that pairs each token with a bookkeeping event would get one message per token again.
          const settle = () => { if (batch && Date.now() - sentAt >= TEXT_WINDOW_MS) flush(); };
          // Tool and reasoning events carry private payloads: they become a signal without content, at most one a second.
          // A subagent's count too (tagged with the child): while it works without text the parent emits nothing.
          const activity = (child, toolTimingUnavailable = false) => {
            if (Date.now() - activityAt < 1000 && !(toolTimingUnavailable && !timingIncomplete)) { settle(); return; }
            if (toolTimingUnavailable) timingIncomplete = true;
            activityAt = Date.now(); forward('activity', toolTimingUnavailable ? { toolTimingUnavailable: true } : undefined, child);
          };
          const toolLifecycle = (event, child) => {
            const p = event.payload, id = p?.toolCallId ?? p?.entityId;
            const stage = event.type === 'tool.updated' ? p?.status ?? p?.kind : event.type.replace(/^tool\./, '');
            const phase = ['started', 'running'].includes(stage) ? 'start' : ['completed', 'failed', 'cancelled'].includes(stage) ? 'end' : null;
            if (!phase || typeof id !== 'string' || !id || id.length > 200) return false;
            forward('tool.lifecycle', { id, name: typeof p.toolName === 'string' ? p.toolName.slice(0, 100) : 'tool', phase }, child);
            return true;
          };
          // ponytail: one batch per subscription. Two sources streaming at once (parent and a subagent, or two subagents)
          // end each other's batch, so their tokens go out one message each, as before batching. Order stays exact.
          // If parallel subagents become common, keep a batch per source and flush all of them in forward().
          const text = (part, child) => {
            const id = part.assistantMessageId ?? part.partId, joinable = typeof part.delta === 'string';
            if (batch && (batch.child !== child || batch.id !== id || !joinable)) flush();
            const payload = { kind: 'text_delta', delta: part.delta, partId: part.partId, assistantMessageId: part.assistantMessageId };
            if (!joinable) { send('model.streaming', payload, child); return; }
            if (batch) batch.payload.delta += part.delta; else batch = { id, child, payload };
            if (Date.now() - sentAt >= TEXT_WINDOW_MS || batch.payload.delta.length > 16384) flush();
            else batchTimer ||= setTimeout(flush, TEXT_WINDOW_MS);
          };
          const watchChild = payload => {
            const id = payload.childSessionId;
            if (payload.source !== 'subagent' || typeof id !== 'string' || !id || id === args.sessionId || children.has(id) || children.size >= 32) return;
            const child = { id: String(payload.agentId || id).slice(0, 200), name: String(payload.agentType || 'subagent').slice(0, 100), sessionId: id };
            try {
              const listener = agent.onDynamicSessionEvent({ ...args, sessionId: id, deliveryKind: 'desktop-continuous' })(message => {
                if (message.type !== 'session.event') return;
                const event = message.event, part = event.payload;
                if (event.type === 'model.streaming' && part?.kind === 'text_delta') text(part, child);
                else if (['turn.started', 'turn.completed', 'turn.failed'].includes(event.type)) forward('agent.status', { status: event.type.slice(5) }, child);
                else if (/^tool\./.test(event.type) && toolLifecycle(event, child)) return;
                else if (event.type === 'model.streaming' || /tool/i.test(event.type)) activity(child, /tool/i.test(event.type));
                else settle();
              });
              children.set(id, listener);
              forward('agent.status', { status: 'started' }, child);
            } catch { forward('agent.status', { status: 'unavailable' }, child); }
          };
          const listener = agent.onDynamicSessionEvent({ ...args, deliveryKind: 'desktop-continuous' })(message => {
            if (message.type !== 'session.event') return;
            const event = message.event;
            // Forward only fields the console reads; envelope metadata would be serialized for every text delta.
            // assistantMessageId starts a fresh console section per speech segment; older runtimes only send partId.
            if (event.type === 'model.streaming' && event.payload?.kind === 'text_delta') { text(event.payload); return; }
            if (event.type === 'tool.updated' && event.payload) watchChild(event.payload);
            if (/^tool\./.test(event.type) && toolLifecycle(event)) return;
            // Mode/model changes from any client invalidate the console's cached settings for this session.
            if (event.type === 'session.updated' && event.payload && ('mode' in event.payload || 'modelSelection' in event.payload)) {
              forward('settings');
              return;
            }
            // Desktop retains the full conversation; the console receives only public output and turn boundaries.
            if (!['turn.started', 'turn.completed', 'turn.failed'].includes(event.type)) {
              if (event.type !== 'model.streaming' && !/tool/i.test(event.type)) settle(); else activity(undefined, /tool/i.test(event.type));
              return;
            }
            timingIncomplete = false;
            forward(event.type, event.payload);
          });
          subscriptions.set(args.sessionId, { agent, flush, listener: { dispose() {
            // Pending text goes out first; a binding that is already gone must not keep the listeners from being released.
            try { flush(); } catch {}
            listener.dispose(); for (const child of children.values()) child.dispose(); children.clear();
          } } });
          return { result: { sessionId: args.sessionId } };
        }
        const name = methods[method];
        if (!name || typeof agent[name] !== 'function') throw new Error(`Unsupported native method: ${method}`);
        const result = await agent[name](args);
        // Text still held in a batch must reach the console before the stop's answer. After the answer the console writes its
        // stop line and may send the next prompt; a late tail would land after that line, or be taken for the new turn's output.
        if (method === 'session/stop') try { subscriptions.get(args.sessionId)?.flush(); } catch {}
        // These callers need settings/status only; serializing history blocks the desktop renderer on long sessions.
        if (['session/create', 'session/resume'].includes(method) || (method === 'session/read' && args.contentProfile === 'index')) {
          return { result: { session: result?.session, workspaceIdentity: workspace.workspaceIdentity,
            workspace: { workspacePath: workspace.workspacePath, workspaceIdentity: workspace.workspaceIdentity },
            settings: { model: { current: result?.settings?.model?.current }, mode: result?.settings?.mode }, runtime: result?.runtime,
            projection: { activeToolCalls: result?.projection?.activeToolCalls, pendingPermissions: result?.projection?.pendingPermissions } } };
        }
        if (['session/setModel', 'session/setMode'].includes(method)) return { result: {} };
        if (method === 'session/events') return { result: { events: result } };
        if (method === 'session/list') return { result: { sessions: result } };
        return { result: result ?? {} };
      } catch (error) { return { error: { code: typeof error.code === 'number' || ['ZCODE_REMOTE_WORKSPACE_DISCONNECTED', 'REMOTE_PROJECT_NOT_READY', 'REMOTE_PROJECT_MISSING'].includes(error.code) ? error.code : -32000, message: error.message || String(error) } }; }
    },
  });
  clients.get(binding).touch();
}

module.exports = { DesktopClient, installDesktopBridge };
