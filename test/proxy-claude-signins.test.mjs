// Release A (decision 0047): when ModelDeck's own proxy is still needed, and
// the one place a proxy sign-in file is deleted. Temp folders and placeholder
// identities only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Store } from '../src/db.mjs';
import { deleteProxyClaudeSignin, listProxyClaudeSignins, proxyApiKeyProviders } from '../src/proxy-claude-signins.mjs';
import { createApp } from '../src/server.mjs';
import { ModelDeckService } from '../src/service.mjs';

const SECRET = 'placeholder-token-that-must-not-leave';
const WORK = 'claude-work@example.invalid.json';
const EMAIL = 'work@example.invalid';
const LOCAL_PROXY = { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' } };

function fixture(t, { config = 'port: 8317\n', signins = { [WORK]: claude(EMAIL) } } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-proxy-signins-')));
  const configDir = path.join(root, 'proxy');
  const authDir = path.join(configDir, 'auth');
  const profilesDir = path.join(root, 'claude-profiles');
  fs.mkdirSync(authDir, { recursive: true });
  fs.mkdirSync(profilesDir);
  const store = new Store(':memory:');
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const service = new ModelDeckService(store, {
    claudeActiveLink: path.join(root, 'active-claude'),
    codexActiveLink: path.join(root, 'active-codex'),
    claudeProfilesDir: profilesDir,
    cliproxyConfigDir: configDir,
    cliproxyAuthDir: authDir,
    detectForeignUsageConsumers: async () => ({ checked: true, consumers: [], probe: 'ok' }),
  });
  // The real one asks lsof about the live port.
  service.proxyPortPrograms = async () => [];
  const write = (name, value) => fs.writeFileSync(path.join(authDir, name), typeof value === 'string' ? value : JSON.stringify(value));
  for (const [name, value] of Object.entries(signins)) write(name, value);
  if (config !== null) fs.writeFileSync(path.join(configDir, 'config.yaml'), `auth-dir: '${authDir}'\n${config}`);
  const profile = (name, settings, { listed = true } = {}) => {
    const folder = path.join(profilesDir, name);
    fs.mkdirSync(folder, { mode: 0o700 });
    if (settings !== undefined) {
      fs.writeFileSync(path.join(folder, 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
    }
    if (listed) store.saveAccount({ provider: 'claude', label: name, purpose: 'test', profileRef: folder });
    return folder;
  };
  return { root, configDir, authDir, profilesDir, store, service, write, profile };
}

function claude(email) {
  return { type: 'claude', ...(email ? { email } : {}), access_token: SECRET, refresh_token: SECRET };
}

const codex = { type: 'codex', account_id: 'acct-placeholder', access_token: SECRET };

async function need(service) {
  const { baseUrl, configDir, configPresent, authDirPresent, lastQueueContactAt, ...rest } = await service.managedProxyStatus();
  return rest;
}

const NOTHING = { needed: false, otherThanClaude: false, claudeStillUsing: [], claudeUnreadable: [], claudeSignins: 0, clientKeys: 0 };

// ---------------------------------------------------------------------------
// needed
// ---------------------------------------------------------------------------

test('a proxy with only Claude sign-ins and nobody on it is not needed, and stays that way once they are deleted', async (t) => {
  const f = fixture(t);
  f.profile('Work', { env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_API_KEY: '' } });
  assert.deepEqual(await need(f.service), { ...NOTHING, claudeSignins: 1 });
  await deleteProxyClaudeSignin(f.service, { file: WORK, email: EMAIL, choice: 'managedEnabled' });
  assert.deepEqual(await need(f.service), NOTHING);
});

// Each one changes something that needs the proxy, and names the fact that
// Settings gets to say why.
const NEEDED = {
  'a ChatGPT sign-in': (f) => f.write('codex-placeholder.json', codex),
  'a sign-in in a subfolder that is not Claude': (f) => {
    fs.mkdirSync(path.join(f.authDir, 'team'));
    f.write('team/codex-placeholder.json', codex);
  },
  'a sign-in file that is not readable JSON': (f) => f.write('half-written.json', `{"type":"cla${SECRET}`),
  'a sign-in file with no type': (f) => f.write('untyped.json', { email: EMAIL }),
  'a linked sign-in file': (f) => fs.symlinkSync(path.join(f.authDir, WORK), path.join(f.authDir, 'linked.json')),
  'a linked folder among the sign-ins': (f) => {
    fs.mkdirSync(path.join(f.root, 'elsewhere'));
    fs.symlinkSync(path.join(f.root, 'elsewhere'), path.join(f.authDir, 'more'));
  },
  'no sign-in folder': (f) => fs.rmSync(f.authDir, { recursive: true }),
  'an API-key provider in the config': (f) => fs.appendFileSync(path.join(f.configDir, 'config.yaml'), `codex-api-key:\n  - api-key: "${SECRET}"\n`),
  'a config it cannot read': (f) => {
    fs.rmSync(path.join(f.configDir, 'config.yaml'));
    fs.mkdirSync(path.join(f.configDir, 'config.yaml'));
  },
  'a config that keeps its sign-ins elsewhere': (f) => fs.writeFileSync(path.join(f.configDir, 'config.yaml'), 'auth-dir: "~/.cli-proxy-api"\n'),
  'a listed Claude profile on the proxy': (f) => f.profile('Work', LOCAL_PROXY),
  'a Claude profile using the localhost spelling': (f) => f.profile('Work', { env: { ANTHROPIC_BASE_URL: 'http://localhost:8317/' } }),
  'a listed Claude profile in the older profiles folder': (f) => {
    const folder = path.join(f.root, 'data', 'claude-profiles', 'old-one');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'settings.json'), JSON.stringify(LOCAL_PROXY));
    f.store.saveAccount({ provider: 'claude', label: 'Old one', purpose: 'test', profileRef: folder });
  },
  'a folder ModelDeck no longer lists that ~/.claude leads to': (f) => {
    fs.symlinkSync(f.profile('removed-one', LOCAL_PROXY, { listed: false }), f.service.claudeActiveLink);
  },
  'the plain ~/.claude folder': (f) => {
    fs.mkdirSync(f.service.claudeActiveLink);
    fs.writeFileSync(path.join(f.service.claudeActiveLink, 'settings.json'), JSON.stringify(LOCAL_PROXY));
  },
  'a Claude profile whose settings it cannot read': (f) => f.profile('Work', '{ not json'),
  'a registered pool client key': (f) => f.store.addPoolClientKey({
    keySha256: 'a'.repeat(64), machine: 'other-mac', profileSlug: 'work', profileLabel: 'Work',
  }, '2026-12-01T00:00:00.000Z'),
};

for (const [name, arrange] of Object.entries(NEEDED)) {
  test(`needed: ${name}`, async (t) => {
    const f = fixture(t);
    assert.equal((await need(f.service)).needed, false, 'nothing needs it before the change');
    arrange(f);
    const after = await need(f.service);
    assert.equal(after.needed, true);
    assert.notDeepEqual({ ...after, needed: false, claudeSignins: 0 }, NOTHING, 'one of the facts says why');
  });
}

// Nothing in the app can connect such a folder, so it must not hold anything up.
test('a folder left by a removed subscription neither keeps the proxy nor blocks a delete', async (t) => {
  const f = fixture(t);
  f.profile('removed-one', LOCAL_PROXY, { listed: false });
  f.profile('removed-two', '{ not json', { listed: false });
  assert.deepEqual(await need(f.service), { ...NOTHING, claudeSignins: 1 });
  assert.deepEqual(await deleteProxyClaudeSignin(f.service, { file: WORK, email: EMAIL, choice: 'managedEnabled' }), []);
});

test('the facts name the Claude profiles and count the keys', async (t) => {
  const f = fixture(t);
  f.profile('Work', LOCAL_PROXY);
  f.profile('Personal', '{ not json');
  NEEDED['a registered pool client key'](f);
  assert.deepEqual(await need(f.service), {
    ...NOTHING, needed: true, claudeStillUsing: ['Work'], claudeUnreadable: ['Personal'], claudeSignins: 1, clientKeys: 1,
  });
});

test('a revoked pool client key and a Claude profile on a remote gateway do not keep the proxy', async (t) => {
  const f = fixture(t, { config: null });
  const keySha256 = 'b'.repeat(64);
  f.store.addPoolClientKey({ keySha256, machine: 'other-mac', profileSlug: 'work', profileLabel: 'Work' }, '2026-12-01T00:00:00.000Z');
  f.store.revokePoolClientKey(keySha256, '2026-12-02T00:00:00.000Z');
  f.profile('Work', { env: { ANTHROPIC_BASE_URL: 'https://gateway.example.invalid' } });
  fs.writeFileSync(path.join(f.profilesDir, '.DS_Store'), 'x');
  assert.equal((await need(f.service)).needed, false);
});

test('a remote pool role says nothing about its own proxy', async (t) => {
  const f = fixture(t);
  f.store.saveSettings({ proxyRole: 'remote' });
  assert.equal(Object.hasOwn(await f.service.managedProxyStatus(), 'needed'), false);
});

test('the config check answers only some, none or unknown', () => {
  const read = (rest, auth = "auth-dir: '/proxy/auth'") => proxyApiKeyProviders(`${auth}\n${rest}`, '/proxy/auth');
  for (const rest of [
    'port: 8317\nremote-management:\n  secret-key: "x"\n',
    'api-keys:\n  - "client-key"\n', 'api-keys:\n- client-key\n', 'api-keys: ["client-key"]\n',
    'codex-api-key: []\n', 'codex-api-key:\n', 'claude-api-key: null # none\n', '# codex-api-key:\n#   - api-key: "x"\n',
    'plugins:\n  enabled: false\n  configs:\n    one:\n      enabled: true\n', '---\nport: 1\n',
  ]) assert.equal(read(rest), 'none', rest);
  assert.equal(read('', 'config-version: 8\noauth:\n  auth-dir: "/proxy/auth"'), 'none');
  for (const rest of [
    'codex-api-key:\n  - api-key: "x"\n', 'codex-api-key:\n- api-key: "x"\n', '"gemini-api-key": [{api-key: x}]\n',
    'openai-compatibility:\n  - name: one\n', 'vertex-api-key: &a\n  - api-key: x\n',
    'api-keys:\n  codex:\n    - keys:\n        - api-key: x\n', 'api-keys: {codex: [{}]}\n',
  ]) assert.equal(read(rest), 'some', rest);
  for (const rest of ['{port: 8317}\n', '<<: *base\n', '? codex-api-key\n: x\n', 'plugins:\n  enabled: true\n', 'plugins: {enabled: true}\n',
    'plugins:\n  configs:\n    one:\n      enabled: true\n', 'plugins:\n  - one\n', 'plugins:\n  dir: /p\n']) {
    assert.equal(read(rest), 'unknown', rest);
  }
  assert.equal(proxyApiKeyProviders('port: 8317\n', '/proxy/auth'), 'unknown', 'the proxy would use its own default folder');
  assert.equal(proxyApiKeyProviders('  auth-dir: /proxy/auth\n', '/proxy/auth'), 'unknown');
});

// ---------------------------------------------------------------------------
// delete
// ---------------------------------------------------------------------------

const picked = { file: WORK, email: EMAIL, choice: 'managedEnabled' };

// Every refusal must also leave the whole sign-in folder as it was.
async function refuses(f, input, expected) {
  const before = fs.readdirSync(f.authDir);
  await assert.rejects(deleteProxyClaudeSignin(f.service, input), (error) => {
    assert.match(error.message, expected);
    assert.doesNotMatch(error.message, new RegExp(SECRET));
    assert.ok(error.statusCode >= 400);
    return true;
  });
  assert.deepEqual(fs.readdirSync(f.authDir), before);
}

test('delete removes exactly the named sign-in and lists the rest', async (t) => {
  const f = fixture(t, { signins: { [WORK]: claude(EMAIL), 'claude-home.json': claude('home@example.invalid'), 'codex.json': codex } });
  assert.deepEqual(await listProxyClaudeSignins(f.service), [
    { file: 'claude-home.json', email: 'home@example.invalid' }, { file: WORK, email: EMAIL },
  ]);
  assert.deepEqual(await deleteProxyClaudeSignin(f.service, picked), [{ file: 'claude-home.json', email: 'home@example.invalid' }]);
  assert.deepEqual(fs.readdirSync(f.authDir), ['claude-home.json', 'codex.json']);
  await refuses(f, picked, /already gone/);
});

test('a sign-in that names no email can be deleted, but only as one that names none', async (t) => {
  const f = fixture(t, { signins: { 'claude-old.json': claude(null) } });
  await refuses(f, { file: 'claude-old.json', email: EMAIL, choice: 'managedEnabled' }, /no longer the Claude sign-in/);
  assert.deepEqual(await deleteProxyClaudeSignin(f.service, { file: 'claude-old.json', email: null, choice: 'managedEnabled' }), []);
});

test('delete takes a plain file name only', async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.authDir, 'team'));
  f.write('team/claude-inner.json', claude(EMAIL));
  fs.writeFileSync(path.join(f.configDir, 'outside.json'), JSON.stringify(claude(EMAIL)));
  for (const file of ['../outside.json', 'team/claude-inner.json', path.join(f.authDir, WORK), `./${WORK}`, `x\\${WORK}`,
    '..', '', 'config.yaml', `${WORK}\0`, null, 7, [WORK]]) {
    await refuses(f, { ...picked, file }, /plain name/);
  }
  await refuses(f, { file: WORK, choice: 'managedEnabled' }, /email must be/);
  await refuses(f, undefined, /plain name/);
  assert.ok(fs.existsSync(path.join(f.configDir, 'outside.json')));
  assert.ok(fs.existsSync(path.join(f.authDir, 'team/claude-inner.json')));
});

test('delete refuses a link, a folder, a pipe, another provider, and a file that changed', async (t) => {
  const f = fixture(t, { signins: { [WORK]: claude(EMAIL), 'codex.json': { ...codex, email: EMAIL }, 'broken.json': `{"type":"claude","email":${SECRET}` } });
  const outside = path.join(f.root, 'elsewhere.json');
  fs.writeFileSync(outside, JSON.stringify(claude(EMAIL)));
  fs.symlinkSync(outside, path.join(f.authDir, 'linked.json'));
  fs.mkdirSync(path.join(f.authDir, 'folder.json'));
  execFileSync('mkfifo', [path.join(f.authDir, 'pipe.json')]);
  for (const file of ['linked.json', 'folder.json', 'pipe.json', 'broken.json']) await refuses(f, { ...picked, file }, /couldn't confirm/);
  await refuses(f, { ...picked, file: 'codex.json' }, /no longer the Claude sign-in/);
  await refuses(f, { ...picked, email: 'home@example.invalid' }, /no longer the Claude sign-in/);
  assert.ok(fs.existsSync(outside));
  const { lstatSync } = fs;
  t.mock.method(fs, 'lstatSync', (...args) => Object.assign(lstatSync(...args), { ino: 1 }));
  await refuses(f, picked, /changed while ModelDeck was checking/);
});

test('delete refuses when the pool moves to another Mac while it is checking', async (t) => {
  const f = fixture(t);
  t.mock.method(f.service, 'claudeAuthOverrideState', async () => {
    f.store.saveSettings({ proxyRole: 'remote' });
    return { readable: true, cliproxyRouted: false };
  });
  await refuses(f, picked, /another machine/);
});

test('delete refuses another user\'s file', async (t) => {
  const f = fixture(t);
  t.mock.method(process, 'getuid', () => fs.statSync(f.authDir).uid + 1);
  await refuses(f, picked, /another user/);
});

test('delete refuses every choice but a proxy ModelDeck set up', async (t) => {
  const f = fixture(t);
  for (const choice of ['adopted', 'coexist', 'managedDeclined', 'managedenabled', '', null, undefined]) {
    await refuses(f, { ...picked, choice }, /set up itself/);
  }
});

test('delete refuses while Claude still goes through a proxy here, and names who', async (t) => {
  const f = fixture(t);
  f.profile('Work', LOCAL_PROXY);
  f.profile('Personal', LOCAL_PROXY);
  await refuses(f, picked, /through this proxy for Personal and Work\. Open Settings → Subscriptions to sign in to them or connect them directly/);
  fs.writeFileSync(path.join(f.profilesDir, 'Personal', 'settings.json'), '{}');
  await refuses(f, picked, /through this proxy for Work\. Open Settings → Subscriptions to sign in to it or connect it directly/);
  fs.writeFileSync(path.join(f.profilesDir, 'Work', 'settings.json'), '{ not json');
  await refuses(f, picked, /couldn't read the Claude settings of Work/);
});

// It can still lead to this proxy, so the delete waits, but nobody is told to
// undo a router of their own.
test('delete refuses for another address on this Mac without telling the person to change it', async (t) => {
  const f = fixture(t);
  const settings = path.join(f.profile('Work', { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456' } }), 'settings.json');
  await refuses(f, picked, /^Claude still uses an address on this Mac for Work, and ModelDeck can't tell whether it leads to this proxy\. Nothing was deleted\.$/);
  f.service.cliproxyBaseUrl = 'http://127.0.0.1:9317';
  for (const own of ['http://localhost:8317/', 'http://127.0.0.1:9317']) {
    fs.writeFileSync(settings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: own } }));
    await refuses(f, picked, /through this proxy for Work/);
  }
});

const OURS = '/Applications/ModelDeck.app/Contents/Resources/cliproxyapi/cliproxyapi';
const PERSONS_PROXY = /^You run this proxy yourself.*Nothing was deleted\. You can delete the file yourself in /;

test('TRIPWIRE delete-only-from-our-own-proxy: a program outside ModelDeck serving the proxy means the person runs it', async (t) => {
  const f = fixture(t);
  for (const program of ['/opt/homebrew/bin/cliproxyapi', '/Users/x/ModelDeck/cliproxyapi', '/Applications/Other.app/Contents/Resources/cliproxyapi']) {
    f.service.proxyPortPrograms = async () => [program];
    await refuses(f, picked, PERSONS_PROXY);
    // Two can listen at once, on 127.0.0.1 and on ::1.
    f.service.proxyPortPrograms = async () => [OURS, program];
    await refuses(f, picked, PERSONS_PROXY);
  }
  for (const programs of [[], [OURS], ['/Users/x/Applications/ModelDeck 2.app/Contents/Resources/cliproxyapi/cliproxyapi']]) {
    f.service.proxyPortPrograms = async () => programs;
    f.write(WORK, claude(EMAIL));
    assert.deepEqual(await deleteProxyClaudeSignin(f.service, picked), [], String(programs));
  }
});

test('TRIPWIRE delete-only-from-our-own-proxy: the person\'s own program counts under any name', async (t) => {
  const f = fixture(t);
  delete f.service.proxyPortPrograms;
  const serve = (...parts) => {
    const program = path.join(f.root, ...parts);
    fs.mkdirSync(path.dirname(program), { recursive: true });
    fs.writeFileSync(program, '', { mode: 0o755 });
    Object.assign(f.service, {
      lsofPath: '/fixture/lsof',
      processUid: () => 501,
      exec: async (command, args) => {
        assert.equal(command, '/fixture/lsof');
        return { stdout: args[0] === '-p' ? `p7\nftxt\nn${program}\n` : '7\n' };
      },
    });
  };
  for (const name of ['cli-proxy-api', 'cliproxyapi', 'my-proxy']) {
    serve('own', name);
    await refuses(f, picked, PERSONS_PROXY);
  }
  serve('ModelDeck.app', 'Contents', 'Resources', 'cliproxyapi', 'cliproxyapi');
  // After an app update the running copy's file is gone; its path still tells.
  fs.rmSync(path.join(f.root, 'ModelDeck.app'), { recursive: true });
  assert.deepEqual(await deleteProxyClaudeSignin(f.service, picked), []);
});

test('TRIPWIRE delete-only-from-our-own-proxy: a proxy whose program cannot be told is not taken for no proxy', async (t) => {
  const f = fixture(t);
  delete f.service.proxyPortPrograms;
  const failure = (code) => Object.assign(new Error('placeholder'), { code });
  Object.assign(f.service, { lsofPath: '/fixture/lsof', processUid: () => 501 });
  const listening = async (args) => (args[0] === '-p' ? { stdout: 'p7\n' } : { stdout: '7\n' });
  for (const exec of [
    async (args) => { if (args[0] === '-p') throw failure(1); return listening(args); },
    listening,
    async () => { throw failure('ENOENT'); },
    async () => { throw Object.assign(failure(null), { killed: true }); },
  ]) {
    f.service.exec = (command, args) => exec(args);
    await refuses(f, picked, /couldn't tell which program runs the proxy/);
  }
  f.service.exec = async () => { throw failure(1); };
  assert.deepEqual(await deleteProxyClaudeSignin(f.service, picked), [], 'nothing listens');
});

test('TRIPWIRE delete-looks-once-more: a file, a folder or a route that changes during the check stops the delete', async (t) => {
  const changed = /changed while ModelDeck was checking/;
  for (const [change, expected] of [
    [(f) => f.write(WORK, codex), changed],
    [(f) => { fs.renameSync(f.authDir, `${f.authDir}-old`); fs.symlinkSync(`${f.authDir}-old`, f.authDir); }, changed],
    [(f) => { fs.renameSync(f.configDir, `${f.configDir}-old`); fs.symlinkSync(`${f.configDir}-old`, f.configDir); }, changed],
    [(f) => { fs.renameSync(f.authDir, `${f.authDir}-old`); fs.mkdirSync(f.authDir); f.write(WORK, claude(EMAIL)); }, changed],
    [(f) => fs.writeFileSync(path.join(f.profilesDir, 'Work', 'settings.json'), JSON.stringify(LOCAL_PROXY)), /through this proxy for Work/],
  ]) {
    const f = fixture(t);
    f.profile('Work', {});
    // Right after the sign-in file was read.
    const { open } = fs.promises;
    t.mock.method(fs.promises, 'open', async (...args) => {
      const handle = await open(...args);
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); change(f); };
      return handle;
    }, { times: 1 });
    await assert.rejects(deleteProxyClaudeSignin(f.service, picked), expected);
    t.mock.restoreAll();
    assert.ok(fs.existsSync(path.join(f.authDir, WORK)));
  }
});

test('TRIPWIRE delete-only-from-our-own-proxy: a sign-in or proxy folder that is a link belongs to the person', async (t) => {
  for (const folder of ['authDir', 'configDir']) {
    const f = fixture(t);
    const own = path.join(f.root, 'own-proxy');
    fs.renameSync(f[folder], own);
    fs.symlinkSync(own, f[folder]);
    await refuses(f, picked, PERSONS_PROXY);
  }
});

test('a folder ModelDeck spells differently than the disk does is still the same folder', async (t) => {
  const f = fixture(t);
  const spelled = path.join(f.configDir, 'AUTH');
  if (!fs.existsSync(spelled)) return t.skip('this disk tells upper case from lower case');
  f.service.cliproxyAuthDir = spelled;
  assert.deepEqual(await deleteProxyClaudeSignin(f.service, picked), []);
});

test('delete says what helps when only the folder of a removed subscription is left on the proxy', async (t) => {
  const f = fixture(t);
  fs.symlinkSync(f.profile('removed-one', LOCAL_PROXY, { listed: false }), f.service.claudeActiveLink);
  await refuses(f, picked, /^Claude still goes through this proxy for ~\/\.claude, .* Switch to another subscription, or sign in with `claude` in Terminal/);
  // With a listed one next to it, Settings is the place to start.
  f.profile('Work', LOCAL_PROXY);
  await refuses(f, picked, /for Work and ~\/\.claude\. Open Settings → Subscriptions/);
});

test('the routes need the token, refuse on a remote pool Mac, and carry no token text', async (t) => {
  const f = fixture(t);
  const logs = [];
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...line) => logs.push(line.join(' ')));
  const token = crypto.randomUUID();
  const app = createApp({ store: f.store, service: f.service, host: '127.0.0.1', port: 43291, mutationToken: token });
  const call = async (method, url, input, authorized = true) => {
    const req = Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []);
    Object.assign(req, {
      socket: { remoteAddress: '127.0.0.1' }, method, url,
      headers: {
        host: '127.0.0.1:43291', 'content-type': 'application/json',
        ...(authorized ? { 'x-modeldeck-token': token, cookie: `modeldeck_session=${token}` } : {}),
      },
    });
    let status;
    let text;
    await app.server.listeners('request')[0](req, { writeHead(value) { status = value; }, end(value) { text = String(value); } });
    assert.doesNotMatch(text, new RegExp(SECRET));
    return { status, ...JSON.parse(text) };
  };
  const remove = '/api/proxy-claude-signins/delete';
  assert.deepEqual(await call('GET', '/api/proxy-claude-signins'), { status: 200, signins: [{ file: WORK, email: EMAIL }] });
  assert.equal((await call('POST', remove, picked, false)).status, 403);
  f.store.saveSettings({ proxyRole: 'remote' });
  for (const refused of [await call('POST', remove, picked), await call('GET', '/api/proxy-claude-signins')]) {
    assert.equal(refused.status, 409);
    assert.equal(refused.code, 'proxy-role-remote');
  }
  assert.ok(fs.existsSync(path.join(f.authDir, WORK)));
  f.store.saveSettings({ proxyRole: 'host' });
  assert.equal((await call('POST', remove, { ...picked, choice: 'adopted' })).status, 409);
  assert.deepEqual(await call('POST', remove, picked), { status: 200, signins: [] });
  assert.equal((await call('POST', remove, picked)).status, 404);
  assert.doesNotMatch(logs.join('\n'), new RegExp(`${SECRET}|${EMAIL}`));
});
