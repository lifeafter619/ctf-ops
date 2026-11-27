'use strict';
const { spawn } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const need = (ok, field, expected) => { if (!ok) throw new Error(`${field}: expected ${expected}`); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const MAX_FRAME = 8 * 1024 * 1024;

// Deliberately limited to the local 2025-11-25 tools profile, not a general MCP host.
class StdioClient {
  constructor(command, args, { timeoutMs = 30000, env = process.env } = {}) {
    this.timeoutMs = timeoutMs; this.pending = new Map(); this.serial = 0;
    this.parts = []; this.bytes = 0; this.failure = null;
    this.child = spawn(command, args, { env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr.resume(); // Server diagnostics may contain credentials; do not retain or print them.
    this.child.on('error', () => this.fail('Unable to start MCP server process; check executable and arguments'));
    this.child.stdin.on('error', () => this.fail('MCP server stdin closed'));
    this.child.stdout.on('error', () => this.fail('MCP server stdout failed'));
    this.closed = new Promise(resolve => this.child.on('close', code => {
      if (this.pending.size || code !== 0 && !this.stopping) this.fail('MCP server process exited unexpectedly');
      if (this.bytes) this.fail('Incomplete MCP server JSON-RPC frame at exit');
      resolve();
    }));
    this.child.stdout.on('data', chunk => this.read(chunk));
  }
  fail(message) {
    if (this.failure) return;
    this.failure = new Error(message);
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(this.failure); }
    this.pending.clear(); this.parts = []; this.bytes = 0;
  }
  read(chunk) {
    if (this.failure) return;
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start), end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(start, end); this.parts.push(part); this.bytes += part.length;
      if (this.bytes > MAX_FRAME) return this.fail('MCP server frame exceeds 8 MiB');
      if (newline < 0) return;
      try {
        const line = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(this.parts, this.bytes));
        this.parts = []; this.bytes = 0;
        if (line.trim()) this.message(JSON.parse(line));
      } catch { this.fail('Invalid MCP server JSON-RPC frame'); }
      if (this.failure) return;
      start = end + 1;
    }
  }
  message(m) {
    need(object(m) && m.jsonrpc === '2.0', 'frame', 'JSON-RPC 2.0 object');
    if (typeof m.method === 'string') {
      if (m.id !== undefined) this.write(m.method === 'ping'
        ? { jsonrpc: '2.0', id: m.id, result: {} }
        : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Client capability not supported' } });
      return;
    }
    const item = this.pending.get(m.id);
    need(item && (Object.hasOwn(m, 'result') !== Object.hasOwn(m, 'error')), 'frame', 'response for an outstanding request');
    clearTimeout(item.timer); this.pending.delete(m.id);
    if (m.error !== undefined) item.reject(new Error(`${item.method}: MCP server RPC error (server details withheld)`));
    else item.resolve(m.result);
  }
  write(message) {
    if (this.failure) return;
    const frame = JSON.stringify(message) + '\n';
    if (this.child.stdin.writableLength + Buffer.byteLength(frame) > MAX_FRAME) return this.fail('MCP server output buffer exceeds 8 MiB; server is not reading replies');
    this.child.stdin.write(frame);
  }
  request(method, params = {}) {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(`${method}: MCP server request timed out`), this.timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }
  async initialize() {
    const result = await this.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ctf-tools-client', version: '1.0.0' } });
    need(result?.protocolVersion === '2025-11-25' && object(result?.capabilities?.tools), 'initialize', 'MCP 2025-11-25 with tools capability');
    this.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }
  async tools() {
    const tools = [], names = new Set(), cursors = new Set(); let cursor;
    for (let page = 0; page < 100; page++) {
      const result = await this.request('tools/list', cursor === undefined ? {} : { cursor });
      need(Array.isArray(result?.tools), 'tools/list', 'tools array');
      for (const tool of result.tools) {
        need(typeof tool?.name === 'string' && tool.name.length > 0 && object(tool.inputSchema) && tool.inputSchema.type === 'object', 'tools/list', 'tool name and object input schema');
        need(!names.has(tool.name), 'tools/list', 'unique tool names (duplicate found)');
        need(tools.length < 1000, 'tools/list', 'at most 1000 tools');
        names.add(tool.name); tools.push(tool);
      }
      cursor = result.nextCursor;
      if (cursor === undefined) return tools;
      need(typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 8192 && !cursors.has(cursor), 'tools/list.cursor', 'nonempty, nonrepeating cursor of at most 8192 characters');
      cursors.add(cursor);
    }
    throw new Error('tools/list: exceeded 100 pages');
  }
  async call(name, args = {}) {
    const result = await this.request('tools/call', { name, arguments: args });
    if (object(result) && result.isError === true) {
      const error = new Error(`${name}: unsuccessful tool result (server details withheld)`);
      error.toolResult = result; throw error;
    }
    need(object(result) && (result.isError === undefined || result.isError === false), name, 'successful tool result (server details withheld)');
    need(Array.isArray(result.content) && result.content.length === 1 && result.content[0]?.type === 'text' && typeof result.content[0].text === 'string', name, 'one JSON text content block');
    let value;
    try { value = JSON.parse(result.content[0].text); } catch { throw new Error(`${name}: invalid JSON tool content`); }
    if (result.structuredContent !== undefined) need(object(result.structuredContent) && isDeepStrictEqual(value, result.structuredContent), `${name}.structuredContent`, 'object matching JSON text content');
    return value;
  }
  close() {
    return this.closing ||= this.stop();
  }
  async stop() {
    this.child.stdin.end();
    const term = setTimeout(() => { this.stopping = true; this.child.kill(); }, 300);
    const kill = setTimeout(() => this.child.kill('SIGKILL'), 1000);
    try { await this.closed; } finally { clearTimeout(term); clearTimeout(kill); }
  }
}
module.exports = { StdioClient };
