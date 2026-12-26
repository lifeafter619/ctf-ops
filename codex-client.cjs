'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const RPC_MAX_LINE_CHARS = 8 * 1024 * 1024;
const SESSION_PREFIX = 'cx:';

function resolveCodexCli(explicit) {
  if (explicit) return explicit;
  if (process.env.CTF_OPS_CODEX_CLI) return process.env.CTF_OPS_CODEX_CLI;
  if (process.platform === 'win32') {
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
    for (const dir of dirs) {
      for (const name of ['codex.exe', 'codex.cmd']) {
        const candidate = path.join(dir, name);
        try { if (fs.statSync(candidate).isFile()) return candidate; } catch {}
      }
    }
    return 'codex.cmd';
  }
  return 'codex';
}

function spawnCodexAppServer(cliPath, spawnFn = spawn, extraArgs = []) {
  const args = ['app-server', '--listen', 'stdio://', ...extraArgs];
  const isNodeScript = /\.(?:c|m)?js$/i.test(cliPath);
  const isWinCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(cliPath);
  const opts = { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };
  if (isNodeScript) return spawnFn(process.execPath, [cliPath, ...args], opts);
  if (isWinCmd) {
    // Avoid DEP0190 by passing an explicit cmd.exe invocation without shell: true.
    return spawnFn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cliPath, ...args], opts);
  }
  return spawnFn(cliPath, args, opts);
}

function modeSettings(mode) {
  if (mode === 'plan') return { approvalPolicy: 'on-request', sandbox: 'read-only' };
  if (mode === 'build') return { approvalPolicy: 'on-request', sandbox: 'workspace-write' };
  return { approvalPolicy: 'never', sandbox: 'danger-full-access' };
}

function extractTextFromItem(item) {
  if (!item || typeof item !== 'object') return { role: null, text: '' };
  const t = String(item.type || '');
  if (t === 'userMessage' || t === 'user') {
    const parts = Array.isArray(item.content) ? item.content : [];
    const text = parts.map(p => (p?.type === 'text' ? p.text : p?.text || '')).filter(Boolean).join('');
    return { role: 'user', text: text || (typeof item.text === 'string' ? item.text : '') };
  }
  if (t === 'agentMessage' || t === 'assistant') {
    const text = typeof item.text === 'string' ? item.text
      : Array.isArray(item.content) ? item.content.map(p => p?.text || '').filter(Boolean).join('') : '';
    return { role: 'assistant', text };
  }
  return { role: null, text: '' };
}

function validateSessionId(sid) {
  if (typeof sid !== 'string' || !sid.startsWith(SESSION_PREFIX) || sid.length <= SESSION_PREFIX.length) {
    throw Object.assign(new Error('Invalid Codex session identity'), { code: -32602 });
  }
  return sid.slice(SESSION_PREFIX.length);
}

class DesktopClient {
  constructor({ cliPath, args = [], spawnFn = spawn, onNotification = () => {}, onClose = () => {} } = {}) {
    this.cliPath = cliPath;
    this.extraArgs = args;
    this.spawnFn = spawnFn;
    this.onNotification = onNotification;
    this.onClose = onClose;
    this.proc = null;
    this.pending = new Map();
    this.serial = 0;
    this.buf = '';
    this.closed = false;
    this.workspaces = new Map();
    this.aliases = new Map();
    this.subscribed = new Set();
    this.states = new Map(); // threadId -> { sessionId, workspacePath, selection, modelId, effort, mode, activeTurnId, loaded }
    this.modelCache = null;
    this.modelCacheAt = 0;
  }

  async connect() {
    this.closed = false;
    const cli = resolveCodexCli(this.cliPath);
    const proc = spawnCodexAppServer(cli, this.spawnFn, this.extraArgs);
    this.proc = proc;
    this.buf = '';

    await new Promise((resolve, reject) => {
      const onError = error => reject(Object.assign(new Error(`无法启动 Codex app-server (${cli}): ${error.message}`), { code: 'PROC_DOWN' }));
      proc.once('error', onError);
      proc.once('spawn', () => { proc.removeListener('error', onError); resolve(); });
    });

    const disconnect = reason => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.buf = '';
      for (const req of this.pending.values()) {
        clearTimeout(req.timer);
        req.reject(Object.assign(new Error(reason || 'Codex app-server disconnected'), { code: 'PROC_DOWN' }));
      }
      this.pending.clear();
      this.subscribed.clear();
      if (!this.closed) this.onClose();
    };

    proc.on('error', err => disconnect(err.message));
    proc.on('exit', (code, sig) => disconnect(`Codex app-server exited (code=${code ?? sig ?? 'unknown'})`));
    proc.stdin?.on('error', err => disconnect(err.message));
    proc.stdout?.on('error', err => disconnect(err.message));
    proc.stderr?.on('error', () => {});
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', chunk => {
      if (this.proc !== proc) return;
      this.buf += chunk;
      let pos = 0, nl;
      while ((nl = this.buf.indexOf('\n', pos)) >= 0) {
        if (nl - pos > RPC_MAX_LINE_CHARS) { disconnect('Codex RPC line exceeded limit'); try { proc.kill(); } catch {} return; }
        const line = this.buf.slice(pos, nl);
        pos = nl + 1;
        if (line.trim()) this._handleLine(line);
      }
      this.buf = pos && pos < this.buf.length ? this.buf.slice(pos) : pos ? '' : this.buf;
      if (this.buf.length > RPC_MAX_LINE_CHARS) { disconnect('Codex RPC line exceeded limit'); try { proc.kill(); } catch {} }
    });

    try {
      await this._rpc('initialize', {
        clientInfo: { name: 'ctf-ops-console', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      }, 15000);
      this._notify('initialized');
      await this._fetchModels(true);
    } catch (error) {
      this.closed = true;
      try { proc.kill(); } catch {}
      this.proc = null;
      throw error;
    }
    return this;
  }

  _write(obj) {
    if (!this.proc?.stdin || this.proc.stdin.destroyed || !this.proc.stdin.writable) {
      throw Object.assign(new Error('Codex app-server is not running'), { code: 'PROC_DOWN' });
    }
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  _notify(method, params) {
    const msg = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    try { this._write(msg); } catch {}
  }

  _rpc(method, params = {}, timeout = 30000) {
    if (!this.proc?.stdin || this.proc.stdin.destroyed) {
      return Promise.reject(Object.assign(new Error('Codex app-server is not running'), { code: 'PROC_DOWN' }));
    }
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`Codex ${method} timed out`), { code: 'TIMEOUT' }));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this._write({ jsonrpc: '2.0', id, method, params }); }
      catch (err) { clearTimeout(timer); this.pending.delete(id); reject(Object.assign(err, { code: 'WRITE' })); }
    });
  }

  _handleLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (msg.id !== undefined && msg.method) { this._handleServerRequest(msg); return; }
    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(Object.assign(new Error(msg.error.message || 'Codex RPC error'), { code: msg.error.code || -32000 }));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method) this._handleNotification(msg.method, msg.params || {});
  }

  _handleServerRequest(msg) {
    const p = msg.params || {};
    const approvalMethods = new Set([
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
      'execCommandApproval',
      'applyPatchApproval',
      'item/permissions/requestApproval',
    ]);
    if (approvalMethods.has(msg.method)) {
      const tid = p.threadId || p.conversationId;
      const state = tid ? this.states.get(tid) : null;
      const decision = (!state || state.mode === 'yolo') ? 'accept' : 'decline';
      try { this._write({ jsonrpc: '2.0', id: msg.id, result: { decision } }); } catch {}
      return;
    }
    try { this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unsupported client request' } }); } catch {}
  }

  _emit(threadId, type, payload = {}) {
    if (!threadId) return;
    const sid = SESSION_PREFIX + threadId;
    if (!this.subscribed.has(sid)) return;
    this.onNotification({ method: 'session/event', params: { sessionId: sid, type, payload } });
  }

  _handleNotification(method, params) {
    const threadId = params.threadId || params.turn?.threadId || params.thread?.id;
    const state = threadId ? this.states.get(threadId) : null;
    if (method === 'turn/started') {
      if (state) state.activeTurnId = params.turn?.id || params.turnId || state.activeTurnId || true;
      this._emit(threadId, 'turn.started', {});
      this._emit(threadId, 'activity', {});
      return;
    }
    if (method === 'item/agentMessage/delta') {
      if (typeof params.delta === 'string' && params.delta) {
        this._emit(threadId, 'model.streaming', { kind: 'text_delta', delta: params.delta, assistantMessageId: params.itemId });
        this._emit(threadId, 'activity', {});
      }
      return;
    }
    if (method === 'item/commandExecution/outputDelta') {
      if (typeof params.delta === 'string' && params.delta) {
        this._emit(threadId, 'model.streaming', { kind: 'text_delta', delta: params.delta, assistantMessageId: params.itemId });
        this._emit(threadId, 'activity', {});
      }
      return;
    }
    if (method === 'turn/completed') {
      if (state) state.activeTurnId = null;
      const status = params.turn?.status || params.status || 'completed';
      if (status === 'failed') {
        this._emit(threadId, 'turn.failed', { message: params.turn?.error?.message || params.error?.message || 'Codex turn failed' });
      } else {
        this._emit(threadId, 'turn.completed', { status });
      }
      return;
    }
    if (method === 'error') {
      this._emit(threadId, 'error', { message: params.error?.message || params.message || 'Codex error' });
    }
  }

  async _fetchModels(force = false) {
    if (!force && this.modelCache && Date.now() - this.modelCacheAt < 60000) return this.modelCache;
    const res = await this._rpc('model/list', {}, 15000);
    const data = Array.isArray(res?.data) ? res.data.filter(m => !m.hidden && (m.id || m.model)) : [];
    this.modelCache = data;
    this.modelCacheAt = Date.now();
    return data;
  }

  async _resolveModel(selection) {
    if (!selection || (selection.providerId === 'codex' && (!selection.modelId || selection.modelId === 'default'))) {
      return { modelId: null, effort: selection?.options?.reasoningLevel || selection?.reasoningLevel || null, selection: { providerId: 'codex', modelId: 'default' } };
    }
    if (selection.providerId && selection.providerId !== 'codex') {
      throw Object.assign(new Error('Select a Codex model for Codex App'), { code: -32602 });
    }
    const list = await this._fetchModels();
    const found = list.find(m => (m.id || m.model) === selection.modelId);
    if (!found) throw Object.assign(new Error(`Codex model unavailable: ${selection.modelId}`), { code: -32602 });
    const wantedEffort = selection.options?.reasoningLevel || selection.reasoningLevel || null;
    const supported = (found.supportedReasoningEfforts || []).map(e => e.reasoningEffort).filter(Boolean);
    const effort = wantedEffort && supported.includes(wantedEffort) ? wantedEffort : (supported.includes('high') ? 'high' : supported[0] || null);
    return {
      modelId: found.id || found.model,
      effort,
      selection: { providerId: 'codex', modelId: found.id || found.model, ...(effort ? { reasoningLevel: effort } : {}) },
    };
  }

  _stateFor(sid, workspace) {
    const threadId = validateSessionId(sid);
    let state = this.states.get(threadId);
    if (!state) {
      state = { sessionId: sid, workspacePath: workspace?.workspacePath || '', selection: { providerId: 'codex', modelId: 'default' }, modelId: null, effort: null, mode: 'yolo', activeTurnId: null, loaded: false };
      this.states.set(threadId, state);
    } else if (workspace?.workspacePath && !state.workspacePath) {
      state.workspacePath = workspace.workspacePath;
    }
    return { threadId, state };
  }

  async _ensureLoaded(threadId, state) {
    if (state.loaded) return;
    const { approvalPolicy, sandbox } = modeSettings(state.mode);
    try {
      await this._rpc('thread/resume', {
        threadId,
        ...(state.workspacePath ? { cwd: state.workspacePath } : {}),
        ...(state.modelId ? { model: state.modelId } : {}),
        approvalPolicy,
        sandbox,
      }, 15000);
      state.loaded = true;
    } catch (error) {
      if (/already loaded/i.test(error.message || '')) { state.loaded = true; return; }
      throw error;
    }
  }

  models(workspace) { return this.request('provider/models', {}, workspace); }

  async request(method, params = {}, workspace, timeout = 30000) {
    workspace ||= params.workspace || this.workspaces.get(params.sessionId);
    if (!workspace || workspace.remote || workspace.workspaceIdentity || !path.isAbsolute(workspace.workspacePath)) {
      throw new Error('Codex App requires a local workspace with an absolute path');
    }
    try {
      if (method === 'provider/models' || method === 'model/list') {
        const list = await this._fetchModels();
        return {
          result: {
            providers: [{
              providerId: 'codex',
              providerName: 'Codex App',
              models: [
                { modelId: 'default', modelName: 'Codex 默认模型', config: { optionSpecs: { reasoningLevel: { values: ['low', 'medium', 'high', 'xhigh'] } } } },
                ...list.map(m => ({
                  modelId: m.id || m.model,
                  modelName: m.displayName || m.id || m.model,
                  config: {
                    optionSpecs: {
                      reasoningLevel: {
                        values: (m.supportedReasoningEfforts || []).map(e => e.reasoningEffort).filter(Boolean),
                      },
                    },
                  },
                })),
              ],
            }],
          },
        };
      }

      if (method === 'workspace/check') {
        let isDir = false;
        try { isDir = fs.statSync(workspace.workspacePath).isDirectory(); } catch {}
        if (!isDir) throw Object.assign(new Error(`工作区目录不存在: ${workspace.workspacePath}`), { code: -32602 });
        if (params.model) await this._resolveModel(params.model);
        return { result: { ok: true, workspacePath: workspace.workspacePath } };
      }

      if (method === 'session/create') {
        let isDir = false;
        try { isDir = fs.statSync(workspace.workspacePath).isDirectory(); } catch {}
        if (!isDir) throw Object.assign(new Error(`工作区目录不存在: ${workspace.workspacePath}`), { code: -32602 });
        const mode = params.mode || 'yolo';
        const { approvalPolicy, sandbox } = modeSettings(mode);
        const resolved = await this._resolveModel(params.model);
        const res = await this._rpc('thread/start', {
          cwd: workspace.workspacePath,
          ...(resolved.modelId ? { model: resolved.modelId } : {}),
          approvalPolicy,
          sandbox,
        }, timeout);
        const threadId = res?.thread?.id || res?.threadId || randomUUID();
        const sid = SESSION_PREFIX + threadId;
        this.states.set(threadId, {
          sessionId: sid,
          workspacePath: workspace.workspacePath,
          selection: resolved.selection,
          modelId: resolved.modelId,
          effort: resolved.effort,
          mode,
          activeTurnId: null,
          loaded: true,
        });
        this.workspaces.set(sid, workspace);
        if (params.title) {
          this._rpc('thread/name/set', { threadId, name: String(params.title) }, 10000).catch(() => {});
        }
        return {
          result: {
            session: { sessionId: sid, status: 'idle' },
            settings: { model: { current: resolved.selection }, mode: { current: mode } },
            projection: { pendingPermissions: [] },
          },
        };
      }

      const sid = params.sessionId;
      const { threadId, state } = this._stateFor(sid, workspace);
      this.workspaces.set(sid, workspace);

      if (method === 'session/subscribe') {
        await this._ensureLoaded(threadId, state);
        this.subscribed.add(sid);
        return { result: { sessionId: sid } };
      }

      if (method === 'session/unsubscribe') {
        this.subscribed.delete(sid);
        return { result: {} };
      }

      if (method === 'session/setModel') {
        const resolved = await this._resolveModel(params.model);
        state.modelId = resolved.modelId;
        state.effort = resolved.effort;
        state.selection = resolved.selection;
        return { result: {} };
      }

      if (method === 'session/setMode') {
        state.mode = params.mode || 'yolo';
        return { result: {} };
      }

      if (method === 'session/rename') {
        await this._rpc('thread/name/set', { threadId, name: String(params.title || '') }, 10000);
        return { result: {} };
      }

      if (method === 'session/send') {
        if (typeof params.content !== 'string' || !params.content.trim()) {
          throw Object.assign(new Error('Prompt is empty'), { code: -32602 });
        }
        if (params.modelSelection) {
          const resolved = await this._resolveModel(params.modelSelection);
          state.modelId = resolved.modelId;
          state.effort = resolved.effort;
          state.selection = resolved.selection;
        }
        await this._ensureLoaded(threadId, state);
        const { approvalPolicy } = modeSettings(state.mode);
        const res = await this._rpc('turn/start', {
          threadId,
          input: [{ type: 'text', text: params.content }],
          cwd: state.workspacePath || workspace.workspacePath,
          ...(state.modelId ? { model: state.modelId } : {}),
          ...(state.effort ? { effort: state.effort } : {}),
          approvalPolicy,
        }, timeout);
        state.activeTurnId = res?.turn?.id || res?.turnId || true;
        return { result: { accepted: true } };
      }

      if (method === 'session/stop') {
        let turnId = typeof state.activeTurnId === 'string' ? state.activeTurnId : null;
        if (!turnId) {
          try {
            const read = await this._rpc('thread/read', { threadId, includeTurns: true }, 10000);
            const turns = read?.thread?.turns || [];
            const active = [...turns].reverse().find(t => t.status === 'inProgress');
            turnId = active?.id || null;
          } catch {}
        }
        if (turnId) {
          await this._rpc('turn/interrupt', { threadId, turnId }, 15000);
        }
        state.activeTurnId = null;
        return { result: {} };
      }

      if (method === 'session/read' || method === 'session/resume') {
        if (method === 'session/resume') await this._ensureLoaded(threadId, state);
        const read = await this._rpc('thread/read', { threadId, includeTurns: true }, timeout);
        const turns = Array.isArray(read?.thread?.turns) ? read.thread.turns : [];
        const inProgress = turns.find(t => t.status === 'inProgress');
        if (inProgress) state.activeTurnId = inProgress.id || state.activeTurnId || true;
        else if (turns.length) state.activeTurnId = null;
        const running = !!state.activeTurnId || !!inProgress;
        return {
          result: {
            session: { sessionId: sid, status: running ? 'running' : 'idle' },
            settings: { model: { current: state.selection }, mode: { current: state.mode || 'yolo' } },
            projection: { pendingPermissions: [] },
          },
        };
      }

      if (method === 'session/messages') {
        const read = await this._rpc('thread/read', { threadId, includeTurns: true }, timeout);
        const turns = Array.isArray(read?.thread?.turns) ? read.thread.turns : [];
        const limit = Math.min(200, params.limit || 200);
        const messages = [];
        for (const turn of turns) {
          for (const item of (turn.items || [])) {
            const { role, text } = extractTextFromItem(item);
            if (role && text) {
              messages.push({
                info: { id: item.id || `cx-${messages.length}`, role },
                parts: [{ type: 'text', text }],
              });
            }
          }
        }
        if (messages.length > limit) messages.splice(0, messages.length - limit);
        return { result: { messages } };
      }

      throw Object.assign(new Error(`Unsupported Codex method: ${method}`), { code: -32601 });
    } catch (error) {
      if (['TIMEOUT', 'PROC_DOWN', 'WRITE'].includes(error.code)) throw error;
      return { error: { code: error.code || -32000, message: error.message || String(error) } };
    }
  }

  async forget(sessionId) {
    this.subscribed.delete(sessionId);
    this.workspaces.delete(sessionId);
    if (typeof sessionId === 'string' && sessionId.startsWith(SESSION_PREFIX)) {
      this.states.delete(sessionId.slice(SESSION_PREFIX.length));
    }
  }

  async close() {
    this.closed = true;
    const proc = this.proc;
    this.proc = null;
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(Object.assign(new Error('Codex client closed'), { code: 'PROC_DOWN' }));
    }
    this.pending.clear();
    this.subscribed.clear();
    this.workspaces.clear();
    if (proc) {
      try { proc.stdin?.end(); } catch {}
      if (process.platform === 'win32' && proc.pid) {
        try {
          const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
          const killer = spawn(taskkill, ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.on('error', () => {});
          killer.unref();
        } catch {}
      }
      try { proc.kill(); } catch {}
    }
  }
}

module.exports = { DesktopClient, resolveCodexCli, modeSettings };
