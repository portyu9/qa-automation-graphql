/* global structuredClone */
import assert from 'node:assert/strict';
import test from 'node:test';
import process from 'node:process';
import { bindDeliveryConfig, deliver, main } from './dependabot-refresh-delivery.mjs';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const config = { ownerApprovalLogin: 'owner', ownerApprovalUserId: 7, botLogin: 'dependabot[bot]', botUserId: 8, baseBranch: 'main' };
const owner = { login: 'owner', id: 7 };
function comment(id, body, extra = {}) {
  return { id, body, user: { ...owner }, performed_via_github_app: null, ...extra };
}
function intent(id = 10, command = 'rebase', head = HEAD, base = BASE) {
  return comment(id, `@dependabot ${command}\n\n<!-- dependency-owner-refresh:v1:${head}:${base}:${command} -->\nAudit text`);
}
function fixture() {
  const api = {
    repository: 'fixture/qa', rows: [intent()], posts: [], patches: [], failure: '', onPatch: () => {},
    pull: { number: 4, state: 'open', user: { login: config.botLogin, id: config.botUserId },
      head: { sha: HEAD, repo: { full_name: 'fixture/qa' } }, base: { ref: 'main', repo: { full_name: 'fixture/qa' } } },
    async get(path) {
      if (path === 'https://api.github.com/user') return { ...owner };
      if (path === '/pulls/4') return structuredClone(this.pull);
      assert.match(path, /^\/issues\/comments\/\d+$/u);
      return structuredClone(this.rows.find((row) => row.id === Number(path.split('/').at(-1))));
    },
    async paginate(path) { assert.equal(path, '/issues/4/comments'); return structuredClone(this.rows); },
    async patch(path, value) {
      const row = this.rows.find((item) => item.id === Number(path.split('/').at(-1)));
      this.patches.push(structuredClone(value)); row.body = value.body; this.onPatch();
      if (this.failure === 'receipt' && this.posts.length) throw new Error('receipt response lost');
      return structuredClone(row);
    },
    async post(path, value) {
      assert.equal(path, '/issues/4/comments'); this.posts.push(structuredClone(value));
      if (this.failure === 'before') throw new Error('ambiguous POST');
      const row = comment(Math.max(...this.rows.map((item) => item.id)) + 1, value.body);
      this.rows.push(row);
      if (this.failure === 'after') throw new Error('POST response lost');
      return structuredClone(row);
    },
  };
  const assessment = { pull: structuredClone(api.pull), provenance: { reasons: ['PR is not rebased directly on the current base branch head'] }, metadataAssessment: { eligible: true } };
  const run = () => deliver({ api, ownerApi: api, assessment, config });
  return { api, assessment, run };
}

test('literal-only command follows confirmed write-ahead receipt and is never repeated', async () => {
  const { api, run } = fixture();
  assert.equal((await run()).decision, 'delivered');
  assert.deepEqual(api.posts, [{ body: '@dependabot rebase' }]);
  assert.match(api.patches[0].body, /"state":"sending"/u);
  assert.match(api.patches[1].body, /"state":"delivered"/u);
  assert.equal((await run()).decision, 'already-delivered');
  assert.equal(api.posts.length, 1);
});
test('existing witnessed literal command is adopted without POST', async () => {
  const { api, run } = fixture(); api.rows.push(comment(11, '@dependabot rebase'));
  assert.equal((await run()).decision, 'recovered-delivery'); assert.equal(api.posts.length, 0);
});
test('unknown POST failure cannot be replayed', async () => {
  const { api, run } = fixture(); api.failure = 'before'; await assert.rejects(run);
  api.failure = ''; await assert.rejects(run, /refusing automatic replay/u); assert.equal(api.posts.length, 1);
});
test('lost POST response is recovered from unique exact readback', async () => {
  const { api, run } = fixture(); api.failure = 'after'; await assert.rejects(run);
  api.failure = ''; assert.equal((await run()).decision, 'recovered-delivery'); assert.equal(api.posts.length, 1);
});
test('lost final receipt response does not repeat the command', async () => {
  const { api, run } = fixture(); api.failure = 'receipt'; await assert.rejects(run);
  api.failure = ''; assert.equal((await run()).decision, 'already-delivered'); assert.equal(api.posts.length, 1);
});
test('new main receipts cannot reset the head-bound delivery budget', async () => {
  const { api, run } = fixture(); await run(); api.rows.push(intent(20, 'rebase', HEAD, 'c'.repeat(40)));
  assert.equal((await run()).decision, 'already-delivered'); assert.equal(api.posts.length, 1);
});
test('authorized recreate dominates later rebase without a fresh command budget', async () => {
  const { api, run } = fixture(); api.rows.push(intent(12, 'recreate')); await run();
  api.rows.push(intent(20)); assert.equal((await run()).decision, 'already-delivered');
  assert.deepEqual(api.posts, [{ body: '@dependabot recreate' }]);
});
test('head race after receipt cannot send a command', async () => {
  const { api, run } = fixture(); api.onPatch = () => { api.pull.head.sha = 'c'.repeat(40); };
  await assert.rejects(run, /PR changed/u); assert.equal(api.posts.length, 0);
});
test('unconfirmed receipt is not permission to POST', async () => {
  const { api, run } = fixture(); api.patch = async () => null;
  await assert.rejects(run, /PATCH not confirmed/u); assert.equal(api.posts.length, 0);
});
test('observed owner edit is not overwritten', async () => {
  const { api, run } = fixture(); const get = api.get.bind(api);
  api.get = async (path) => { const row = await get(path); if (path.includes('/comments/')) row.body += ' edited'; return row; };
  await assert.rejects(run, /intent changed/u); assert.equal(api.posts.length + api.patches.length, 0);
});
test('altered command cannot become delivery evidence', async () => {
  const { api, run } = fixture(); const post = api.post.bind(api);
  api.post = async (...args) => { const row = await post(...args); api.rows.at(-1).body += '\nAudit'; return row; };
  await assert.rejects(run, /readback failed/u); await assert.rejects(run, /refusing automatic replay/u); assert.equal(api.posts.length, 1);
});
test('deleted delivered command never permits reposting', async () => {
  const { api, run } = fixture(); await run(); api.rows.pop();
  await assert.rejects(run, /lost its native command/u); assert.equal(api.posts.length, 1);
});
for (const kind of ['app', 'missing-app', 'wrong-login', 'wrong-id', 'wrong-head']) {
  test(`native-owner intent rejects ${kind}`, async () => {
    const { api, run } = fixture();
    if (kind === 'app') api.rows[0].performed_via_github_app = { id: 1 };
    if (kind === 'missing-app') delete api.rows[0].performed_via_github_app;
    if (kind === 'wrong-login') api.rows[0].user.login = 'attacker';
    if (kind === 'wrong-id') api.rows[0].user.id = 999;
    if (kind === 'wrong-head') api.rows = [intent(10, 'rebase', 'c'.repeat(40))];
    assert.equal((await run()).decision, 'no-native-owner-intent'); assert.equal(api.posts.length, 0);
  });
}
for (const kind of ['unsigned', 'not-stale', 'mixed-provenance']) {
  test(`unqualified subject rejects ${kind}`, async () => {
    const { api, assessment, run } = fixture();
    if (kind === 'unsigned') assessment.metadataAssessment.eligible = false;
    if (kind === 'not-stale') assessment.provenance.reasons = [];
    if (kind === 'mixed-provenance') assessment.provenance.reasons.push('unsigned');
    assert.equal((await run()).decision, 'not-a-qualified-refresh-subject'); assert.equal(api.posts.length, 0);
  });
}
for (const kind of ['closed', 'foreign', 'wrong-base', 'wrong-bot']) {
  test(`live PR rejects ${kind}`, async () => {
    const { api, run } = fixture();
    if (kind === 'closed') api.pull.state = 'closed';
    if (kind === 'foreign') api.pull.head.repo.full_name = 'other/repo';
    if (kind === 'wrong-base') api.pull.base.ref = 'release';
    if (kind === 'wrong-bot') api.pull.user.id = 999;
    await assert.rejects(run, /PR changed/u); assert.equal(api.posts.length, 0);
  });
}
for (const kind of ['duplicate-inventory', 'duplicate-delivery', 'duplicate-intent', 'malformed-intent', 'malformed-receipt']) {
  test(`ambiguous input rejects ${kind}`, async () => {
    const { api, run } = fixture();
    if (kind === 'duplicate-inventory') api.rows.push(structuredClone(api.rows[0]));
    if (kind === 'duplicate-delivery') api.rows.push(comment(11, '@dependabot rebase'), comment(12, '@dependabot rebase'));
    if (kind === 'duplicate-intent') api.rows[0].body += '\n' + intent().body;
    if (kind === 'malformed-intent') api.rows[0].body = api.rows[0].body.replace('@dependabot rebase', '@dependabot ignore');
    if (kind === 'malformed-receipt') api.rows[0].body += '\n<!-- dependency-refresh-delivery:v1:bad -->';
    await assert.rejects(run); assert.equal(api.posts.length, 0);
  });
}
test('incomplete comment collection is not empty evidence', async () => {
  const { api, run } = fixture(); api.paginate = async () => { throw new Error('pagination bound'); };
  await assert.rejects(run, /pagination/u); assert.equal(api.posts.length + api.patches.length, 0);
});
test('wrong owner credential cannot mutate', async () => {
  const { api, run } = fixture(); const get = api.get.bind(api);
  api.get = async (path) => path === 'https://api.github.com/user' ? { login: 'attacker', id: 1 } : get(path);
  await assert.rejects(run, /owner identity/u); assert.equal(api.posts.length + api.patches.length, 0);
});
test('invalid receipt fields and subjects are rejected without replay', async () => {
  for (const change of [{ head: 'c'.repeat(40) }, { intent: true }, { command: 'ignore' }, { floor: true }, { state: 'done' }, { delivered: 0 }, { extra: 'x' }]) {
    const { api, run } = fixture(); await run();
    api.rows[0].body = api.rows[0].body.replace(/(<!-- dependency-refresh-delivery:v1:)(\{[^\n]+\})/u,
      (_match, prefix, encoded) => prefix + JSON.stringify({ ...JSON.parse(encoded), ...change }));
    await assert.rejects(run); assert.equal(api.posts.length, 1);
  }
});
test('untrusted execution is refused before loading any credentialed controller', async () => {
  const previous = { event: process.env.GITHUB_EVENT_NAME, ref: process.env.GITHUB_REF };
  try {
    for (const [event, ref] of [['pull_request', 'refs/heads/main'], ['pull_request_target', 'refs/heads/main'], ['push', 'refs/heads/other']]) {
      process.env.GITHUB_EVENT_NAME = event; process.env.GITHUB_REF = ref;
      await assert.rejects(main, /not trusted-main/u);
    }
  } finally {
    if (previous.event === undefined) delete process.env.GITHUB_EVENT_NAME; else process.env.GITHUB_EVENT_NAME = previous.event;
    if (previous.ref === undefined) delete process.env.GITHUB_REF; else process.env.GITHUB_REF = previous.ref;
  }
});


test('delivery policy independently binds outbound base selection to literal main', () => {
  let calls = 0;
  const raw = { baseBranch: 'main', unchangedPolicy: ['retain-all-gates'] };
  const bound = bindDeliveryConfig(raw, (value) => { calls += 1; assert.equal(value, raw); return []; });
  assert.equal(calls, 1);
  assert.equal(bound.baseBranch, 'main');
  assert.equal(bound.unchangedPolicy, raw.unchangedPolicy);
  raw.baseBranch = 'release';
  assert.equal(bound.baseBranch, 'main');
  assert.ok(Object.isFrozen(bound));
  assert.throws(() => { bound.baseBranch = 'release'; }, TypeError);
});
test('alternate malformed and missing file-derived branch targets fail before validation or transport', () => {
  for (const value of [null, [], {}, { baseBranch: 'release' }, { baseBranch: 'main\n' },
    { baseBranch: '../private' }, { baseBranch: true }, { baseBranch: 'https://attacker.invalid' }]) {
    assert.throws(() => bindDeliveryConfig(value, () => { assert.fail('must not continue'); }), /literal main/u);
  }
});
test('literal main never bypasses independent full governance validation', () => {
  assert.throws(() => bindDeliveryConfig({ baseBranch: 'main' }, () => ['invalid scanner policy']), /invalid governance policy/u);
});
