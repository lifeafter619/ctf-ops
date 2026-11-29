#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Generated local bundles reference this checkout; no console data or credentials are copied.
function buildPlugins(output = path.join(__dirname, 'output', 'desktop-plugins')) {
  const entry = path.join(__dirname, 'mcp-server.cjs');
  const mcp = { mcpServers: { 'ctf-ops': { command: process.execPath, args: [entry] } } };
  const manifest = { name: 'ctf-ops', version: '0.1.0', description: 'Manage CTF OPS tasks, native desktop dispatch, output and operator verdicts through its existing local console.' };
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', 'utf8');
  };
  write(path.join(output, 'antigravity', 'plugin.json'), { ...manifest, displayName: 'CTF OPS' });
  write(path.join(output, 'antigravity', 'mcp_config.json'), mcp);
  write(path.join(output, 'zcode', '.zcode-plugin', 'plugin.json'), { ...manifest, mcpServers: '.mcp.json' });
  write(path.join(output, 'zcode', '.mcp.json'), mcp);
  write(path.join(output, 'marketplace.json'), { name: 'ctf-ops-local', plugins: [{ ...manifest, source: './zcode', category: 'development' }] });
  const readme = '# CTF OPS local connector\n\n'
    + 'Requires this checkout, Node.js 24+, and a running CTF OPS console. Start the console, then ask the agent to call get_status and list_models.\n\n'
    + 'This plugin exposes the existing console MCP tools. Native dispatch still requires the corresponding desktop bridge. '
    + 'Use executor local for ZCode or antigravity for Antigravity. Permissions for Antigravity remain controlled by its desktop.\n\n'
    + 'The connector reads the console address/token from this checkout at request time. It can create, edit, dispatch, stop and delete tasks '
    + 'with the same authority as the console operator. It makes requests to that console and to operator-supplied attachment URLs. '
    + 'No credentials are included in this generated bundle. Do not give task text authority to change controller settings or operator verdicts.\n\n'
    + 'This bundle uses absolute local paths. Rebuild and reinstall after moving the checkout or Node executable; do not publish it as a portable release.\n';
  for (const name of ['antigravity', 'zcode']) write(path.join(output, name, 'README.md'), readme);
  return path.resolve(output);
}
if (require.main === module) console.log(buildPlugins(process.argv[2] && path.resolve(process.argv[2])));
module.exports = { buildPlugins };
