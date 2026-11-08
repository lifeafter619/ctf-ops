'use strict';
const { randomUUID } = require('node:crypto');

// Keep dispatch inside the desktop host, which owns both the live UI and account providers.
class DesktopClient {
  constructor({ port = 9231, onNotification = () => {}, onClose = () => {} } = {}) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid desktop port');
    this.port = port; this.onNotification = onNotification; this.onClose = onClose;
    this.pending = new Map(); this.workspaces = new Map(); this.aliases = new Map(); this.serial = 0;
    this.binding = 'ctfOps_' + randomUUID().replaceAll('-', '');
  }
  async connect() {
    const response = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error('zcode desktop debugger is unavailable');
    const targets = await response.json();
    const target = targets.find(t => t.type === 'page' && /^file:/i.test(t.url) && /(?:app\.asar|Zcode).*renderer/i.test(t.url));
    if (!target) throw new Error('zcode desktop window is not ready');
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
      for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(Object.assign(new Error('zcode desktop disconnected'), { code: 'PROC_DOWN' })); }
      this.pending.clear(); this.onClose();
    });
    await this.call('Runtime.enable');
    await this.call('Runtime.addBinding', { name: this.binding });
    await this.evaluate(`(${installDesktopBridge.toString()})(${JSON.stringify(this.binding)})`);
    return this;
  }
  receive(raw) {
    let message;
    try { if (typeof raw !== 'string' || raw.length > 16 * 1024 * 1024) return; message = JSON.parse(raw); } catch { return; }
    if (message.id != null) {
      const request = this.pending.get(message.id); if (!request) return;
      this.pending.delete(message.id); clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error.message)); else request.resolve(message.result);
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
    if (this.pending.size >= 128) return Promise.reject(new Error('Too many pending desktop requests'));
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
    workspace ||= params.workspace || this.workspaces.get(params.sessionId);
    if (!workspace?.workspacePath) throw new Error('Native request has no workspace');
    if (params.sessionId) this.workspaces.set(params.sessionId, workspace);
    if (params.sessionId && workspace.nativeSessionId && workspace.nativeSessionId !== params.sessionId) {
      this.aliases.set(workspace.nativeSessionId, params.sessionId);
      params = { ...params, sessionId: workspace.nativeSessionId };
      this.workspaces.set(params.sessionId, workspace);
    }
    const result = await this.evaluate(`globalThis.__ctfOpsDesktop.request(${JSON.stringify({ method, params, workspace })})`, timeout);
    if (result?.result?.session?.sessionId) this.workspaces.set(result.result.session.sessionId, workspace);
    return result;
  }
  models(workspace) { return this.request('provider/models', {}, workspace); }
  close() { this.socket?.close(); }
}

async function installDesktopBridge(binding) {
  const resource = [...performance.getEntriesByType('resource').map(x => x.name),
    ...Array.from(document.querySelectorAll('script[src],link[href]'), x => x.src || x.href)]
    .find(x => /\/subagentsStore-[^/]+\.js(?:\?|$)/.test(x));
  if (!resource) throw new Error('This zcode version does not expose the native service store');
  const module = await import(resource);
  const store = Object.values(module).find(x => typeof x?.getState === 'function' && Object.hasOwn(x.getState(), 'baseServices'));
  if (!store?.getState().baseServices?.zcodeAgentService) throw new Error('zcode native services are not ready');
  globalThis.__ctfOpsDesktop?.dispose();
  const subscriptions = new Map();
  const servicesFor = workspace => {
    const state = store.getState();
    if (!workspace.workspaceIdentity && !workspace.remote) return state.baseServices;
    if (typeof workspace.workspaceIdentity !== 'string' || !workspace.workspaceIdentity) throw new Error('远程项目缺少原生 workspace identity');
    const matches = Object.values(state.sessionsById).filter(s => s.workspaceIdentity === workspace.workspaceIdentity && s.workspacePath === workspace.workspacePath);
    if (matches.length > 1) throw new Error('多个原生项目具有相同身份，无法确定远程项目');
    const remote = matches[0];
    if (!remote?.services?.zcodeAgentService) throw new Error('请先在 zcode 打开对应远程项目');
    return remote.services;
  };
  const methods = {
    'session/create': 'createSession', 'session/resume': 'resumeSession', 'session/read': 'readSession',
    'session/events': 'readSessionEvents', 'session/list': 'listSessions',
    'session/send': 'sendPrompt', 'session/setModel': 'setModel', 'session/setMode': 'setMode',
    'session/close': 'closeSession', 'session/stop': 'stopSessionRuntime',
    'provider/testModelConnectivity': 'testModelConnectivity', 'session/lifecycle/ensureReady': 'ensureSessionReady',
  };
  globalThis.__ctfOpsDesktop = {
    dispose() { for (const s of subscriptions.values()) s.dispose(); subscriptions.clear(); },
    async request({ method, params, workspace }) {
      const services = servicesFor(workspace), agent = services.zcodeAgentService;
      const args = { ...workspace, ...params }; delete args.workspace; delete args.workspaceKey;
      delete args.remote; delete args.nativeSessionId;
      try {
        if (method === 'provider/models') return { result: await services.modelSelectionService.getView() };
        if (method === 'session/rename') return { result: await services.zcodeTaskService.renameTask({ ...workspace, taskId: params.sessionId, title: params.title }) };
        if (method === 'session/messages') {
          // The installed host's legacy message schema rejects current CLI records; use its desktop history projection.
          const history = await agent.conversationRowsRangeV4({ ...args, limit: args.limit || 200 });
          const messages = history.rows.filter(row => ['userInput', 'assistantText', 'toolCall'].includes(row.kind)).map(row => ({
            info: { id: row.entityId, role: row.kind === 'userInput' ? 'user' : 'assistant' },
            parts: [row.kind === 'toolCall' ? { ...row, type: 'tool' } : { type: 'text', text: row.text }],
          }));
          return { result: { messages, hasMore: history.hasMore } };
        }
        if (method === 'session/subscribe') {
          subscriptions.get(args.sessionId)?.dispose();
          subscriptions.set(args.sessionId, agent.onDynamicSessionEvent({ ...args, deliveryKind: 'desktop-continuous' })(message => {
            if (message.type !== 'session.event') return;
            const event = message.event;
            // Desktop retains the full conversation; the console receives only public output and turn boundaries.
            if (event.type === 'model.streaming' && event.payload?.kind !== 'text_delta') return;
            if (!['model.streaming', 'turn.started', 'turn.completed', 'turn.failed'].includes(event.type)) return;
            globalThis[binding](JSON.stringify({ method: 'session/event', params: { ...event, sessionId: args.sessionId } }));
          }));
          return { result: { sessionId: args.sessionId } };
        }
        const name = methods[method];
        if (!name || typeof agent[name] !== 'function') throw new Error(`Unsupported native method: ${method}`);
        const result = await agent[name](args);
        if (method === 'session/events') return { result: { events: result } };
        if (method === 'session/list') return { result: { sessions: result } };
        return { result: result ?? {} };
      } catch (error) { return { error: { code: typeof error.code === 'number' ? error.code : -32000, message: error.message || String(error) } }; }
    },
  };
}

module.exports = { DesktopClient, installDesktopBridge };
