// Decision 0047: the update takes every profile ModelDeck routed off the
// proxy, once its own sign-in is known to work, and leaves everything else
// alone. Temp folders and placeholder identities only; nothing here reads a
// real sign-in, a Keychain or a port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/db.mjs';
import { ModelDeckService } from '../src/service.mjs';
import { isLoopbackUrl } from '../src/claude-direct.mjs';
import { LEGACY_CLIENT_KEY_HELPER, clientKeyHelperCommand, clientKeyService } from '../src/client-key-helper.mjs';

const PROXY = 'http://127.0.0.1:8317';
const DIRECT = { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '' };
const EMAIL = 'one@example.invalid';
const EXPIRED = 'Claude usage refresh failed: stored OAuth credentials have expired; sign in explicitly before refreshing';
const REVOKED = 'Claude usage refresh failed: Anthropic refused the stored sign-in; sign in explicitly before refreshing';
const DENIED = 'macOS Keychain blocked ModelDeck from reading this sign-in';
const NOW = Date.parse('2026-12-29T20:00:00Z');
const routed = (extra = {}) => ({ ...extra, env: { ...extra.env, ANTHROPIC_BASE_URL: PROXY }, apiKeyHelper: LEGACY_CLIENT_KEY_HELPER });
const text = (value) => `${JSON.stringify(value, null, 2)}\n`;

function fixture(t, { settings = routed(), settingsText, account = {}, start = true, ...options } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-0047-')));
  const profilesDir = path.join(root, 'profiles');
  const home = path.join(profilesDir, 'one');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(profilesDir, 0o700);
  const settingsPath = path.join(home, 'settings.json');
  if (settings) fs.writeFileSync(settingsPath, settingsText ?? text(settings), { mode: 0o600 });
  const activeLink = path.join(root, 'active', '.claude');
  fs.mkdirSync(path.dirname(activeLink), { recursive: true });
  const store = new Store(':memory:');
  store.saveSettings({ claudeManaged: true, codexManaged: true, autoRefreshEnabled: false, autoRenewEnabled: false });
  const data = {
    root, profilesDir, home, settingsPath, activeLink, store, dataDir: path.join(root, 'data'),
    usage: async () => [{ scope: 'weekly', usedPercent: 10, source: 'fixture' }],
    status: { loggedIn: true, email: EMAIL },
    signedIn: true,
    calls: [],
    launchctl: [],
    version: '2.1.356',
    bootedAt: 0,
    read: () => fs.readFileSync(settingsPath, 'utf8'),
    json: () => JSON.parse(fs.readFileSync(settingsPath, 'utf8')),
  };
  data.service = new ModelDeckService(store, {
    claudeProfilesDir: profilesDir,
    claudeActiveLink: activeLink,
    codexActiveLink: path.join(root, 'active', '.codex'),
    claudeShellEnvFile: path.join(root, 'claude-env.sh'),
    dataDir: data.dataDir,
    platform: 'linux',
    cliproxyBaseUrl: PROXY,
    now: () => data.now ?? NOW,
    bootedAt: () => data.bootedAt,
    listProviderProcesses: async () => ['claude'],
    claudeCredentialsPresent: async () => data.signedIn,
    fetchClaude: async ({ claudeConfigDir }) => { data.calls.push(`usage ${path.basename(claudeConfigDir)}`); return data.usage(claudeConfigDir); },
    registryFetch: async () => { throw new Error('no network in tests'); },
    readClaudeAuth: async () => ({ authenticated: true, identity: EMAIL }),
    exec: async (command, args) => {
      await data.command?.(args);
      if (command === '/bin/launchctl') { data.launchctl.push(args.join(' ')); return { stdout: '' }; }
      if (args[0] === '--version') return { stdout: `${data.version} (Claude Code)` };
      data.calls.push(args.join(' '));
      if (args[0] === 'auth') return { stdout: JSON.stringify(data.status) };
      throw new Error(`unexpected command: ${args.join(' ')}`);
    },
    ...options,
  });
  data.account = store.saveAccount({ provider: 'claude', label: 'One', profileRef: home, identity: EMAIL, ...account });
  data.settle = async () => { while (data.service.claudeMovePromise) await data.service.claudeMovePromise; };
  data.start = async () => { data.service.startAutoRefresh(); await Promise.allSettled(data.service.autoRefreshStartupTasks); await data.settle(); };
  data.state = async () => (await data.service.accountsWithAuthState())[0];
  data.copy = (folder = home) => path.join(data.dataDir, 'claude-settings-before-direct',
    `${path.basename(folder)}-${crypto.createHash('sha256').update(folder).digest('hex').slice(0, 8)}.json`);
  // Another profile folder, listed only if the test lists it.
  data.profile = (name, content, parent = profilesDir) => {
    const dir = path.join(parent, name);
    const file = path.join(dir, 'settings.json');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(parent, 0o700);
    fs.writeFileSync(file, typeof content === 'string' ? content : text(content), { mode: 0o600 });
    return { dir, file, read: () => fs.readFileSync(file, 'utf8'), json: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
  };
  data.list = (label, profile, extra = {}) => store.saveAccount({ provider: 'claude', label, profileRef: profile.dir, identity: `${label}@example.invalid`, ...extra });
  data.restarted = () => { data.bootedAt = Date.now() + 60_000; return data.service.startClaudeMove(); };
  t.after(async () => { await data.service.stopAutoRefresh(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { data, ready: start ? data.start() : Promise.resolve() };
}

const OK = async () => [{ scope: 'weekly', usedPercent: 1, source: 'fixture' }];
const fail = (message) => async () => { throw new Error(message); };
const pins = (folder) => ['unsetenv CLAUDE_SECURESTORAGE_CONFIG_DIR', ...['CLAUDE_CONFIG_DIR', 'MODELDECK_LAUNCHD_CLAUDE_PIN'].map((name) => `setenv ${name} ${folder}`)];
const quiet = (t) => { t.mock.method(console, 'log', () => {}); t.mock.method(console, 'error', () => {}); };

test('a routed 1.1.30 profile ends direct with every other byte of meaning kept, and a private copy of the old file', async (t) => {
  quiet(t);
  const before = `{
  "opaque": "  snowman ☃ ",
  "unsafeInteger": 9007199254740993,
  "negativeZero": -0,
  "env": { "KEEP_ME": "  spaced  ", "ANTHROPIC_BASE_URL": "${PROXY}" },
  "apiKeyHelper": ${JSON.stringify(LEGACY_CLIENT_KEY_HELPER)},
  "statusLine": { "type": "command", "command": "printf mine" }
}
`;
  const { data, ready } = fixture(t, { settingsText: before });
  fs.chmodSync(data.settingsPath, 0o640);
  await ready;

  const after = data.json();
  assert.deepEqual(after.env, { KEEP_ME: '  spaced  ', ...DIRECT });
  assert.equal(Object.hasOwn(after, 'apiKeyHelper'), false);
  assert.deepEqual(after.statusLine, { type: 'command', command: 'printf mine' });
  assert.match(data.read(), /"unsafeInteger": 9007199254740993/);
  assert.match(data.read(), /"negativeZero": -0/);
  assert.equal(fs.statSync(data.settingsPath).mode & 0o777, 0o640);

  assert.equal(fs.readFileSync(data.copy(), 'utf8'), before);
  assert.equal(fs.statSync(data.copy()).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(data.copy())).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(path.dirname(data.copy())), [path.basename(data.copy())]);

  const state = await data.state();
  assert.equal(state.proxyMove, 'moved');
  assert.equal(state.proxyRouted, false);
  assert.equal(state.cliproxyRouted, false);
  assert.equal(state.renew.authOverride, false, 'the empty key is "unset", so renewal still works');
  assert.deepEqual(data.calls, ['usage one', 'auth status --json'], 'no command that could spend allowance');
});

test('TRIPWIRE: an open session never sees the address disappear or the key helper go without a new address', async (t) => {
  quiet(t);
  const { data, ready } = fixture(t, { start: false });
  await ready;
  const writes = [];
  const write = data.service.writeClaudeProfileSettings.bind(data.service);
  data.service.writeClaudeProfileSettings = async (file, content) => { writes.push(JSON.parse(content)); return write(file, content); };
  await data.start();
  // One write. A removed apiKeyHelper reaches a running session at once and a
  // removed address does not, so a plain delete would send the person's own
  // sign-in to the local port.
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].env, DIRECT);
});

test('the three values go again after the machine has restarted, and not before', async (t) => {
  quiet(t);
  const { data, ready } = fixture(t, { settings: routed({ theme: 'dark' }) });
  await ready;
  const moved = fs.statSync(data.copy()).mtimeMs;
  data.bootedAt = moved - 1;
  await data.service.startClaudeMove();
  assert.deepEqual(data.json(), { theme: 'dark', env: DIRECT });
  data.bootedAt = moved + 1;
  await data.service.startClaudeMove();
  assert.deepEqual(data.json(), { theme: 'dark' });
  assert.equal((await data.state()).proxyMove, 'moved');
  assert.deepEqual(JSON.parse(fs.readFileSync(data.copy(), 'utf8')), routed({ theme: 'dark' }), 'the copy is still the old file');
});

test('TRIPWIRE: values a person set are never tidied away: after the move, after the tidy, or in a profile ModelDeck never moved', async (t) => {
  quiet(t);
  for (const own of [
    { env: { ...DIRECT, ANTHROPIC_API_KEY: 'placeholder-own-value' } },
    { env: { ...DIRECT, ANTHROPIC_AUTH_TOKEN: 'placeholder-own-value' } },
    { env: DIRECT, apiKeyHelper: 'printf mine' },
  ]) {
    const { data, ready } = fixture(t);
    await ready;
    fs.writeFileSync(data.settingsPath, text(own));
    await data.restarted();
    assert.equal(data.read(), text(own));
  }

  const { data, ready } = fixture(t);
  await ready;
  await data.restarted();
  assert.deepEqual(data.json(), {});
  fs.writeFileSync(data.settingsPath, text({ env: DIRECT }));
  await data.restarted();
  assert.deepEqual(data.json(), { env: DIRECT }, 'once per move');

  const never = fixture(t, { settings: { env: DIRECT } }).data;
  const loose = never.profile('loose', { env: DIRECT });
  await never.start();
  await never.restarted();
  assert.deepEqual(never.json(), { env: DIRECT });
  assert.deepEqual(loose.json(), { env: DIRECT });
  assert.equal(Object.hasOwn(await never.state(), 'proxyMove'), false, 'and it is not called moved');
});

test('TRIPWIRE: the values stay after a restart while another profile still uses an address on this Mac', async (t) => {
  quiet(t);
  const settled = async (prepare) => {
    const { data } = fixture(t, { start: false });
    prepare(data);
    await data.start();
    assert.deepEqual(data.json(), { env: DIRECT });
    await data.restarted();
    return data;
  };
  // Signed out, so it waits; its own address; settings that cannot be read.
  // Any of these can be the active one, whose terminals carry the proxy key.
  for (const content of [routed(), { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999' } }, '{ not json']) {
    const data = await settled((it) => {
      const two = it.profile('two', content);
      it.list('two', two);
      it.usage = async (folder) => { if (folder === two.dir) throw new Error(REVOKED); return []; };
    });
    assert.deepEqual(data.json(), { env: DIRECT }, JSON.stringify(content));
  }
  // One that waited moves only now: terminals opened since the restart still
  // carry the key, so everyone keeps the values until the next restart.
  const late = await settled((it) => {
    it.two = it.profile('two', routed());
    it.list('two', it.two, { identity: EMAIL });
    it.usage = async (folder) => { if (folder === it.two.dir) throw new Error(REVOKED); return OK(); };
  });
  const [restart, moved] = [new Date(Date.now() - 10_000), new Date(Date.now() - 20_000)];
  late.bootedAt = restart.getTime();
  fs.utimesSync(late.copy(), moved, moved);
  late.usage = OK;
  await late.service.refreshClaudeAccount(late.store.listAccounts().find((account) => account.label === 'two').id);
  await late.service.startClaudeMove();
  await late.service.startClaudeMove();
  assert.deepEqual([late.json(), late.two.json()], [{ env: DIRECT }, { env: DIRECT }]);
  // Also when the late one's settings are changed again before that restart.
  fs.writeFileSync(late.two.file, text({ env: { ...DIRECT, ANTHROPIC_API_KEY: 'placeholder-own-value' } }));
  await late.service.startClaudeMove();
  assert.deepEqual(late.json(), { env: DIRECT });
  fs.writeFileSync(late.two.file, text({ env: DIRECT }));
  await late.restarted();
  assert.deepEqual([late.json(), late.two.json()], [{}, {}]);
  // The same three values put there by a person are no move of ModelDeck's.
  const beside = await settled((it) => it.list('two', it.profile('two', { env: DIRECT }), { identity: EMAIL }));
  beside.bootedAt = restart.getTime();
  fs.writeFileSync(beside.settingsPath, text({ env: DIRECT }));
  fs.utimesSync(beside.copy(), moved, moved);
  beside.store.saveAccount({ ...beside.store.getAccount(beside.account.id), metadata: { claudeDirect: { movedAt: moved.toISOString() } } });
  await beside.service.startClaudeMove();
  assert.deepEqual(beside.json(), {});
  // A leftover folder nothing leads to cannot hand its key to anyone.
  const data = await settled((it) => {
    it.profile('left', routed());
    it.service.claudeCredentialsPresent = async ({ claudeConfigDir }) => path.basename(claudeConfigDir) !== 'left';
  });
  assert.deepEqual(data.json(), {});
});

for (const [name, settings, expected] of [
  ['a company gateway', { env: { ANTHROPIC_BASE_URL: 'https://gateway.example.invalid' }, apiKeyHelper: LEGACY_CLIENT_KEY_HELPER }, undefined],
  ['a key helper alone', { apiKeyHelper: 'printf mine' }, undefined],
  ['ModelDeck\'s helper alone', { apiKeyHelper: LEGACY_CLIENT_KEY_HELPER }, undefined],
  ['another local port', { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999' }, apiKeyHelper: LEGACY_CLIENT_KEY_HELPER }, 'own-address'],
  ['localhost', { env: { ANTHROPIC_BASE_URL: 'http://localhost:8317' }, apiKeyHelper: LEGACY_CLIENT_KEY_HELPER }, 'own-address'],
  ['a trailing slash', { env: { ANTHROPIC_BASE_URL: `${PROXY}/` }, apiKeyHelper: LEGACY_CLIENT_KEY_HELPER }, 'own-address'],
  ['the address without a helper', { env: { ANTHROPIC_BASE_URL: PROXY } }, 'own-address'],
  ['someone else\'s helper', { env: { ANTHROPIC_BASE_URL: PROXY }, apiKeyHelper: 'printf mine' }, 'own-address'],
  ['a helper that only looks generated', { env: { ANTHROPIC_BASE_URL: PROXY }, apiKeyHelper: `${LEGACY_CLIENT_KEY_HELPER} ` }, 'own-address'],
  ['a credential of the person\'s own', { env: { ANTHROPIC_BASE_URL: PROXY, ANTHROPIC_AUTH_TOKEN: 'placeholder-own-value' }, apiKeyHelper: LEGACY_CLIENT_KEY_HELPER }, 'own-address'],
]) {
  test(`left byte-identical: ${name}`, async (t) => {
    quiet(t);
    const { data, ready } = fixture(t, { settings });
    const before = data.read();
    await ready;
    assert.equal(data.read(), before);
    assert.equal((await data.state()).proxyMove, expected);
    assert.equal(fs.existsSync(path.dirname(data.copy())), false);
    assert.deepEqual(data.calls, [], 'nothing was even asked');
  });
}

test('left byte-identical: broken JSON, a non-object env, and a linked settings file', async (t) => {
  quiet(t);
  for (const broken of ['{ not json', '{"env":["x"],"apiKeyHelper":"printf mine"}']) {
    const { data, ready } = fixture(t, { settingsText: broken });
    await ready;
    assert.equal(data.read(), broken);
    assert.equal((await data.state()).proxyMove, 'unreadable');
  }
  // `unreadable` also where the address is the person's own: "Connect
  // directly" would only be refused.
  for (const settings of [routed(), { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' } }]) {
    const { data } = fixture(t, { start: false, settings });
    const elsewhere = path.join(data.root, 'elsewhere.json');
    fs.renameSync(data.settingsPath, elsewhere);
    fs.symlinkSync(elsewhere, data.settingsPath);
    const before = data.read();
    await data.start();
    assert.equal(fs.lstatSync(data.settingsPath).isSymbolicLink(), true);
    assert.equal(data.read(), before);
    assert.equal((await data.state()).proxyMove, 'unreadable');
    await assert.rejects(data.service.unwireProxyRouting(data.account.id), (error) => error.statusCode === 400);
  }
});

test('TRIPWIRE: a revoked or expired sign-in stays put even though `claude auth status` names the right person', async (t) => {
  quiet(t);
  for (const error of [EXPIRED, REVOKED, DENIED]) {
    const { data, ready } = fixture(t, { start: false });
    await ready;
    data.usage = async () => { throw new Error(error); };
    const before = data.read();
    await data.start();
    assert.equal(data.read(), before, error);
    assert.equal((await data.state()).proxyMove, 'signin', error);
  }
});

test('a signed-out subscription moves by itself after a sign-in, once its own read works', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  data.usage = async () => { throw new Error(REVOKED); };
  await data.start();
  assert.equal((await data.state()).proxyMove, 'signin');
  data.usage = async () => [{ scope: 'weekly', usedPercent: 1, source: 'fixture' }];
  await data.service.verifyAccount(data.account.id);
  await data.settle();
  assert.deepEqual(data.json(), { env: DIRECT });
  assert.equal((await data.state()).proxyMove, 'moved');
});

test('an expired sign-in ModelDeck may still renew is not reported as signed out yet', async (t) => {
  quiet(t);
  const spent = [1, 2, 3, 4, 5, 6].map((minutes) => new Date(NOW - minutes * 60_000).toISOString());
  for (const [settings, metadata, expected] of [
    [{ autoRenewEnabled: true, autoRefreshEnabled: true }, {}, undefined],
    // Renewals run from the scheduled refresh, so without it none will come.
    [{ autoRenewEnabled: true, autoRefreshEnabled: false }, {}, 'signin'],
    [{ autoRenewEnabled: false, autoRefreshEnabled: true }, {}, 'signin'],
    [{ autoRenewEnabled: true, autoRefreshEnabled: true }, { claudeRenewal: { attempts: spent, lastAttempt: { at: spent[0], outcome: 'failed' } } }, 'signin'],
    // The pause after a failed one is not the end of it, unless Anthropic said no.
    [{ autoRenewEnabled: true, autoRefreshEnabled: true }, { claudeRenewal: { attempts: [spent[0]], lastAttempt: { at: spent[0], outcome: 'failed', cause: 'other' } } }, undefined],
    [{ autoRenewEnabled: true, autoRefreshEnabled: true }, { claudeRenewal: { attempts: [], lastNetworkFailureAt: spent[0], lastAttempt: { at: spent[0], outcome: 'failed', cause: 'network' } } }, undefined],
    [{ autoRenewEnabled: true, autoRefreshEnabled: true }, { claudeRenewal: { attempts: [spent[0]], lastAttempt: { at: spent[0], outcome: 'failed', cause: 'auth' } } }, 'signin'],
  ]) {
    const { data } = fixture(t, { start: false, account: { metadata } });
    data.store.saveSettings({ ...data.store.getSettings(), ...settings });
    data.usage = fail(EXPIRED);
    const before = data.read();
    await data.start();
    assert.equal(data.read(), before);
    assert.equal((await data.state()).proxyMove, expected, JSON.stringify([settings, metadata]));
  }
});

test('"sign in" goes away again once ModelDeck may renew by itself', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  data.usage = fail(EXPIRED);
  await data.start();
  assert.equal((await data.state()).proxyMove, 'signin');
  data.store.saveSettings({ ...data.store.getSettings(), autoRefreshEnabled: true, autoRenewEnabled: true });
  data.now = NOW + 60 * 60_000;
  await data.service.startClaudeMove();
  assert.equal(Object.hasOwn(await data.state(), 'proxyMove'), false);
  // A network problem on top of a revoked one says nothing new.
  data.usage = fail(REVOKED);
  data.now += 60 * 60_000;
  await data.service.startClaudeMove();
  data.usage = fail('Claude usage refresh failed: network timeout');
  data.now += 60 * 60_000;
  await data.service.startClaudeMove();
  assert.equal((await data.state()).proxyMove, 'signin');
});

test('an answer without usage windows is a working sign-in, and the name still has to match', async (t) => {
  quiet(t);
  const right = fixture(t, { start: false }).data;
  const wrong = fixture(t, { start: false }).data;
  wrong.status = { loggedIn: true, email: 'other@example.invalid' };
  for (const data of [right, wrong]) {
    data.usage = fail('Claude usage output did not contain usage windows');
    await data.start();
  }
  assert.deepEqual(right.json(), { env: DIRECT });
  assert.equal((await wrong.state()).proxyMove, 'wrong-login');
});

test('TRIPWIRE: a `claude` command that fails once is no agreement: nothing moves until it answers', async (t) => {
  quiet(t);
  const once = (name, error) => (data) => {
    let failed = false;
    data.command = async (args) => { if (args[0] === name && !failed) { failed = true; throw error; } };
  };
  const slow = Object.assign(new Error('timed out'), { killed: true, stdout: '' });
  for (const break_ of [once('auth', slow), once('--version', slow)]) {
    const wrong = fixture(t, { start: false }).data;
    wrong.status = { loggedIn: true, email: 'other@example.invalid' };
    const turnedOff = fixture(t, { start: false }).data;
    turnedOff.store.saveAccount({ ...turnedOff.account, enabled: false });
    turnedOff.status = { loggedIn: false };
    for (const [data, verdict] of [[wrong, 'wrong-login'], [turnedOff, 'signin']]) {
      break_(data);
      const before = data.read();
      await data.start();
      assert.equal(data.read(), before);
      assert.equal(Object.hasOwn(await data.state(), 'proxyMove'), false, 'could not tell');
      await data.service.startClaudeMove();
      assert.equal(data.read(), before);
      assert.equal((await data.state()).proxyMove, verdict, 'asked again');
    }
  }
  // `claude auth status` exits with an error when it says "signed out".
  const answered = fixture(t, { start: false }).data;
  answered.store.saveAccount({ ...answered.account, enabled: false });
  answered.command = async (args) => { if (args[0] === 'auth') throw Object.assign(new Error('exit 1'), { stdout: '{"loggedIn":false}' }); };
  await answered.start();
  assert.equal((await answered.state()).proxyMove, 'signin');
  // Without a `claude` to ask, a working usage read decides alone.
  const missing = fixture(t, { start: false }).data;
  missing.command = async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }); };
  await missing.start();
  assert.deepEqual(missing.json(), { env: DIRECT });
});

test('a network problem is not a verdict: nothing moves, nothing is asked of the person', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  data.usage = async () => { throw new Error('Claude usage refresh failed: network timeout'); };
  const before = data.read();
  await data.start();
  assert.equal(data.read(), before);
  assert.equal(Object.hasOwn(await data.state(), 'proxyMove'), false);
});

test('a different login than the recorded one stays and is named', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  data.status = { loggedIn: true, email: 'Other@example.invalid' };
  const before = data.read();
  await data.start();
  assert.equal(data.read(), before);
  const state = await data.state();
  assert.equal(state.proxyMove, 'wrong-login');
  assert.equal(state.proxyMoveSignedInAs, 'other@example.invalid');
  // Resetting the recorded email settles it, without waiting for a refresh.
  data.service.resetClaudeIdentity(data.account.id);
  await data.settle();
  assert.equal((await data.state()).proxyMove, 'moved');
});

test('with no recorded email, a login that belongs to another listed subscription stays', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false, account: { identity: null } });
  const other = path.join(data.profilesDir, 'two');
  fs.mkdirSync(other, { mode: 0o700 });
  data.store.saveAccount({ provider: 'claude', label: 'Two', profileRef: other, identity: EMAIL });
  await data.start();
  assert.equal((await data.service.accountsWithAuthState()).find((item) => item.label === 'One').proxyMove, 'wrong-login');
});

test('an unreadable login name moves a working sign-in', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  data.status = { loggedIn: true };
  await data.start();
  assert.deepEqual(data.json(), { env: DIRECT });
});

test('two subscriptions that look like the same sign-in both stay, whatever name they report', async (t) => {
  quiet(t);
  for (const status of [{ loggedIn: true }, { loggedIn: true, email: EMAIL }]) {
    const { data } = fixture(t, { start: false });
    data.status = status;
    data.service.updateClaudeWeeklyFingerprints = () => {};
    data.service.duplicateClaudeTokenAccountIds = new Set([data.account.id]);
    const before = data.read();
    await data.start();
    assert.equal(data.read(), before);
  }
});

test('TRIPWIRE: two subscriptions on one sign-in show before the first one moves, not after', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  const two = data.profile('two', routed());
  data.list('two', two);
  data.status = { loggedIn: true };
  data.usage = async () => [{ scope: 'weekly', usedPercent: 10, resetsAt: '2027-01-05T00:00:00Z', source: 'fixture' }];
  await data.start();
  assert.deepEqual([data.json(), two.json()], [routed(), routed()]);
  assert.deepEqual(data.calls.filter((call) => call.startsWith('usage')).sort(), ['usage one', 'usage two'], 'one reading each');
});

test('TRIPWIRE: a `claude` that says nobody is signed in outweighs a good reading', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  data.status = { loggedIn: false };
  await data.start();
  assert.deepEqual(data.json(), routed());
  assert.equal((await data.state()).proxyMove, 'signin');
});

test('a good reading of the folder a subscription had before is no proof for the new one', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  await data.service.refreshClaudeAccount(data.account.id);
  const two = data.profile('two', routed());
  data.store.saveAccount({ ...data.store.getAccount(data.account.id), profileRef: two.dir });
  data.usage = async (folder) => { if (folder === two.dir) throw new Error(REVOKED); return OK(); };
  await data.start();
  assert.deepEqual(two.json(), routed());
});

test('TRIPWIRE: a different login stays also where usage may not be read', async (t) => {
  quiet(t);
  const off = fixture(t, { start: false }).data;
  off.store.saveAccount({ ...off.account, enabled: false });
  const old = fixture(t, { start: false }).data;
  const older = old.profile('older', routed(), path.join(old.dataDir, 'claude-profiles'));
  old.store.saveAccount({ ...old.account, profileRef: older.dir });
  for (const [data, read] of [[off, off.json], [old, older.json]]) {
    data.status = { loggedIn: true, email: 'other@example.invalid' };
    await data.start();
    assert.deepEqual(read(), routed());
    assert.equal((await data.state()).proxyMove, 'wrong-login');
  }
});

test('where its usage may not be read, a saved sign-in is enough', async (t) => {
  quiet(t);
  const readsOff = (data) => data.store.saveSettings({ ...data.store.getSettings(), providerUsageReadsEnabled: false });
  const turnedOff = (data) => data.store.saveAccount({ ...data.account, enabled: false });
  for (const [prepare, calls] of [[readsOff, []], [turnedOff, ['auth status --json']]]) {
    for (const signedIn of [true, false]) {
      const { data } = fixture(t, { start: false });
      prepare(data);
      data.signedIn = signedIn;
      const before = data.read();
      await data.start();
      if (signedIn) assert.deepEqual(data.json(), { env: DIRECT });
      else assert.equal(data.read(), before);
      assert.deepEqual(data.calls, signedIn ? calls : []);
    }
  }
});

test('TRIPWIRE: a credentials file that holds only tool connections is not a sign-in (#767)', async (t) => {
  quiet(t);
  const turnedOff = fixture(t, { start: false }).data;
  turnedOff.store.saveAccount({ ...turnedOff.account, enabled: false });
  turnedOff.status = { loggedIn: false };
  // With stored sign-ins off limits nothing may open the file; on macOS the
  // Keychain can still say whether the item is there.
  const readsOff = fixture(t, {
    start: false, platform: 'darwin', settings: { env: { ANTHROPIC_BASE_URL: PROXY }, apiKeyHelper: LEGACY_CLIENT_KEY_HELPER },
    claudeCredentialKeychainSlotState: async () => ({ profileScoped: false, unscoped: true }),
  }).data;
  readsOff.store.saveSettings({ ...readsOff.store.getSettings(), providerUsageReadsEnabled: false });
  for (const data of [turnedOff, readsOff]) {
    const before = data.read();
    await data.start();
    assert.equal(data.read(), before);
    assert.equal((await data.state()).proxyMove, 'signin');
  }
  readsOff.service.claudeCredentialKeychainSlotState = async () => { throw new Error('the Keychain is locked'); };
  readsOff.service.claudeMoveStates.clear();
  const before = readsOff.read();
  await readsOff.service.startClaudeMove();
  assert.equal(readsOff.read(), before);
  assert.equal(Object.hasOwn(await readsOff.state(), 'proxyMove'), false, 'could not tell is not signed out');
});

test('a listed subscription kept in the older profiles folder moves too', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  const old = data.profile('old', routed(), path.join(data.dataDir, 'claude-profiles'));
  const account = data.list('old', old, { identity: EMAIL });
  // The real usage reader opens only the current profiles folder.
  data.usage = async (folder) => { if (folder === old.dir) throw new Error('Claude profile home must be inside the profiles directory'); return []; };
  data.signedIn = false;
  await data.start();
  assert.deepEqual(old.json(), routed());
  data.signedIn = true;
  await data.service.verifyAccount(account.id);
  await data.settle();
  assert.deepEqual(old.json(), { env: DIRECT });
});

test('an unlisted folder in ModelDeck\'s own profile directories moves too, and a folder elsewhere does not', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  const forgotten = data.profile('old', routed(), path.join(data.dataDir, 'claude-profiles'));
  const outside = data.profile('outside', routed(), path.join(data.root, 'elsewhere'));
  fs.symlinkSync(forgotten.dir, data.activeLink, 'dir');
  await data.start();
  assert.deepEqual(forgotten.json(), { env: DIRECT });
  assert.equal(fs.readFileSync(data.copy(forgotten.dir), 'utf8'), text(routed()));
  assert.deepEqual(outside.json(), routed());
  assert.doesNotMatch(fs.readFileSync(data.service.claudeShellEnvFile, 'utf8'), /find-generic-password|pool-client-key/);

  // There is no account to record the move on; the finished copy says it.
  fs.writeFileSync(forgotten.file, text(routed()));
  await data.service.startClaudeMove();
  assert.deepEqual(forgotten.json(), routed(), 'values put back are the person\'s own');
});

test('an unlisted folder that is signed out, or on a Mac whose Claude is not managed, stays', async (t) => {
  quiet(t);
  for (const prepare of [
    (data) => { data.signedIn = false; },
    (data) => data.store.saveSettings({ ...data.store.getSettings(), claudeManaged: false }),
  ]) {
    const { data } = fixture(t, { start: false });
    prepare(data);
    const forgotten = data.profile('forgotten', routed());
    await data.start();
    assert.deepEqual(forgotten.json(), routed());
  }
});

test('every string 1.1.30 can have written counts as ModelDeck\'s, whatever the record says', async (t) => {
  quiet(t);
  const recorded = 'printf recorded-by-an-older-version';
  const perProfile = process.platform === 'darwin'
    ? ['0a1b2c3d-0000-4000-8000-000000000001', '0a1b2c3d-0000-4000-8000-000000000002'].map((id) => clientKeyHelperCommand(clientKeyService(id))) : [];
  for (const helper of [recorded, LEGACY_CLIENT_KEY_HELPER, ...perProfile]) {
    const { data } = fixture(t, {
      start: false,
      settings: { env: { ANTHROPIC_BASE_URL: PROXY }, apiKeyHelper: helper },
      account: { metadata: { clientKeyHelper: { mode: 'legacy', helper: recorded } } },
    });
    // A subscription removed before the update leaves only its folder.
    const forgotten = data.profile('forgotten', { env: { ANTHROPIC_BASE_URL: PROXY }, apiKeyHelper: helper });
    await data.start();
    assert.deepEqual(data.json(), { env: DIRECT });
    assert.equal(Object.hasOwn(forgotten.json(), 'apiKeyHelper'), helper === recorded, 'nothing proves an unrecorded string');
  }
  for (const helper of perProfile.flatMap((own) => [`${own} `, `${own}; printf x`, own.replace('cli-proxy', 'x cli-proxy')])) {
    const { data, ready } = fixture(t, { settings: { env: { ANTHROPIC_BASE_URL: PROXY }, apiKeyHelper: helper } });
    await ready;
    assert.equal(data.json().apiKeyHelper, helper);
  }
});

test('the default proxy address and a configured one are both ModelDeck\'s', async (t) => {
  quiet(t);
  for (const address of ['http://127.0.0.1:18317', PROXY]) {
    const { data, ready } = fixture(t, {
      cliproxyBaseUrl: 'http://127.0.0.1:18317', settings: { env: { ANTHROPIC_BASE_URL: address }, apiKeyHelper: LEGACY_CLIENT_KEY_HELPER },
    });
    await ready;
    assert.deepEqual(data.json(), { env: DIRECT }, address);
  }
});

test('one move per account: a restored copy is the person\'s own, a later route by an older ModelDeck is not', async (t) => {
  quiet(t);
  const { data, ready } = fixture(t);
  await ready;
  const before = fs.readFileSync(data.copy(), 'utf8');
  fs.writeFileSync(data.settingsPath, before);
  await data.service.startClaudeMove();
  assert.equal(data.read(), before);
  assert.equal((await data.state()).proxyMove, 'own-address');

  const account = data.store.getAccount(data.account.id);
  data.store.saveAccount({
    ...account,
    metadata: { ...account.metadata, clientKeyHelper: { mode: 'legacy', helper: LEGACY_CLIENT_KEY_HELPER, writtenAt: new Date(NOW + 1000).toISOString() } },
  });
  await data.service.startClaudeMove();
  assert.deepEqual(data.json(), { env: DIRECT });
});

test('stopped at any step and run again: same file, one copy', async (t) => {
  quiet(t);
  for (const step of ['saveClaudeSettingsCopy', 'writeClaudeProfileSettings', 'finishClaudeMove', 'recordClaudeMove']) {
    const { data } = fixture(t, { start: false });
    const before = data.read();
    const real = data.service[step].bind(data.service);
    let stopped = false;
    data.service[step] = (...args) => {
      if (!stopped) { stopped = true; throw new Error('power cut'); }
      return real(...args);
    };
    await data.start();
    await data.service.startClaudeMove();
    assert.equal(stopped, true, step);
    assert.deepEqual(data.json(), { env: DIRECT }, step);
    assert.equal(fs.readFileSync(data.copy(), 'utf8'), before, step);
    assert.equal(fs.readdirSync(path.dirname(data.copy())).length, 1, step);
    assert.equal((await data.state()).proxyMove, 'moved', step);
  }
});

test('an unlisted folder stopped right after its copy was saved still moves', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  const forgotten = data.profile('forgotten', routed());
  const write = data.service.writeClaudeProfileSettings.bind(data.service);
  data.service.writeClaudeProfileSettings = async (file, content) => { if (file === forgotten.file) throw new Error('power cut'); return write(file, content); };
  await data.start();
  assert.deepEqual(forgotten.json(), routed());
  data.service.writeClaudeProfileSettings = write;
  await data.service.startClaudeMove();
  assert.deepEqual(forgotten.json(), { env: DIRECT });
});

test('a cut-off copy is replaced before the settings change', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  fs.mkdirSync(path.dirname(data.copy()), { recursive: true });
  fs.writeFileSync(`${data.copy()}.part`, '');
  const before = data.read();
  await data.start();
  assert.equal(fs.readFileSync(data.copy(), 'utf8'), before);
  assert.equal(fs.readdirSync(path.dirname(data.copy())).length, 1);
});

test('a file edited between the check and the write is left alone, then moved next time', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  const edited = text(routed({ theme: 'light' }));
  data.command = (args) => { if (args[0] === 'auth') fs.writeFileSync(data.settingsPath, edited); };
  await data.start();
  assert.equal(data.read(), edited);
  assert.equal(fs.existsSync(path.dirname(data.copy())), false, 'no copy of a file it did not change');
  data.command = null;
  await data.service.startClaudeMove();
  assert.deepEqual(data.json(), { theme: 'light', env: DIRECT });

  // The same while the copy is being saved.
  const during = fixture(t, { start: false }).data;
  const save = during.service.saveClaudeSettingsCopy.bind(during.service);
  during.service.saveClaudeSettingsCopy = async (...args) => { await save(...args); fs.writeFileSync(during.settingsPath, edited); };
  await during.start();
  assert.equal(during.read(), edited);
  during.service.saveClaudeSettingsCopy = save;
  await during.service.startClaudeMove();
  assert.deepEqual(during.json(), { theme: 'light', env: DIRECT });

  // And in the last moment, with the new file already written beside it.
  const last = fixture(t, { start: false }).data;
  const chmod = fs.promises.chmod;
  t.mock.method(fs.promises, 'chmod', async (file, mode) => {
    await chmod(file, mode);
    if (file.startsWith(`${last.settingsPath}.modeldeck-`)) fs.writeFileSync(last.settingsPath, edited);
  }, { times: 2 });
  await last.start();
  assert.equal(last.read(), edited);
  assert.deepEqual(fs.readdirSync(last.home).filter((name) => name.includes('.modeldeck-')), []);
});

test('settings that are not UTF-8 text stay as they are', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  const bytes = Buffer.from(text(routed({ title: 'Z' })));
  bytes[bytes.lastIndexOf('Z')] = 0xff;
  fs.writeFileSync(data.settingsPath, bytes);
  await data.start();
  assert.ok(fs.readFileSync(data.settingsPath).equals(bytes));
  assert.equal((await data.state()).proxyMove, 'unreadable');
});

test('a folder for the saved copies that leads elsewhere is not used, and nothing moves', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  const elsewhere = path.join(data.root, 'shared');
  fs.mkdirSync(elsewhere);
  fs.chmodSync(elsewhere, 0o755);
  fs.mkdirSync(data.dataDir, { recursive: true });
  fs.symlinkSync(elsewhere, path.dirname(data.copy()));
  await data.start();
  assert.deepEqual(data.json(), routed());
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(fs.statSync(elsewhere).mode & 0o777, 0o755);
});

test('a second move keeps the copy of the first', async (t) => {
  quiet(t);
  const { data, ready } = fixture(t, { settings: routed({ theme: 'dark' }) });
  await ready;
  fs.writeFileSync(data.settingsPath, text(routed({ theme: 'light' })));
  await data.service.unwireProxyRouting(data.account.id);
  const copies = fs.readdirSync(path.dirname(data.copy())).map((name) => JSON.parse(fs.readFileSync(path.join(path.dirname(data.copy()), name), 'utf8')).theme);
  assert.deepEqual(copies.sort(), ['dark', 'light']);
  assert.equal(JSON.parse(fs.readFileSync(data.copy(), 'utf8')).theme, 'light');
});

test('a running renewal or switch is waited out, not raced, and the end of a switch brings the move back', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  data.service.beginClaudeActivation(data.account.id);
  const before = data.read();
  await data.start();
  assert.equal(data.read(), before);
  assert.equal(Object.hasOwn(await data.state(), 'proxyMove'), false, 'busy is not called unreadable');
  data.service.endClaudeActivation(data.account.id);
  await data.service.activateAccount(data.account.id);
  await data.settle();
  assert.deepEqual(data.json(), { env: DIRECT });
});

test('two triggers at once make one pass at a time and one result', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  let running = 0;
  let most = 0;
  const pass = data.service.moveClaudeOffProxy.bind(data.service);
  data.service.moveClaudeOffProxy = async () => {
    running += 1;
    most = Math.max(most, running);
    try { return await pass(); } finally { running -= 1; }
  };
  data.service.startAutoRefresh();
  await Promise.all([data.service.startClaudeMove(), data.service.startClaudeMove(), data.service.refreshAll()]);
  await data.settle();
  assert.equal(most, 1);
  assert.deepEqual(data.json(), { env: DIRECT });
});

test('one broken profile does not stop the next', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false, settingsText: '{ not json' });
  const two = data.profile('two', routed());
  data.list('two', two, { identity: EMAIL });
  await data.start();
  assert.deepEqual(two.json(), { env: DIRECT });
});

test('a waiting subscription is tried again after a refresh, a renewal, a new account and a request made meanwhile', async (t) => {
  quiet(t);
  const offline = fixture(t, { start: false }).data;
  offline.usage = fail('network timeout');
  await offline.start();
  assert.deepEqual(offline.json(), routed());
  offline.usage = OK;
  await offline.service.refreshAll();
  await offline.settle();
  assert.deepEqual(offline.json(), { env: DIRECT });

  const expired = fixture(t, { start: false }).data;
  expired.usage = fail(EXPIRED);
  await expired.start();
  assert.deepEqual(expired.json(), routed());
  expired.store.saveSettings({ ...expired.store.getSettings(), autoRenewEnabled: true, autoRefreshEnabled: true });
  expired.service.renewClaudeAccount = async () => { expired.usage = OK; return { outcome: 'renewed' }; };
  await expired.service.runScheduledClaudeRenewals({ claude: { profiles: [{ accountId: expired.account.id, ok: false, error: EXPIRED }] } });
  await expired.settle();
  assert.deepEqual(expired.json(), { env: DIRECT });

  // The person's own "Renew", with automatic refresh and renewal off.
  const byHand = fixture(t, { start: false }).data;
  byHand.usage = fail(EXPIRED);
  await byHand.start();
  byHand.usage = OK;
  assert.equal((await byHand.service.renewClaudeAccount(byHand.account.id)).outcome, 'renewed');
  await byHand.settle();
  assert.deepEqual(byHand.json(), { env: DIRECT });

  const added = fixture(t);
  await added.ready;
  const two = added.data.profile('two', routed());
  added.data.status = { loggedIn: true, email: 'two@example.invalid' };
  await added.data.service.saveAccount({ provider: 'claude', label: 'Two', profileRef: two.dir, identity: 'two@example.invalid' });
  await added.data.settle();
  assert.deepEqual(two.json(), { env: DIRECT });

  const during = fixture(t, { start: false }).data;
  let late;
  during.usage = async () => {
    if (!late) {
      late = during.profile('late', routed());
      during.list('late', late, { identity: EMAIL });
      void during.service.startClaudeMove();
    }
    return [];
  };
  await during.start();
  assert.deepEqual(late.json(), { env: DIRECT });
});

test('TRIPWIRE: a sign-in that lands while a pass is reading the old one is not lost', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  let first = true;
  data.usage = async () => {
    if (!first) return [];
    first = false;
    await data.service.verifyAccount(data.account.id);
    throw new Error(REVOKED);
  };
  await data.start();
  await new Promise(setImmediate);
  await data.settle();
  assert.deepEqual(data.json(), { env: DIRECT });
});

test('only a recent reading from this very folder is proof, and one refresh makes one reading', async (t) => {
  quiet(t);
  const read = async (prepare) => {
    const { data } = fixture(t, { start: false });
    // A good reading is in hand, but a switch keeps the move from finishing.
    data.service.beginClaudeActivation(data.account.id);
    await data.start();
    data.service.endClaudeActivation(data.account.id);
    data.usage = fail(REVOKED);
    prepare(data);
    await data.service.startClaudeMove();
    return data.json();
  };
  assert.deepEqual(await read(() => {}), { env: DIRECT });
  assert.deepEqual(await read((data) => { data.now = NOW + 86_400_000; }), routed());
  assert.deepEqual(await read((data) => {
    const account = data.store.getAccount(data.account.id);
    data.store.saveAccount({ ...account, metadata: { ...account.metadata, claudeHomeNeedsVerification: true } });
  }), routed());

  for (const prepare of [
    (data) => { data.status = { loggedIn: true, email: 'other@example.invalid' }; },
    (data) => { data.usage = fail(REVOKED); },
  ]) {
    const { data } = fixture(t, { start: false });
    prepare(data);
    await data.start();
    data.now = NOW + 3_600_000;
    data.calls.length = 0;
    await data.service.refreshAll();
    await data.settle();
    assert.equal(data.calls.filter((call) => call.startsWith('usage')).length, 1);
  }
});

test('a subscription pointed at another folder during the check is not recorded as moved', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  const two = data.profile('two', routed());
  let once = false;
  data.usage = async () => {
    if (!once) { once = true; data.store.saveAccount({ ...data.store.getAccount(data.account.id), profileRef: two.dir }); }
    return [];
  };
  await data.start();
  await data.service.startClaudeMove();
  assert.deepEqual(two.json(), { env: DIRECT });
});

test('a status line install under way and the move keep both edits', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  const write = data.service.writeClaudeProfileSettings.bind(data.service);
  const inside = Promise.withResolvers();
  const gate = Promise.withResolvers();
  data.service.writeClaudeProfileSettings = async (file, content) => {
    if (content.includes('claude-statusline') && !content.includes('api.anthropic.com')) { inside.resolve(); await gate.promise; }
    return write(file, content);
  };
  const installing = data.service.installClaudeStatusline(data.account.id);
  await inside.promise;
  const started = data.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  gate.resolve();
  await Promise.all([installing, started]);
  await data.service.startClaudeMove();
  assert.deepEqual(data.json().env, DIRECT);
  assert.match(data.json().statusLine.command, /claude-statusline/);
});

test('the built-in "last started" time is this machine\'s own', (t) => {
  const { data } = fixture(t, { start: false, bootedAt: undefined });
  assert.ok(Math.abs(data.service.bootedAt() - (Date.now() - os.uptime() * 1000)) < 5_000);
});

test('the settings check runs again after a move', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  let checks = 0;
  data.service.configLintEnabled = true;
  data.service.runConfigLint = async () => { checks += 1; };
  await data.start();
  assert.equal(checks, 1);
  await data.service.startClaudeMove();
  assert.equal(checks, 1);
});

test('the command-line refresh, a second process, never touches a routed profile', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  const before = data.read();
  await data.service.refreshAll();
  await data.settle();
  assert.equal(data.read(), before);
});

test('Claude not managed by ModelDeck: untouched, nothing said, nothing offered', async (t) => {
  quiet(t);
  for (const settingsText of [text(routed()), text({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999' } }), '{ not json']) {
    const { data } = fixture(t, { start: false, settingsText });
    data.store.saveSettings({ ...data.store.getSettings(), claudeManaged: false });
    await data.start();
    assert.equal(data.read(), settingsText);
    assert.equal(Object.hasOwn(await data.state(), 'proxyMove'), false);
    await assert.rejects(data.service.unwireProxyRouting(data.account.id), { statusCode: 409 });
  }
});

test('the shell file loses the proxy key when the active profile moves, and keeps it while that profile waits', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  fs.symlinkSync(data.home, data.activeLink, 'dir');
  data.usage = async () => { throw new Error(REVOKED); };
  await data.start();
  const key = /export ANTHROPIC_API_KEY=/;
  assert.match(fs.readFileSync(data.service.claudeShellEnvFile, 'utf8'), key);
  data.usage = async () => [];
  await data.service.verifyAccount(data.account.id);
  await data.settle();
  assert.doesNotMatch(fs.readFileSync(data.service.claudeShellEnvFile, 'utf8'), key);
});

test('the start-up repair of the shell file comes before the move, and a shell file that cannot be written does not undo a move', async (t) => {
  quiet(t);
  const slow = fixture(t, { start: false }).data;
  fs.symlinkSync(slow.home, slow.activeLink, 'dir');
  const write = slow.service.writeClaudeShellEnvFile.bind(slow.service);
  let first = true;
  slow.service.writeClaudeShellEnvFile = async (...args) => {
    if (first) { first = false; await new Promise((resolve) => setTimeout(resolve, 50)); }
    return write(...args);
  };
  await slow.start();
  assert.doesNotMatch(fs.readFileSync(slow.service.claudeShellEnvFile, 'utf8'), /export ANTHROPIC_API_KEY=/);

  const full = fixture(t, { start: false }).data;
  fs.symlinkSync(full.home, full.activeLink, 'dir');
  full.service.writeClaudeShellEnvFile = fail('disk full');
  await full.service.unwireProxyRouting(full.account.id);
  assert.deepEqual(full.json(), { env: DIRECT });
});

test('a switch to another subscription right after a move keeps the shell file on the one switched to', async (t) => {
  quiet(t);
  // The switch starts just before, or in the middle of, the move's own pins.
  for (const step of [1, 2]) {
    const { data } = fixture(t, { start: false });
    const two = data.profile('two', { theme: 'dark' });
    const other = data.list('two', two);
    fs.symlinkSync(data.home, data.activeLink, 'dir');
    const moved = data.service.claudeWasMoved.bind(data.service);
    let calls = 0;
    let switching;
    data.service.claudeWasMoved = async (...args) => {
      const answer = await moved(...args);
      if (++calls === step) {
        switching = data.service.activateAccount(other.id);
        await Promise.race([switching, new Promise((resolve) => setTimeout(resolve, 100))]);
      }
      return answer;
    };
    await data.service.unwireProxyRouting(data.account.id);
    await switching;
    assert.equal(fs.realpathSync(data.activeLink), two.dir);
    assert.match(fs.readFileSync(data.service.claudeShellEnvFile, 'utf8'), /profiles\/two'/);
  }
});

test('TRIPWIRE: a tools check whose `claude --version` fails once does not switch the email check off', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  data.status = { loggedIn: true, email: 'other@example.invalid' };
  let failed = false;
  data.command = async (args) => { if (args[0] === '--version' && !failed) { failed = true; throw new Error('timed out'); } };
  const before = data.read();
  assert.equal((await data.service.probeTools({ refresh: true })).tools.claude.version, null);
  await data.start();
  assert.equal((await data.state()).proxyMove, 'wrong-login');
  assert.equal(data.read(), before);
});

// ModelDeck's key setting signed in every session. After the move a session
// started from the Dock, bash or fish has to be told whose sign-in to use, as
// a switch has always told it.
test('TRIPWIRE: apps started outside a pinned terminal are pointed at the moved active profile, and again after a restart', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false, platform: 'darwin' });
  const other = data.profile('two', routed());
  data.list('two', other, { identity: EMAIL });
  fs.symlinkSync(data.home, data.activeLink, 'dir');
  await data.start();
  assert.deepEqual([data.json(), other.json()], [{ env: DIRECT }, { env: DIRECT }]);
  assert.deepEqual(data.launchctl, pins(data.home), 'the active one only');
  data.launchctl.length = 0;
  // Also when the saved copy is gone.
  fs.rmSync(data.copy());
  await data.service.stopAutoRefresh();
  await data.start();
  assert.deepEqual(data.launchctl, pins(data.home));

  // The person puts the old values back, and later presses "Connect directly".
  fs.writeFileSync(data.settingsPath, text(routed()));
  await data.service.stopAutoRefresh();
  await data.start();
  const key = () => /export ANTHROPIC_API_KEY=/.test(fs.readFileSync(data.service.claudeShellEnvFile, 'utf8'));
  assert.equal(key(), true);
  await data.service.unwireProxyRouting(data.account.id);
  assert.equal(key(), false);

  // Nobody who was never on the proxy gets this.
  const direct = fixture(t, { start: false, platform: 'darwin', settings: { theme: 'dark' } }).data;
  fs.symlinkSync(direct.home, direct.activeLink, 'dir');
  await direct.start();
  assert.deepEqual(direct.launchctl, []);
});

test('TRIPWIRE: after a restart, a switch reaches new windows of a terminal app that was already open', async (t) => {
  quiet(t);
  const { data, ready } = fixture(t, { platform: 'darwin' });
  fs.symlinkSync(data.home, data.activeLink, 'dir');
  await ready;
  const two = data.profile('two', routed());
  const other = data.list('two', two, { identity: EMAIL });
  await data.service.stopAutoRefresh();
  data.launchctl.length = 0;
  await data.start();
  const opened = Object.fromEntries(data.launchctl.map((line) => line.split(' ').slice(1)));
  const window = () => execFileSync('/bin/sh', ['-c', `. '${data.service.claudeShellEnvFile}'; printf %s "$CLAUDE_CONFIG_DIR"`],
    { env: { PATH: '/usr/bin:/bin', ...opened }, encoding: 'utf8' });
  assert.equal(opened.CLAUDE_CONFIG_DIR, data.home);
  assert.equal(window(), data.home);
  await data.service.activateAccount(other.id);
  assert.equal(window(), two.dir);
});

test('pins that could not be set are tried again, and until then nothing says the active subscription is in doubt', async (t) => {
  quiet(t);
  const active = async (data) => (await data.service.state()).activation.claude.state;
  const failing = (first) => (data) => { data.command = async (args) => { if (args[0] === first) throw new Error('not now'); }; };
  for (const [name, break_, heals, tried = []] of [
    ['the version check fails', failing('--version'), true],
    ['launchctl fails', failing('setenv'), true, ['unsetenv CLAUDE_SECURESTORAGE_CONFIG_DIR']],
    ['an old Claude Code', (data) => { data.version = '2.1.200'; }, false],
  ]) {
    const { data } = fixture(t, { start: false, platform: 'darwin', readClaudeIdentity: async () => ({ identity: EMAIL }) });
    data.store.setDefault('claude', data.account.id);
    fs.symlinkSync(data.home, data.activeLink, 'dir');
    await data.start();
    assert.equal(await active(data), 'effective', name);
    await data.service.stopAutoRefresh();
    data.launchctl.length = 0;
    // The next start is a new process, which remembers nothing.
    Object.assign(data.service, { claudeSecureStorageSupported: null, claudeSecureStorage: { value: null, status: 'inactive' } });
    break_(data);
    await data.start();
    assert.deepEqual([...new Set(data.launchctl)], tried, name);
    assert.equal(await active(data), 'effective', name);
    data.command = undefined;
    data.launchctl.length = 0;
    await data.service.startClaudeMove();
    assert.deepEqual(data.launchctl, heals ? pins(data.home) : [], name);
    assert.equal(await active(data), 'effective', name);
    data.launchctl.length = 0;
    await data.service.startClaudeMove();
    assert.deepEqual(data.launchctl, [], 'once is enough');
  }
});

test('TRIPWIRE: pins that fail when switching back to the moved subscription are tried again', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false, platform: 'darwin' });
  const other = data.list('two', data.profile('two', {}));
  fs.symlinkSync(data.home, data.activeLink, 'dir');
  await data.start();
  await data.service.activateAccount(other.id);
  data.command = async (args) => { if (args[0] === 'setenv') throw new Error('not now'); };
  await data.service.activateAccount(data.account.id);
  data.command = undefined;
  data.launchctl.length = 0;
  await data.service.startClaudeMove();
  assert.deepEqual(data.launchctl, pins(data.home));
});

test('a move that stopped before its pins gets them on the next pass', async (t) => {
  quiet(t);
  for (const [name, stop] of [
    ['the record could not be saved', (service) => {
      const record = service.recordClaudeMove.bind(service);
      service.recordClaudeMove = () => { service.recordClaudeMove = record; throw new Error('disk is full'); };
    }],
    ['the lock was busy', (service) => {
      const pin = service.scopeClaudeSecureStorage.bind(service);
      service.scopeClaudeSecureStorage = async () => { service.scopeClaudeSecureStorage = pin; throw Object.assign(new Error('busy'), { statusCode: 503 }); };
    }],
    ['stopped before the copy got its name', (service) => {
      const finish = service.finishClaudeMove.bind(service);
      service.finishClaudeMove = async () => { service.finishClaudeMove = finish; throw new Error('stopped'); };
    }],
  ]) {
    const { data } = fixture(t, { start: false, platform: 'darwin' });
    fs.symlinkSync(data.home, data.activeLink, 'dir');
    stop(data.service);
    await data.start();
    await data.service.startClaudeMove();
    assert.deepEqual(data.json(), { env: DIRECT }, name);
    assert.deepEqual(data.launchctl, pins(data.home), name);
    assert.doesNotMatch(fs.readFileSync(data.service.claudeShellEnvFile, 'utf8'), /export ANTHROPIC_API_KEY=/, name);
    assert.equal((await data.state()).proxyMove, 'moved', name);
  }
});

test('a slow `claude --version` at start does not keep a switch waiting', async (t) => {
  quiet(t);
  const { data, ready } = fixture(t, { platform: 'darwin', claudeActivationQueueTimeoutMs: 100 });
  fs.symlinkSync(data.home, data.activeLink, 'dir');
  await ready;
  await data.service.stopAutoRefresh();
  const two = data.list('two', data.profile('two', { theme: 'dark' }));
  data.service.claudeSecureStorageSupported = null;
  let answer;
  const asked = new Promise((resolve) => {
    data.command = (args) => (args[0] === '--version' ? new Promise((done) => { answer = done; resolve(); }) : undefined);
  });
  const repair = data.service.repairClaudeProfilePins();
  await asked;
  data.command = undefined;
  await data.service.activateAccount(two.id);
  answer();
  await repair;
  assert.match(fs.readFileSync(data.service.claudeShellEnvFile, 'utf8'), /profiles\/two'/);

  // One that fails is not asked again while the lock is held.
  await data.service.activateAccount(data.account.id);
  Object.assign(data.service, { claudeSecureStorageSupported: null, claudePinnedFolder: null });
  let asks = 0;
  data.command = async (args) => { if (args[0] === '--version') { asks += 1; throw new Error('timed out'); } };
  fs.appendFileSync(data.service.claudeShellEnvFile, "export ANTHROPIC_API_KEY='placeholder'\n");
  await data.service.pinMovedClaudeProfile();
  assert.equal(asks, 1);
  assert.doesNotMatch(fs.readFileSync(data.service.claudeShellEnvFile, 'utf8'), /export ANTHROPIC_API_KEY=/);
});

test('a waiting profile\'s launch still names its own key item', { skip: process.platform !== 'darwin' }, async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  const service = clientKeyService(data.account.id);
  data.store.saveAccount({ ...data.account, metadata: { clientKeyHelper: { mode: 'per-profile', service, helper: clientKeyHelperCommand(service) } } });
  data.store.setDefault('claude', data.account.id);
  const spec = await data.service.launchSpec('claude', data.root);
  assert.equal(spec.keychainService, service);
  assert.ok(spec.preview.includes(service));
});

test('TRIPWIRE: turning status line capture off never brings the proxy values back', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false, settings: routed({ statusLine: { type: 'command', command: 'printf mine' } }) });
  await data.service.installClaudeStatusline(data.account.id);
  await data.start();
  // A later start under a new program path re-installs, which makes the file
  // equal to what install wrote: the byte-for-byte restore path.
  await data.service.installClaudeStatusline(data.account.id);
  await data.service.uninstallClaudeStatusline(data.account.id);
  assert.deepEqual(data.json(), { env: DIRECT, statusLine: { type: 'command', command: 'printf mine' } });

  // Installed before there was any settings file: turning it off used to
  // delete the file, and the new address with it.
  const bare = fixture(t, { start: false, settings: null }).data;
  await bare.service.installClaudeStatusline(bare.account.id);
  fs.writeFileSync(bare.settingsPath, text({ ...bare.json(), ...routed() }));
  await bare.start();
  const file = bare.service.claudeStatuslineBackupFile(bare.account.id);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), writtenContent: bare.read() }));
  await bare.service.uninstallClaudeStatusline(bare.account.id);
  assert.deepEqual(bare.json(), { env: DIRECT });
});

test('removing a subscription leaves no routed folder behind, and what the person puts back there later stays', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false });
  data.usage = fail(REVOKED);
  await data.start();
  const before = data.read();
  await data.service.deleteAccount(data.account.id);
  await data.settle();
  assert.deepEqual(data.json(), { env: DIRECT });
  assert.equal(fs.readFileSync(data.copy(), 'utf8'), before);
  await data.restarted();
  assert.deepEqual(data.json(), {}, 'its values are tidied like any other\'s');
  fs.writeFileSync(data.settingsPath, before);
  await data.service.startClaudeMove();
  assert.equal(data.read(), before);
});

test('TRIPWIRE: removing the active subscription does not cut off a `claude` whose own sign-in does not work', async (t) => {
  quiet(t);
  const turnedOff = (data) => data.store.saveAccount({ ...data.store.getAccount(data.account.id), enabled: false });
  const signedInAsAnother = (data) => { data.status = { loggedIn: true, email: 'other@example.invalid' }; };
  for (const [usage, after, prepare] of [
    [fail(REVOKED), routed()], [fail(REVOKED), routed(), turnedOff], [fail(REVOKED), routed(), signedInAsAnother],
    [OK, { env: DIRECT }], [OK, { env: DIRECT }, turnedOff],
  ]) {
    const { data } = fixture(t, { start: false });
    prepare?.(data);
    fs.symlinkSync(data.home, data.activeLink, 'dir');
    data.usage = fail(REVOKED);
    await data.start();
    data.usage = usage;
    data.service.accountReadResults.clear();
    await data.service.deleteAccount(data.account.id);
    assert.equal(data.store.getAccount(data.account.id), null);
    assert.deepEqual(data.json(), after);
    // The removal itself starts another pass, and then no account names it.
    await data.settle();
    await data.service.startClaudeMove();
    assert.deepEqual(data.json(), after);
  }
});

test('TRIPWIRE: a removed active subscription whose sign-in only sat idle does not stay on the proxy for good', async (t) => {
  quiet(t);
  for (const [status, after] of [[{ loggedIn: true, email: EMAIL }, { env: DIRECT }], [{ loggedIn: false }, routed()]]) {
    const { data } = fixture(t, { start: false });
    fs.symlinkSync(data.home, data.activeLink, 'dir');
    data.usage = fail(EXPIRED);
    data.status = status;
    await data.start();
    assert.deepEqual(data.json(), routed(), 'listed, so its card can ask');
    await data.service.deleteAccount(data.account.id);
    await data.settle();
    assert.deepEqual(data.json(), after);
  }
});

test('TRIPWIRE: the active folder waits for a sign-in that works, also when no account names it or its subscription is turned off', async (t) => {
  quiet(t);
  const noAccount = (data) => { data.store.deleteAccount(data.account.id); return data.profile('one', routed()); };
  const older = (data) => { data.store.deleteAccount(data.account.id); return data.profile('old', routed(), path.join(data.dataDir, 'claude-profiles')); };
  const turnedOff = (data) => { data.store.saveAccount({ ...data.account, enabled: false }); return data.profile('one', routed()); };
  for (const prepare of [noAccount, older, turnedOff]) {
    const { data } = fixture(t, { start: false });
    const active = prepare(data);
    fs.symlinkSync(active.dir, data.activeLink, 'dir');
    for (const [message, state] of [[REVOKED, 'signin'], ...(prepare === turnedOff ? [[EXPIRED, 'signin']] : []), ['fetch failed', undefined]]) {
      data.usage = fail(message);
      data.service.claudeMoveStates.clear();
      if (data.service.autoRefreshStarted) await data.service.startClaudeMove(); else await data.start();
      assert.deepEqual(active.json(), routed(), message);
      if (prepare === turnedOff) assert.equal((await data.state()).proxyMove, state, message);
    }
    data.usage = OK;
    data.signedIn = false;
    data.service.authPresenceCache.clear();
    await data.service.startClaudeMove();
    assert.deepEqual(active.json(), routed(), 'a reading does not replace the saved sign-in check');
    data.signedIn = true;
    data.service.authPresenceCache.clear();
    // The Keychain refusing ModelDeck says nothing about the sign-in.
    data.usage = { noAccount: OK, older: fail('Claude usage response did not contain usage windows'), turnedOff: fail(DENIED) }[prepare.name];
    await data.service.startClaudeMove();
    assert.deepEqual(active.json(), { env: DIRECT });
  }
});

test('an address the person put back stays when they remove the subscription and add the same folder again', async (t) => {
  quiet(t);
  const { data, ready } = fixture(t, { settings: routed({ theme: 'dark' }) });
  await ready;
  const copy = fs.readFileSync(data.copy(), 'utf8');
  fs.writeFileSync(data.settingsPath, text(routed({ theme: 'light' })));
  await data.service.deleteAccount(data.account.id);
  data.store.saveAccount({ provider: 'claude', label: 'Again', profileRef: data.home, identity: EMAIL });
  await data.service.startClaudeMove();
  await data.service.startClaudeMove();
  assert.equal(data.read(), text(routed({ theme: 'light' })));
  assert.equal(fs.readFileSync(data.copy(), 'utf8'), copy);
  assert.equal((await data.state()).proxyMove, 'own-address', 'so "Connect directly" is offered');
});

test('an address put back in a folder that was added again stays when it is removed before the next check', async (t) => {
  quiet(t);
  const { data, ready } = fixture(t, { settings: routed({ theme: 'dark' }) });
  await ready;
  await data.restarted();
  await data.service.deleteAccount(data.account.id);
  const again = data.store.saveAccount({ provider: 'claude', label: 'Again', profileRef: data.home, identity: EMAIL });
  await data.service.startClaudeMove();
  fs.writeFileSync(data.settingsPath, text(routed({ theme: 'light' })));
  await data.service.deleteAccount(again.id);
  assert.equal(data.read(), text(routed({ theme: 'light' })));
});

test('removing a subscription does not touch an address the person put back, or anything from the command line', async (t) => {
  quiet(t);
  const { data, ready } = fixture(t);
  await ready;
  fs.writeFileSync(data.settingsPath, text(routed()));
  await data.service.deleteAccount(data.account.id);
  assert.deepEqual(data.json(), routed());
  // `modeldeck` as a second process shares none of the daemon's locks.
  const second = fixture(t, { start: false }).data;
  await second.service.deleteAccount(second.account.id);
  assert.deepEqual(second.json(), routed());
});

test('TRIPWIRE: Remove during this subscription\'s own renewal asks to try again, with nothing detached', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false, claudeActivationQueueTimeoutMs: 20 });
  data.usage = fail(REVOKED);
  await data.start();
  let detached = 0;
  data.service.accountDetachProfile = async () => { detached += 1; };
  const again = { statusCode: 409, message: 'ModelDeck is still working on this subscription. Try Remove again in a moment.' };
  data.service.claudeRenewalAccountId = data.account.id;
  await assert.rejects(data.service.deleteAccount(data.account.id), again);
  data.service.claudeRenewalAccountId = null;
  const gate = Promise.withResolvers();
  const held = data.service.withClaudeActivationLock(() => gate.promise);
  await assert.rejects(data.service.deleteAccount(data.account.id), again);
  gate.resolve();
  await held;
  assert.equal(detached, 0);
  assert.ok(data.store.getAccount(data.account.id));
  await data.service.deleteAccount(data.account.id);
  assert.equal(detached, 1);
  assert.deepEqual(data.json(), { env: DIRECT });
});

test('"Connect directly" moves a hand-set local address without a sign-in check, and names what it will not touch', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false, settings: { theme: 'dark', env: { ANTHROPIC_BASE_URL: 'http://localhost:9999' } } });
  assert.deepEqual(await data.service.unwireProxyRouting(data.account.id), {
    accountId: data.account.id, provider: 'claude', proxyRouted: false, cliproxyRouted: false, helperRouted: false,
  });
  assert.deepEqual(data.json(), { theme: 'dark', env: DIRECT });
  assert.equal((await data.state()).proxyMove, 'moved');
  for (const [settings, named] of [
    [{ env: { ANTHROPIC_BASE_URL: 'https://gateway.example.invalid' } }, /ANTHROPIC_BASE_URL/],
    [{ env: { ANTHROPIC_BASE_URL: PROXY }, apiKeyHelper: 'printf mine' }, /apiKeyHelper/],
    [{ env: { ANTHROPIC_BASE_URL: PROXY, ANTHROPIC_AUTH_TOKEN: 'placeholder-own-value' } }, /ANTHROPIC_AUTH_TOKEN/],
  ]) {
    fs.writeFileSync(data.settingsPath, text(settings));
    await assert.rejects(data.service.unwireProxyRouting(data.account.id), (error) => {
      assert.equal(error.statusCode, 409);
      assert.match(error.message, named);
      assert.doesNotMatch(error.message, /placeholder-own-value|example\.invalid/);
      return true;
    });
    assert.equal(data.read(), text(settings));
  }
});

test('TRIPWIRE: a second move since the restart keeps the values, although its saved copy is from before it', async (t) => {
  quiet(t);
  const { data, ready } = fixture(t);
  await ready;
  await data.restarted();
  assert.deepEqual(data.json(), {});
  const account = data.store.getAccount(data.account.id);
  data.store.saveAccount({ ...account, metadata: { ...account.metadata, claudeDirect: { movedAt: new Date(data.bootedAt + 1000).toISOString() } } });
  fs.writeFileSync(data.settingsPath, text({ env: DIRECT }));
  await data.service.startClaudeMove();
  assert.deepEqual(data.json(), { env: DIRECT });
});

test('TRIPWIRE: the values stay after a restart while the shell file still hands out the proxy key', async (t) => {
  quiet(t);
  const { data, ready } = fixture(t);
  await ready;
  // The active folder is one ModelDeck does not know, or the file could not
  // be rewritten: either way new terminals get the key.
  fs.writeFileSync(data.service.claudeShellEnvFile, '  export ANTHROPIC_API_KEY="$__modeldeck_key"\n');
  await data.restarted();
  assert.deepEqual(data.json(), { env: DIRECT });
  fs.writeFileSync(data.service.claudeShellEnvFile, '');
  await data.restarted();
  assert.deepEqual(data.json(), {});
});

test('a moved subscription that now uses a company gateway is not called moved, and settings Claude cannot use are called unreadable', async (t) => {
  quiet(t);
  const { data, ready } = fixture(t);
  await ready;
  fs.writeFileSync(data.settingsPath, text({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example.invalid' } }));
  assert.equal(Object.hasOwn(await data.state(), 'proxyMove'), false);
  for (const broken of ['[]', '{ "env": [] }']) {
    fs.writeFileSync(data.settingsPath, broken);
    assert.equal((await data.state()).proxyMove, 'unreadable', broken);
  }
});

test('every way to write "this Mac" counts as an address on it', () => {
  for (const host of ['127.0.0.1', '127.0.0.2', '127.1', 'localhost', 'proxy.localhost', '0.0.0.0', '[::1]', '[::]', '[::ffff:127.0.0.1]']) {
    assert.equal(isLoopbackUrl(`http://${host}:8317`), true, host);
  }
  for (const host of ['api.anthropic.com', '10.0.0.1', '128.0.0.1', 'localhost.example.invalid', '127.0.0.1.example.invalid', '[::ffff:10.0.0.1]']) {
    assert.equal(isLoopbackUrl(`https://${host}`), false, host);
  }
});

test('registering a folder cannot bring along records only ModelDeck writes, or drop them', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false, settings: { ...routed(), apiKeyHelper: 'printf mine' } });
  data.store.deleteAccount(data.account.id);
  // Node 24's SQLite refuses `undefined`, later ones take it.
  const get = data.store.getAccount.bind(data.store);
  data.store.getAccount = (id) => { assert.notEqual(id, undefined); return get(id); };
  const register = (metadata) => data.service.saveAccount({ provider: 'claude', label: 'One', identity: EMAIL, profileRef: data.home, metadata });
  const added = await register({ note: 'kept', clientKeyHelper: { helper: 'printf mine' }, claudeDirect: { movedAt: '2020-01-01T00:00:00Z' } });
  assert.deepEqual(added.metadata, { note: 'kept' });
  data.service.recordClaudeMove(added.id);
  const again = await register({ note: 'changed' });
  assert.equal(again.id, added.id);
  assert.equal(again.metadata.note, 'changed');
  assert.ok(again.metadata.claudeDirect.movedAt);
});

test('an address of the person\'s own comes with the names of what "Connect directly" would refuse, never a value', async (t) => {
  quiet(t);
  const own = 'placeholder-own-value';
  for (const [settings, names] of [
    [{ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' } }, undefined],
    [{ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000', ANTHROPIC_AUTH_TOKEN: own } }, ['env.ANTHROPIC_AUTH_TOKEN']],
    [{ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000', ANTHROPIC_API_KEY: own }, apiKeyHelper: 'printf mine' }, ['apiKeyHelper', 'env.ANTHROPIC_API_KEY']],
  ]) {
    const { data, ready } = fixture(t, { settings });
    await ready;
    const state = await data.state();
    assert.equal(state.proxyMove, 'own-address');
    assert.deepEqual(state.proxyMoveInTheWay, names);
    assert.equal(JSON.stringify(state).includes(own), false);
    if (names) await assert.rejects(data.service.unwireProxyRouting(data.account.id), (error) => error.statusCode === 409);
    else await data.service.unwireProxyRouting(data.account.id);
  }
});

test('"Connect directly" clears a leftover ModelDeck key setting, and is refused while account switching is being changed', async (t) => {
  quiet(t);
  const { data } = fixture(t, { start: false, settings: { theme: 'dark', apiKeyHelper: LEGACY_CLIENT_KEY_HELPER } });
  await data.service.unwireProxyRouting(data.account.id);
  assert.deepEqual(data.json(), { theme: 'dark', env: DIRECT });
  const busy = fixture(t, { start: false }).data;
  busy.service.providerTakeovers.add('claude');
  await assert.rejects(busy.service.unwireProxyRouting(busy.account.id), { statusCode: 409 });
  assert.deepEqual(busy.json(), routed());
});

test('the log carries counts only', async (t) => {
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(String(line)));
  t.mock.method(console, 'error', (line) => lines.push(String(line)));
  const { data, ready } = fixture(t);
  await ready;
  assert.deepEqual(lines.filter((line) => line.includes('Claude direct')), ['[modeldeck] Claude direct: moved=1 waiting=0']);
  const broken = fixture(t, { settingsText: '{ not json' });
  await broken.ready;
  for (const { home } of [data, broken.data]) {
    assert.equal(lines.some((line) => line.includes(home) || line.includes(EMAIL) || line.includes('One')), false);
  }
});
