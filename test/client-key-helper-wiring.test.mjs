// Issue #522 — which key item a proxy-waiting profile reads, and the records
// that prove what ModelDeck wrote. Nothing writes new routing any more
// (decision 0047); test/claude-move-off-proxy.test.mjs covers taking it out.
//
// Every fixture lives in a mkdtemp root: no shell profile outside it is
// written, no live Keychain is read (the darwin cases inject the `exec`
// seam), no proxy port is contacted, and no key material exists here at all —
// this half of the design never sees a raw key.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/db.mjs';
import { ModelDeckService } from '../src/service.mjs';
import {
  LEGACY_CLIENT_KEY_HELPER,
  LEGACY_CLIENT_KEY_SERVICE,
  assertClientKeyService,
  clientKeyHelperCommand,
  clientKeyService,
} from '../src/client-key-helper.mjs';
import { claudePinnedEnvFileContent, claudeProxyPointerShellSnippet } from '../src/adapters/claude.mjs';

const BASE_URL = 'http://127.0.0.1:8317';
// Per-profile Keychain items exist only on macOS; elsewhere they are refused (#808).
const macOnly = { skip: process.platform !== 'darwin' && 'per-profile client keys are macOS-only' };

function fixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-522-'));
  const profilesDir = path.join(root, 'profiles');
  const firstHome = path.join(profilesDir, 'first');
  const secondHome = path.join(profilesDir, 'second');
  for (const home of [firstHome, secondHome]) {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.chmodSync(home, 0o700);
  }
  const store = new Store(':memory:');
  store.saveSettings({ claudeManaged: true, codexManaged: true });
  const service = new ModelDeckService(store, {
    claudeActiveLink: path.join(root, 'active', '.claude'),
    codexActiveLink: path.join(root, 'active', '.codex'),
    claudeProfilesDir: profilesDir,
    cliproxyBaseUrl: BASE_URL,
    platform: 'linux',
    listProviderProcesses: async () => [],
    ...options,
  });
  return {
    root,
    firstHome,
    secondHome,
    store,
    service,
    envFile: path.join(root, 'claude-env.sh'),
    settingsOf: (home) => path.join(home, 'settings.json'),
    close() { store.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

function readSettings(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * TRIPWIRE (never-compromise #4, extending the #278/#301 shell-env writer
 * guard class into the per-profile world): the slug is the ONLY value #522
 * interpolates into a generated shell command, and every writer refuses a
 * service name ModelDeck did not derive rather than escaping it. If this test
 * ever has to be relaxed, a profile identifier has become a shell injection
 * vector in the pinned env file, the preview a user pastes, and settings.json
 * all at once.
 */
test('TRIPWIRE #522 helper-service-shape: only a derived, charset-restricted service reaches a command string', () => {
  assert.equal(clientKeyService('7f3c9e21-4a0b-4d55-9f8e-2c1b0a9d7e64'),
    'cli-proxy-api-client.7f3c9e21-4a0b-4d55-9f8e-2c1b0a9d7e64');
  assert.equal(assertClientKeyService(LEGACY_CLIENT_KEY_SERVICE), LEGACY_CLIENT_KEY_SERVICE);

  const hostileSlugs = [
    'Work',                       // uppercase
    'a b',                        // space
    'a"b',                        // quote
    'a$(id)',                     // command substitution
    'a\nadd-generic-password',    // second command
    '../etc',                     // traversal
    '',                           // empty
  ];
  for (const slug of hostileSlugs) {
    assert.throws(() => clientKeyService(slug), /\[a-z0-9-\]/, `slug refused: ${JSON.stringify(slug)}`);
  }
  // The bare legacy name is reserved: it can never be produced as a
  // per-profile service, and an empty slug cannot smuggle it back.
  assert.throws(() => assertClientKeyService("cli-proxy-api-client."), /\[a-z0-9-\]/);
  assert.throws(() => assertClientKeyService('other-service'), /client-key service/);

  // Both generated shell surfaces validate before quoting.
  assert.throws(() => claudeProxyPointerShellSnippet('cli-proxy-api-client.A'), /\[a-z0-9-\]/);
  assert.throws(() => claudePinnedEnvFileContent('/profiles/one', true, 'evil; rm -rf /'), /client-key service/);
  // …and validate even when the credential block is not emitted, so a bad
  // resolution cannot lie dormant until the next routing change.
  assert.throws(() => claudePinnedEnvFileContent('/profiles/one', false, 'evil'), /client-key service/);
});

/**
 * TRIPWIRE (never-compromise #4, the PR #29 clobber class): what ModelDeck
 * recorded about its own routing is daemon-owned. `clientKeyHelper` proves a
 * helper is ModelDeck's; `claudeDirect` says the profile was already moved.
 * An edit that drops either, or an API client that supplies either, would
 * make the move skip a profile or touch one that is the person's own.
 */
test('TRIPWIRE #522 helper-record-is-daemon-owned: an account edit can neither wipe nor forge the routing records', async (t) => {
  const data = fixture();
  t.after(() => data.close());
  const records = { clientKeyHelper: { mode: 'legacy', helper: LEGACY_CLIENT_KEY_HELPER }, claudeDirect: { movedAt: '2026-12-29T00:00:00.000Z' } };
  const first = data.store.saveAccount({ provider: 'claude', label: 'Work', profileRef: data.firstHome, metadata: records });
  const second = data.store.saveAccount({ provider: 'claude', label: 'Two', profileRef: data.secondHome });
  const edit = (account, metadata) => data.service.saveAccount({
    id: account.id, provider: 'claude', label: `${account.label} renamed`, profileRef: account.profileRef, metadata,
  });
  await edit(first, { somethingTheAppTracks: true });
  assert.deepEqual(data.store.getAccount(first.id).metadata, { ...records, somethingTheAppTracks: true, sharedTranscriptLinks: {} });
  await edit(second, records);
  assert.equal(data.store.getAccount(second.id).metadata.clientKeyHelper, undefined);
  assert.equal(data.store.getAccount(second.id).metadata.claudeDirect, undefined);
});

/**
 * TRIPWIRE (CodeRabbit, PR #532): the same guard across the AWAITS inside
 * saveAccount and verifyAccount. Both read the account, wait (seconds, for a
 * verify), then commit; a move landing in between must survive the commit.
 * Deterministic: the wait is held open on a gate the test resolves.
 */
test('TRIPWIRE #522 helper-record-survives-concurrent-save: a move recorded during a save or a verify is not clobbered', async (t) => {
  for (const kind of ['save', 'verify']) {
    let openGate;
    const gate = new Promise((resolve) => { openGate = resolve; });
    let reachedWindow;
    const entered = new Promise((resolve) => { reachedWindow = resolve; });
    const data = fixture({
      readClaudeAuth: async () => {
        reachedWindow();
        await gate;
        return { authenticated: true, identity: 'placeholder@example.test', plan: { subscriptionType: 'max', rateLimitTier: 'placeholder-tier' } };
      },
    });
    t.after(() => data.close());
    const account = data.store.saveAccount({ provider: 'claude', label: 'Work', identity: '', profileRef: data.firstHome });
    if (kind === 'save') data.service.ensureClaudeProfileExplainer = async () => { reachedWindow(); await gate; };
    const pending = kind === 'save'
      ? data.service.saveAccount({ id: account.id, provider: 'claude', label: 'Work', profileRef: data.firstHome, metadata: { somethingTheAppTracks: true } })
      : data.service.verifyAccount(account.id);
    await entered;
    data.service.recordClaudeMove(account.id);
    const recorded = data.store.getAccount(account.id).metadata.claudeDirect;
    openGate();
    await pending;
    const after = data.store.getAccount(account.id);
    assert.deepEqual(after.metadata.claudeDirect, recorded, kind);
    // The pending write still lands its own facts.
    if (kind === 'save') assert.equal(after.metadata.somethingTheAppTracks, true);
    else assert.equal(after.metadata.claudePlan.rateLimitTier, 'placeholder-tier');
  }
});

test('#522 a profile still waiting on the proxy reads its OWN key item, never another profile\'s', macOnly, async (t) => {
  const data = fixture();
  t.after(() => data.close());
  const first = data.store.saveAccount({ provider: 'claude', label: 'One', profileRef: data.firstHome });
  const second = data.store.saveAccount({ provider: 'claude', label: 'Two', profileRef: data.secondHome });
  const service = clientKeyService(first.id);
  data.store.saveAccount({ ...first, metadata: { clientKeyHelper: { mode: 'per-profile', service, helper: clientKeyHelperCommand(service) } } });
  for (const [home, helper] of [[data.firstHome, clientKeyHelperCommand(service)], [data.secondHome, LEGACY_CLIENT_KEY_HELPER]]) {
    fs.writeFileSync(data.settingsOf(home), JSON.stringify({ env: { ANTHROPIC_BASE_URL: BASE_URL }, apiKeyHelper: helper }), { mode: 0o600 });
  }
  await data.service.activateAccount(second.id);
  const env = fs.readFileSync(data.envFile, 'utf8');
  assert.ok(env.includes(`find-generic-password -s ${LEGACY_CLIENT_KEY_SERVICE} -w`));
  assert.ok(!env.includes(service));
  await data.service.activateAccount(first.id);
  assert.ok(fs.readFileSync(data.envFile, 'utf8').includes(service));
});
