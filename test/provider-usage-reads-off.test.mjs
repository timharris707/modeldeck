// Issue #847 — a Mac can be set so that ModelDeck uses no stored sign-in.
//
// TRIPWIRE provider-usage-reads-off: with providerUsageReadsEnabled off, a
// refresh (scheduled or the deck's Refresh button) and an account check use no
// stored Codex or Grok sign-in. Every such read below throws if called, so any
// path that slips through fails here. Claude's numbers still arrive and its
// sign-in can be checked: Claude Code is asked, and uses its own (decision 0049).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/db.mjs';
import { ModelDeckService } from '../src/service.mjs';

const CLAUDE_ROWS = [{ scope: 'weekly', usedPercent: 10, source: 'fixture' }];

function fixture(t, settings) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-847-')));
  const store = new Store(':memory:');
  store.saveSettings({ autoRefreshEnabled: false, claudeManaged: true, codexManaged: true, ...settings });
  // Each home holds a sign-in file, so a read that got through would find one.
  const [account, codex, grok] = [['claude', 'profiles'], ['codex', 'codex'], ['grok', 'grok']].map(([provider, parent]) => {
    const profile = path.join(root, parent, 'probe');
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(profile), 0o700);
    fs.writeFileSync(path.join(profile, 'auth.json'), JSON.stringify({ tokens: { account_id: 'placeholder' } }), { mode: 0o600 });
    return store.saveAccount({ provider, label: `${provider} probe`, identity: 'probe@example.invalid', profileRef: profile });
  });
  let asks = 0;
  const reads = [];
  const read = (name) => async () => { reads.push(name); throw new Error(`stored sign-in read: ${name}`); };
  const service = new ModelDeckService(store, {
    dataDir: root, claudeProfilesDir: path.join(root, 'profiles'), codexProfilesDir: path.join(root, 'codex'),
    claudeActiveLink: path.join(root, 'active-claude'), codexActiveLink: path.join(root, 'active-codex'),
    claudeShellEnvFile: path.join(root, 'env.sh'), zshenvPath: path.join(root, '.zshenv'),
    platform: 'linux', listProviderProcesses: async () => [],
    fetchClaude: async () => { asks += 1; return CLAUDE_ROWS; },
    fetchCodex: read('fetchCodex'), fetchGrok: read('fetchGrok'),
    readClaudeAuth: async () => ({ authenticated: true, identity: 'probe@example.invalid' }), readCodexAuth: read('readCodexAuth'),
    readCodexPlan: read('readCodexPlan'), readCodexAccountId: read('readCodexAccountId'),
    exec: async (program, args) => {
      if (program !== 'claude') return read('exec')();
      return { stdout: args[0] === '--version' ? '2.1.356 (Claude Code)' : JSON.stringify({ loggedIn: true, email: 'probe@example.invalid' }) };
    },
  });
  t.after(async () => { await service.stopAutoRefresh(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { service, account, codex, grok, reads, asks: () => asks };
}

test('TRIPWIRE provider-usage-reads-off: Claude Code is asked, and no refresh or check uses a stored sign-in', async (t) => {
  const { service, account, codex, grok, reads, asks } = fixture(t, { providerUsageReadsEnabled: false });
  for (const asked of [false, true]) {
    const refresh = await service.refreshAll({ asked });
    assert.equal(refresh.usageReadsOff, true);
    assert.deepEqual(refresh.claude, { ok: true, profiles: [{ accountId: account.id, ok: true, snapshotCount: 1 }] });
    assert.deepEqual([refresh.codex, refresh.grok], [null, null]);
  }
  assert.equal(asks(), 2);
  assert.deepEqual(service.store.latestUsage().map((row) => [row.accountId, row.usedPercent]), [[account.id, 10]]);
  await service.refreshCodex();
  await service.refreshGrok();
  for (const { id } of [codex, grok]) await assert.rejects(service.verifyAccount(id), (error) => error.statusCode === 409);
  assert.deepEqual(reads.filter((name) => name !== 'exec'), []);
});

// Without this a Claude sign-in that broke on such a Mac could not be repaired:
// its number stopped, and "Sign in again" could not finish.
test('TRIPWIRE claude-is-checked-with-reads-off: Verify and the identity check work, also after its folder moved', async (t) => {
  const { service, account } = fixture(t, { providerUsageReadsEnabled: false });
  service.store.saveAccount({ ...account, metadata: { claudeHomeNeedsVerification: true } });
  assert.match((await service.refreshAll()).claude.profiles[0].error, /The Claude folder moved/);
  assert.equal((await service.verifyAccount(account.id)).authenticated, true);
  assert.equal((await service.refreshAll()).claude.ok, true);
  assert.equal(service.accountRefreshErrors.size, 0);
  assert.deepEqual(await service.verifyClaudeIdentity(account.id), { outcome: 'verified' });
});

// #847 review: the setting turned off after a refresh began; the Codex and Grok
// reads of that refresh must not start.
test('a refresh starts no Codex or Grok read when the setting turns off just before', async (t) => {
  const { service } = fixture(t, {});
  const started = [];
  service.ingestClaudeStatuslineSessionModels = async () => { service.store.saveSettings({ providerUsageReadsEnabled: false }); };
  service.refreshClaude = async () => { started.push('claude'); return []; };
  service.refreshCodex = async () => { started.push('codex'); return []; };
  service.refreshGrok = async () => { started.push('grok'); return []; };
  const refresh = await service.refreshAll();
  assert.deepEqual(started, ['claude']);
  assert.equal(refresh.usageReadsOff, true);
});

test('the setting defaults on, and then a refresh reaches every provider read', async (t) => {
  const { service, reads } = fixture(t, {});
  assert.equal(service.providerUsageReadsAllowed(), true);
  await service.refreshAll();
  // 'exec' is only the search for the codex program.
  assert.deepEqual(reads.filter((name) => name !== 'exec').sort(), ['fetchCodex', 'fetchGrok', 'readCodexAccountId', 'readCodexPlan']);
});

test('the setting only takes a boolean', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  assert.throws(() => store.saveSettings({ providerUsageReadsEnabled: 'off' }));
});

// #847 review: the setting can turn off during a local await just before a
// provider read. The read functions themselves refuse, so no timing reaches
// the provider.
test('the provider read functions refuse at the moment of the read, whatever ran before', async (t) => {
  const { service, reads } = fixture(t, { providerUsageReadsEnabled: false });
  for (const read of ['fetchCodex', 'fetchGrok', 'readCodexAuth', 'readCodexPlan', 'readCodexAccountId']) {
    assert.throws(() => service[read]({}), (error) => error.statusCode === 409, read);
  }
  assert.deepEqual(reads, []);
});

// #847 review: verify's executable lookup is awaited before its sign-in read.
test('account verify refuses when the setting turns off during its executable lookup', async (t) => {
  const { service, codex, reads } = fixture(t, {});
  service.spawnableToolPath = async (tool) => { service.store.saveSettings({ providerUsageReadsEnabled: false }); return tool; };
  await assert.rejects(service.verifyAccount(codex.id), (error) => error.statusCode === 409);
  assert.throws(() => service.readCodexAuth({}), (error) => error.statusCode === 409);
  assert.deepEqual(reads, []);
});

// #847 review: status line captures are local files and still arrive while
// the setting is off, even if the file watcher is unavailable.
test('a refresh with the setting off still picks up local status line captures', async (t) => {
  const { service, reads } = fixture(t, { providerUsageReadsEnabled: false });
  let ingested = 0;
  service.ingestClaudeStatuslineCaptures = async () => { ingested += 1; };
  assert.equal((await service.refreshAll()).usageReadsOff, true);
  assert.equal(ingested, 1);
  assert.deepEqual(reads, []);
});

// #847 review: a refusal must not overwrite an account's refresh error.
test('a refusal during refresh leaves the account\'s recorded refresh error unchanged', async (t) => {
  const { service, grok } = fixture(t, { providerUsageReadsEnabled: false });
  const expired = 'stored OAuth credentials have expired; sign in explicitly before refreshing';
  service.recordAccountRefreshResults([{ accountId: grok.id, ok: false, error: expired }]);
  const before = service.accountRefreshErrors.get(grok.id);
  const [result] = await service.refreshGrok();
  assert.equal(result.readsOff, true);
  assert.deepEqual(service.accountRefreshErrors.get(grok.id), before);
});

// The check before the move off the proxy runs by itself, so it does ask nothing
// while the setting is off.
test('the automatic move starts no claude while the setting is off', async (t) => {
  const { service, account } = fixture(t, { providerUsageReadsEnabled: false });
  service.exec = async () => { throw new Error('started a program'); };
  assert.equal(await service.claudeMoveHeldBy(account, account.profileRef), null);
});

// #847 review: the setting turns off inside refreshCodex, during its local awaits.
test('a Codex refresh reads nothing when the setting turns off during its identifier await', async (t) => {
  const { service, codex, reads } = fixture(t, {});
  service.refreshCodexPlanTier = async () => {};
  // Turn the setting off during the local await before the read.
  service.refreshCodexAccountIdentifier = async () => { await Promise.resolve(); service.store.saveSettings({ providerUsageReadsEnabled: false }); };
  const results = await service.refreshCodex();
  assert.deepEqual(results.map((r) => [r.accountId, r.ok, r.readsOff]), [[codex.id, false, true]]);
  assert.deepEqual(reads, []);
});
