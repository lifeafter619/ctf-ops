'use strict';
const path = require('node:path');
const need = (ok, field, expected) => { if (!ok) throw new Error(`${field}: expected ${expected}`); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const strings = value => Array.isArray(value) && value.every(v => typeof v === 'string');

function validateCapabilities(value) {
  need(object(value), 'get_capabilities', 'object');
  need(value.linkerContract === '1.0', 'linkerContract', '1.0');
  need(value.configured === true, 'configured', 'true; check the Linker environment');
  need(nonempty(value.platform), 'platform', 'nonempty string');
  need(typeof value.instance === 'string', 'instance', 'HTTP(S) URL string');
  let url; try { url = new URL(value.instance); } catch {}
  need(url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash, 'instance', 'HTTP(S) URL without credentials, query or fragment');
  need(value.game === null || typeof value.game === 'string', 'game', 'string or null');
  const c = value.capabilities;
  need(object(c), 'capabilities', 'object');
  need(c.listChallenges === true, 'capabilities.listChallenges', 'true');
  need(typeof c.submitFlag === 'boolean', 'capabilities.submitFlag', 'boolean');
  if (c.submissionQuery) need(c.submitFlag, 'capabilities.submitFlag', 'true when querying submissions');
  for (const key of ['challengeDetail', 'submissionQuery', 'dynamicTargets']) need(typeof c[key] === 'boolean', `capabilities.${key}`, 'boolean');
  for (const key of ['paginatedChallenges', 'unsolvedFilter', 'metadataOnly', 'preparation']) if (c[key] !== undefined) need(typeof c[key] === 'boolean', `capabilities.${key}`, 'boolean');
  need(c.attachments === false || c.attachments === 'local-path', 'capabilities.attachments', 'false or local-path');
  if (c.attachments === 'local-path') {
    need(c.challengeDetail, 'capabilities.challengeDetail', 'true for local attachments');
    need(typeof value.staging === 'string' && path.isAbsolute(value.staging), 'staging', 'absolute local directory');
  }
  return c;
}

function validateTools(tools, capabilities) {
  const types = { get_capabilities: {}, list_challenges: { details: 'boolean', unsolvedOnly: 'boolean' } };
  if (capabilities.submitFlag) types.submit_flag = { id: 'string', flag: 'string' };
  if (capabilities.challengeDetail) types.get_challenge = { id: 'string' };
  if (capabilities.submissionQuery) types.get_submission = { id: 'string', submissionId: 'string' };
  if (capabilities.paginatedChallenges) types.list_challenges_page = { limit: 'integer', cursor: 'string', category: 'string', details: 'boolean', unsolvedOnly: 'boolean' };
  for (const [name, properties] of Object.entries(types)) {
    const tool = tools.find(tool => tool.name === name);
    need(tool, name, 'declared tool');
    const schema = tool.inputSchema, required = schema.required === undefined ? [] : schema.required;
    need(strings(required), `${name}.required`, 'string array');
    const mandatory = ['submit_flag', 'get_challenge', 'get_submission'].includes(name) ? Object.keys(properties) : [];
    need(required.every(key => mandatory.includes(key)) && mandatory.every(key => required.includes(key)), `${name}.required`, 'only the contract-required arguments');
    for (const [key, type] of Object.entries(properties)) need(schema.properties?.[key]?.type === type, `${name}.${key}`, `${type} input schema`);
  }
}

function validateChallenge(value, field, { detail = false, attachments = false } = {}) {
  need(object(value), field, 'challenge object');
  for (const key of ['id', 'platformId', 'title']) need(nonempty(value[key]), `${field}.${key}`, 'nonempty string');
  need(value.platformId.length <= 200, `${field}.platformId`, 'at most 200 characters');
  need(typeof value.category === 'string', `${field}.category`, 'string');
  for (const key of ['solved', 'dynamic']) if (value[key] !== undefined) need(typeof value[key] === 'boolean', `${field}.${key}`, 'boolean');
  if (value.score !== undefined) need(Number.isFinite(value.score), `${field}.score`, 'finite number');
  for (const key of ['desc', 'target', 'error']) if (value[key] !== undefined || detail && key !== 'error') need(typeof value[key] === 'string', `${field}.${key}`, 'string');
  for (const key of ['hints', 'attachmentErrors']) if (value[key] !== undefined) need(strings(value[key]), `${field}.${key}`, 'string array');
  if (value.attachments !== undefined || detail) {
    need(strings(value.attachments), `${field}.attachments`, 'array of local paths');
    need(attachments === 'local-path' || value.attachments.length === 0, `${field}.attachments`, 'empty array when attachments are unsupported');
    need(value.attachments.every(file => path.isAbsolute(file)), `${field}.attachments`, 'absolute local paths');
  }
  if (detail) {
    need(value.error === undefined, `${field}.error`, 'successful detail response');
    need(!value.attachmentErrors?.length, `${field}.attachmentErrors`, 'no attachment failures');
  }
}

function validateList(value, field, capabilities) {
  need(Array.isArray(value) && value.length <= 10000, field, 'array of at most 10000 challenges');
  const ids = new Set(), platformIds = new Set();
  value.forEach((c, i) => {
    validateChallenge(c, `${field}[${i}]`, capabilities);
    need(!ids.has(c.id) && !platformIds.has(c.platformId), field, 'unique identities (duplicate found)');
    ids.add(c.id); platformIds.add(c.platformId);
  });
  return value.map(c => [c.id, c.platformId]);
}

function validateSubmission(value, queries) {
  need(object(value), 'submission', 'object');
  need(['correct', 'incorrect', 'already_solved', 'rate_limited', 'pending', 'unknown', 'error'].includes(value.status), 'submission.status', 'documented status');
  if (value.message !== undefined) need(typeof value.message === 'string', 'submission.message', 'string');
  if (value.cached !== undefined) need(typeof value.cached === 'boolean', 'submission.cached', 'boolean');
  if (value.retryAfter !== undefined) need(Number.isFinite(value.retryAfter) && value.retryAfter > 0, 'submission.retryAfter', 'positive finite seconds');
  if (value.submissionId !== undefined || queries && value.status === 'pending') need(nonempty(value.submissionId), 'submission.submissionId', 'nonempty string');
}
module.exports = { need, object, nonempty, validateCapabilities, validateTools, validateChallenge, validateList, validateSubmission };
