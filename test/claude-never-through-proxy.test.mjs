// TRIPWIRE for decision 0047: Claude never goes back through a proxy.
// The first test asks the running server to do everything it can do to a
// moved account and reads the files afterwards, so a new route is covered the
// day it is added. The second pins the few source lines that may set these
// values. Temp folders and placeholder identities only: nothing here opens a
// port, runs a provider or reads a real sign-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Store } from '../src/db.mjs';
import { ModelDeckService } from '../src/service.mjs';
import { createApp } from '../src/server.mjs';
import { LEGACY_CLIENT_KEY_HELPER } from '../src/client-key-helper.mjs';

const REPO = path.resolve(import.meta.dirname, '..');
const PROXY = 'http://127.0.0.1:8317';
const TOKEN = 'placeholder-mutation-token';
const EMAIL = 'one@example.invalid';

// Every /api/accounts/<id>/… path the server answers, read from its source.
function accountRoutes(id) {
  const source = fs.readFileSync(path.join(REPO, 'src/server.mjs'), 'utf8');
  const routes = [...source.matchAll(/url\.pathname\.match\(\/\^(\\\/api\\\/accounts\\\/.+?)\$\/\)/g)].flatMap(([, pattern]) => {
    const route = pattern.replaceAll('\\/', '/').replace('([^/]+)', id);
    const choice = route.match(/\(([^()]+)\)/);
    return choice ? choice[1].split('|').map((option) => route.replace(choice[0], option)) : [route];
  });
  assert.ok(routes.length >= 17, `only ${routes.length} account routes found; the reader above no longer matches src/server.mjs`);
  for (const route of routes) assert.match(route, /^\/api\/accounts\/[\w-]+(\/[\w-]+)*$/);
  // Removing the account comes last, or nothing after it would be tested.
  assert.equal(routes.at(-1), `/api/accounts/${id}`);
  return routes;
}

function filesUnder(folder) {
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}

// What a session or a new terminal would read. The saved copies of the old
// settings are private files nothing loads.
function assertDirect(data, after) {
  const loaded = filesUnder(data.root).filter((file) => path.basename(file) === 'settings.json' || file === data.shellFile);
  assert.ok(loaded.includes(data.shellFile), `${after}: the shell file is missing`);
  for (const file of loaded) {
    const content = fs.readFileSync(file, 'utf8');
    const where = `${after}: ${path.relative(data.root, file)}`;
    assert.doesNotMatch(content, /127\.0\.0\.1|localhost|\[::1\]/, `${where} points at a proxy on this Mac`);
    assert.doesNotMatch(content, /find-generic-password|client-key/, `${where} fetches a proxy key`);
    if (file !== data.shellFile) assert.equal(Object.hasOwn(JSON.parse(content), 'apiKeyHelper'), false, `${where} has a key helper`);
  }
}

async function fixture(t) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-never-proxy-')));
  const profilesDir = path.join(root, 'profiles');
  const home = path.join(profilesDir, 'one');
  const activeLink = path.join(root, 'home', '.claude');
  const shellFile = path.join(root, 'claude-env.sh');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(profilesDir, 0o700);
  fs.mkdirSync(path.dirname(activeLink));
  fs.symlinkSync(home, activeLink, 'dir');
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: PROXY }, apiKeyHelper: LEGACY_CLIENT_KEY_HELPER,
    statusLine: { type: 'command', command: 'printf mine' },
  }, null, 2), { mode: 0o600 });
  const store = new Store(':memory:');
  store.saveSettings({ claudeManaged: true, codexManaged: true, autoRefreshEnabled: false, autoRenewEnabled: false });
  const data = { root, home, shellFile, store, outside: [] };
  const refuse = (what) => { data.outside.push(what); throw new Error(`not in a test: ${what}`); };
  data.service = new ModelDeckService(store, {
    dataDir: path.join(root, 'data'), claudeProfilesDir: profilesDir, claudeActiveLink: activeLink,
    codexActiveLink: path.join(root, 'home', '.codex'), claudeShellEnvFile: shellFile,
    zshenvPath: path.join(root, 'home', '.zshenv'), platform: 'linux', cliproxyBaseUrl: PROXY,
    bootedAt: () => 0,
    listProviderProcesses: async () => [],
    claudeCredentialsPresent: async () => true,
    fetchClaude: async () => [{ scope: 'weekly', usedPercent: 10, source: 'fixture' }],
    readClaudeAuth: async () => ({ authenticated: true, identity: EMAIL }),
    exec: async (command, args) => {
      if (args[0] === '--version') return { stdout: '2.1.356 (Claude Code)' };
      if (args[0] === 'auth') return { stdout: JSON.stringify({ loggedIn: true, email: EMAIL }) };
      return refuse([path.basename(command), ...args].join(' '));
    },
    spawn: (command, args) => refuse([path.basename(command), ...args].join(' ')),
    proxyReloginFetch: async (url) => refuse(String(url)),
    usageQueueFetch: async (url) => refuse(String(url)),
  });
  data.account = store.saveAccount({ provider: 'claude', label: 'One', profileRef: home, identity: EMAIL });
  data.app = createApp({ store, service: data.service, port: 43291, mutationToken: TOKEN });
  data.settle = async () => { while (data.service.claudeMovePromise) await data.service.claudeMovePromise; };
  data.restart = async () => {
    await data.service.stopAutoRefresh();
    data.service.startAutoRefresh();
    await Promise.allSettled(data.service.autoRefreshStartupTasks);
    await data.settle();
  };
  data.request = async (method, route, body = {}) => {
    const req = Object.assign(Readable.from(method === 'GET' ? [] : [Buffer.from(JSON.stringify(body))]), {
      method, url: route, socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:43291', 'content-type': 'application/json', 'x-modeldeck-token': TOKEN, cookie: `modeldeck_session=${TOKEN}` },
    });
    let status;
    let text = '';
    await data.app.server.listeners('request')[0](req, { setHeader() {}, writeHead(value) { status = value; }, end(value = '') { text = String(value); } });
    await data.settle();
    return { status, body: JSON.parse(text) };
  };
  t.after(async () => { await data.service.stopAutoRefresh(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  // The state 1.1.30 leaves behind: routed, with a status line backup that
  // holds the whole routed file.
  await data.service.installClaudeStatusline(data.account.id);
  await data.restart();
  return data;
}

test('TRIPWIRE: nothing the server can be asked to do puts Claude back on a proxy', async (t) => {
  const data = await fixture(t);
  assertDirect(data, 'the move');
  const answers = new Map();
  const ask = async (method, route, body) => {
    const answer = await data.request(method, route, body);
    answers.set(`${method} ${route.replace(data.account.id, '<id>')}`, answer);
    assertDirect(data, `${method} ${route}`);
    return answer;
  };

  await ask('POST', '/api/refresh');
  await ask('POST', '/api/deck/opened');
  const added = await ask('POST', '/api/accounts', { provider: 'claude', label: 'Two' });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  // A Mac that runs the pool, and one that uses another Mac's.
  for (const proxyRole of ['remote', 'host']) {
    const { status, body } = await ask('PUT', '/api/settings', { proxyRole });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(data.store.getSettings().proxyRole, proxyRole);
    for (const id of [added.body.account.id, data.account.id]) {
      for (const route of accountRoutes(id).slice(0, -1)) {
        for (const method of ['GET', 'POST', 'PUT']) await ask(method, route);
      }
    }
    await data.restart();
    assertDirect(data, `a restart as ${proxyRole}`);
  }
  // An old window or script asks for these by name.
  for (const route of ['proxy-routing/wire', 'client-key-helper']) {
    const { status, body } = answers.get(`POST /api/accounts/<id>/${route}`);
    assert.deepEqual([route, status, body.code], [route, 409, 'claude-direct-only']);
  }
  // Proof the walk did real work rather than collecting refusals.
  for (const route of ['activate', 'verify', 'statusline/install', 'statusline/uninstall', 'proxy-routing/unwire']) {
    assert.equal(answers.get(`POST /api/accounts/<id>/${route}`).status, 200, route);
  }
  await ask('DELETE', `/api/accounts/${data.account.id}`);
  assert.equal(data.store.getAccount(data.account.id), null);
});

// The only lines outside comments that may set where Claude connects or what
// key it sends. A new one needs decision 0047 reopened, not an entry here.
const ALLOWED = {
  'src/claude-direct.mjs': [
    "next.env = { ...settings.env, ANTHROPIC_BASE_URL: ANTHROPIC_DIRECT_URL, ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '' };",
  ],
  // Reads a settings file for the checks in Settings; writes nothing.
  'src/config-linter-snapshot.mjs': [
    "if (object.properties.some((property) => property.key === 'apiKeyHelper')) result.apiKeyHelper = true;",
    "env.ANTHROPIC_BASE_URL = source[baseUrl.start] === '\"'",
  ],
  'src/service.mjs': [
    "env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },",
  ],
  // Release B removes these with the proxy: the key a waiting profile's
  // terminal still needs, and only while its own settings name a local proxy.
  'bin/modeldeck.mjs': [
    'env.ANTHROPIC_API_KEY = key;',
  ],
  'src/adapters/claude.mjs': [
    'export ANTHROPIC_API_KEY="$__modeldeck_key" MODELDECK_MANAGED_ANTHROPIC_API_KEY=1',
    'export ANTHROPIC_API_KEY="$__modeldeck_key"',
  ],
};
const SETS = /(?:apiKeyHelper|(?<![A-Z_])ANTHROPIC_(?:BASE_URL|API_KEY|AUTH_TOKEN))(?:['"`]?:(?!:)|['"`]?\]?\s*=(?!=))/;
const COMMENT = /^\s*(?:\/\/|\/?\*|#)/;

function settingLines(source) {
  return source.split('\n').filter((line) => !COMMENT.test(line) && SETS.test(line)).map((line) => line.trim());
}

test('TRIPWIRE: no other source line sets a Claude address, key or key helper', () => {
  const found = {};
  for (const folder of ['src', 'bin', 'scripts', 'tools', 'macos/ModelDeckMac/Sources']) {
    for (const file of filesUnder(path.join(REPO, folder))) {
      if (!/\.(?:mjs|js|ts|tsx|swift|sh|zsh|py|plist|json)$|\/[^./]+$/.test(file) || file.includes('/node_modules/')) continue;
      const name = path.relative(REPO, file);
      for (const line of settingLines(fs.readFileSync(file, 'utf8'))) {
        if (!(ALLOWED[name] || []).some((allowed) => line.includes(allowed))) (found[name] ||= []).push(line);
      }
    }
  }
  assert.deepEqual(found, {});
});

test('the source reader sees every way these values have been written', () => {
  for (const line of [
    "settings.apiKeyHelper = helper;", "settings['apiKeyHelper'] = helper;", 'apiKeyHelper: helper,', '"apiKeyHelper": "x"',
    'env.ANTHROPIC_BASE_URL = url;', "ANTHROPIC_BASE_URL: this.cliproxyBaseUrl,", 'export ANTHROPIC_BASE_URL=http://x',
    'environment["ANTHROPIC_BASE_URL"] = url', 'ANTHROPIC_AUTH_TOKEN=x claude',
  ]) assert.equal(settingLines(line).length, 1, line);
  for (const line of ['// apiKeyHelper: x', "if (env.ANTHROPIC_BASE_URL === url) return;", 'delete next.apiKeyHelper;']) {
    assert.equal(settingLines(line).length, 0, line);
  }
});
