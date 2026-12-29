// ModelDeck adds no Claude subscription to a proxy, on any machine.
//
// TRIPWIRE claude-pool-refusal: join, re-login start, re-login poll and
// re-login cancel all refuse Claude before anything happens. The fixture is a
// machine where every one of them would otherwise go through, and the hooks
// that start a program or reach the network only count.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.mjs';
import { ModelDeckService } from '../src/service.mjs';
import { createApp } from '../src/server.mjs';
import { CLAUDE_DIRECT_ONLY, claudeDirectOnlyError } from '../src/claude-direct-refusal.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'claude-pool-refusal-placeholder';
const SENTENCE = 'ModelDeck no longer adds Claude to a proxy. Claude connects directly.';

function fixture(t, role) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-claude-pool-refusal-'));
  const profileRef = path.join(root, 'claude-profiles', 'probe');
  const configDir = path.join(root, 'proxy');
  const authDir = path.join(configDir, 'auth');
  fs.mkdirSync(profileRef, { recursive: true, mode: 0o700 });
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(profileRef, 'settings.json'), '{"env":{"KEEP":"me"}}\n');
  fs.writeFileSync(path.join(configDir, 'config.yaml'), 'port: 1\n');
  fs.writeFileSync(path.join(configDir, '.mgmt-key'), 'placeholder-management-key', { mode: 0o600 });
  fs.writeFileSync(path.join(authDir, 'codex.json'), '{"type":"codex","account_id":"acct-placeholder"}');
  const store = new Store(':memory:');
  store.saveSettings({ proxyRole: role });
  const account = store.saveAccount({ provider: 'claude', label: 'Probe', identity: 'probe@example.invalid', profileRef });
  const started = [];
  const network = [];
  const start = (name) => (...args) => { started.push([name, args[0]]); throw new Error(`unexpected ${name}`); };
  const reach = (name) => async (url) => { network.push([name, String(url)]); throw new Error(`unexpected ${name}`); };
  const service = new ModelDeckService(store, {
    dataDir: root,
    claudeProfilesDir: path.join(root, 'claude-profiles'), codexProfilesDir: path.join(root, 'codex-profiles'),
    claudeActiveLink: path.join(root, 'active-claude'), codexActiveLink: path.join(root, 'active-codex'),
    claudeShellEnvFile: path.join(root, 'claude-env.sh'), zshenvPath: path.join(root, '.zshenv'),
    cliproxyConfigDir: configDir, cliproxyAuthDir: authDir, cliproxyPath: '/fixture/bin/cliproxyapi',
    cliproxyManagementKeyPath: path.join(configDir, '.mgmt-key'), cliproxyBaseUrl: 'http://127.0.0.1:43279',
    platform: 'linux', proxyJoinTimeoutMs: 25,
    exec: async (...args) => start('exec')(...args), spawn: start('spawn'),
    fetcher: reach('fetcher'), registryFetch: reach('registryFetch'), usageQueueFetch: reach('usageQueueFetch'),
    proxyReloginFetch: reach('proxyReloginFetch'), poolHubFetch: reach('poolHubFetch'),
    listProviderProcesses: async () => [],
  });
  // A sign-in left over from before the update, so cancel has one to act on.
  service.proxyReloginSessions.set(account.id, {
    accountId: account.id, provider: 'claude', state: 'placeholder-state',
    phase: 'awaiting-browser', startedAt: Date.now(), detail: null,
  });
  const app = createApp({ store, service, host: '127.0.0.1', port: 0, mutationToken: TOKEN });
  t.after(async () => { await service.stopAutoRefresh(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, account, app, started, network };
}

async function request(app, method, url) {
  const req = Object.assign(Readable.from([]), {
    method, url, socket: { remoteAddress: '127.0.0.1' },
    headers: { host: 'localhost:0', 'x-modeldeck-token': TOKEN, cookie: `modeldeck_session=${TOKEN}` },
  });
  let status;
  let body;
  await app.server.listeners('request')[0](req, {
    writeHead: (value) => { status = value; },
    end: (value) => { body = JSON.parse(String(value)); },
  });
  return { status, body };
}

/** Every file and folder under a root with its bytes, permissions and change time. */
function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map((name) => {
    const target = path.join(root, name);
    const stat = fs.statSync(target);
    return [name, stat.mode, stat.mtimeMs, stat.isFile() ? fs.readFileSync(target, 'utf8') : null];
  });
}

test('the refusal is one 409 with its own code and sentence', () => {
  const error = claudeDirectOnlyError();
  assert.equal(CLAUDE_DIRECT_ONLY, 'claude-direct-only');
  assert.deepEqual([error.message, error.statusCode, error.code], [SENTENCE, 409, CLAUDE_DIRECT_ONLY]);
});

for (const role of ['host', 'remote']) {
  for (const [method, action] of [
    ['POST', 'proxy-pool/join'], ['POST', 'proxy-relogin'], ['GET', 'proxy-relogin'], ['POST', 'proxy-relogin/cancel'],
  ]) {
    test(`TRIPWIRE claude-pool-refusal: ${method} ${action} refuses Claude on a ${role} machine and does nothing`, async (t) => {
      const data = fixture(t, role);
      const before = snapshot(data.root);
      const result = await request(data.app, method, `/api/accounts/${data.account.id}/${action}`);
      assert.deepEqual(result, { status: 409, body: { error: SENTENCE, code: CLAUDE_DIRECT_ONLY } });
      assert.deepEqual(data.started, [], 'no program was started');
      assert.deepEqual(data.network, [], 'nothing was asked over the network');
      assert.deepEqual(snapshot(data.root), before, 'no file changed');
    });
  }
}

test('TRIPWIRE claude-pool-refusal: no shipped file can sign Claude in to a proxy', () => {
  // scripts/cliproxyapi-compat.mjs checks what the pinned proxy itself
  // offers, on its own copy with placeholder logins.
  const exempt = path.join('scripts', 'cliproxyapi-compat.mjs');
  const files = ['src', 'bin', 'scripts', path.join('macos', 'ModelDeckMac', 'Sources')]
    .flatMap((dir) => fs.readdirSync(path.join(REPO, dir), { recursive: true }).map((name) => path.join(dir, name)))
    .filter((file) => file !== exempt && fs.statSync(path.join(REPO, file)).isFile());
  assert.ok(files.includes(path.join('src', 'service.mjs')) && files.some((file) => file.endsWith('.swift')));
  const found = files.flatMap((file) => fs.readFileSync(path.join(REPO, file), 'utf8').split('\n')
    .map((line, index) => [`${file}:${index + 1}`, line])
    .filter(([, line]) => /-claude-login|anthropic-auth-url/.test(line) && !/^\s*(\/\/|\/\*|\*|#)/.test(line))
    .map(([where]) => where));
  assert.deepEqual(found, []);
});
