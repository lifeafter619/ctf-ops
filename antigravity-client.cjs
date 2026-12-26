'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DesktopClient: CdpClient } = require('./desktop-client.cjs');

function discoverAntigravityPort(explicitPort) {
  if (explicitPort != null) return explicitPort;
  const candidates = [
    process.env.AGY_BROWSER_ACTIVE_PORT_FILE,
    process.env.APPDATA ? path.join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort') : null,
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const firstLine = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/)[0];
      const port = Number(firstLine);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) return port;
    } catch {}
  }
  return 9232;
}

class DesktopClient extends CdpClient {
  constructor(options = {}) {
    const explicitPort = options.port;
    super({ ...options, port: discoverAntigravityPort(explicitPort), installBridge: installAntigravityBridge,
      targetMatches: target => {
        try { const url = new URL(target.url); return target.type === 'page' && ['http:', 'https:'].includes(url.protocol)
          && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname); }
        catch { return false; }
      } });
    this.explicitPort = explicitPort;
  }
  async connect() {
    this.port = discoverAntigravityPort(this.explicitPort);
    return super.connect();
  }
  async request(method, params = {}, workspace, timeout = 30000) {
    workspace ||= params.workspace || this.workspaces.get(params.sessionId);
    if (!workspace || workspace.remote || workspace.workspaceIdentity || !path.isAbsolute(workspace.workspacePath))
      throw new Error('Antigravity requires a local workspace with an absolute path');
    const result = await super.request(method, params, { ...workspace, workspaceUri: pathToFileURL(workspace.workspacePath).href }, timeout);
    // A lost acknowledgement is not a definitive refusal: preserve the native identity and never resend automatically.
    if (['TIMEOUT', 'PROC_DOWN'].includes(result?.error?.code)) throw Object.assign(new Error(result.error.message), { code: result.error.code });
    return result;
  }
}

// Private protocol observed in Antigravity 2.36.0 / hub-2.43.1. Tokens remain inside the already authenticated renderer.
async function installAntigravityBridge(binding) {
  if (!['http:', 'https:'].includes(location.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname))
    throw new Error('Antigravity renderer must be local');
  const fail = (message, code = -32000) => Object.assign(new Error(message), { code });
  const rpc = async (method, body = {}) => {
    const token = globalThis.__APP_CONFIG__?.csrfToken || localStorage.getItem('agy_session_csrf_token')
      || document.cookie.split(';').map(x => x.trim()).find(x => x.startsWith('csrfToken='))?.slice(10);
    if (!token) throw fail('Antigravity is not signed in; open its main window first', -32001);
    let response;
    try {
      response = await fetch(`${location.origin}/exa.language_server_pb.LanguageServerService/${method}`, {
        method: 'POST', credentials: 'same-origin', signal: AbortSignal.timeout(12000),
        headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-codeium-csrf-token': token },
        body: JSON.stringify(body),
      });
    } catch (error) { throw fail(`Antigravity ${method} acknowledgement unavailable`, error.name === 'TimeoutError' ? 'TIMEOUT' : 'PROC_DOWN'); }
    if (!response.ok) throw fail(`Antigravity ${method}: HTTP ${response.status}`,
      response.status >= 500 ? 'TIMEOUT' : response.status === 404 ? -32004 : -32000);
    try { return await response.json(); }
    catch { throw fail(`Antigravity ${method} returned an invalid acknowledgement`, 'TIMEOUT'); }
  };
  let modelConfigs, defaultModel, modelTime = 0;
  const models = async () => {
    if (!modelConfigs || Date.now() - modelTime > 60000) {
      const response = await rpc('GetCascadeModelConfigData');
      if (!Array.isArray(response.clientModelConfigs)) throw fail('Unsupported Antigravity model schema');
      modelConfigs = response.clientModelConfigs.filter(m => !m.disabled && m.modelId && m.modelOrAlias?.model);
      defaultModel = response.defaultOverrideModelConfig?.modelOrAlias?.model;
      modelTime = Date.now();
    }
    return modelConfigs;
  };
  const selectModel = async selection => {
    if (!selection || selection.providerId === 'antigravity' && selection.modelId === 'default') {
      await models();
      if (!defaultModel) throw fail('Antigravity default model is unavailable; select an explicit model', -32602);
      return defaultModel;
    }
    if (selection.providerId !== 'antigravity') throw fail('Select an Antigravity model for this desktop', -32602);
    const model = (await models()).find(m => m.modelId === selection.modelId);
    if (!model) throw fail('Antigravity model is unavailable or uses an unresolved alias', -32602);
    return model.modelOrAlias.model;
  };
  await models(); // Confirm app, authentication and protocol before publishing the bridge.
  globalThis.__ctfOpsDesktopClients ||= new Map();
  const clients = globalThis.__ctfOpsDesktopClients;
  clients.get(binding)?.dispose();
  const states = new Map();
  let lease, timer, polling, disposed = false;
  const emit = (sid, type, payload = {}) => globalThis[binding](JSON.stringify({ method: 'session/event', params: { sessionId: sid, type, payload } }));
  const idOf = sid => {
    if (typeof sid !== 'string' || !/^ag:[0-9a-f-]{36}$/i.test(sid)) throw fail('Invalid Antigravity session identity', -32602);
    return sid.slice(3);
  };
  const stateFor = sid => {
    idOf(sid);
    if (!states.has(sid)) states.set(sid, { cursor: { offset: 0, steps: {} }, active: false, subscribed: false });
    return states.get(sid);
  };
  const summaries = async () => {
    const value = (await rpc('GetAllCascadeTrajectories')).trajectorySummaries;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('Unsupported Antigravity trajectory schema');
    return value;
  };
  const summaryFor = (all, sid) => {
    const value = all[idOf(sid)];
    if (!value) throw fail('Antigravity session not found', -32004);
    const uri = stateFor(sid).workspaceUri;
    if (uri && (!Array.isArray(value.workspaces) || value.workspaces.length !== 1
      || value.workspaces[0].workspaceFolderAbsoluteUri?.replace(/\/+$/, '').toLowerCase() !== uri.replace(/\/+$/, '').toLowerCase()))
      throw fail('Antigravity native workspace does not match this task; inspect the desktop before continuing');
    return value;
  };
  const busy = summary => {
    const status = summary.status;
    if (![1, 2, 3, 4, 'CASCADE_RUN_STATUS_IDLE', 'CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_CANCELING', 'CASCADE_RUN_STATUS_BUSY'].includes(status))
      throw fail('Unknown Antigravity run status');
    return ![1, 'CASCADE_RUN_STATUS_IDLE'].includes(status) || !!(summary.notFullyIdle || summary.hasActiveChildren
      || summary.hasRunningSubagents || summary.backgroundTaskCount || summary.waitingSteps?.length);
  };
  const done = step => [3, 4, 5, 6, 7, 12, 'CORTEX_STEP_STATUS_DONE', 'CORTEX_STEP_STATUS_INVALID', 'CORTEX_STEP_STATUS_CLEARED',
    'CORTEX_STEP_STATUS_CANCELED', 'CORTEX_STEP_STATUS_ERROR', 'CORTEX_STEP_STATUS_INTERRUPTED'].includes(step.status);
  const publicText = step => {
    const planner = step.plannerResponse;
    return planner ? planner.modifiedResponse || planner.response || (planner.steps || [])
      .flatMap(s => s.modelOutput?.content || []).map(c => c.text?.text || '').join('')
      : step.notifyUser?.notificationContent || step.finish?.outputString || '';
  };
  const fingerprint = text => { let h = 2166136261; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619); return h >>> 0; };
  const snapshot = (sid, summary) => {
    const s = stateFor(sid);
    return { session: { sessionId: sid, status: busy(summary) || s.active || s.awaiting ? 'running' : 'idle' },
      settings: { model: { current: s.selection }, mode: { current: 'desktop' } },
      projection: { pendingPermissions: summary.waitingSteps || [] } };
  };
  const checkpoint = (sid, s) => {
    const value = { ...s.cursor, awaiting: s.awaiting || null, active: s.active, resolvedInputId: s.resolvedInputId || null }, serialized = JSON.stringify(value);
    if (serialized !== s.lastCheckpoint) { emit(sid, 'checkpoint', value); s.lastCheckpoint = serialized; }
  };
  const pollSession = async (sid, s, summary) => {
    const active = busy(summary);
    const count = Number(summary.stepCount || 0);
    if (!Number.isSafeInteger(count) || count < 0) throw fail('Invalid Antigravity step count');
    if (count < s.cursor.offset) throw fail('Antigravity history was rewritten; inspect the native conversation before continuing');
    const revision = JSON.stringify([summary.lastModifiedTime, count]);
    if (!active && !s.active && !s.awaiting && summary.lastModifiedTime && s.revision === revision) return;
    const offset = s.cursor.offset;
    const response = await rpc('GetCascadeTrajectorySteps', { cascadeId: idOf(sid), stepOffset: offset, trajectoryVerbosity: 2 });
    const steps = response.steps || [];
    if (!Array.isArray(steps) || count > offset && !steps.length) throw fail('Unsupported Antigravity step schema');
    if (!s.subscribed || disposed) return;
    if (active && !s.active) { s.active = true; emit(sid, 'turn.started'); }
    const readEnd = offset + steps.length;
    let firstPending = readEnd, observed = false;
    steps.forEach((step, relative) => {
      const index = offset + relative;
      if (step.userInput && index > (s.lastInputIndex ?? -1)) { s.lastInputIndex = index; s.failure = null; }
      if (step.errorMessage || [7, 12, 'CORTEX_STEP_STATUS_ERROR', 'CORTEX_STEP_STATUS_INTERRUPTED'].includes(step.status))
        s.failure = step.errorMessage?.shouldShowUser && step.errorMessage.error?.userErrorMessage || 'Antigravity reported a failed or interrupted step; inspect the desktop';
      else if (done(step) && (step.plannerResponse || step.notifyUser || step.finish)) s.failure = null;
      if (!done(step)) firstPending = Math.min(firstPending, index);
      if (s.awaiting && step.userInput?.clientMessageId === s.awaiting) { s.resolvedInputId = s.awaiting; s.awaiting = null; observed = true; }
      const text = publicText(step), prior = s.cursor.steps[index];
      if (typeof text !== 'string') throw fail('Invalid Antigravity public text');
      const hash = fingerprint(text);
      if (text && (!prior || prior.length !== text.length || prior.hash !== hash)) {
        const append = prior && text.length >= prior.length && fingerprint(text.slice(0, prior.length)) === prior.hash;
        const delta = append ? text.slice(prior.length) : (prior ? '\n[回复已更新]\n' : '') + text;
        emit(sid, 'model.streaming', { kind: 'text_delta', delta, assistantMessageId: `ag-step-${index}` });
        observed = true;
      }
      s.cursor.steps[index] = { length: text.length, hash };
    });
    // Keep mutable steps plus the last completed step; completed history is not recopied on every poll.
    s.cursor.offset = Math.max(0, Math.min(firstPending, readEnd < count ? readEnd : readEnd - 1));
    for (const key of Object.keys(s.cursor.steps)) if (Number(key) < s.cursor.offset) delete s.cursor.steps[key];
    if (observed || active) emit(sid, 'activity');
    s.readEnd = readEnd;
    if (readEnd >= count) s.revision = revision;
    if (!active && readEnd >= count && firstPending >= readEnd && !s.awaiting && s.active) {
      s.active = false;
      const reason = summary.latestExecutorTerminationReason;
      const failed = [1, 2, 3, 6, 11, 'EXECUTOR_TERMINATION_REASON_ERROR', 'EXECUTOR_TERMINATION_REASON_USER_CANCELED',
        'EXECUTOR_TERMINATION_REASON_MAX_INVOCATIONS', 'EXECUTOR_TERMINATION_REASON_MAX_FORCED_INVOCATIONS', 'EXECUTOR_TERMINATION_REASON_MAX_TOKEN_BUDGET_EXCEEDED'].includes(reason);
      const failure = summary.interrupted || summary.killed || failed ? 'Antigravity turn failed or was interrupted; inspect the desktop' : s.failure;
      checkpoint(sid, s);
      emit(sid, failure ? 'turn.failed' : 'turn.completed', failure ? { message: failure } : {});
    } else checkpoint(sid, s);
  };
  const poll = () => {
    if (polling) return polling;
    const jobs = [...states].filter(([, s]) => s.subscribed);
    if (!jobs.length || disposed) return Promise.resolve();
    polling = (async () => {
      const all = await summaries();
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
        while (next < jobs.length && !disposed) {
          const [sid, s] = jobs[next++];
          try { await pollSession(sid, s, summaryFor(all, sid)); }
          catch (error) { emit(sid, 'connection.lost', { message: error.message }); }
        }
      }));
    })().finally(() => { polling = null; });
    return polling;
  };
  const schedule = () => {
    clearTimeout(timer);
    if (disposed) return;
    timer = setTimeout(async () => {
      try { await poll(); } catch (error) { for (const [sid, s] of states) if (s.subscribed) emit(sid, 'connection.lost', { message: error.message }); }
      schedule();
    }, [...states.values()].some(s => s.active || s.awaiting) ? 1000 : 10000);
  };
  const api = {
    touch() { if (disposed) return false; clearTimeout(lease); lease = setTimeout(() => api.dispose(), 120000); return true; },
    dispose() { disposed = true; clearTimeout(timer); clearTimeout(lease); states.clear(); clients.delete(binding); },
    poll,
    async request({ method, params = {}, workspace }) {
      try {
        if (disposed) throw fail('Antigravity bridge disposed', 'PROC_DOWN');
        if (method === 'provider/models') return { result: { providers: [{ providerId: 'antigravity', providerName: 'Antigravity', models: [
          { modelId: 'default', modelName: '桌面默认模型' }, ...(await models()).map(m => ({ modelId: m.modelId, modelName: m.label || m.modelId }))] }] } };
        if (method === 'workspace/check') {
          await selectModel(params.model);
          return { result: { ok: true, workspacePath: workspace.workspacePath, mode: 'desktop' } };
        }
        if (method === 'session/create') {
          const model = await selectModel(params.model), cascadeId = params.intendedSessionId ? idOf(params.intendedSessionId) : crypto.randomUUID();
          const existing = params.intendedSessionId ? (await summaries())[cascadeId] : null;
          if (existing && (busy(existing) || Number(existing.stepCount || 0))) throw fail('Reserved Antigravity conversation already has work; inspect it before redispatch', -32010);
          const response = existing ? { cascadeId } : await rpc('StartCascade', { cascadeId, source: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT', workspaceUris: [workspace.workspaceUri],
            ...(model ? { requestedModel: model } : {}),
            customAgentSpec: { builtinAgent: { defaultAgent: { isGoogle: false, isInteractive: true, surface: 'AGENT_SURFACE_HUB' } } } });
          if (response.cascadeId !== cascadeId) throw fail('Antigravity returned a different native session identity');
          const sid = 'ag:' + cascadeId, s = stateFor(sid);
          s.workspaceUri = workspace.workspaceUri;
          const summary = summaryFor(await summaries(), sid);
          s.model = model; s.selection = params.model || { providerId: 'antigravity', modelId: 'default' };
          return { result: snapshot(sid, summary) };
        }
        const sid = params.sessionId, s = stateFor(sid), cascadeId = idOf(sid);
        s.workspaceUri = workspace.workspaceUri;
        if (method === 'session/subscribe') {
          if (params.cursor) {
            if (!Number.isSafeInteger(params.cursor.offset) || params.cursor.offset < 0 || typeof params.cursor.steps !== 'object') throw fail('Invalid saved Antigravity cursor');
            s.cursor = JSON.parse(JSON.stringify({ offset: params.cursor.offset, steps: params.cursor.steps }));
            s.awaiting = params.cursor.awaiting;
          }
          const summary = summaryFor(await summaries(), sid);
          if (!params.cursor && !s.subscribed) s.cursor.offset = Number(summary.stepCount) || 0;
          s.active = busy(summary) || !!s.awaiting || !!params.cursor?.active; s.subscribed = true; schedule();
          return { result: { sessionId: sid } };
        }
        if (method === 'session/unsubscribe') { states.delete(sid); return { result: {} }; }
        if (method === 'session/read' || method === 'session/resume') return { result: snapshot(sid, summaryFor(await summaries(), sid)) };
        if (method === 'session/setModel') { s.model = await selectModel(params.model); s.selection = params.model; return { result: {} }; }
        if (method === 'session/setMode') {
          if (params.mode !== 'desktop') throw fail('Antigravity uses its desktop permission settings; yolo/build/plan are not mapped', -32602);
          return { result: {} };
        }
        if (method === 'session/send') {
          if (s.sending) throw fail('Native turn already running', -32010);
          s.sending = true;
          let attempted = false;
          try {
            if (busy(summaryFor(await summaries(), sid)) || s.awaiting) throw fail('Native turn already running or delivery unresolved', -32010);
            if (typeof params.content !== 'string' || !params.content.trim()) throw fail('Prompt is empty', -32602);
            if (params.modelSelection) { s.model = await selectModel(params.modelSelection); s.selection = params.modelSelection; }
            s.awaiting = params.inputId || crypto.randomUUID();
            checkpoint(sid, s); attempted = true;
            await rpc('SendUserCascadeMessage', { cascadeId, items: [{ text: params.content }], clientMessageId: s.awaiting,
              ...(s.model ? { cascadeConfig: { plannerConfig: { planModel: s.model } } } : {}) });
            s.active = true; emit(sid, 'turn.started'); schedule();
            return { result: { accepted: true } };
          } catch (error) {
            if (attempted && !['TIMEOUT', 'PROC_DOWN'].includes(error.code)) { s.awaiting = null; checkpoint(sid, s); }
            throw error;
          } finally { s.sending = false; }
        }
        if (method === 'session/stop') {
          await rpc('CancelCascadeInvocation', { cascadeId, killBackgroundTasks: true });
          await poll();
          const deadline = Date.now() + 6000;
          let summary;
          while (busy(summary = summaryFor(await summaries(), sid))) {
            if (Date.now() >= deadline) throw fail('Antigravity is still stopping; check the desktop and retry');
            await new Promise(resolve => setTimeout(resolve, 300));
          }
          if (polling) await polling;
          if (s.subscribed) do {
            if (Date.now() >= deadline) throw fail('Antigravity stopped but final output is still syncing; retry');
            s.revision = null;
            await pollSession(sid, s, summary);
          } while (s.readEnd < Number(summary.stepCount || 0));
          s.resolvedInputId = s.awaiting || s.resolvedInputId;
          s.awaiting = null; s.active = false; checkpoint(sid, s);
          return { result: {} };
        }
        if (method === 'session/rename') {
          await rpc('UpdateConversationAnnotations', { cascadeId, annotations: { title: params.title }, mergeAnnotations: true });
          return { result: {} };
        }
        if (method === 'session/messages') {
          const count = Number(summaryFor(await summaries(), sid).stepCount || 0), limit = Math.min(200, params.limit || 200);
          const messages = [];
          // shortcut: history reads cover the last 2000 steps; use indexed streaming if larger histories need full browsing.
          let offset = Math.max(0, count - 2000);
          while (offset < count) {
            const response = await rpc('GetCascadeTrajectorySteps', { cascadeId, stepOffset: offset, trajectoryVerbosity: 2 });
            if (!Array.isArray(response.steps) || !response.steps.length) throw fail('Antigravity history page made no progress');
            response.steps.forEach((step, index) => {
              const input = step.userInput, text = input ? (input.items || []).map(item => item.text || '').join('') : publicText(step);
              if (text) messages.push({ info: { id: input?.clientMessageId || `ag-step-${offset + index}`, role: input ? 'user' : 'assistant' },
                parts: [{ type: 'text', text }] });
            });
            offset += response.steps.length;
            if (messages.length > limit) messages.splice(0, messages.length - limit);
          }
          return { result: { messages } };
        }
        throw fail(`Unsupported Antigravity method: ${method}`, -32601);
      } catch (error) { return { error: { code: error.code || -32000, message: error.message || String(error) } }; }
    },
  };
  clients.set(binding, api); api.touch();
}

module.exports = { DesktopClient, installAntigravityBridge, discoverAntigravityPort };
