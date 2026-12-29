import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/db.mjs';
import { ModelDeckService } from '../src/service.mjs';

// CLIProxyAPI state: /api/state Codex accounts carry additive pool membership
// and, when present, `proxyWeight` read from the proxy's auth files, joined by
// the #108 remembered `tokens.account_id` identifier (Codex daemon identities
// are empty). Claude accounts never carry pool state. The proxy is optional
// tooling: an unavailable directory or one with no parseable auth object omits
// pool state entirely, never reporting a guessed absence.

function makeFixture({ authFiles, serviceOptions = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-proxyweights-'));
  const claudeHome = path.join(root, 'claude-profiles', 'work');
  const codexHome = path.join(root, 'profiles', 'codex-work');
  fs.mkdirSync(claudeHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  let cliproxyAuthDir = null;
  if (authFiles) {
    cliproxyAuthDir = path.join(root, 'cliproxy-auth');
    fs.mkdirSync(cliproxyAuthDir, { recursive: true });
    for (const [name, content] of Object.entries(authFiles)) {
      fs.writeFileSync(path.join(cliproxyAuthDir, name), content);
    }
  }
  const store = new Store(':memory:');
  const claude = store.saveAccount({
    provider: 'claude', label: 'Business', identity: 'Tim@Example.COM',
    profileRef: claudeHome, isDefault: true,
  });
  const codex = store.saveAccount({
    provider: 'codex', label: 'Business Codex', identity: '',
    profileRef: codexHome, isDefault: true,
  });
  const service = new ModelDeckService(store, {
    claudeProfilesDir: path.join(root, 'claude-profiles'),
    codexProfilesDir: path.join(root, 'profiles'),
    cliproxyAuthDir,
    setTimeout: () => 0,
    clearTimeout: () => {},
    platform: 'linux',
    claudeCredentialsPresent: async () => true,
    ...serviceOptions,
  });
  return { root, store, service, claude, codex, claudeHome, codexHome, cliproxyAuthDir };
}

function cleanup(fixture) {
  fixture.store.close();
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

const POOL_FIELDS = ['proxyPool', 'proxyWeight', 'proxyFableExcluded', 'proxyCredential', 'proxyCredentialDetail', 'proxyRelogin'];

test('TRIPWIRE claude-has-no-pool-state: a Claude file in the pool folder puts no pool field on the Claude account, and Codex still reads absent', async (t) => {
  // Leaving a key out and sending it as null or `absent` are different things
  // to the app: `absent` makes it offer to add the account to the pool.
  const fixture = makeFixture({
    authFiles: {
      'claude-tim@example.com.json': JSON.stringify({
        type: 'claude', email: 'tim@example.com', weight: 4, access_token: 'never-read',
        'excluded-models': ['claude-fable-5'],
      }),
    },
  });
  t.after(() => cleanup(fixture));
  const accounts = await fixture.service.accountsWithAuthState();
  const claude = accounts.find((account) => account.provider === 'claude');
  for (const key of POOL_FIELDS) assert.ok(!Object.hasOwn(claude, key), `${key} must be left out for Claude`);
  assert.equal(accounts.find((account) => account.provider === 'codex').proxyPool, 'absent');
});

test('a recognized identity makes pool state knowable even without a valid weight (#279)', async (t) => {
  const fixture = makeFixture({
    authFiles: {
      'codex-member.json': JSON.stringify({ type: 'codex', account_id: 'acct-uuid-1', weight: 'not-a-weight' }),
    },
  });
  t.after(() => cleanup(fixture));
  fixture.service.codexAccountIdentifiers.set(fixture.codex.id, 'acct-uuid-1');

  const peerHome = path.join(path.dirname(fixture.codexHome), 'peer');
  fs.mkdirSync(peerHome, { mode: 0o700 });
  const peer = fixture.store.saveAccount({ provider: 'codex', label: 'Peer', profileRef: peerHome });
  fixture.service.codexAccountIdentifiers.set(peer.id, 'acct-uuid-peer');

  const accounts = await fixture.service.accountsWithAuthState();
  const member = accounts.find((account) => account.id === fixture.codex.id);
  const absent = accounts.find((account) => account.id === peer.id);
  assert.equal(member.proxyPool, 'member');
  assert.ok(!('proxyWeight' in member), 'membership does not require a valid routing weight');
  assert.equal(absent.proxyPool, 'absent');
  assert.ok(!('proxyWeight' in absent));
});

test('weight 0 is a real value, not a missing one', async (t) => {
  const fixture = makeFixture({
    authFiles: { 'codex-member.json': JSON.stringify({ type: 'codex', account_id: 'acct-uuid-1', weight: 0 }) },
  });
  t.after(() => cleanup(fixture));
  fixture.service.codexAccountIdentifiers.set(fixture.codex.id, 'acct-uuid-1');
  const codex = (await fixture.service.accountsWithAuthState()).find((account) => account.provider === 'codex');
  assert.equal(codex.proxyWeight, 0);
});

test('codex accounts join by the remembered tokens.account_id identifier', async (t) => {
  const fixture = makeFixture({
    authFiles: {
      'codex-abc-someone@example.com-pro.json': JSON.stringify({
        type: 'codex', email: 'someone@example.com', account_id: 'acct-uuid-1', weight: 8,
      }),
    },
  });
  t.after(() => cleanup(fixture));

  // Before any refresh there is no remembered identifier: the pool is
  // knowable, but this account is not yet joinable to its auth-file row.
  let accounts = await fixture.service.accountsWithAuthState();
  let codex = accounts.find((a) => a.provider === 'codex');
  assert.equal(codex.proxyPool, 'absent');
  assert.equal(codex.proxyWeight, undefined);

  // The refresh pass reads tokens.account_id from the profile's auth.json
  // (the #108 evidence-memory path) — after it, the weight joins.
  fs.writeFileSync(
    path.join(fixture.codexHome, 'auth.json'),
    JSON.stringify({ tokens: { account_id: 'acct-uuid-1', id_token: 'x.y.z' } }),
  );
  await fixture.service.refreshCodexAccountIdentifier(fixture.codex);
  accounts = await fixture.service.accountsWithAuthState();
  codex = accounts.find((a) => a.provider === 'codex');
  assert.equal(codex.proxyPool, 'member');
  assert.equal(codex.proxyWeight, 8);
});

test('Claude routing booleans are top-level and Claude-only (#279)', async (t) => {
  const fixture = makeFixture({ authFiles: null });
  t.after(() => cleanup(fixture));

  let accounts = await fixture.service.accountsWithAuthState();
  let claude = accounts.find((account) => account.provider === 'claude');
  let codex = accounts.find((account) => account.provider === 'codex');
  assert.equal(claude.proxyRouted, false);
  assert.equal(claude.helperRouted, false);
  assert.ok(!('proxyRouted' in codex));
  assert.ok(!('helperRouted' in codex));

  fs.writeFileSync(path.join(fixture.claudeHome, 'settings.json'), JSON.stringify({
    apiKeyHelper: 'security find-generic-password -s cli-proxy-api-client -w',
    env: {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317',
      UNRELATED_SETTING: 'preserved',
    },
  }));
  accounts = await fixture.service.accountsWithAuthState();
  claude = accounts.find((account) => account.provider === 'claude');
  codex = accounts.find((account) => account.provider === 'codex');
  assert.equal(claude.proxyRouted, true);
  assert.equal(claude.helperRouted, true);
  assert.ok(!('proxyRouted' in codex));
  assert.ok(!('helperRouted' in codex));
});

test('pool state is omitted when the auth directory cannot establish membership truth (#279)', async (t) => {
  const assertOmitted = async (fixture, label) => {
    const accounts = await fixture.service.accountsWithAuthState();
    assert.ok(accounts.every((account) => !('proxyPool' in account)), label);
  };

  // No configured directory.
  const unconfigured = makeFixture({ authFiles: null });
  t.after(() => cleanup(unconfigured));
  await assertOmitted(unconfigured, 'unconfigured directory');

  // Configured, but missing.
  const missing = makeFixture({ authFiles: null });
  t.after(() => cleanup(missing));
  missing.service.cliproxyAuthDir = path.join(missing.root, 'missing-auth-dir');
  await assertOmitted(missing, 'missing directory');

  // Configured path is a file, so readdir reports ENOTDIR.
  const notDirectory = makeFixture({ authFiles: null });
  t.after(() => cleanup(notDirectory));
  const regularFile = path.join(notDirectory.root, 'not-a-directory');
  fs.writeFileSync(regularFile, 'fixture');
  notDirectory.service.cliproxyAuthDir = regularFile;
  await assertOmitted(notDirectory, 'ENOTDIR');

  // Readable but empty.
  const empty = makeFixture({ authFiles: {} });
  t.after(() => cleanup(empty));
  await assertOmitted(empty, 'empty directory');

  // Malformed/non-object JSON cannot establish that this is a live auth pool.
  const garbage = makeFixture({
    authFiles: {
      'broken.json': '{not json',
      'array.json': JSON.stringify([{ type: 'claude' }]),
      'scalar.json': JSON.stringify('not-an-auth-object'),
      'notes.txt': 'not an auth file',
    },
  });
  t.after(() => cleanup(garbage));
  await assertOmitted(garbage, 'only malformed or non-object files');

  // Any parseable auth object proves that the configured pool exists. A row
  // for an unsupported provider carries no join identity, so ModelDeck's
  // Codex account is affirmatively absent.
  const unsupported = makeFixture({
    authFiles: {
      'unsupported.json': JSON.stringify({ type: 'xai', email: 'other@example.invalid' }),
    },
  });
  t.after(() => cleanup(unsupported));
  const unsupportedAccounts = await unsupported.service.accountsWithAuthState();
  assert.equal(unsupportedAccounts.find((account) => account.provider === 'codex').proxyPool, 'absent');
});

test('codex accounts expose the remembered account_id identifier additively', async (t) => {
  // External joiners (the CLIProxyAPI rebalance job) need the identifier the
  // daemon already remembers — codex identities are empty. Claude accounts
  // and pre-refresh codex accounts omit the key entirely.
  const fixture = makeFixture({ authFiles: null });
  t.after(() => cleanup(fixture));

  let accounts = await fixture.service.accountsWithAuthState();
  assert.ok(accounts.every((a) => !('codexAccountId' in a)));

  fs.writeFileSync(
    path.join(fixture.codexHome, 'auth.json'),
    JSON.stringify({ tokens: { account_id: 'acct-uuid-9' } }),
  );
  await fixture.service.refreshCodexAccountIdentifier(fixture.codex);
  accounts = await fixture.service.accountsWithAuthState();
  assert.equal(accounts.find((a) => a.provider === 'codex').codexAccountId, 'acct-uuid-9');
  assert.ok(!('codexAccountId' in accounts.find((a) => a.provider === 'claude')));
});

test('absence in every direction omits the key entirely', async (t) => {
  // 1. No dir configured (the default in tests and non-proxy installs).
  const unconfigured = makeFixture({ authFiles: null });
  t.after(() => cleanup(unconfigured));
  let accounts = await unconfigured.service.accountsWithAuthState();
  assert.ok(accounts.every((a) => !('proxyWeight' in a)));

  // 2. Configured dir that does not exist on disk.
  const missingDir = makeFixture({ authFiles: null, serviceOptions: {} });
  t.after(() => cleanup(missingDir));
  missingDir.service.cliproxyAuthDir = path.join(missingDir.root, 'nope');
  accounts = await missingDir.service.accountsWithAuthState();
  assert.ok(accounts.every((a) => !('proxyWeight' in a)));

  // 3. Files present but unmatchable / malformed / invalid weights.
  const garbage = makeFixture({
    authFiles: {
      'codex-other.json': JSON.stringify({ type: 'codex', account_id: 'acct-other', weight: 5 }),
      'codex-mine.json': JSON.stringify({ type: 'codex', account_id: 'acct-uuid-1', weight: 'heavy' }),
      'broken.json': '{not json',
      'notes.txt': 'ignored — not a .json auth file',
      'xai-tim@example.com.json': JSON.stringify({ type: 'xai', email: 'tim@example.com', weight: 5 }),
    },
  });
  t.after(() => cleanup(garbage));
  garbage.service.codexAccountIdentifiers.set(garbage.codex.id, 'acct-uuid-1');
  accounts = await garbage.service.accountsWithAuthState();
  assert.ok(accounts.every((a) => !('proxyWeight' in a)));
});

test('TRIPWIRE pin-bump-excluded-key: both spellings of the exclusion list are read', async (t) => {
  // CLIProxyAPI >= v7.2.140 canonicalizes `excluded-models` to
  // `excluded_models` on load and writes the file back. The config linter
  // reads these lists, so a file must say the same thing before and after the
  // proxy has touched it.
  const fixture = makeFixture({
    authFiles: {
      'hyphen.json': JSON.stringify({ type: 'claude', email: 'tim@example.com', weight: 8, 'excluded-models': ['claude-fable-5'] }),
      'underscore.json': JSON.stringify({ type: 'claude', email: 'tim@example.com', weight: 8, excluded_models: ['claude-fable-5'] }),
    },
  });
  t.after(() => cleanup(fixture));
  const { files } = await fixture.service.readProxyWeights();
  assert.deepEqual(files.map((file) => file.excludedModels), [['claude-fable-5'], ['claude-fable-5']]);
});

test('negative and non-integer weights are ignored; a valid sibling still joins', async (t) => {
  const fixture = makeFixture({
    authFiles: {
      'codex-mine.json': JSON.stringify({ type: 'codex', account_id: 'acct-uuid-1', weight: 7 }),
      'codex-neg.json': JSON.stringify({ type: 'codex', account_id: 'acct-uuid-1', weight: -3 }),
      'codex-zfrac.json': JSON.stringify({ type: 'codex', account_id: 'acct-uuid-1', weight: 2.5 }),
    },
  });
  t.after(() => cleanup(fixture));
  fixture.service.codexAccountIdentifiers.set(fixture.codex.id, 'acct-uuid-1');
  const accounts = await fixture.service.accountsWithAuthState();
  assert.equal(accounts.find((account) => account.provider === 'codex').proxyWeight, 7);
});
