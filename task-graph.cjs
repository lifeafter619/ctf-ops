'use strict';
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
function text(value, max, name, optional = false) {
  if (optional && value === undefined) return '';
  if (typeof value !== 'string' || (!optional && !value.trim()) || value.length > max || /[\x00-\x08\x0b-\x1f\x7f]/.test(value)) fail('Invalid ' + name);
  return value;
}
function evidencePath(value) {
  text(value, 240, 'evidence path');
  if (/[\\:\r\n]/.test(value) || value.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part))) fail('Invalid evidence path');
  return value;
}
function report(graph, input, ctx) {
  graph ||= { revision: 0, nodes: [] };
  if (!input || typeof input !== 'object' || Array.isArray(input) || !identifier(input.id)) fail('Invalid node id');
  if (!['intent', 'fact', 'finding'].includes(input.kind)) fail('Invalid node kind');
  const status = input.status ?? 'open', confidence = input.confidence ?? 'Reported';
  if (!['open', 'active', 'blocked', 'done', 'rejected'].includes(status)) fail('Invalid node status');
  if (!['Reported', 'High', 'Medium', 'Low', 'Verified'].includes(confidence)) fail('Invalid confidence');
  const summary = text(input.summary, 500, 'summary'), outcome = text(input.outcome, 500, 'outcome', true);
  const parents = input.parents ?? [], evidence = input.evidence ?? [];
  if (!Array.isArray(parents) || parents.length > 8 || new Set(parents).size !== parents.length || parents.some(id => !identifier(id))) fail('Invalid parents');
  if (!Array.isArray(evidence) || evidence.length > 8) fail('Invalid evidence');
  evidence.forEach(evidencePath);
  if (input.kind === 'finding' && !evidence.length) fail('Finding requires evidence');
  if (input.kind === 'intent' && status === 'done' && !outcome.trim()) fail('Completed intent requires outcome');
  const index = graph.nodes.findIndex(n => n.id === input.id), old = graph.nodes[index];
  if (parents.some(id => id === input.id || !graph.nodes.slice(0, index < 0 ? graph.nodes.length : index).some(n => n.id === id))) fail('Parents must precede node');
  if (old) {
    if (old.kind !== input.kind || JSON.stringify(old.parents) !== JSON.stringify(parents)) fail('Node kind and parents are immutable');
    if (old.targetKey !== ctx.targetKey) fail('Target changed; create a new node', 409);
    if (ctx.source === 'agent' && (old.source !== 'agent' || old.sessionId !== ctx.sessionId)) fail('Node owner changed', 409);
  } else if (graph.nodes.length >= 128) fail('Graph capacity reached (128 nodes)', 409);
  const fields = { id: input.id, kind: input.kind, summary, status, confidence, parents: [...parents], evidence: [...new Set(evidence)], outcome };
  if (old && Object.entries(fields).every(([k, v]) => JSON.stringify(old[k]) === JSON.stringify(v))) return graph;
  if (old && ctx.source === 'agent' && input.version !== old.version) fail('Node version changed', 409);
  const updated = { ...fields, targetKey: ctx.targetKey, source: ctx.source, sessionId: old?.sessionId || ctx.sessionId || null,
    createdAt: old?.createdAt ?? ctx.at, updatedAt: ctx.at, version: (old?.version || 0) + 1 };
  const nodes = [...graph.nodes]; if (old) nodes[index] = updated; else nodes.push(updated);
  return { revision: graph.revision + 1, nodes };
}
function view(graph, targetKey) {
  return { ...(graph || { revision: 0, nodes: [] }), targetKey, nodes: (graph?.nodes || []).map(n => ({ ...n, stale: n.targetKey !== targetKey })) };
}
function validateStored(graph) {
  if (!graph || !Number.isSafeInteger(graph.revision) || graph.revision < 0 || !Array.isArray(graph.nodes) || graph.nodes.length > 128) fail('Invalid stored graph', 507);
  let normalized = { revision: 0, nodes: [] };
  for (const node of graph.nodes) {
    if (!node || !['agent', 'operator'].includes(node.source) || typeof node.targetKey !== 'string' || !/^[a-f0-9]{24}$/.test(node.targetKey)
      || node.sessionId != null && (typeof node.sessionId !== 'string' || node.sessionId.length > 200)
      || !Number.isSafeInteger(node.version) || node.version < 1 || !Number.isSafeInteger(node.createdAt) || !Number.isSafeInteger(node.updatedAt)
      || normalized.nodes.some(n => n.id === node.id)) fail('Invalid stored node', 507);
    const checked = report(normalized, node, { source: node.source, targetKey: node.targetKey, sessionId: node.sessionId, at: node.createdAt });
    normalized = { revision: checked.revision, nodes: [...checked.nodes.slice(0, -1), { ...checked.nodes.at(-1), version: node.version, updatedAt: node.updatedAt }] };
  }
  if (graph.revision < normalized.nodes.length) fail('Invalid stored revision', 507);
  return { revision: graph.revision, nodes: normalized.nodes };
}
class ProgressLines {
  constructor() { this.pending = ''; this.dropping = false; }
  feed(delta, accept, reject) {
    for (let start = 0; start < delta.length;) {
      const end = delta.indexOf('\n', start), length = (end < 0 ? delta.length : end) - start;
      if (!this.dropping) {
        if (this.pending.length + length > 4096) {
          if ((this.pending + delta.slice(start, start + 14)).startsWith('CTF_PROGRESS:')) reject('Progress line exceeds 4096 characters');
          this.pending = ''; this.dropping = true;
        } else {
          this.pending += delta.slice(start, start + length);
          if (!'CTF_PROGRESS:'.startsWith(this.pending) && !this.pending.startsWith('CTF_PROGRESS:')) { this.pending = ''; this.dropping = true; }
        }
      }
      if (end < 0) { if (this.pending) this.pending = Buffer.from(this.pending, 'utf16le').toString('utf16le'); break; }
      const line = this.pending; this.pending = ''; const dropped = this.dropping; this.dropping = false;
      if (!dropped && line.startsWith('CTF_PROGRESS:')) {
        try { accept(JSON.parse(line.slice(13).trim())); } catch (e) { reject(e.message); }
      }
      start = end + 1;
    }
  }
}
module.exports = { report, view, ProgressLines, evidencePath, validateStored };
