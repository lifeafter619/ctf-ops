'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { buildPlugins } = require('../build-desktop-plugins.cjs');

test('generated local plugin bundles point to the real MCP entry and expose the existing tools', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-plugin-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  buildPlugins(root);
  for (const file of ['antigravity/mcp_config.json', 'zcode/.mcp.json']) {
    const config = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')).mcpServers['ctf-ops'];
    const input = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }].map(x => JSON.stringify(x)).join('\n') + '\n';
    const result = spawnSync(config.command, config.args, { input, encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    const messages = result.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.ok(messages.find(x => x.id === 2).result.tools.some(tool => tool.name === 'dispatch_challenge'));
    assert.ok(!JSON.stringify(config).includes('TOKEN'));
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'zcode/.zcode-plugin/plugin.json'), 'utf8'));
  const marketplace = JSON.parse(fs.readFileSync(path.join(root, 'marketplace.json'), 'utf8'));
  assert.equal(manifest.version, marketplace.plugins[0].version);
  assert.equal(manifest.name, marketplace.plugins[0].name);
});
