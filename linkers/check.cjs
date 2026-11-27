#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { StdioClient } = require('../mcp-stdio-client.cjs');
const { need, nonempty, validateCapabilities, validateTools, validateChallenge, validateList } = require('./contract-v1.cjs');

async function check(command, args, options = {}) {
  const client = new StdioClient(command, args, options);
  const report = { ok: false, profile: 'linker-v1-read', protocolVersion: '2025-11-25', challenges: 0, pages: 0, checks: [],
    unchecked: ['submission-behavior', 'cross-restart-identity', 'other-accounts', 'real-agent-host', 'dynamic-targets', 'filters', 'all-attachments', 'arbitrary-field-secrets'] };
  try {
    await client.initialize(); report.checks.push('initialize');
    const tools = await client.tools(), caps = validateCapabilities(await client.call('get_capabilities'));
    validateTools(tools, caps); report.checks.push('capabilities-and-tools');
    const list = await client.call('list_challenges', { details: false, unsolvedOnly: false });
    const identities = validateList(list, 'list_challenges', caps);
    report.challenges = list.length; report.checks.push('challenge-summaries');
    if (caps.paginatedChallenges) {
      let cursor, count = 0; const cursors = new Set();
      do {
        need(report.pages < 100, 'pagination', 'at most 100 pages');
        const page = await client.call('list_challenges_page', { details: false, unsolvedOnly: false, limit: 100, ...(cursor ? { cursor } : {}) });
        need(Number.isInteger(page?.total) && page.total === list.length, 'page.total', 'unchanged full-list count; rerun if competition changed');
        need(Array.isArray(page.challenges) && page.challenges.length <= 100, 'page.limit', 'at most 100 challenges');
        const ids = validateList(page.challenges, 'page.challenges', caps);
        need(isDeepStrictEqual(ids, identities.slice(count, count + ids.length)), 'page.identity', 'same ordered identities as the full list');
        count += ids.length; report.pages++;
        cursor = page.nextCursor;
        if (cursor !== null) {
          need(nonempty(cursor) && cursor.length <= 8192 && !cursors.has(cursor), 'page.cursor', 'nonempty, nonrepeating cursor of at most 8192 characters');
          need(ids.length > 0 && count < list.length, 'page.count', 'progress with more challenges remaining');
          cursors.add(cursor);
        } else need(count === list.length, 'page.count', 'all challenges before final null cursor');
      } while (cursor !== null);
      report.checks.push('complete-pagination');
    } else report.unchecked.push('pagination');
    const repeated = validateList(await client.call('list_challenges', { details: false, unsolvedOnly: false }), 'list_challenges', caps);
    need(isDeepStrictEqual(identities, repeated), 'list.identity', 'stable identities and order; rerun if competition changed');
    if (list.length) report.checks.push('repeated-list-identity');
    else report.unchecked.push('per-item-identity');
    if (options.details && caps.challengeDetail && list.length) {
      const detail = await client.call('get_challenge', { id: list[0].id });
      validateChallenge(detail, 'get_challenge', { ...caps, detail: true });
      need(detail.id === list[0].id && detail.platformId === list[0].platformId, 'detail.identity', 'same identity as requested summary');
      for (const file of detail.attachments) {
        let valid = false;
        try { const stat = await fs.promises.stat(file); await fs.promises.access(file, fs.constants.R_OK); valid = stat.isFile(); } catch {}
        need(valid, 'detail.attachment', 'accessible regular local file');
      }
      report.checks.push('first-challenge-detail');
    } else report.unchecked.push('details');
    report.ok = true;
  } catch (error) { report.error = error.message; }
  finally { await client.close(); }
  if (client.failure) { report.ok = false; report.error ||= client.failure.message; }
  return report;
}

const usage = 'Usage: node linkers/check.cjs [--details] [--timeout-ms 30000] -- executable [arguments...]';
async function main(argv) {
  let details = false, timeoutMs = 30000;
  const separator = argv.indexOf('--');
  if (separator < 0 || separator === argv.length - 1) { console.error(usage); process.exitCode = 2; return; }
  for (let i = 0; i < separator; i++) {
    if (argv[i] === '--details') details = true;
    else if (argv[i] === '--timeout-ms' && i + 1 < separator) timeoutMs = Number(argv[++i]);
    else { console.error(usage); process.exitCode = 2; return; }
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 600000) { console.error(usage); process.exitCode = 2; return; }
  const report = await check(argv[separator + 1], argv.slice(separator + 2), { details, timeoutMs });
  console.log(JSON.stringify(report, null, 2)); process.exitCode = report.ok ? 0 : 1;
}
if (require.main === module) main(process.argv.slice(2)).catch(() => { console.error('Linker checker failed internally'); process.exitCode = 1; });
module.exports = { check };
