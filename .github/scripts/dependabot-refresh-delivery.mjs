#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const STALE = 'PR is not rebased directly on the current base branch head';
const INTENT = /^<!-- dependency-owner-refresh:v1:([0-9a-f]{40}):([0-9a-f]{40}):(rebase|recreate) -->$/gm;
const RECEIPT = /^<!-- dependency-refresh-delivery:v1:(\{[^\n]+\}) -->$/gm;
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
function requireProof(ok, message) {
  if (!ok) throw new Error(`Dependabot command delivery: ${message}`);
}
function nativeOwner(row, config) {
  return row.user?.login === config.ownerApprovalLogin && row.user?.id === config.ownerApprovalUserId
    && Object.hasOwn(row, 'performed_via_github_app') && row.performed_via_github_app === null;
}
function receiptFor(body, id, head, command) {
  const matches = [...body.matchAll(RECEIPT)];
  requireProof(body.split('<!-- dependency-refresh-delivery:').length - 1 === matches.length
    && matches.length <= 1, 'malformed or ambiguous receipt');
  if (!matches.length) return null;
  const value = JSON.parse(matches[0][1]);
  requireProof(object(value) && Object.keys(value).sort().join(',') === 'command,delivered,floor,head,intent,state', 'invalid receipt fields');
  requireProof(value.intent === id && value.head === head && value.command === command
    && positive(value.floor) && value.floor >= id, 'receipt subject mismatch');
  requireProof((value.state === 'sending' && value.delivered === null)
    || (value.state === 'delivered' && positive(value.delivered) && value.delivered > value.floor), 'invalid receipt state');
  return value;
}
async function save(ownerApi, intent, state) {
  const live = await ownerApi.get(`/issues/comments/${intent.id}`);
  requireProof(live?.id === intent.id && live.body === intent.body, 'intent changed before update');
  const body = `${intent.body.replace(RECEIPT, '').trimEnd()}\n\n<!-- dependency-refresh-delivery:v1:${JSON.stringify(state)} -->`;
  const result = await ownerApi.patch(`/issues/comments/${intent.id}`, { body });
  requireProof(result?.id === intent.id && result.body === body, 'receipt PATCH not confirmed');
  intent.body = body;
}
async function current(api, number, head, config) {
  const pull = await api.get(`/pulls/${number}`);
  requireProof(pull?.state === 'open' && pull.head?.sha === head
    && pull.head.repo?.full_name === api.repository && pull.base?.repo?.full_name === api.repository
    && pull.base.ref === config.baseBranch && pull.user?.login === config.botLogin
    && pull.user.id === config.botUserId, 'PR changed before delivery');
}

export async function deliver({ api, ownerApi, assessment, config }) {
  if (assessment.provenance?.reasons?.length !== 1 || assessment.provenance.reasons[0] !== STALE
    || assessment.metadataAssessment?.eligible !== true) return { decision: 'not-a-qualified-refresh-subject' };
  const user = await ownerApi.get('https://api.github.com/user');
  requireProof(user?.login === config.ownerApprovalLogin && user.id === config.ownerApprovalUserId, 'owner identity mismatch');
  const { number } = assessment.pull;
  const head = assessment.pull.head?.sha;
  requireProof(positive(number) && typeof head === 'string' && /^[0-9a-f]{40}$/u.test(head), 'invalid subject');
  await current(api, number, head, config);
  const rows = await ownerApi.paginate(`/issues/${number}/comments`);
  requireProof(Array.isArray(rows) && rows.every((row) => object(row) && positive(row.id) && typeof row.body === 'string')
    && new Set(rows.map((row) => row.id)).size === rows.length, 'incomplete or duplicate comment inventory');
  const intents = [];
  for (const row of rows) {
    if (!nativeOwner(row, config)) continue;
    const matches = [...row.body.matchAll(INTENT)];
    const relevant = matches.filter((match) => match[1] === head);
    if (!relevant.length) continue;
    requireProof(matches.length === 1 && relevant.length === 1, 'ambiguous refresh intent');
    const command = relevant[0][3];
    requireProof(row.body.startsWith(`@dependabot ${command}\n`), 'malformed refresh intent');
    intents.push({ row, command });
  }
  if (!intents.length) return { decision: 'no-native-owner-intent' };
  // A new base cannot reset a source-head/command budget or regress escalation.
  const phase = intents.some(({ command }) => command === 'recreate') ? 'recreate' : 'rebase';
  const { row: intent, command } = intents.filter((item) => item.command === phase).sort((a, b) => a.row.id - b.row.id)[0];
  const literal = `@dependabot ${command}`;
  let state = receiptFor(intent.body, intent.id, head, command);
  const floor = state?.floor ?? intent.id;
  const sent = rows.filter((row) => row.id > floor && nativeOwner(row, config) && row.body === literal);
  requireProof(sent.length <= 1, 'ambiguous standalone delivery; no replay');
  if (state?.state === 'delivered') {
    requireProof(sent.length === 1 && sent[0].id === state.delivered, 'delivery receipt lost its native command');
    return { decision: 'already-delivered', comment: sent[0].id };
  }
  if (sent.length) {
    state = { intent: intent.id, head, command, floor, state: 'delivered', delivered: sent[0].id };
    await save(ownerApi, intent, state);
    return { decision: 'recovered-delivery', comment: sent[0].id };
  }
  requireProof(state === null, 'ambiguous prior POST; refusing automatic replay');
  state = { intent: intent.id, head, command, floor: Math.max(...rows.map((row) => row.id)), state: 'sending', delivered: null };
  await save(ownerApi, intent, state);
  await current(api, number, head, config);
  const result = await ownerApi.post(`/issues/${number}/comments`, { body: literal });
  requireProof(positive(result?.id), 'command POST returned no identity');
  const posted = await ownerApi.get(`/issues/comments/${result.id}`);
  requireProof(posted?.id === result.id && posted.id > state.floor
    && nativeOwner(posted, config) && posted.body === literal, 'command readback failed');
  state.state = 'delivered';
  state.delivered = posted.id;
  await save(ownerApi, intent, state);
  return { decision: 'delivered', comment: posted.id };
}

export function bindDeliveryConfig(raw, validate) {
  // This adapter is exclusively an accepted-main controller. File data may
  // confirm that identity, but must not select an outbound branch request.
  requireProof(object(raw) && raw.baseBranch === 'main', 'policy must target literal main');
  requireProof(validate(raw).length === 0, 'invalid governance policy');
  return Object.freeze({ ...raw, baseBranch: 'main' });
}

export async function main() {
  requireProof(['push', 'schedule', 'workflow_run', 'workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME)
    && process.env.GITHUB_REF === 'refs/heads/main', 'not trusted-main execution');
  const governance = await import('./dependency-governance.mjs');
  const config = bindDeliveryConfig(
    JSON.parse(readFileSync(new URL('../dependency-governance.json', import.meta.url), 'utf8')),
    governance.validateConfig,
  );
  const options = { repository: process.env.GITHUB_REPOSITORY, maxPaginationPages: config.maxPaginationPages };
  const api = new governance.GitHubApi({ ...options, token: process.env.GITHUB_TOKEN });
  const ownerApi = new governance.GitHubApi({ ...options, token: process.env.DEPENDABOT_OWNER_TOKEN });
  const reports = [];
  for (const pull of await api.paginate('/pulls?state=open')) {
    if (pull.user?.login !== config.botLogin || pull.user?.id !== config.botUserId) continue;
    const assessment = await governance.assessPull(api, pull.number, config, { includeQualification: false });
    reports.push({ pr: pull.number, ...await deliver({ api, ownerApi, assessment, config }) });
  }
  console.log(JSON.stringify({ refreshDelivery: reports }));
}
const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invoked === import.meta.url) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
