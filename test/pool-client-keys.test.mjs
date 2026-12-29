import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/db.mjs';
import { ModelDeckService } from '../src/service.mjs';
import { runPoolClientKeys } from '../src/pool-client-keys.mjs';

const BYTES = Buffer.alloc(32, 0x42);
const KEY = BYTES.toString('base64url');
const digest = (key) => createHash('sha256').update(key).digest('hex');
const HASH = digest(KEY);
const PROXY = 'http://127.0.0.1:43279';
const DAEMON = 'http://127.0.0.1:43290';
const common = ['--proxy-base', PROXY, '--daemon-base', DAEMON, '--management-key-file', '/fixture/management-key'];
const add = ['add', '--machine', 'client-one', '--ssh', 'tester@client.invalid', '--client-daemon-port', '43291', ...common];
const revoke = ['revoke', '--machine', 'client-one', ...common];
const response = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });

function fixture(t, options = {}) {
  const store = new Store(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-key-operator-'));
  const service = new ModelDeckService(store, {
    dataDir: root, claudeProfilesDir: path.join(root, 'claude-profiles'),
    claudeActiveLink: path.join(root, 'claude-active'), codexActiveLink: path.join(root, 'codex-active'),
    codexProfilesDir: path.join(root, 'codex-profiles'),
    now: () => Date.parse('2026-10-30T13:00:00Z'),
    exec: async () => { assert.fail('unexpected external command'); },
  });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const proxyKeys = [...(options.proxyKeys ?? ['unrelated-key-placeholder'])];
  const requests = [];
  const sshCalls = [];
  const output = [];
  const stdout = [];
  const stderr = [];
  for (const [stream, captured] of [[process.stdout, stdout], [process.stderr, stderr]]) {
    const write = stream.write.bind(stream);
    t.mock.method(stream, 'write', (chunk, encoding, callback) => {
      captured.push(String(chunk));
      // Forward the test runner's own protocol; intercept any planted leak
      // before it reaches the terminal, then let noPrint reject it.
      if (!String(chunk).includes(KEY)) return write(chunk, encoding, callback);
      if (typeof encoding === 'function') encoding();
      else callback?.();
      return true;
    });
  }
  const events = [];
  const effects = {
    managementKeyFile: '/fixture/management-key',
    randomBytes: (size) => { assert.equal(size, 32); events.push('mint'); return BYTES; },
    readFile: async (file) => { assert.equal(file, '/fixture/management-key'); return 'placeholder-management-secret\n'; },
    readMutationToken: async () => 'placeholder-mutation-token',
    output: (line) => output.push(line),
    fetch: async (url, request = {}) => {
      requests.push({ url: String(url), ...request });
      const target = new URL(url);
      const method = request.method ?? 'GET';
      if (target.origin === PROXY) {
        assert.equal(request.headers.Authorization, 'Bearer placeholder-management-secret');
        assert.equal(request.redirect, 'error');
        assert.equal(target.pathname, '/v0/management/api-keys');
        if (method === 'PATCH') {
          events.push('proxy-add');
          const body = JSON.parse(request.body);
          assert.equal(proxyKeys.includes(body.old), false, 'PATCH sentinel is unused');
          proxyKeys.push(body.new);
          if (options.fail === 'proxy-add') throw new Error(KEY);
        } else if (method === 'DELETE') {
          events.push('proxy-delete');
          assert.equal(target.searchParams.has('value'), false);
          if (options.shiftOnce) { proxyKeys.reverse(); options.shiftOnce = false; }
          if (!options.stuckDelete) proxyKeys.splice(Number(target.searchParams.get('index')), 1);
        } else {
          events.push('proxy-list');
          if (options.fail === 'verify' && proxyKeys.includes(KEY)) {
            options.fail = null;
            throw new Error(KEY);
          }
          return response({ 'api-keys': [...proxyKeys] });
        }
        return response({ status: 'ok' });
      }
      assert.equal(target.origin, DAEMON);
      assert.equal(target.pathname, '/api/pool-client-keys');
      if (method === 'POST') {
        assert.equal(request.headers['x-modeldeck-token'], 'placeholder-mutation-token');
        assert.equal(request.headers.Cookie, 'modeldeck_session=placeholder-mutation-token');
        assert.equal(request.headers.Origin, DAEMON);
        const body = JSON.parse(request.body);
        if (body.add) {
          events.push('register');
          if (options.fail === 'register') { options.fail = null; throw new Error(KEY); }
        } else if (body.revokeWhere) {
          events.push('revoke-selection');
        } else {
          events.push('revoke');
        }
        return response(service.updatePoolClientKeys(body));
      }
      return response({ keys: service.listPoolClientKeys() });
    },
    ssh: async (argv, { stdin = '', captureStdout = false } = {}) => {
      sshCalls.push({ argv, stdin, captureStdout });
      const command = argv.at(-1);
      if (command.includes('/api/state')) return JSON.stringify({ proxy: { role: options.role ?? 'remote' }, codexProfilesDir: options.codexProfilesDir, accounts: options.accounts ?? [
        { id: 'profile-one', label: 'Work', provider: 'codex', profileRef: '/fixture/.codex-profiles/profile-one' },
        { id: 'claude-one', label: 'Claude', provider: 'claude', cliproxyRouted: true },
        { id: 'grok-one', label: 'Other', provider: 'grok' },
      ] });
      if (command === '/usr/bin/printenv HOME') return `${options.clientHome ?? '/fixture'}\n`;
      if (stdin) {
        events.push('install');
        if (options.fail === 'install') throw Object.assign(new Error(KEY), { stdout: KEY, stderr: KEY });
      }
      return '';
    },
  };
  return { store, proxyKeys, requests, sshCalls, output, stdout, stderr, events, effects };
}

function noPrint(data, error = null) {
  const allowed = data.requests.filter((call) => call.url.startsWith(PROXY) && call.method === 'PATCH');
  for (const call of allowed) {
    assert.equal(JSON.stringify({ ...call, body: undefined }).includes(KEY), false);
  }
  for (const call of data.requests.filter((call) => !allowed.includes(call))) {
    assert.equal(JSON.stringify(call).includes(KEY), false, 'raw key leaked into a URL, daemon request or header');
  }
  for (const call of data.sshCalls) {
    assert.equal(JSON.stringify(call.argv).includes(KEY), false, 'raw key leaked into ssh argv');
    assert.equal(JSON.stringify({ ...call, stdin: undefined }).includes(KEY), false);
    if (call.stdin.includes(KEY)) {
      assert.ok(call.argv.at(-1).startsWith('/usr/bin/python3 -I -c '));
      assert.equal(call.captureStdout, false, 'install output is discarded');
    }
  }
  const stored = data.store.db.prepare('SELECT * FROM pool_client_keys').all();
  for (const value of [stored, data.output, data.stdout, data.stderr, error && { message: error.message, stack: error.stack, ...error }]) {
    assert.equal(JSON.stringify(value).includes(KEY), false, 'raw key leaked into storage, output or thrown error');
  }
}

function assertKeys(data, expected) {
  assert.deepEqual(data.proxyKeys.map(digest), expected.map(digest));
}

test('#791 Codex NO-PRINT TRIPWIRE: key travels only in proxy PATCH and python install stdin', async (t) => {
  const data = fixture(t, { accounts: [{ id: 'codex-one', label: 'Code', provider: 'codex', profileRef: '/fixture/.codex-profiles/codex-one' }] });
  await runPoolClientKeys([...add, '--profiles', 'codex-one'], data.effects);
  assert.deepEqual(data.events.filter((event) => event !== 'proxy-list'), ['mint', 'register', 'proxy-add', 'install']);
  const installs = data.sshCalls.filter((call) => call.stdin.includes(KEY));
  assert.equal(installs.length, 1);
  assert.equal(installs[0].stdin, KEY);
  assert.match(installs[0].argv.at(-1), /^\/usr\/bin\/python3 -I -c /);
  assert.equal(installs[0].captureStdout, false);
  assert.equal(data.sshCalls.some((call) => call.argv.at(-1).includes('/usr/bin/security')), false);
  assert.equal(data.store.poolClientKeys()[0].profileSlug, 'codex-one');
  assert.equal(data.store.poolClientKeys()[0].profileLabel, 'Code');
  assert.ok(data.output.some((line) => line.includes('Codex') && line.includes('Code') && line.includes(HASH.slice(0, 8))));
  noPrint(data);
});

test('#791 Codex rewrite is byte-identical except the token, including comments, other tables and CRLF', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-pool-rewrite-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileRef = path.join(root, '.codex-profiles', 'codex-one');
  fs.mkdirSync(profileRef, { recursive: true });
  const config = path.join(profileRef, 'config.toml');
  const before = Buffer.from([
    '# Keep this comment', 'model_provider = "cliproxyapi" # chosen provider',
    '[model_providers.cliproxyapi] # forwarder', 'base_url = "http://127.0.0.1:8317/v1"',
    '  experimental_bearer_token  =  "old_placeholder"  # keep inline comment',
    'wire_api = "responses"', '', '[model_providers.other]',
    'experimental_bearer_token = "other_placeholder"', '# last comment', '',
  ].join('\r\n'));
  fs.writeFileSync(config, before, { mode: 0o640 });
  const data = fixture(t, { clientHome: root, accounts: [{ id: 'codex-one', label: 'Code', provider: 'codex', profileRef }] });
  await runPoolClientKeys([...add, '--profiles', 'codex-one'], data.effects);
  const install = data.sshCalls.find((call) => call.stdin === KEY);
  assert.ok(install, 'Codex install must exist before executing its fixed Python command');
  assert.match(install.argv.at(-1), /^\/usr\/bin\/python3 -I -c /);
  const result = spawnSync('/bin/sh', ['-c', install.argv.at(-1)], {
    input: install.stdin, encoding: 'utf8', timeout: 5000,
    env: { PATH: '/usr/bin:/bin', HOME: root },
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  // Apple's Python launcher can warn before Python starts in this sandbox.
  assert.equal(result.stderr.replaceAll("python3: warning: confstr() failed with code 5: couldn't get path of DARWIN_USER_TEMP_DIR; using /tmp instead\n", ''), '');
  assert.ok(fs.readFileSync(config).equals(Buffer.from(before.toString().replace('old_placeholder', KEY))), 'only the token bytes may change');
  assert.equal(fs.statSync(config).mode & 0o777, 0o640);
  assert.deepEqual(fs.readdirSync(profileRef), ['config.toml'], 'no old-token backup or temporary file');
  noPrint(data);
});

const codexProfile = { id: 'codex-one', label: 'Code', provider: 'codex', profileRef: '/fixture/.codex-profiles/codex-one' };
const otherCodex = { ...codexProfile, id: 'code-two', label: 'Other', profileRef: '/fixture/.codex-profiles/code-two' };
const claudeProfile = { id: 'claude-one', label: 'Work', provider: 'claude', cliproxyRouted: true };

test('#791 review: default discovery skips an unmanaged Codex account and Claude, and installs valid Codex keys', async (t) => {
  const data = fixture(t, { accounts: [
    { ...codexProfile, id: 'unmanaged', profileRef: '/fixture/.codex' }, claudeProfile, codexProfile,
  ] });
  let count = 0;
  data.effects.randomBytes = () => Buffer.alloc(32, 0x42 + count++);
  await runPoolClientKeys(add, data.effects);
  assert.deepEqual(data.store.poolClientKeys().map((row) => row.profileSlug), ['codex-one']);
  assert.deepEqual(data.output.filter((line) => line.startsWith('Skipped')), ['Skipped Codex unmanaged: invalid Codex profile path']);
  assert.equal(count, 1);
  noPrint(data);
});

test('#791 selection includes every Codex profile by default and accepts one by id', async (t) => {
  for (const args of [[], ['--profiles', 'codex-one']]) {
    const data = fixture(t, { accounts: [claudeProfile, codexProfile, otherCodex] });
    let count = 0;
    data.effects.randomBytes = () => Buffer.alloc(32, 0x42 + count++);
    await runPoolClientKeys([...add, ...args], data.effects);
    assert.deepEqual(data.store.poolClientKeys().map((row) => row.profileSlug).sort(), args.length ? ['codex-one'] : ['code-two', 'codex-one']);
    noPrint(data);
  }
});

test('#791 Codex preflight skips non-routed defaults and rejects explicitly named non-routed profiles before minting', async (t) => {
  for (const explicit of [false, true]) {
    const data = fixture(t, { accounts: [otherCodex, codexProfile] });
    const ssh = data.effects.ssh;
    data.effects.ssh = (argv, options) => {
      if (argv.at(-1).endsWith("codex-one/config.toml' check")) throw Object.assign(new Error(KEY), { exitCode: 20, stderr: KEY });
      return ssh(argv, options);
    };
    if (explicit) {
      await assert.rejects(runPoolClientKeys([...add, '--profiles', 'codex-one'], data.effects), /Codex profile not routed to the local forwarder/);
      assert.equal(data.events.includes('mint'), false);
    } else {
      await runPoolClientKeys(add, data.effects);
      assert.deepEqual(data.store.poolClientKeys().map((row) => row.profileSlug), ['code-two']);
      assert.ok(data.output.includes('Skipped Codex codex-one: Codex profile not routed to the local forwarder'));
    }
    noPrint(data);
  }
});

test('#791 Codex odd paths fail before minting or running Python; custom daemon root is accepted', async (t) => {
  for (const profileRef of [undefined, '/tmp/unmanaged', '/fixture/.codex-profiles/../code', '/fixture/.codex-profiles/code;bad', '/fixture/.codex-profiles/code\n']) {
    const data = fixture(t, { accounts: [{ ...codexProfile, profileRef }] });
    await assert.rejects(runPoolClientKeys([...add, '--profiles', 'codex-one'], data.effects), /account codex-one: invalid Codex profile path/);
    assert.equal(data.events.includes('mint'), false);
    assert.equal(data.sshCalls.some((call) => call.argv.at(-1).startsWith('/usr/bin/python3')), false);
    noPrint(data);
  }
  const data = fixture(t, { codexProfilesDir: '/fixture/daemon/custom', accounts: [{ ...codexProfile, profileRef: '/fixture/daemon/custom/code' }] });
  await runPoolClientKeys(add, data.effects);
  assert.equal(data.store.poolClientKeys()[0].profileSlug, 'codex-one');
});

for (const [exitCode, reason] of [
  [20, 'Codex profile not routed to the local forwarder'], [21, 'invalid Codex config or bearer'],
  [22, 'unsafe Codex config path'], [23, 'Codex config read or write failed'], [24, 'Codex profile has no bearer'],
  [1, 'Codex config command failed'], [127, 'Codex config command failed'],
]) {
  test(`#791 review: Codex remote check ${exitCode} skips defaults by id but explicit selection aborts with NO-PRINT`, async (t) => {
    for (const explicit of [false, true]) {
      const data = fixture(t, { accounts: [codexProfile, otherCodex] });
      const ssh = data.effects.ssh;
      data.effects.ssh = (argv, options) => {
        if (argv.at(-1).endsWith("codex-one/config.toml' check")) throw Object.assign(new Error(KEY), { exitCode, stdout: KEY, stderr: KEY });
        return ssh(argv, options);
      };
      let error;
      if (explicit) {
        await assert.rejects(runPoolClientKeys([...add, '--profiles', 'codex-one,code-two'], data.effects), (caught) => {
          error = caught;
          return caught.message === `account codex-one: ${reason}`;
        });
        assert.equal(data.events.includes('mint'), false);
      } else {
        await runPoolClientKeys(add, data.effects);
        assert.deepEqual(data.store.poolClientKeys().map((row) => row.profileSlug), ['code-two']);
        assert.deepEqual(data.output.filter((line) => line.startsWith('Skipped')), [`Skipped Codex codex-one: ${reason}`]);
      }
      noPrint(data, error);
    }
  });
}

test('#791 review: invalid Codex labels skip defaults, abort explicit selection, and are ignored for unrouted accounts', async (t) => {
  for (const label of ['bad\nlabel', 'bad\u202elabel', 'x'.repeat(129)]) {
    for (const selection of ['default', 'explicit', 'unrouted', 'unselected']) {
      const data = fixture(t, { accounts: [{ ...codexProfile, label }, otherCodex] });
      const ssh = data.effects.ssh;
      data.effects.ssh = (argv, options) => {
        if (selection === 'unrouted' && argv.at(-1).endsWith("codex-one/config.toml' check")) throw Object.assign(new Error(KEY), { exitCode: 20 });
        return ssh(argv, options);
      };
      let error;
      if (selection === 'explicit') {
        await assert.rejects(runPoolClientKeys([...add, '--profiles', 'codex-one'], data.effects), (caught) => {
          error = caught;
          return caught.message === 'account codex-one: invalid Codex profile label';
        });
        assert.equal(data.events.includes('mint'), false);
      } else {
        await runPoolClientKeys(selection === 'unselected' ? [...add, '--profiles', 'code-two'] : add, data.effects);
        assert.deepEqual(data.store.poolClientKeys().map((row) => row.profileSlug), ['code-two']);
        const skips = data.output.filter((line) => line.startsWith('Skipped'));
        assert.deepEqual(skips, selection === 'unselected' ? [] : [selection === 'unrouted'
          ? 'Skipped Codex codex-one: Codex profile not routed to the local forwarder'
          : 'Skipped Codex codex-one: invalid Codex profile label']);
      }
      noPrint(data, error);
    }
  }
});

test('#791 review: a missing Codex profileRef does not block the others, and an unknown client home keys nothing', async (t) => {
  const missingRef = fixture(t, { accounts: [{ ...codexProfile, profileRef: undefined }, otherCodex] });
  await runPoolClientKeys(add, missingRef.effects);
  assert.deepEqual(missingRef.store.poolClientKeys().map((row) => row.profileSlug), ['code-two']);
  assert.deepEqual(missingRef.output.filter((line) => line.startsWith('Skipped')), ['Skipped Codex codex-one: invalid Codex profile path']);
  noPrint(missingRef);
  const missingHome = fixture(t, { accounts: [codexProfile] });
  const ssh = missingHome.effects.ssh;
  missingHome.effects.ssh = (argv, options) => {
    if (argv.at(-1) === '/usr/bin/printenv HOME') throw Object.assign(new Error(KEY), { exitCode: 1 }); // printenv failed; the link itself is fine
    return ssh(argv, options);
  };
  let error;
  await assert.rejects(runPoolClientKeys(add, missingHome.effects), (caught) => { error = caught; return /nothing to key/.test(caught.message); });
  assert.equal(missingHome.events.includes('mint'), false);
  noPrint(missingHome, error);
});

test('#791 review: a default selection containing only skipped Codex accounts fails without minting', async (t) => {
  const data = fixture(t, { accounts: [{ ...codexProfile, profileRef: undefined }] });
  await assert.rejects(runPoolClientKeys(add, data.effects), /nothing to key: no Codex profile on the client can take a key/);
  assert.equal(data.events.includes('mint'), false);
  assert.equal(data.requests.some((call) => call.url.startsWith(PROXY)), false);
  noPrint(data);
});

test('#791 review: add prints exactly one Codex and T3 restart notice only after a Codex install', async (t) => {
  const notice = 'Restart open Codex sessions and the T3 server on client-one so they read the new key.';
  for (const accounts of [[codexProfile], [codexProfile, otherCodex]]) {
    const data = fixture(t, { accounts });
    let count = 0;
    data.effects.randomBytes = () => Buffer.alloc(32, 0x42 + count++);
    const output = data.effects.output;
    data.effects.output = (line) => {
      if (line === notice) assert.ok(data.events.includes('install'));
      output(line);
    };
    await runPoolClientKeys(add, data.effects);
    assert.equal(data.output.filter((line) => line === notice).length, 1);
    noPrint(data);
  }
});

test('#791 the 32-profile cap excludes Codex profiles that are not routed', async (t) => {
  const accounts = [otherCodex, ...Array.from({ length: 32 }, (_, i) => ({ ...codexProfile, id: `code-${i}`, profileRef: `/fixture/.codex-profiles/code-${i}` }))];
  const data = fixture(t, { accounts });
  const ssh = data.effects.ssh;
  let checks = 0;
  data.effects.ssh = (argv, options) => {
    if (argv.at(-1).endsWith(' check') && !argv.at(-1).includes('/code-two/')) { checks += 1; throw Object.assign(new Error(KEY), { exitCode: 20 }); }
    return ssh(argv, options);
  };
  await runPoolClientKeys(add, data.effects);
  assert.equal(checks, 32);
  assert.deepEqual(data.store.poolClientKeys().map((row) => row.profileSlug), ['code-two']);
  noPrint(data);
});

test('#791 successful Codex install rotates only older keys for the same machine/profile ', async (t) => {
  const data = fixture(t, { accounts: [codexProfile] });
  seedOldKeys(data, 'codex-one');
  await runPoolClientKeys(add, data.effects);
  assertKeys(data, ['unrelated-key-placeholder', 'other-profile-placeholder', 'other-machine-placeholder', KEY]);
  assert.ok(data.events.indexOf('proxy-delete') > data.events.indexOf('install'));
  assert.equal(data.store.poolClientKeys().filter((row) => row.revokedAt).length, 2);
  noPrint(data);
});

test('#791 Codex NO-PRINT TRIPWIRE: fixed install failures preserve old and new admission without rollback', async (t) => {
  for (const [exitCode, reason] of [[20, 'not routed'], [21, 'invalid Codex config or bearer'], [22, 'unsafe Codex config path'], [23, 'read or write failed'], [255, 'Codex config command failed']]) {
    const data = fixture(t, { accounts: [codexProfile] });
    seedOldKeys(data, 'codex-one');
    const ssh = data.effects.ssh;
    data.effects.ssh = async (argv, options) => {
      const result = await ssh(argv, options);
      if (options.stdin === KEY) throw Object.assign(new Error(KEY), { exitCode, stdout: KEY, stderr: KEY });
      return result;
    };
    let error;
    await assert.rejects(runPoolClientKeys(add, data.effects), (caught) => {
      error = caught;
      return caught.message.includes('install unconfirmed: re-run add') && caught.message.includes(reason);
    });
    assert.ok(data.proxyKeys.includes(KEY));
    assert.equal(data.events.includes('proxy-delete'), false);
    assert.equal(data.store.poolClientKeys().some((row) => row.revokedAt), false);
    noPrint(data, error);
  }
});

for (const fail of ['register', 'proxy-add', 'verify']) {
  test(`#791 Codex ${fail} failure before install rolls back safely with NO-PRINT`, async (t) => {
    const data = fixture(t, { accounts: [codexProfile], fail });
    let error;
    await assert.rejects(runPoolClientKeys(add, data.effects), (caught) => { error = caught; return true; });
    assert.equal(data.events.includes('install'), false);
    assertKeys(data, ['unrelated-key-placeholder']);
    assert.ok(data.store.poolClientKeys().every((row) => row.revokedAt));
    noPrint(data, error);
  });
}

test('#786 NO-PRINT TRIPWIRE: add and revoke carry the raw key only in proxy PATCH and install stdin', async (t) => {
  const data = fixture(t);
  await runPoolClientKeys(add, data.effects);
  assert.deepEqual(data.events.filter((event) => event !== 'proxy-list'), ['mint', 'register', 'proxy-add', 'install']);
  assert.ok(data.proxyKeys.includes(KEY));
  assert.equal(data.store.poolClientKeys()[0].keySha256, HASH);
  const install = data.sshCalls.find((call) => call.stdin.includes(KEY));
  assert.equal(install.stdin, KEY);
  await runPoolClientKeys(['list', ...common], data.effects);
  assert.ok(data.output.some((line) => line.includes(HASH.slice(0, 8))));
  const beforeRevoke = data.sshCalls.length;
  await runPoolClientKeys(revoke, data.effects);
  assert.equal(data.sshCalls.length, beforeRevoke, 'revoke never touches the client');
  assertKeys(data, ['unrelated-key-placeholder']);
  assert.ok(data.store.poolClientKeys()[0].revokedAt);
  noPrint(data);
});

test('#786 last-key revoke refuses before any deletion because an empty list accepts every request', async (t) => {
  const data = fixture(t, { proxyKeys: [KEY] });
  data.store.addPoolClientKey({ keySha256: HASH, machine: 'client-one' });
  await assert.rejects(runPoolClientKeys(revoke, data.effects), /empty list lets every request in/);
  assert.equal(data.events.includes('proxy-delete'), false);
  assert.equal(data.store.poolClientKeys()[0].revokedAt, null);
  noPrint(data);
});

test('#786 empty-list add needs explicit key-checking consent before minting', async (t) => {
  const data = fixture(t, { proxyKeys: [] });
  await assert.rejects(runPoolClientKeys(add, data.effects), /first key turns key checking on.*keyless clients will get 401s/);
  assert.equal(data.events.includes('mint'), false);
  await runPoolClientKeys([...add, '--enable-key-checking'], data.effects);
  assertKeys(data, [KEY]);
  noPrint(data);
});

test('#786 failed first-key install keeps the sole admitted key active instead of rolling back to accept-all', async (t) => {
  const data = fixture(t, { proxyKeys: [], fail: 'install' });
  await assert.rejects(runPoolClientKeys([...add, '--enable-key-checking'], data.effects), /install unconfirmed: re-run add/);
  assertKeys(data, [KEY]);
  assert.equal(data.events.includes('proxy-delete'), false);
  assert.equal(data.store.poolClientKeys()[0].revokedAt, null);
  noPrint(data);
});

function seedOldKeys(data, profileSlug = 'profile-one') {
  for (const [key, machine, profile] of [
    ['old-one-placeholder', 'client-one', profileSlug],
    ['old-two-placeholder', 'client-one', profileSlug],
    ['other-profile-placeholder', 'client-one', 'other-profile'],
    ['other-machine-placeholder', 'client-two', profileSlug],
  ]) {
    data.proxyKeys.push(key);
    data.store.addPoolClientKey({ keySha256: digest(key), machine, profileSlug: profile });
  }
}

test('#786 rotation removes all previous active keys only for the same machine/profile', async (t) => {
  const data = fixture(t);
  seedOldKeys(data);
  const ssh = data.effects.ssh;
  data.effects.ssh = (...args) => {
    assert.ok(data.proxyKeys.includes('old-one-placeholder'), 'old admission survives through install');
    return ssh(...args);
  };
  await runPoolClientKeys(add, data.effects);
  assertKeys(data, ['unrelated-key-placeholder', 'other-profile-placeholder', 'other-machine-placeholder', KEY]);
  assert.equal(data.store.poolClientKeys().filter((row) => row.revokedAt).length, 2);
  assert.equal(data.store.poolClientKeys().find((row) => row.keySha256 === HASH).revokedAt, null);
  noPrint(data);
});

test('#786 install failure keeps both generations live and rerun completes rotation', async (t) => {
  const options = { fail: 'install' };
  const data = fixture(t, options);
  seedOldKeys(data);
  const oldKeys = [...data.proxyKeys];
  const oldRows = data.store.poolClientKeys();
  const ssh = data.effects.ssh;
  let installedKey;
  data.effects.ssh = (argv, input) => {
    // The remote write may finish before SSH loses its response.
    if (input.stdin.includes(KEY)) installedKey = KEY;
    return ssh(argv, input);
  };
  let error;
  await assert.rejects(runPoolClientKeys(add, data.effects), (caught) => {
    error = caught;
    return /install unconfirmed: re-run add/.test(caught.message);
  });
  assert.equal(installedKey === KEY, true);
  assertKeys(data, [...oldKeys, KEY]);
  assert.deepEqual(data.store.poolClientKeys().filter((row) => row.keySha256 !== HASH), oldRows);
  assert.equal(data.store.poolClientKeys().find((row) => row.keySha256 === HASH).revokedAt, null);
  assert.equal(data.events.includes('proxy-delete'), false);
  assert.equal(data.events.includes('revoke'), false);
  noPrint(data, error);
  options.fail = null;
  const nextKey = Buffer.alloc(32, 0x43).toString('base64url');
  data.effects.randomBytes = () => Buffer.alloc(32, 0x43);
  await runPoolClientKeys(add, data.effects);
  assertKeys(data, ['unrelated-key-placeholder', 'other-profile-placeholder', 'other-machine-placeholder', nextKey]);
  assert.ok(data.store.poolClientKeys().find((row) => row.keySha256 === HASH).revokedAt);
  noPrint(data);
});

test('#786 stale active rows revoke by selection, repeated revoke says already revoked', async (t) => {
  const data = fixture(t);
  data.store.addPoolClientKey({ keySha256: HASH, machine: 'client-one', profileSlug: 'profile-one' });
  await runPoolClientKeys([...revoke, '--profile', 'profile-one'], data.effects);
  assert.ok(data.store.poolClientKeys()[0].revokedAt);
  assert.equal(data.events.includes('proxy-delete'), false);
  await runPoolClientKeys(revoke, data.effects);
  assert.match(data.output.at(-1), /already revoked/);
  noPrint(data);
});

for (const command of ['revoke', 'rotation']) {
  test(`#786 ${command} sends exact hashes and initial absent prefixes, preserving a row added mid-run`, async (t) => {
    const data = fixture(t);
    const oldHash = digest('previous-placeholder');
    const absentHash = digest('absent-placeholder');
    const concurrentKey = 'new-writer-placeholder';
    data.proxyKeys.push('previous-placeholder');
    for (const keySha256 of [oldHash, absentHash]) {
      data.store.addPoolClientKey({ keySha256, machine: 'client-one', profileSlug: 'profile-one' });
    }
    const fetch = data.effects.fetch;
    let selection;
    data.effects.fetch = (url, request) => {
      const body = request.body && JSON.parse(request.body);
      if (url.startsWith(DAEMON) && body?.revokeWhere) {
        selection = body.revokeWhere;
        data.proxyKeys.push(concurrentKey);
        data.store.addPoolClientKey({ keySha256: digest(concurrentKey), machine: 'client-one', profileSlug: 'profile-one' });
      }
      return fetch(url, request);
    };
    await runPoolClientKeys(command === 'revoke' ? [...revoke, '--profile', 'profile-one'] : add, data.effects);
    assert.equal(data.store.poolClientKeys().find((row) => row.keySha256 === digest(concurrentKey)).revokedAt, null,
      'a row the run never checked must remain active');
    assert.ok(data.proxyKeys.includes(concurrentKey));
    assert.deepEqual(selection, { machine: 'client-one', profileSlug: 'profile-one',
      keySha256s: [oldHash], hashPrefixes: [absentHash.slice(0, 8)] });
    for (const hash of [oldHash, absentHash]) assert.ok(data.store.poolClientKeys().find((row) => row.keySha256 === hash).revokedAt);
    if (command === 'rotation') assert.equal(data.store.poolClientKeys().find((row) => row.keySha256 === HASH).revokedAt, null);
    noPrint(data);
  });
}

test('#786 registration is confirmed before proxy PATCH, including lost registration responses', async (t) => {
  const data = fixture(t);
  const fetch = data.effects.fetch;
  data.effects.fetch = async (url, options) => {
    if (url.startsWith(PROXY) && options.method === 'PATCH') {
      assert.ok(data.store.poolClientKeys().some((row) => row.keySha256 === HASH && !row.revokedAt));
    }
    return fetch(url, options);
  };
  await runPoolClientKeys(add, data.effects);
  const lost = fixture(t);
  const fetchLost = lost.effects.fetch;
  lost.effects.fetch = async (url, options) => {
    const result = await fetchLost(url, options);
    if (url.startsWith(DAEMON) && options.body && JSON.parse(options.body).add) throw new Error(KEY);
    return result;
  };
  await assert.rejects(runPoolClientKeys(add, lost.effects), /register failed/);
  assert.equal(lost.events.includes('proxy-add'), false);
  assert.ok(lost.store.poolClientKeys()[0].revokedAt);
  noPrint(data);
  noPrint(lost);
});

test('#786 delete race never re-adds another writer\'s removed key and reports vanished/appeared prefixes', async (t) => {
  const bystander = 'deliberately-revoked-placeholder';
  const appeared = 'concurrently-added-placeholder';
  const data = fixture(t, { proxyKeys: ['unrelated-key-placeholder', KEY, bystander] });
  data.store.addPoolClientKey({ keySha256: HASH, machine: 'client-one' });
  const fetch = data.effects.fetch;
  data.effects.fetch = async (url, request) => {
    const result = await fetch(url, request);
    if (request.method === 'DELETE') {
      data.proxyKeys.splice(data.proxyKeys.indexOf(bystander), 1);
      data.proxyKeys.push(appeared);
    }
    return result;
  };
  let error;
  await assert.rejects(runPoolClientKeys(revoke, data.effects), (caught) => { error = caught; return true; });
  assert.match(error.message, /another writer changed api-keys during this run; check them/);
  assert.ok(error.message.includes(digest(bystander).slice(0, 8)));
  assert.ok(error.message.includes(digest(appeared).slice(0, 8)));
  assert.equal(error.message.includes(bystander), false);
  assert.equal(error.message.includes(appeared), false);
  assert.equal(data.events.includes('proxy-add'), false);
  assertKeys(data, ['unrelated-key-placeholder', appeared]);
  assert.equal(data.store.poolClientKeys()[0].revokedAt, null);
  noPrint(data, error);
});

test('#786 empty list after a raced delete restores only our key and fails without revoking its row', async (t) => {
  const data = fixture(t, { proxyKeys: ['unrelated-key-placeholder', KEY] });
  data.store.addPoolClientKey({ keySha256: HASH, machine: 'client-one' });
  const fetch = data.effects.fetch;
  data.effects.fetch = async (url, request) => {
    const result = await fetch(url, request);
    if (request.method === 'DELETE') data.proxyKeys.length = 0;
    return result;
  };
  let error;
  await assert.rejects(runPoolClientKeys(revoke, data.effects), (caught) => { error = caught; return true; });
  assertKeys(data, [KEY]);
  assert.match(error.message, /another writer changed api-keys during this run; check them/);
  assert.match(error.message, /empty list.*restored our key/);
  assert.ok(error.message.includes(HASH.slice(0, 8)));
  assert.equal(data.events.filter((event) => event === 'proxy-add').length, 1);
  assert.equal(data.store.poolClientKeys()[0].revokedAt, null);
  noPrint(data, error);
});

test('#786 delete stops when another writer restores the pre-delete list', async (t) => {
  const data = fixture(t, { proxyKeys: ['unrelated-key-placeholder', KEY] });
  data.store.addPoolClientKey({ keySha256: HASH, machine: 'client-one' });
  const fetch = data.effects.fetch;
  let deletes = 0;
  data.effects.fetch = async (url, request) => {
    const result = await fetch(url, request);
    if (request.method === 'DELETE' && ++deletes === 1) data.proxyKeys.push(KEY);
    return result;
  };
  let error;
  await assert.rejects(runPoolClientKeys(revoke, data.effects), (caught) => { error = caught; return true; });
  assert.match(error.message, /another writer changed api-keys during this run; check them/);
  assert.ok(error.message.includes(`appeared: ${HASH.slice(0, 8)}`));
  assert.equal(deletes, 1);
  assertKeys(data, ['unrelated-key-placeholder', KEY]);
  assert.equal(data.store.poolClientKeys()[0].revokedAt, null);
  noPrint(data, error);
});

for (const change of ['addition', 'reorder']) {
  test(`#786 delete detects concurrent ${change} even without missing bystanders`, async (t) => {
    const data = fixture(t, { proxyKeys: [KEY, 'first-placeholder', 'second-placeholder'] });
    data.store.addPoolClientKey({ keySha256: HASH, machine: 'client-one' });
    const fetch = data.effects.fetch;
    data.effects.fetch = async (url, request) => {
      const result = await fetch(url, request);
      if (request.method === 'DELETE') {
        if (change === 'addition') data.proxyKeys.push('concurrently-added-placeholder');
        else data.proxyKeys.reverse();
      }
      return result;
    };
    let error;
    await assert.rejects(runPoolClientKeys(revoke, data.effects), (caught) => { error = caught; return true; });
    assert.match(error.message, /another writer changed api-keys during this run; check them/);
    if (change === 'addition') assert.ok(error.message.includes(digest('concurrently-added-placeholder').slice(0, 8)));
    assert.equal(data.events.includes('proxy-add'), false);
    assert.equal(data.store.poolClientKeys()[0].revokedAt, null);
    noPrint(data, error);
  });
}

test('#786 per-profile preflight reads state once and refuses every non-remote role before minting', async (t) => {
  for (const role of ['host', '', 'unexpected']) {
    const data = fixture(t, { role });
    await assert.rejects(runPoolClientKeys(add, data.effects), /flip the client to remote role first/);
    assert.equal(data.events.includes('mint'), false);
    assert.equal(data.sshCalls.filter((call) => call.argv.at(-1).includes('/api/state')).length, 1);
  }
});

test('#786 preflight caps default and explicit selection at 32 profiles', async (t) => {
  const accounts = Array.from({ length: 33 }, (_, i) => ({ ...codexProfile, id: `profile-${i}`, profileRef: `/fixture/.codex-profiles/profile-${i}` }));
  const data = fixture(t, { accounts });
  await assert.rejects(runPoolClientKeys(add, data.effects), /at most 32 profiles/);
  await assert.rejects(runPoolClientKeys([...add, '--profiles', accounts.map((account) => account.id).join(',')], data.effects), /at most 32 profiles/);
  assert.equal(data.events.includes('mint'), false);
  let count = 0;
  data.effects.randomBytes = () => Buffer.alloc(32, ++count);
  await runPoolClientKeys([...add, '--profiles', accounts.slice(0, 32).map((account) => account.id).join(',')], data.effects);
  assert.equal(count, 32);
  assert.equal(data.store.poolClientKeys().length, 32);
});

test('#786 repeat revoke describes an already-revoked row accurately', async (t) => {
  const data = fixture(t);
  data.store.addPoolClientKey({ keySha256: HASH, machine: 'client-one' });
  data.store.revokePoolClientKey(HASH);
  await runPoolClientKeys(revoke, data.effects);
  assert.equal(data.output[0], `already revoked client-one - ${HASH.slice(0, 8)}`);
});

for (const profile of [null, 'missing-profile']) {
  test(`#786 revoke with no matching ${profile ? 'profile' : 'machine'} rows reports nothing to revoke and succeeds`, async (t) => {
    const data = fixture(t);
    data.store.addPoolClientKey({ keySha256: HASH, machine: profile ? 'client-one' : 'other', profileSlug: 'profile-one' });
    await runPoolClientKeys(profile ? [...revoke, '--profile', profile] : revoke, data.effects);
    assert.deepEqual(data.output, [`nothing to revoke for client-one${profile ? `/${profile}` : ''}`]);
    assert.equal(data.requests.length, 1, 'only the initial daemon list is needed');
    assert.equal(data.sshCalls.length, 0);
    assert.equal(data.store.poolClientKeys()[0].revokedAt, null);
    noPrint(data);
  });
}

test('#786 revoke refuses the whole selection before deleting when it would empty the proxy', async (t) => {
  const data = fixture(t, { proxyKeys: [] });
  for (const key of ['first-placeholder', 'second-placeholder']) {
    data.proxyKeys.push(key);
    data.store.addPoolClientKey({ keySha256: digest(key), machine: 'client-one' });
  }
  await assert.rejects(runPoolClientKeys(revoke, data.effects), /empty list lets every request in/);
  assert.equal(data.events.includes('proxy-delete'), false);
  assert.ok(data.store.poolClientKeys().every((row) => !row.revokedAt));
});

test('#786 rotation also retires an old active row already absent from the proxy', async (t) => {
  const data = fixture(t);
  data.store.addPoolClientKey({ keySha256: digest('absent-old-placeholder'), machine: 'client-one', profileSlug: 'profile-one' });
  await runPoolClientKeys(add, data.effects);
  assert.ok(data.store.poolClientKeys().find((row) => row.keySha256 !== HASH).revokedAt);
  assert.equal(data.store.poolClientKeys().find((row) => row.keySha256 === HASH).revokedAt, null);
});

for (const fail of ['proxy-add', 'verify', 'register']) {
  test(`#786 ${fail} failure rolls back proxy admission and records revocation without leaking errors`, async (t) => {
    const data = fixture(t, { fail });
    let error;
    await assert.rejects(runPoolClientKeys(add, data.effects), (caught) => { error = caught; return true; });
    assert.ok(error.message.includes(fail));
    assertKeys(data, ['unrelated-key-placeholder']);
    assert.ok(data.store.poolClientKeys().every((row) => row.revokedAt));
    noPrint(data, error);
  });
}

test('#786 install failure preserves proxy admission and the active row without leaking errors', async (t) => {
  const data = fixture(t, { fail: 'install' });
  let error;
  await assert.rejects(runPoolClientKeys(add, data.effects), (caught) => {
    error = caught;
    return true;
  });
  assert.ok(data.proxyKeys.includes(KEY), 'install-unconfirmed key must stay admitted');
  assertKeys(data, ['unrelated-key-placeholder', KEY]);
  assert.equal(data.store.poolClientKeys()[0].revokedAt, null);
  assert.equal(data.events.includes('proxy-delete'), false);
  assert.equal(data.events.includes('revoke'), false);
  assert.match(error.message, /install unconfirmed: re-run add/);
  noPrint(data, error);
});

test('#786 unconfirmed removal stops after one delete, keeps the live record active, and fails loudly', async (t) => {
  const data = fixture(t, { fail: 'verify', stuckDelete: true });
  await assert.rejects(runPoolClientKeys(add, data.effects), /another writer changed api-keys during this run; check them/);
  assert.equal(data.events.filter((event) => event === 'proxy-delete').length, 1);
  assert.equal(data.store.poolClientKeys()[0].revokedAt, null);
  assert.ok(data.proxyKeys.includes(KEY));
  noPrint(data);
});

test('#786 invalid explicit profile slugs are refused before any SSH call', async (t) => {
  const data = fixture(t);
  for (const id of ['work;touch /tmp/no', 'work\nnext', '../work', 'Work', 'a'.repeat(129)]) {
    await assert.rejects(runPoolClientKeys([...add, '--profiles', id], data.effects));
  }
  assert.equal(data.sshCalls.length, 0);
  assert.equal(data.requests.length, 0);
});

test('#786 invalid discovered ids are refused before mint or install; selection excludes other providers', async (t) => {
  const bad = fixture(t, { accounts: [{ ...codexProfile, id: 'work;false' }] });
  await assert.rejects(runPoolClientKeys(add, bad.effects));
  assert.equal(bad.sshCalls.length, 1);
  assert.equal(bad.events.includes('mint'), false);
  const good = fixture(t);
  await runPoolClientKeys([...add, '--profiles', 'profile-one'], good.effects);
  assert.equal(good.store.poolClientKeys().length, 1);
  const absent = fixture(t);
  await assert.rejects(runPoolClientKeys([...add, '--profiles', 'codex-one'], absent.effects));
  assert.equal(absent.events.includes('mint'), false);
});

test('#786 unsafe options fail before external effects and HTTP redirects cannot carry secrets away', async (t) => {
  const data = fixture(t);
  for (const args of [
    ['add', '--machine', 'client-one', '--ssh', '-oProxyCommand=bad'],
    [...add, '--platform', 'linux'], ['list', '--profiles', 'work'], ['revoke', '--machine', 'client-one', '--enable-key-checking'],
    ['list', '--daemon-base', 'https://foreign.invalid'],
    ['list', '--daemon-base', 'http://127.0.0.1:43290/path'],
    ['list', '--daemon-base', 'http://user:pass@127.0.0.1:43290'],
    [...add, '--client-daemon-port', '3867;false'],
  ]) await assert.rejects(runPoolClientKeys(args, data.effects));
  assert.equal(data.sshCalls.length, 0);
  assert.equal(data.requests.length, 0);
});

test('#786 revoke stops on a shifted list without repairing or deleting again', async (t) => {
  const options = {};
  const data = fixture(t, options);
  await runPoolClientKeys(add, data.effects);
  options.shiftOnce = true;
  const before = data.sshCalls.length;
  let error;
  await assert.rejects(runPoolClientKeys([...revoke, '--profile', 'profile-one'], data.effects), (caught) => { error = caught; return true; });
  assert.match(error.message, /another writer changed api-keys during this run; check them/);
  assert.ok(error.message.includes(digest('unrelated-key-placeholder').slice(0, 8)));
  assertKeys(data, [KEY]);
  assert.deepEqual(data.requests.filter((call) => call.method === 'DELETE').map((call) => new URL(call.url).search), ['?index=1']);
  assert.equal(data.events.filter((event) => event === 'proxy-add').length, 1, 'only initial admission');
  assert.equal(data.store.poolClientKeys()[0].revokedAt, null);
  assert.equal(data.sshCalls.length, before);
  noPrint(data);
});

test('#786 revoke removes a duplicate copy of its own key instead of blaming another writer', async (t) => {
  const data = fixture(t);
  await runPoolClientKeys(add, data.effects);
  data.proxyKeys.push(KEY); // a hand-edited config holding our key twice
  await runPoolClientKeys([...revoke, '--profile', 'profile-one'], data.effects);
  assert.deepEqual(data.proxyKeys, ['unrelated-key-placeholder']);
  assert.notEqual(data.store.poolClientKeys()[0].revokedAt, null);
  noPrint(data);
});

test('#786 revoke refuses ambiguous prefixes before deleting anything', async (t) => {
  const data = fixture(t);
  await runPoolClientKeys(add, data.effects);
  data.store.addPoolClientKey({ keySha256: `${HASH.slice(0, 8)}${'0'.repeat(56)}`, machine: 'other' });
  await assert.rejects(runPoolClientKeys(revoke, data.effects), /ambiguous hash prefix/);
  assert.equal(data.events.includes('proxy-delete'), false);
});

test('#786 an unavailable daemon prevents admission and reports an unconfirmed rollback', async (t) => {
  const data = fixture(t);
  const fetch = data.effects.fetch;
  data.effects.fetch = (url, options) => {
    if (url.startsWith(DAEMON) && options.method === 'POST') throw new Error(KEY);
    return fetch(url, options);
  };
  let error;
  await assert.rejects(runPoolClientKeys(add, data.effects), (caught) => { error = caught; return /rollback incomplete/.test(caught.message); });
  assert.equal(data.proxyKeys.includes(KEY), false);
  assert.equal(data.events.includes('proxy-add'), false);
  assert.match(error.message, /daemon revocation unconfirmed/);
  noPrint(data, error);
});

test('#786 help and list never read credentials or contact SSH/proxy', async (t) => {
  const data = fixture(t);
  for (const effect of ['readFile', 'readMutationToken', 'ssh', 'randomBytes']) {
    data.effects[effect] = () => { assert.fail(`unexpected ${effect}`); };
  }
  await runPoolClientKeys(['--help'], data.effects);
  assert.equal(data.requests.length, 0);
  await runPoolClientKeys(['list', ...common], data.effects);
  assert.equal(data.requests.length, 1);
  assert.ok(data.requests[0].url.startsWith(DAEMON));
});

test('#786 a partial multi-profile add keeps completed and install-unconfirmed keys active', async (t) => {
  const data = fixture(t, { accounts: [
    { ...codexProfile, id: 'profile-one', label: 'One', profileRef: '/fixture/.codex-profiles/profile-one' },
    { ...codexProfile, id: 'profile-two', label: 'Two', profileRef: '/fixture/.codex-profiles/profile-two' },
    { id: 'grok-one', label: 'Other', provider: 'grok' },
  ] });
  let count = 0;
  data.effects.randomBytes = () => Buffer.alloc(32, 0x42 + count++);
  const ssh = data.effects.ssh;
  data.effects.ssh = (argv, options) => {
    if (options.stdin && argv.at(-1).includes('/profile-two/')) throw new Error(KEY);
    return ssh(argv, options);
  };
  await assert.rejects(runPoolClientKeys(add, data.effects), /profile-two.*install unconfirmed: re-run add/);
  const [first, second] = data.store.poolClientKeys();
  assert.equal(first.profileSlug, 'profile-one');
  assert.equal(first.revokedAt, null);
  assert.equal(second.profileSlug, 'profile-two');
  assert.equal(second.revokedAt, null);
  const secondKey = Buffer.alloc(32, 0x43).toString('base64url');
  assertKeys(data, ['unrelated-key-placeholder', KEY, secondKey]);
  assert.equal(count, 2);
  await runPoolClientKeys([...revoke, '--profile', 'profile-one'], data.effects);
  assertKeys(data, ['unrelated-key-placeholder', secondKey]);
  assert.ok(data.store.poolClientKeys().find((row) => row.profileSlug === 'profile-one').revokedAt);
  assert.equal(data.store.poolClientKeys().find((row) => row.profileSlug === 'profile-two').revokedAt, null);
});

for (const exitCode of [255, null]) {
  test(`#791 re-check: an ssh-level failure (${exitCode}) during the Codex check stops the run instead of skipping`, async (t) => {
    const data = fixture(t, { accounts: [claudeProfile, codexProfile] });
    const ssh = data.effects.ssh;
    data.effects.ssh = (argv, options) => {
      if (argv.at(-1).endsWith(' check')) throw Object.assign(new Error(KEY), exitCode === null ? {} : { exitCode });
      return ssh(argv, options);
    };
    await assert.rejects(runPoolClientKeys(add, data.effects), /ssh to the client failed during the Codex check/);
    assert.equal(data.events.includes('mint'), false);
    noPrint(data);
  });
}

const directOnly = { message: 'ModelDeck no longer adds Claude to a proxy. Claude connects directly.', statusCode: 409, code: 'claude-direct-only' };

test('TRIPWIRE claude-no-pool-key: add refuses Claude, T3 names and --per-machine before anything is registered', async (t) => {
  const accounts = [claudeProfile, codexProfile];
  for (const [args, sshCalls] of [
    [['--per-machine'], 0], [['--per-machine', '--platform', 'linux'], 0], [['--per-machine', '--keychain', '/fixture/any.keychain-db'], 0],
    [['--profiles', 't3-claude-pool'], 0], [['--profiles', 'codex-one,t3-claudeAgent'], 0],
    // Only the client can say that an id is Claude.
    [['--profiles', 'claude-one'], 1], [['--profiles', 'codex-one,claude-one'], 1],
  ]) {
    const data = fixture(t, { accounts });
    await assert.rejects(runPoolClientKeys([...add, ...args], data.effects), directOnly, args.join(' '));
    assert.equal(data.sshCalls.length, sshCalls);
    assert.deepEqual(data.events, []);
    assert.deepEqual(data.store.poolClientKeys(), []);
  }
  // Without a name, a client that has only Claude gets no key either.
  const data = fixture(t, { accounts: [claudeProfile] });
  await assert.rejects(runPoolClientKeys(add, data.effects), /nothing to key/);
  assert.deepEqual(data.events, []);
});

test('list says what to check before a Claude, T3 or per-machine key is revoked, and revoke still removes them', async (t) => {
  const data = fixture(t);
  const claude = data.store.saveAccount({ provider: 'claude', label: 'Work', profileRef: '/fixture/claude/work' });
  const codex = data.store.saveAccount({ provider: 'codex', label: 'Code', profileRef: '/fixture/codex/code' });
  const rows = [[claude.id, 'revoke once it connects directly'], ['t3-claudeAgent', 'revoke once it connects directly'],
    [null, 'check that nothing on that machine reads it, Codex included, then revoke the whole machine'],
    [codex.id, '-'], ['made-elsewhere', 'if this is a Claude profile: revoke once it connects directly']];
  rows.forEach(([profileSlug], index) => {
    data.proxyKeys.push(`old-${index}-placeholder`);
    data.store.addPoolClientKey({ keySha256: digest(`old-${index}-placeholder`), machine: 'client-one', profileSlug });
  });
  const notes = async () => {
    data.output.length = 0;
    await runPoolClientKeys(['list', ...common], data.effects);
    assert.equal(data.output[0], 'Machine\tProfile\tProfile id\tCreated\tRevoked\tHash\tNote');
    return Object.fromEntries(data.output.slice(1).map((line) => line.split('\t')).map((cells) => [cells[5], cells[6]]));
  };
  assert.deepEqual(await notes(), Object.fromEntries(rows.map(([, note], index) => [digest(`old-${index}-placeholder`).slice(0, 8), note])));
  await runPoolClientKeys([...revoke, '--profile', 't3-claudeAgent'], data.effects);
  await runPoolClientKeys([...revoke, '--profile', claude.id], data.effects);
  assert.equal((await notes())[digest('old-1-placeholder').slice(0, 8)], '-', 'a revoked key needs nothing more');
  assertKeys(data, ['unrelated-key-placeholder', 'old-2-placeholder', 'old-3-placeholder', 'old-4-placeholder']);
  await runPoolClientKeys(revoke, data.effects);
  assertKeys(data, ['unrelated-key-placeholder']);
});

test('list shows the profile id, so one of two keys with the same name can be revoked on its own', async (t) => {
  const data = fixture(t);
  for (const profileSlug of ['made-elsewhere-1', 'made-elsewhere-2']) {
    data.proxyKeys.push(`${profileSlug}-placeholder`);
    data.store.addPoolClientKey({ keySha256: digest(`${profileSlug}-placeholder`), machine: 'client-one', profileSlug, profileLabel: 'Business' });
  }
  await runPoolClientKeys(['list', ...common], data.effects);
  const rows = data.output.slice(1).map((line) => line.split('\t'));
  assert.deepEqual(rows.map((cells) => cells[1]), ['Business', 'Business']);
  assert.deepEqual(rows.map((cells) => cells[2]).sort(), ['made-elsewhere-1', 'made-elsewhere-2']);
  const [, , id] = rows.find((cells) => cells[5] === digest('made-elsewhere-1-placeholder').slice(0, 8));
  await runPoolClientKeys([...revoke, '--profile', id], data.effects);
  assertKeys(data, ['unrelated-key-placeholder', 'made-elsewhere-2-placeholder']);
});
