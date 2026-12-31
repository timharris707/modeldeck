// ModelDeck has no proxy of its own any more (decision 0047, second half).
//
// TRIPWIRE no-proxy-code: no shipped source file knows a proxy program, its
// sign-in options or its management page, or connects to its address.
// TRIPWIRE custom-proxy-address: an old proxy on another port is still
// recognised, so its profiles still move.
// TRIPWIRE proxy-folder-and-history-untouched: a proxy folder left by an older
// version stays byte for byte as it was, and so do the stored settings and the
// rows an older version still reads. The folder is a fake one in this file's
// own temporary home.
import './fixtures/own-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.mjs';
import { ModelDeckService } from '../src/service.mjs';
import { createApp } from '../src/server.mjs';
import { CLAUDE_DIRECT_ONLY, claudeDirectOnlyError } from '../src/claude-direct-refusal.mjs';
import { LEGACY_CLIENT_KEY_HELPER } from '../src/client-key-helper.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'no-built-in-proxy-placeholder';
const SENTENCE = 'ModelDeck no longer adds Claude to a proxy. Claude connects directly.';
const PROXY = 'http://127.0.0.1:8317';
const PAGE = 'http://studio:3871';
const AT = '2026-12-01T12:00:00.000Z';
const TABLES = ['request_usage', 'client_key_map', 'client_key_map_state', 'pool_client_keys'];

/** Every file and folder under a root with its bytes, permissions and change time. */
function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map((name) => {
    const target = path.join(root, name);
    const stat = fs.statSync(target);
    return [name, stat.mode, stat.mtimeMs, stat.isFile() ? fs.readFileSync(target, 'utf8') : null];
  });
}

function leaveProxyFolder(t) {
  const home = os.homedir();
  assert.ok(fs.realpathSync(home).startsWith(fs.realpathSync(os.tmpdir())), 'never the real home');
  const folder = path.join(home, '.config', 'cliproxyapi');
  t.after(() => fs.rmSync(path.join(home, '.config'), { recursive: true, force: true }));
  const files = {
    'config.yaml': `port: 8317\nauth-dir: ${path.join(folder, 'auth')}\n`,
    '.mgmt-key': 'placeholder-management-key',
    'focus.json': '{"mode":"queue"}',
    'auth/claude-probe.json': '{"type":"claude","email":"probe@example.invalid","access_token":"placeholder"}',
    'auth/codex-probe.json': '{"type":"codex","account_id":"acct-placeholder","weight":3}',
    'auth/xai-probe.json': '{"type":"xai","weight":1}',
    'static/modeldeck-test-pulls/pull-1.json': '{"placeholder":true}',
  };
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(folder, name), content, { mode: 0o600 });
  }
  return folder;
}

const text = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** A Mac that comes from 1.1.31: old proxy folder, old settings, old rows. */
function fixture(t, role) {
  const folder = leaveProxyFolder(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-no-proxy-')));
  const claudeHome = path.join(root, 'claude-profiles', 'probe');
  const codexHome = path.join(root, 'codex-profiles', 'probe');
  const grokHome = path.join(root, 'grok');
  for (const dir of [claudeHome, codexHome, grokHome]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const settingsPath = path.join(claudeHome, 'settings.json');
  fs.writeFileSync(settingsPath, text({ env: { KEEP: 'me', ANTHROPIC_BASE_URL: PROXY }, apiKeyHelper: LEGACY_CLIENT_KEY_HELPER }), { mode: 0o600 });
  const dbPath = path.join(root, 'data', 'modeldeck.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { mode: 0o700 });
  const store = new Store(dbPath);
  store.saveSettings({ claudeManaged: true, codexManaged: true, autoRefreshEnabled: false, autoRenewEnabled: false, usageAnalyticsEnabled: false,
    usageQueueConsumerEnabled: true, proxyRole: role, ...(role === 'remote' ? { poolHubUrl: PAGE } : {}) });
  const claude = store.saveAccount({ provider: 'claude', label: 'Probe', identity: 'probe@example.invalid', profileRef: claudeHome });
  const codex = store.saveAccount({ provider: 'codex', label: 'Probe Codex', profileRef: codexHome });
  const grok = store.saveAccount({ provider: 'grok', label: 'Probe Grok', profileRef: grokHome });
  // One row is older than the 400 days an older version kept.
  for (const [id, observedAt] of [['request-old', '2025-01-01T00:00:00.000Z'], ['request-new', AT]]) {
    store.db.prepare('INSERT INTO request_usage (request_id, observed_at, account_id, provider, model) VALUES (?, ?, ?, ?, ?)')
      .run(id, observedAt, claude.id, 'claude', 'placeholder-model');
  }
  store.db.prepare('INSERT INTO client_key_map VALUES (?, ?, ?, ?)').run('a'.repeat(64), 'probe', 'Probe', AT);
  store.db.prepare('INSERT INTO client_key_map_state VALUES (1, 7, ?)').run(AT);
  store.db.prepare('INSERT INTO pool_client_keys VALUES (?, ?, ?, ?, ?, NULL)').run('b'.repeat(64), 'placeholder-mac', 'probe', 'Probe', AT);
  const outside = [];
  const refuse = (name) => async (...args) => { outside.push([name, String(args[0])]); throw new Error(`unexpected ${name}`); };
  const service = new ModelDeckService(store, {
    dataDir: path.join(root, 'data'), dbPath,
    claudeProfilesDir: path.dirname(claudeHome), codexProfilesDir: path.dirname(codexHome), grokHome,
    claudeActiveLink: path.join(root, 'active-claude'), codexActiveLink: path.join(root, 'active-codex'),
    claudeShellEnvFile: path.join(root, 'claude-env.sh'), zshenvPath: path.join(root, '.zshenv'),
    cliproxyBaseUrl: PROXY, platform: 'linux', configLintEnabled: true, bootedAt: () => 0,
    exec: async (command, args) => {
      if (args[0] === '--version') return { stdout: '2.1.356 (Claude Code)' };
      if (args[0] === 'auth') return { stdout: '{"loggedIn":true,"email":"probe@example.invalid"}' };
      if (/cliproxy/i.test([command, ...args].join(' '))) outside.push(['exec', command]);
      throw new Error('no other program in tests');
    },
    claudeCredentialsPresent: async () => true, listProviderProcesses: async () => [],
    readClaudeAuth: async () => ({ authenticated: true, identity: 'probe@example.invalid' }),
    fetchClaude: async () => [], fetchCodex: async () => [], fetchGrok: async () => [],
    fetcher: refuse('fetcher'), registryFetch: async () => { throw new Error('offline'); },
    poolHubFetch: async (url) => { assert.equal(String(url), `${PAGE}/api/status`); throw new Error('offline'); }, logPoolHub: () => {},
  });
  const app = createApp({ store, service, host: '127.0.0.1', port: 0, mutationToken: TOKEN });
  // The real start and stop, without binding a port.
  app.server.listen = (_port, _host, ready) => { ready(); return app.server; };
  app.server.close = (done) => { done(); return app.server; };
  let open = true;
  const stop = async () => { if (open) { open = false; await app.close(); store.close(); } };
  t.after(async () => { await stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const rows = (from = store) => Object.fromEntries(TABLES.map((table) => [table,
    from.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all().map((row) => ({ ...row }))]));
  return { folder, root, dbPath, settingsPath, store, service, app, claude, codex, grok, outside, rows, stop,
    start: async () => {
      await new Promise((resolve) => app.listen(resolve));
      await Promise.allSettled(service.autoRefreshStartupTasks);
      while (service.claudeMovePromise) await service.claudeMovePromise;
    } };
}

async function request({ app }, method, url, { body, token = TOKEN } = {}) {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Object.assign(Readable.from(payload), {
    method, url, socket: { remoteAddress: '127.0.0.1' },
    headers: { host: 'localhost:0', 'content-type': 'application/json', 'x-modeldeck-token': token, cookie: `modeldeck_session=${token}` },
  });
  let status;
  let result;
  await app.server.listeners('request')[0](req, {
    writeHead: (value) => { status = value; },
    end: (value) => { result = JSON.parse(String(value)); },
  });
  return { status, body: result };
}

test('the refusal is one 409 with its own code and sentence', () => {
  const error = claudeDirectOnlyError();
  assert.equal(CLAUDE_DIRECT_ONLY, 'claude-direct-only');
  assert.deepEqual([error.message, error.statusCode, error.code], [SENTENCE, 409, CLAUDE_DIRECT_ONLY]);
});

for (const role of ['host', 'remote']) {
  test(`TRIPWIRE no-proxy-routes: every pool address is gone on a ${role} Mac, and the two Claude ones still refuse`, async (t) => {
    const d = fixture(t, role);
    const before = { folder: snapshot(d.folder), profile: fs.readFileSync(d.settingsPath, 'utf8'), rows: d.rows(), settings: d.store.getSettings() };
    const gone = [
      ['POST', '/api/managed-proxy/report'], ['GET', '/api/proxy-claude-signins'], ['POST', '/api/proxy-claude-signins/delete'],
      ['POST', '/api/client-keys/report'], ['GET', '/api/pool-client-keys'], ['POST', '/api/pool-client-keys'],
      ...[d.claude, d.codex, d.grok].flatMap(({ id }) => [
        ['POST', `/api/accounts/${id}/proxy-pool/join`], ['POST', `/api/accounts/${id}/proxy-relogin`],
        ['GET', `/api/accounts/${id}/proxy-relogin`], ['POST', `/api/accounts/${id}/proxy-relogin/cancel`],
      ]),
    ];
    for (const [method, url] of gone) {
      assert.deepEqual(await request(d, method, url, method === 'POST' ? { body: {} } : {}),
        { status: 404, body: { error: 'not found' } }, `${method} ${url}`);
    }
    for (const action of ['proxy-routing/wire', 'client-key-helper']) {
      assert.deepEqual(await request(d, 'POST', `/api/accounts/${d.claude.id}/${action}`),
        { status: 409, body: { error: SENTENCE, code: CLAUDE_DIRECT_ONLY } }, action);
    }
    assert.deepEqual({ folder: snapshot(d.folder), profile: fs.readFileSync(d.settingsPath, 'utf8'), rows: d.rows(), settings: d.store.getSettings() }, before);
    assert.deepEqual(d.outside, [], 'nothing was started or asked over the network');
  });
}

test('"Connect directly" still works, for a Claude subscription and with the token only', async (t) => {
  const d = fixture(t, 'host');
  const before = fs.readFileSync(d.settingsPath, 'utf8');
  const url = (id) => `/api/accounts/${id}/proxy-routing/unwire`;
  assert.equal((await request(d, 'POST', url(d.claude.id), { token: 'wrong' })).status, 403);
  assert.deepEqual(await request(d, 'POST', url('missing')), { status: 404, body: { error: 'account not found' } });
  assert.equal((await request(d, 'POST', url(d.codex.id))).status, 400);
  assert.equal(fs.readFileSync(d.settingsPath, 'utf8'), before);
  assert.deepEqual(await request(d, 'POST', url(d.claude.id)), { status: 200, body: { accountId: d.claude.id, provider: 'claude' } });
  const after = JSON.parse(fs.readFileSync(d.settingsPath, 'utf8'));
  assert.deepEqual([after.env.KEEP, after.env.ANTHROPIC_BASE_URL, after.apiKeyHelper], ['me', 'https://api.anthropic.com', undefined]);
});

/** Every field name anywhere in a value. */
const keysOf = (value) => (value && typeof value === 'object'
  ? [...(Array.isArray(value) ? [] : Object.keys(value)), ...Object.values(value).flatMap(keysOf)] : []);
const POOL_FIELD = /^(?:managedProxy|usageQueue|memberBlackout|proxy(?:Pool|Weight|FableExcluded|Credential|Relogin|Join|Routed)\w*|cliproxy\w*)$/;

for (const role of ['host', 'remote']) {
  test(`TRIPWIRE proxy-folder-and-history-untouched: start, move, settings save, removal and stop on a ${role} Mac`, async (t) => {
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});
    const d = fixture(t, role);
    const folder = snapshot(d.folder);
    const rows = d.rows();
    const stored = { usageQueueConsumerEnabled: true, proxyRole: role, poolHubUrl: role === 'remote' ? PAGE : '' };
    const settings = (from = d.store) => { const all = from.getSettings(); return Object.fromEntries(Object.keys(stored).map((key) => [key, all[key]])); };

    const [routed] = await d.service.accountsWithAuthState([d.claude]);
    assert.equal(routed.renew.helperRouted, true, 'what renewal says about the old key helper stays');
    await d.start();
    assert.equal(JSON.parse(fs.readFileSync(d.settingsPath, 'utf8')).env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com', 'the Claude move ran');
    const state = (await request(d, 'GET', '/api/state')).body;
    assert.deepEqual(state.accounts.map((account) => account.provider).sort(), ['claude', 'codex', 'grok']);
    assert.deepEqual(keysOf({ ...state, settings: null }).filter((key) => POOL_FIELD.test(key)), []);
    assert.ok(state.accounts.every((account) => !Object.hasOwn(account, 'helperRouted')));
    assert.doesNotMatch(JSON.stringify(state), /a{64}|b{64}|placeholder-mac/, 'the stored key hashes stay in the database');
    assert.equal(state.proxy.role, role);
    await d.service.runConfigLint();
    assert.equal((await request(d, 'PUT', '/api/settings', { body: { notificationThresholdPercent: 30 } })).status, 200);
    assert.deepEqual(settings(), stored, 'saving another setting keeps them');
    d.service.runScheduledUsageSnapshotPrune(d.service.usageSnapshotPruneGeneration);
    await d.service.scheduledPrunePromise;
    assert.deepEqual(d.rows(), rows, 'the daily clean-up leaves the rows');
    for (const account of [d.claude, d.codex, d.grok]) {
      assert.equal((await request(d, 'DELETE', `/api/accounts/${account.id}`)).status, 200);
    }
    await d.stop();

    assert.deepEqual(snapshot(d.folder), folder);
    const reopened = new Store(d.dbPath);
    t.after(() => reopened.close());
    assert.deepEqual(settings(reopened), stored);
    // Removing a subscription has always cleared its id on request rows.
    assert.deepEqual(d.rows(reopened), { ...rows, request_usage: rows.request_usage.map((row) => ({ ...row, account_id: null })) });
    assert.deepEqual(d.outside, []);
  });
}

test('TRIPWIRE custom-proxy-address: the daemon takes another port from the environment, and still reads the old request files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-custom-address-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const url = (file) => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { createApp } = await import(${url('server.mjs')});
    const { CLIPROXY_USAGE_ARCHIVE_DIR } = await import(${url('paths.mjs')});
    const { service } = createApp({ mutationToken: 'placeholder', port: 0 });
    console.log(JSON.stringify([service.cliproxyBaseUrl, CLIPROXY_USAGE_ARCHIVE_DIR]));
  `], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, MODELDECK_CLIPROXY_BASE_URL: 'http://127.0.0.1:43218' } });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), ['http://127.0.0.1:43218', path.join(root, '.config', 'cliproxyapi', 'static', 'modeldeck-test-pulls')]);
});

// The only lines that may name the old local address: they recognise what an
// older version wrote (decision 0047). Anything else that uses it fails.
const ADDRESS_LINES = new Set([
  "export const CLIPROXY_BASE_URL = process.env.MODELDECK_CLIPROXY_BASE_URL || 'http://127.0.0.1:8317';",
  "const DEFAULT_CLIPROXY_BASE_URL = 'http://127.0.0.1:8317';",
  'cliproxyBaseUrl: CLIPROXY_BASE_URL,',
  'this.cliproxyBaseUrl = options.cliproxyBaseUrl || DEFAULT_CLIPROXY_BASE_URL;',
  'proxyBaseUrls: [this.cliproxyBaseUrl, DEFAULT_CLIPROXY_BASE_URL],',
  "return { account, proxyBaseUrls: ['http://127.0.0.1:8317', service?.cliproxyBaseUrl] };",
]);
const IMPORTED_NAMES = /^[A-Z_]+(?:, [A-Z_]+)*,$/;
// The old request archive folder, which is still read.
const ARCHIVE = /(?:MODELDECK_)?CLIPROXY_USAGE_ARCHIVE_DIR|'cliproxyapi', 'static', 'modeldeck-test-pulls'|\$SMOKE_DIR\/cliproxyapi\/usage/g;
const FORBIDDEN = /-(?:codex|claude)-login|(?:codex|anthropic)-auth-url|v0\/management|cliproxy|8317/i;
// Only whole-line comments: '#' also starts a private JavaScript method, and
// code can follow '*' and '*/'.
const proxyLines = (source, file = 'x.mjs') => source.split('\n').flatMap((raw, index) => {
  const line = raw.trim();
  if (line.startsWith(/\.(?:sh|py)$/.test(file) ? '#' : '//') || ADDRESS_LINES.has(line) || IMPORTED_NAMES.test(line)) return [];
  return FORBIDDEN.test(line.replace(ARCHIVE, '')) ? [index + 1] : [];
});

test('TRIPWIRE no-proxy-code: no shipped source file can start, sign in to, manage or reach a proxy', () => {
  const files = ['src', 'bin', 'scripts', 'tools', 'macos/ModelDeckMac/Sources', 'macos/ModelDeckMac/Scripts']
    .flatMap((dir) => fs.readdirSync(path.join(REPO, dir), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.(?:mjs|cjs|js|jsx|swift|sh|py|html|plist)$/.test(entry.name))
    .map((entry) => path.relative(REPO, path.join(entry.parentPath, entry.name)))
    .filter((file) => !/node_modules|\.test\.mjs$|^scripts\/spike\//.test(file));
  for (const file of ['src/service.mjs', 'src/paths.mjs', 'bin/modeldeck.mjs', 'tools/phone-deck/server.mjs']) assert.ok(files.includes(file), file);
  assert.ok(files.some((file) => file.endsWith('.swift')));
  assert.deepEqual(files.flatMap((file) => proxyLines(fs.readFileSync(path.join(REPO, file), 'utf8'), file).map((line) => `${file}:${line}`)), []);
});

test('the no-proxy-code reader catches 1.1.31\'s own lines and passes what stays', () => {
  for (const line of [
    "const args = ['-config', config, provider === 'codex' ? '-codex-login' : '-claude-login', '-no-browser'];",
    'this.cliproxyPath = options.cliproxyPath || null;',
    'export const CLIPROXY_BIN = envPath("MODELDECK_CLIPROXY_BIN");',
    "const response = await fetcher(`${base}/v0/management/auth-files`);",
    'const child = spawn(this.cliproxyPath, args);',
    'process.executableURL = bundle.url(forAuxiliaryExecutable: "cliproxyapi")',
    "#startOld() { return this.exec('/usr/local/bin/cliproxyapi', ['x']); }",
    "*run() { spawn('cliproxyapi', ['-codex-login']); }",
    "/* old */ spawn('cliproxyapi');",
    'return fetch(`${this.cliproxyBaseUrl}/healthz`);',
    "return fetch('http://127.0.0.1:8317/healthz');",
  ]) assert.deepEqual(proxyLines(line), [1], line);
  for (const line of [
    "export const CLIPROXY_BASE_URL = process.env.MODELDECK_CLIPROXY_BASE_URL || 'http://127.0.0.1:8317';",
    '    cliproxyBaseUrl: CLIPROXY_BASE_URL,',
    '  CLIPROXY_BASE_URL, DATA_DIR, HOST,',
    '// 1.1.31 started cliproxyapi here.',
  ]) assert.deepEqual(proxyLines(line), [], line);
  assert.deepEqual(proxyLines('# cliproxyapi\ncliproxyapi -config x', 'x.sh'), [2]);
});
