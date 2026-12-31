// Decision 0049: Claude's numbers come from the person's own Claude Code. Every
// test here starts a real program (test/fixtures/fake-claude.mjs), never Claude.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  CLAUDE_SIGNED_OUT_ERROR,
  CLAUDE_REFUSED_ERROR,
  CLAUDE_TOO_OLD_ERROR,
  askClaudeUsage,
  claudeAskArgs,
} from '../src/adapters/claude-usage-ask.mjs';
import { readClaudeAuthStatus } from '../src/adapters/claude.mjs';
import { claudeCredentialServiceName } from '../src/adapters/claude-keychain.mjs';
import { Store } from '../src/db.mjs';
import { createApp } from '../src/server.mjs';
import { LEGACY_CLIENT_KEY_HELPER } from '../src/client-key-helper.mjs';
import { ModelDeckService } from '../src/service.mjs';
import { fakeClaude, usageAnswer } from './fixtures/fake-claude.mjs';

const execFileAsync = promisify(execFile);
const NOT_FRESH = 'Claude Code could not get fresh numbers from Anthropic.';
const NO_ANSWER = 'Claude Code did not answer in time.';
const NOT_INSTALLED = 'Claude Code is not installed — install it (npm install -g @anthropic-ai/claude-code), then try again';
const ARGS = [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--tools', '',
  '--settings', '{"disableAllHooks":true}',
];

/// Waits with an end: an endless one would keep the whole run going after a failure.
async function until(done, limitMs = 20_000) {
  const end = Date.now() + limitMs;
  while (!done()) {
    if (Date.now() > end) throw new Error(`still waiting after ${limitMs} ms: ${done}`);
    await wait(5);
  }
}

function folders(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-ask-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const make = (...parts) => {
    const folder = path.join(root, ...parts);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    return folder;
  };
  return { root, make, home: make('home'), profilesDir: make('profiles'), profile: make('profiles', 'one'), scratch: make('scratch') };
}

/// The rule for every ask, whatever the program does: the two questions and
/// nothing else, so nothing that could spend allowance.
function assertNoPrompt(fake) {
  const questions = fake.heard();
  assert.ok(questions.length <= 2 * fake.starts().length);
  for (const message of questions) {
    assert.ok([{ subtype: 'initialize' }, { subtype: 'get_usage', skip_behaviors: true }]
      .some((request) => JSON.stringify(request) === JSON.stringify(message.request)), JSON.stringify(message));
    assert.deepEqual(Object.keys(message).sort(), ['request', 'request_id', 'type']);
    assert.equal(message.type, 'control_request');
  }
}

async function ask(t, act = {}, options = {}) {
  const fake = fakeClaude(t, act);
  const on = folders(t);
  try {
    const rows = await askClaudeUsage({
      claudePath: fake.file,
      claudeConfigDir: on.profile,
      profilesDir: on.profilesDir,
      cwd: on.scratch,
      sourceEnv: { HOME: on.home, PATH: '/usr/bin:/bin' },
      userInfo: () => ({ username: 'placeholder' }),
      limitMs: 10_000,
      ...(typeof options === 'function' ? options(on, fake) : options),
    });
    return { rows, fake, on };
  } catch (error) {
    // The fake names its account in what it says and in its error output.
    assert.doesNotMatch(String(error.stack), /example\.com/);
    return { error: error.message, fake, on };
  } finally {
    assertNoPrompt(fake);
  }
}

test('the stand-in\'s log is read up to its last whole line, also while it is being written', (t) => {
  const fake = fakeClaude(t);
  const file = path.join(fake.folder, 'log.jsonl');
  assert.deepEqual(fake.log(), []);
  fs.writeFileSync(file, '');
  assert.deepEqual(fake.log(), []);
  fs.writeFileSync(file, '{"did":"start"}\n{"did":"he');
  assert.deepEqual(fake.did(), ['start']);
});

test('a fresh answer becomes the usual rows, and the program is started and left as agreed', async (t) => {
  const { rows, fake, on } = await ask(t, {}, {
    sourceEnv: {
      HOME: '/placeholder/home', PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8',
      ANTHROPIC_API_KEY: 'must-not-pass', ANTHROPIC_BASE_URL: 'must-not-pass', CLAUDE_CODE_OAUTH_TOKEN: 'must-not-pass',
      CLAUDE_CONFIG_DIR: '/somewhere/else', CLAUDE_SECURESTORAGE_CONFIG_DIR: '/somewhere/else', USER: 'someone-else',
    },
  });
  assert.deepEqual(rows.map((row) => [row.scope, row.usedPercent, row.resetsAt]), [
    ['weekly', 29, '2027-01-03T14:00:00.000Z'],
    ['Fable weekly', 3, '2027-01-03T14:00:00.000Z'],
  ]);
  const [started] = fake.starts();
  assert.equal(started.cwd, on.scratch);
  // An organization's own file on this Mac may take the flag out.
  assert.deepEqual(started.args, claudeAskArgs());
  delete started.env.__CF_USER_TEXT_ENCODING; // macOS adds it to every program
  assert.deepEqual(started.env, {
    HOME: '/placeholder/home',
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    USER: 'placeholder',
    DISABLE_AUTOUPDATER: '1',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    CLAUDE_CONFIG_DIR: on.profile,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: on.profile,
  });
  assert.deepEqual(fake.heard().map((message) => message.request.subtype), ['initialize', 'get_usage']);
  assert.deepEqual(fake.did(), ['start', 'heard', 'heard', 'heard the end', 'end'], 'it left by itself');
});

test('the arguments keep the person\'s settings, hooks, tools and MCP servers out, and drop the one flag an organization\'s file forbids', () => {
  assert.deepEqual(claudeAskArgs({ platform: 'darwin', exists: () => false }), ARGS);
  const looked = [];
  assert.deepEqual(
    claudeAskArgs({ platform: 'darwin', exists: (file) => { looked.push(file); return true; } }),
    ARGS.filter((arg) => arg !== '--strict-mcp-config'),
  );
  assert.deepEqual(looked, ['/Library/Application Support/ClaudeCode/managed-mcp.json']);
});

test('TRIPWIRE plain-home-gets-neither-folder-variable: with either one set, Claude Code looks for another sign-in', async (t) => {
  const { rows, fake } = await ask(t, {}, (on) => ({
    claudeConfigDir: on.make('home', '.claude'),
    profilesDir: undefined,
    unmanagedHome: path.join(on.home, '.claude'),
    sourceEnv: {
      HOME: on.home, PATH: '/usr/bin:/bin',
      CLAUDE_CONFIG_DIR: on.profile, CLAUDE_SECURESTORAGE_CONFIG_DIR: on.profile,
    },
  }));
  assert.equal(rows.length, 2);
  assert.deepEqual(Object.keys(fake.starts()[0].env).filter((name) => name.startsWith('CLAUDE')), []);

  // HOME can be a link while the folder is known by its real path.
  let home;
  const linked = await ask(t, {}, (on) => {
    const plain = on.make('home', '.claude');
    home = path.join(on.root, 'link');
    fs.symlinkSync(on.home, home);
    return { claudeConfigDir: plain, profilesDir: undefined, unmanagedHome: plain, sourceEnv: { HOME: home, PATH: '/usr/bin:/bin' } };
  });
  assert.equal(linked.rows.length, 2);
  assert.deepEqual(Object.keys(linked.fake.starts()[0].env).filter((name) => name.startsWith('CLAUDE')), []);
  assert.equal(claudeCredentialServiceName(path.join(linked.on.home, '.claude'), home), 'Claude Code-credentials');
  // A managed folder that ~/.claude leads to is not the plain one.
  fs.rmdirSync(path.join(linked.on.home, '.claude'));
  fs.symlinkSync(linked.on.profile, path.join(linked.on.home, '.claude'));
  assert.match(claudeCredentialServiceName(linked.on.profile, home), /^Claude Code-credentials-/);
});

test('TRIPWIRE no-limits-is-not-a-reading: what Claude Code says without fresh numbers is refused in plain words', async (t) => {
  const { limits, ...remembered } = usageAnswer().rate_limits;
  assert.ok(limits.length);
  for (const [name, act, expected] of [
    ['its own saved copy, up to an hour old', { answer: { ...usageAnswer(), rate_limits: remembered } }, NOT_FRESH],
    ['nothing at all', { answer: { ...usageAnswer(), rate_limits: null } }, NOT_FRESH],
    ['signed out', { tokenSource: 'none', answer: { rate_limits_available: false, rate_limits: null } }, CLAUDE_SIGNED_OUT_ERROR],
    ['an API key', { tokenSource: 'apiKey', answer: { rate_limits_available: false, rate_limits: null } }, 'Claude Code has no subscription numbers for this sign-in.'],
    ['a version that does not know the question', { refuses: true }, CLAUDE_REFUSED_ERROR],
    ['an end without an answer', { endsEarly: true }, 'Claude Code stopped before it answered.'],
  ]) {
    const { error, rows, fake } = await ask(t, act);
    assert.equal(error, expected, name);
    assert.equal(rows, undefined, name);
    assert.equal(fake.did().at(-1), 'end', name);
  }
  assert.match(CLAUDE_SIGNED_OUT_ERROR, /sign in explicitly before refreshing$/);
  assert.doesNotMatch(CLAUDE_SIGNED_OUT_ERROR, /expired/);
  assert.equal(CLAUDE_TOO_OLD_ERROR, 'Update Claude Code to 2.1.352 or newer to see this subscription\'s numbers.');
});

test('every other line is ignored, also answers to questions ModelDeck did not ask', async (t) => {
  const { rows } = await ask(t, {
    extraLines: [
      'not json\n', '\n', 'null\n', '[]\n', '"text"\n',
      { type: 'system', subtype: 'init', session_id: 'placeholder' },
      { type: 'control_request', request_id: 'usage', request: { subtype: 'can_use_tool' } },
      { type: 'control_response' },
      { type: 'control_response', response: { subtype: 'success', request_id: 'someone-else', response: usageAnswer({ weekly: 99 }) } },
      { type: 'control_response', response: { subtype: 'error', request_id: 'someone-else', error: 'no' } },
      '{"type":"keep_', 'alive"}\n',
    ],
  });
  assert.equal(rows.find((row) => row.scope === 'weekly').usedPercent, 29);
});

test('no answer within the limit: Claude Code is asked to stop, and gets to finish', async (t) => {
  const { error, fake } = await ask(t, { hangs: true }, { limitMs: 2_000 });
  assert.equal(error, NO_ANSWER);
  assert.deepEqual(fake.did().slice(-2), ['told to stop', 'end']);
});

test('TRIPWIRE a-renewal-is-not-cut-off: after the answer ModelDeck waits for the program to leave by itself', async (t) => {
  const { rows, fake } = await ask(t, { leavesAfterMs: 400 });
  assert.equal(rows.length, 2);
  assert.deepEqual(fake.did().slice(-2), ['heard the end', 'end'], 'never told to stop');

  const slow = await ask(t, { stays: true }, { limitMs: 2_000 });
  assert.equal(slow.rows.length, 2, 'an answer that arrived is kept');
  assert.deepEqual(slow.fake.did().slice(-2), ['told to stop', 'end']);

  // In a process group of its own: macOS ends everything in ModelDeck's when
  // the service stops for an update.
  let group;
  const { fake: alone } = await ask(t, { leavesAfterMs: 100 }, {
    onStart: ({ pid }) => { group = Number(execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' })); },
  });
  assert.equal(group, alone.starts()[0].pid);

  const source = fs.readFileSync(new URL('../src/adapters/claude-usage-ask.mjs', import.meta.url), 'utf8');
  assert.deepEqual(source.match(/\.kill\([^)]*\)/g), ['.kill(\'SIGTERM\')', '.kill(\'SIGKILL\')']);
  assert.match(source, /^const FORCE_AFTER_MS = 5 \* 60_000;$/m, 'by force only long after any renewal');
});

test('a program that will not stop is left running, and ModelDeck stops waiting', async (t) => {
  let child;
  const { error, fake } = await ask(t, { hangs: true, ignoresStop: true }, {
    limitMs: 2_000, stopWaitMs: 100, onStart: (started) => { child = started; },
  });
  assert.equal(error, NO_ANSWER);
  assert.ok(fake.did().includes('told to stop'));
  assert.equal(child.exitCode, null);
  const closed = new Promise((resolve) => { child.once('close', resolve); });
  fake.leave();
  await closed;
  assert.equal(child.signalCode, null);
});

test('Claude Code missing, or not a program, says so', async (t) => {
  assert.equal((await ask(t, {}, { claudePath: '/nowhere/claude' })).error, NOT_INSTALLED);
  assert.equal((await ask(t, {}, (on, fake) => {
    fs.chmodSync(fake.file, 0o600);
    return {};
  })).error, 'Claude Code could not be started.');
});

test('a folder ModelDeck does not own is refused before anything starts', async (t) => {
  const { error, fake } = await ask(t, {}, (on) => ({ claudeConfigDir: on.make('elsewhere') }));
  assert.match(error, /must be inside ModelDeck's profiles directory/);
  assert.deepEqual(fake.starts(), []);
});

// ---------------------------------------------------------------------------
// The service

function serviceFixture(t, act = {}, { labels = ['one'], ...options } = {}) {
  const fake = fakeClaude(t, act);
  const on = folders(t);
  const store = new Store(':memory:');
  store.saveSettings({ claudeManaged: true, codexManaged: true, autoRefreshEnabled: false });
  const data = { fake, on, store, now: Date.parse('2026-12-31T12:00:00.000Z'), signedIn: true };
  data.service = new ModelDeckService(store, {
    dataDir: path.join(on.root, 'data'),
    claudeProfilesDir: on.profilesDir,
    codexProfilesDir: on.make('codex-profiles'),
    claudeActiveLink: path.join(on.home, '.claude'),
    codexActiveLink: path.join(on.home, '.codex'),
    claudeShellEnvFile: path.join(on.root, 'claude-env.sh'),
    claudePath: fake.file,
    childEnv: { HOME: on.home, PATH: '/usr/bin:/bin' },
    platform: 'linux',
    now: () => data.now,
    claudeCredentialsPresent: async () => data.signedIn,
    readClaudeAuth: async () => ({ authenticated: true, identity: 'person@example.com' }),
    listProviderProcesses: async () => [],
    registryFetch: async () => { throw new Error('no network in tests'); },
    ...options,
  });
  data.accounts = labels.map((label) => store.saveAccount({
    provider: 'claude', label, identity: 'person@example.com', profileRef: on.make('profiles', label),
  }));
  data.states = async () => data.service.accountsWithAuthState();
  data.numbers = () => store.latestUsage().map((row) => [row.scope, row.usedPercent]).sort();
  t.after(async () => { await data.service.stopAutoRefresh(); store.close(); assertNoPrompt(fake); });
  return data;
}

/// The real `claude auth status` with the fake program, and never the Keychain.
const realAuthStatus = (options) => readClaudeAuthStatus({ ...options, platform: 'linux' });

function assertOnePerFolder(fake) {
  const running = new Set();
  for (const { did, folder } of fake.log()) {
    if (did === 'start') { assert.ok(!running.has(folder), `two at once in ${folder}`); running.add(folder); }
    if (did === 'end') running.delete(folder);
  }
}

test('the service asks, saves what it got, and runs in its own empty folder', async (t) => {
  const data = serviceFixture(t);
  const result = await data.service.refreshAll();
  assert.deepEqual(result.claude, { ok: true, profiles: [{ accountId: data.accounts[0].id, ok: true, snapshotCount: 2 }] });
  assert.deepEqual(data.numbers(), [['Fable weekly', 3], ['weekly', 29]]);
  const [started] = data.fake.starts();
  assert.equal(started.env.CLAUDE_CONFIG_DIR, data.accounts[0].profileRef);
  assert.deepEqual(fs.readdirSync(started.cwd), []);
  assert.ok(started.cwd.startsWith(path.join(data.on.root, 'data')));
});

test('TRIPWIRE no-limits-saves-nothing: the old number stays and the card says the read failed', async (t) => {
  const data = serviceFixture(t);
  await data.service.refreshAll();
  const before = data.numbers();
  const { limits: _limits, ...remembered } = usageAnswer({ weekly: 1 }).rate_limits;
  data.fake.act({ answer: { ...usageAnswer(), rate_limits: remembered } });
  data.now += 5 * 60_000;
  const result = await data.service.refreshAll();
  assert.equal(result.claude.ok, false);
  assert.deepEqual(data.numbers(), before);
  const [account] = await data.states();
  assert.equal(account.lastRefreshError.message, NOT_FRESH);
  assert.equal(account.authState, 'ok');
});

test('a signed-out subscription says "sign in", and without a saved sign-in nothing is even started', async (t) => {
  const data = serviceFixture(t, { tokenSource: 'none', answer: { rate_limits_available: false, rate_limits: null } });
  for (const signedIn of [true, false]) {
    data.signedIn = signedIn;
    await data.service.refreshAll();
    data.now += 5 * 60_000;
    const [account] = await data.states();
    assert.equal(account.lastRefreshError.message, CLAUDE_SIGNED_OUT_ERROR);
    assert.equal(account.authState, 'signin-required');
    assert.equal(account.signinReason, 'missing');
    assert.equal(data.fake.starts().length, 1);
  }
});

test('TRIPWIRE two-refreshes-in-5-minutes-ask-once: a person\'s Refresh waits 60 seconds instead', async (t) => {
  const data = serviceFixture(t);
  const minute = 60_000;
  const start = data.now;
  const accountId = data.accounts[0].id;
  let starts = 0;
  for (const [after, asked, asks] of [
    [0, false, true], [5 * minute - 1, false, false], [5 * minute, false, true],
    [6 * minute - 1, true, false], [6 * minute, true, true], [6 * minute + 1, false, false],
  ]) {
    data.now = start + after;
    starts += asks ? 1 : 0;
    const { claude } = await data.service.refreshAll({ asked });
    assert.deepEqual(claude, { ok: true, profiles: [{ accountId, ok: true, ...(asks ? { snapshotCount: 2 } : { skipped: true }) }] }, `after ${after} ms`);
    assert.equal(data.fake.starts().length, starts, `after ${after} ms`);
  }
  // A clock set back must not stop the asking until it has caught up.
  data.now = start - 60 * minute;
  await data.service.refreshAll();
  assert.equal(data.fake.starts().length, 4);
});

test('after a failed answer a person\'s Refresh waits only 15 seconds, the schedule still 5 minutes', async (t) => {
  const data = serviceFixture(t, { answer: { ...usageAnswer(), rate_limits: null } });
  const start = data.now;
  await data.service.refreshAll();
  let starts = 1;
  for (const [after, asked, asks] of [
    [14_999, true, false], [15_000, false, false], [15_000, true, true], [15_000 + 14_999, true, false], [15_000 + 59_999, false, false],
  ]) {
    data.now = start + after;
    starts += asks ? 1 : 0;
    await data.service.refreshAll({ asked });
    assert.equal(data.fake.starts().length, starts, `after ${after} ms`);
  }
});

test('Refresh in the app is a person\'s own, the timer\'s is not', async (t) => {
  const data = serviceFixture(t);
  const refreshes = [];
  data.service.refreshAll = async (options) => { refreshes.push(options); return {}; };
  const app = createApp({ store: data.store, service: data.service, host: '127.0.0.1', port: 43565, mutationToken: 'placeholder-token' });
  const request = Object.assign(Readable.from([Buffer.from('{}')]), {
    method: 'POST', url: '/api/refresh', socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:43565', 'content-type': 'application/json', 'x-modeldeck-token': 'placeholder-token', cookie: 'modeldeck_session=placeholder-token' },
  });
  await app.server.listeners('request')[0](request, { writeHead() {}, end() {} });
  assert.deepEqual(refreshes, [{ asked: true }]);
  await data.service.runAutoRefreshTick(data.store.getSettings(), data.service.autoRefreshGeneration);
  data.service.autoRefreshStarted = true;
  await data.service.runAutoRefreshTick(data.store.getSettings(), data.service.autoRefreshGeneration);
  data.service.autoRefreshStarted = false;
  assert.deepEqual(refreshes, [{ asked: true }, undefined]);
});

test('a skipped subscription keeps its error, and its number, exactly as they were', async (t) => {
  const data = serviceFixture(t, { answer: { ...usageAnswer(), rate_limits: null } });
  await data.service.refreshAll();
  const [failed] = await data.states();
  assert.equal(failed.lastRefreshError.message, NOT_FRESH);
  data.now += 30_000;
  data.fake.act();
  assert.equal((await data.service.refreshAll()).claude.profiles[0].skipped, true);
  assert.deepEqual((await data.states())[0].lastRefreshError, failed.lastRefreshError);
  data.now += 5 * 60_000;
  await data.service.refreshAll();
  assert.equal((await data.states())[0].lastRefreshError, undefined);
});

test('at most two at a time, and never two for one folder', async (t) => {
  const data = serviceFixture(t, { leavesAfterMs: 150 }, { labels: ['one', 'two', 'three', 'four', 'five'] });
  const both = await Promise.all([data.service.refreshClaude({ asked: true }), data.service.refreshClaude({ asked: true })]);
  assert.ok(both.flat().every((result) => result.ok), JSON.stringify(both));
  assertOnePerFolder(data.fake);

  data.now += 10 * 60_000;
  const first = data.fake.log().length;
  const results = await data.service.refreshClaude();
  const listed = data.store.listAccounts().map((account) => account.id);
  assert.deepEqual(results.map((result) => [result.accountId, result.ok]), listed.map((id) => [id, true]), 'in the usual order');
  let running = 0;
  let most = 0;
  for (const { did } of data.fake.log().slice(first)) {
    running += { start: 1, end: -1 }[did] ?? 0;
    most = Math.max(most, running);
  }
  assert.equal(most, 2);
});

// Two programs in one folder can both renew its sign-in, and one of the two is
// then signed out.
test('TRIPWIRE one-claude-per-folder: an ask and every `claude auth status` wait for each other', async (t) => {
  const checks = {
    Verify: (data, account) => data.service.verifyAccount(account.id),
    'the identity check': (data, account) => data.service.verifyClaudeIdentity(account.id),
    'the check before the move off the proxy': (data, account) => data.service.claudeMoveHeldBy(account, account.profileRef),
  };
  await Promise.all(Object.entries(checks).flatMap(([name, check]) => [true, false].map(async (askFirst) => {
    const data = serviceFixture(t, { leavesAfterMs: 300, statusTakesMs: 300 }, { readClaudeAuth: realAuthStatus });
    const [account] = data.accounts;
    const jobs = [() => data.service.refreshClaude(), () => check(data, account)];
    if (!askFirst) jobs.reverse();
    const first = jobs[0]();
    await until(() => data.fake.starts().length);
    const results = await Promise.all([first, jobs[1]()]);
    assert.equal(results[askFirst ? 0 : 1][0].ok, true, name);
    assert.deepEqual(data.fake.log().filter(({ did }) => ['start', 'end'].includes(did)).map(({ did, folder }) => `${folder} ${did}`),
      ['one start', 'one end', 'one start', 'one end'], `${name}, ${askFirst ? 'after' : 'before'} the ask`);
    assert.equal(data.service.claudeFolders.size, 0);
  })));
});

test('Verify through the old key setting says busy, not signed out, while its folder is taken', async (t) => {
  const data = serviceFixture(t, {}, { claudeActivationQueueTimeoutMs: 50, readClaudeAuth: realAuthStatus });
  const [account] = data.accounts;
  fs.writeFileSync(path.join(account.profileRef, 'settings.json'), JSON.stringify({ apiKeyHelper: LEGACY_CLIENT_KEY_HELPER }));
  let leave;
  const taken = data.service.inClaudeFolder(account.profileRef, () => new Promise((resolve) => { leave = resolve; }));
  await assert.rejects(data.service.verifyAccount(account.id), (error) => error.statusCode === 409 && /still busy/.test(error.message));
  leave();
  await taken;
});

test('while Claude Code answers, its folder is not moved, and it is nobody\'s session', async (t) => {
  const data = serviceFixture(t, { hangs: true, ignoresStop: true }, {
    claudeActivationQueueTimeoutMs: 50,
    readClaudeAuth: realAuthStatus,
    fetchClaude: (request) => askClaudeUsage({
      ...request, claudePath: data.fake.file, cwd: data.on.scratch, sourceEnv: { HOME: data.on.home }, limitMs: 2_000, stopWaitMs: 50,
    }),
  });
  const [account] = data.accounts;
  data.service.assertProviderIdle('claude');
  const result = await data.service.refreshClaude();
  assert.equal(result[0].error, NO_ANSWER);
  // Told to stop, still there: it may be saving a sign-in it renewed.
  assert.deepEqual([[...data.service.claudeFolders.keys()], [...data.service.claudeAskPids]], [[account.profileRef], [data.fake.starts()[0].pid]]);
  assert.throws(() => data.service.assertProviderIdle('claude'), { statusCode: 409 });
  data.now += 5 * 60_000;
  assert.match((await data.service.refreshClaude())[0].error, /still busy/);
  for (const check of [() => data.service.verifyAccount(account.id), () => data.service.verifyClaudeIdentity(account.id)]) {
    await assert.rejects(check, (error) => error.statusCode === 409 && /still busy/.test(error.message));
  }
  assert.equal(data.fake.starts().length, 1);

  data.fake.leave();
  await until(() => !data.service.claudeFolders.size);
  data.service.assertProviderIdle('claude');
  data.fake.act();
  assert.equal((await data.service.refreshClaude())[0].ok, true);
  assert.deepEqual([data.service.claudeFolders.size, data.service.claudeAskPids.size], [0, 0]);
});

test('TRIPWIRE a-stuck-claude-frees-its-folder: at the limit its input is closed too, and long after it is ended by force', async (t) => {
  let child;
  const data = serviceFixture(t, { hangs: true, ignoresStop: true }, {
    fetchClaude: (request) => askClaudeUsage({
      ...request, claudePath: data.fake.file, cwd: data.on.scratch, sourceEnv: { HOME: data.on.home }, limitMs: 1_500, stopWaitMs: 50, forceAfterMs: 500,
      onStart: (started) => { child = started; request.onStart(started); },
    }),
  });
  assert.equal((await data.service.refreshClaude())[0].error, NO_ANSWER);
  assert.equal(child.signalCode, null, 'not yet');
  assert.throws(() => data.service.assertProviderIdle('claude'), { statusCode: 409 });
  await until(() => !data.service.claudeFolders.size);
  assert.equal(child.signalCode, 'SIGKILL');
  assert.deepEqual(data.fake.did().slice(-2).sort(), ['heard the end', 'told to stop']);
  data.service.assertProviderIdle('claude');
  data.fake.act();
  data.now += 5 * 60_000;
  assert.equal((await data.service.refreshClaude())[0].ok, true);
});

test('TRIPWIRE a-stopped-service-asks-nobody-new: nor does a scheduled round once automatic refresh is off, but a person\'s Refresh finishes', async (t) => {
  const save = (settings) => (data) => {
    data.store.saveSettings(settings);
    data.service.rescheduleAutoRefresh(); // what saving a setting does
  };
  await Promise.all([
    ['the service stops', true, (data) => data.service.stopAutoRefresh(), 3],
    ['automatic refresh is turned off', false, save({ autoRefreshEnabled: false }), 3],
    ['the same during a Refresh', true, save({ autoRefreshEnabled: false }), 0],
    ['another setting', false, save({ autoRefreshIntervalSeconds: 600 }), 0],
    ['it was off all along', false, () => {}, 0],
  ].map(async ([name, asked, stop, skipped]) => {
    const data = serviceFixture(t, { leavesAfterMs: 300 }, { labels: ['one', 'two', 'three', 'four', 'five'] });
    data.store.saveSettings({ autoRefreshEnabled: name !== 'it was off all along' });
    data.service.autoRefreshStarted = true;
    const round = data.service.refreshClaude({ asked });
    await until(() => data.fake.starts().length >= 2);
    await stop(data);
    assert.equal((await round).filter((result) => result.skipped).length, skipped, name);
    assert.equal(data.fake.starts().length, 5 - skipped, name);
    assert.equal(data.store.latestUsage().length, 2 * (5 - skipped), `${name}: the ones under way are kept`);
  }));
});

test('a service that stops before the first one is asked asks nobody', async (t) => {
  const data = serviceFixture(t, {}, { labels: ['one', 'two'] });
  data.service.autoRefreshStarted = true;
  const round = data.service.refreshAll();
  await data.service.stopAutoRefresh();
  assert.deepEqual((await round).claude.profiles.map((result) => result.skipped), [true, true]);
  assert.equal(data.fake.starts().length, 0);
});

test('TRIPWIRE a-refresh-is-not-lost: also not during another Refresh, which cannot know a subscription added since', async (t) => {
  const data = serviceFixture(t, { leavesAfterMs: 300 });
  const running = data.service.refreshAll({ asked: true });
  await until(() => data.fake.starts().length);
  const added = data.store.saveAccount({ provider: 'claude', label: 'added', identity: 'person@example.com', profileRef: data.on.make('profiles', 'added') });
  const pressed = await data.service.refreshAll({ asked: true });
  assert.equal((await running).claude.profiles.length, 1);
  assert.deepEqual(pressed.claude.profiles.map(({ accountId, skipped }) => [accountId, skipped ?? false]).sort(), [[data.accounts[0].id, true], [added.id, false]].sort());
  assert.deepEqual(data.fake.starts().map(({ folder }) => folder), ['one', 'added']);
});

test('TRIPWIRE a-refresh-is-not-lost: pressed during a scheduled round, it gets a round of its own right after', async (t) => {
  const data = serviceFixture(t, { leavesAfterMs: 300 }, { labels: ['one', 'two'] });
  const [one, two] = data.accounts;
  const again = async (then = () => {}) => {
    data.now += 10 * 60_000;
    // Asked 2 minutes ago: too soon for the schedule, not for a person.
    data.service.claudeAskedAt.set(one.profileRef, { at: data.now - 2 * 60_000 });
    const from = data.fake.starts().length;
    const scheduled = data.service.refreshAll();
    await until(() => data.fake.starts().length > from);
    const pressed = [data.service.refreshAll({ asked: true }), data.service.refreshAll({ asked: true })];
    await then();
    const results = await Promise.all([scheduled, ...pressed]);
    assert.equal(results[1], results[2], 'two presses, one round');
    assert.equal(data.service.refreshAgain, null);
    return { results, folders: data.fake.starts().slice(from).map(({ folder }) => folder) };
  };
  const { results, folders } = await again();
  assert.deepEqual(folders, ['two', 'one']);
  const asked = (result) => Object.fromEntries(result.claude.profiles.map(({ accountId, skipped }) => [accountId, !skipped]));
  assert.deepEqual([asked(results[0]), asked(results[1])], [{ [one.id]: false, [two.id]: true }, { [one.id]: true, [two.id]: false }]);

  // A service that stops starts no new round.
  data.service.autoRefreshStarted = true;
  const stopped = await again(() => data.service.stopAutoRefresh());
  assert.deepEqual(stopped.folders, ['two']);
  assert.equal(stopped.results[1], stopped.results[0]);
});

test('TRIPWIRE codex-does-not-wait-for-claude: a Claude Code that hangs holds up nobody, and the round ends when all are done', async (t) => {
  const data = serviceFixture(t);
  const claude = Promise.withResolvers();
  const others = Promise.withResolvers();
  const started = [];
  data.service.refreshClaude = () => claude.promise;
  data.service.refreshCodex = async () => { started.push('codex'); return []; };
  data.service.refreshGrok = async () => { started.push('grok'); others.resolve(); return []; };
  let ended = false;
  const round = data.service.refreshAll().finally(() => { ended = true; });
  await others.promise;
  await wait(20);
  assert.deepEqual([started, ended], [['codex', 'grok'], false]);
  claude.resolve([]);
  assert.deepEqual({ ...await round, checkedAt: null }, { claude: { ok: true, profiles: [] }, codex: { ok: true, profiles: [] }, grok: null, checkedAt: null });
});

test('TRIPWIRE a-sign-in-during-a-round-stays: each result is saved when it is there, not when the slowest is done', async (t) => {
  const data = serviceFixture(t, { folders: { slow: { leavesAfterMs: 1_500 } } }, { labels: ['slow', 'quick', 'out'] });
  const [slow, quick, out] = data.accounts;
  data.service.claudeCredentialsPresent = async ({ claudeConfigDir }) => claudeConfigDir !== out.profileRef || data.signedIn;
  data.signedIn = false;
  const round = data.service.refreshClaude();
  await until(() => data.service.accountRefreshErrors.has(out.id) && data.numbers().length);
  assert.deepEqual([...new Set(data.store.latestUsage().map((row) => row.accountId))], [quick.id]);
  assert.equal(data.fake.log().filter(({ did, folder }) => did === 'end' && folder === 'slow').length, 0, 'the slow one still runs');
  data.signedIn = true;
  await data.service.verifyAccount(out.id);
  await round;
  assert.equal(data.service.accountRefreshErrors.has(out.id), false);
  assert.deepEqual([...new Set(data.store.latestUsage().map((row) => row.accountId))].sort(), [slow.id, quick.id].sort());
});

test('TRIPWIRE an-answer-keeps-its-account: removed, turned off or given another folder meanwhile, it saves nothing', async (t) => {
  const changes = {
    removed: (data, account) => data.store.deleteAccount(account.id),
    'turned off': (data, account) => data.store.saveAccount({ ...account, enabled: false }),
    'another folder': (data, account) => data.store.saveAccount({ ...account, profileRef: data.on.make('profiles', 'other') }),
  };
  const answers = [usageAnswer({ weekly: 77 }), { ...usageAnswer(), rate_limits: null }];
  await Promise.all(Object.entries(changes).flatMap(([name, change]) => answers.map(async (answer) => {
    const data = serviceFixture(t, {}, { labels: ['one', 'two'] });
    const [one, two] = data.accounts;
    await data.service.refreshClaude();
    assert.equal(data.service.duplicateClaudeTokenAccountIds.size, 2, 'the fake gives both the same reset');
    data.now += 5 * 60_000;
    data.fake.act({ folders: { one: { leavesAfterMs: 300, answer } } });
    const round = data.service.refreshClaude();
    await until(() => data.fake.starts().filter(({ folder }) => folder === 'one').length >= 2);
    change(data, data.store.getAccount(one.id));
    assert.deepEqual(Object.fromEntries((await round).map((result) => [result.accountId, result.skipped ?? false])), { [one.id]: true, [two.id]: false }, name);
    assert.equal(data.store.latestUsage().some((row) => row.usedPercent === 77), false, name);
    assert.equal(data.service.accountRefreshErrors.size, 0, name);
    assert.equal(data.service.duplicateClaudeTokenAccountIds.size, 0, `${name}: no ghost of it either`);
  })));
});

test('TRIPWIRE a-changed-account-is-not-asked-in-its-old-folder: also not while it waits its turn, and its new folder is asked at once', async (t) => {
  for (const waits of [true, false]) {
    const data = serviceFixture(t, { leavesAfterMs: 300 }, { labels: waits ? ['one', 'three', 'two'] : ['two'] });
    const account = data.accounts.find(({ label }) => label === 'two');
    const round = data.service.refreshClaude();
    await until(() => data.fake.starts().length >= (waits ? 2 : 1));
    data.store.saveAccount({ ...data.store.getAccount(account.id), profileRef: data.on.make('profiles', 'new') });
    assert.equal((await round).find((result) => result.accountId === account.id).skipped, true);
    const before = data.fake.starts().map(({ folder }) => folder);
    assert.equal(before.includes('two'), !waits);
    await data.service.refreshClaude();
    assert.deepEqual(data.fake.starts().map(({ folder }) => folder), [...before, 'new']);
  }
});

test('a new folder given between two rounds is asked at once too', async (t) => {
  const data = serviceFixture(t);
  await data.service.refreshAll();
  data.store.saveAccount({ ...data.store.getAccount(data.accounts[0].id), profileRef: data.on.make('profiles', 'new') });
  await data.service.refreshAll();
  await data.service.refreshAll();
  assert.deepEqual(data.fake.starts().map(({ folder }) => folder), ['one', 'new']);
});

test('a new sign-in or a successful Verify is asked at once', async (t) => {
  const data = serviceFixture(t);
  const [account] = data.accounts;
  await data.service.refreshAll();
  await data.service.refreshAll();
  assert.equal(data.fake.starts().length, 1);
  data.service.readClaudeAuth = async () => ({ authenticated: false });
  await data.service.verifyAccount(account.id);
  await data.service.refreshAll();
  assert.equal(data.fake.starts().length, 1);
  data.service.readClaudeAuth = async () => ({ authenticated: true, identity: 'person@example.com' });
  await data.service.verifyAccount(account.id);
  await data.service.refreshAll();
  assert.equal(data.fake.starts().length, 2);
});

test('TRIPWIRE the-floor-holds-from-the-start: a Claude Code below 2.1.352 is not asked, though nobody has read its version yet; an updated one is noticed', async (t) => {
  const data = serviceFixture(t, { version: '2.1.351' });
  const versionReads = () => data.fake.did().filter((did) => did === 'version').length;
  assert.equal((await data.service.refreshClaude())[0].error, CLAUDE_TOO_OLD_ERROR);
  assert.deepEqual(data.fake.starts(), []);
  assert.equal((await data.states())[0].authState, 'ok', 'an update is needed, not a sign-in');

  data.fake.act({ version: '2.1.352' });
  assert.equal((await data.service.refreshClaude())[0].ok, true);
  assert.equal(versionReads(), 2);
  data.now += 5 * 60_000;
  assert.equal((await data.service.refreshClaude())[0].ok, true);
  assert.equal(versionReads(), 2, 'a version that is new enough is remembered');
});

test('a failed `claude --version` changes nothing that is known, and without any answer the first copy is asked', async (t) => {
  const data = serviceFixture(t, { version: '2.1.351' });
  assert.equal((await data.service.refreshClaude())[0].error, CLAUDE_TOO_OLD_ERROR);
  data.fake.act({ version: null });
  assert.equal((await data.service.refreshClaude())[0].error, CLAUDE_TOO_OLD_ERROR, 'still known to be too old');
  assert.deepEqual(data.fake.starts(), []);
  // Known to be old and removed since: nothing there to update.
  fs.rmSync(data.fake.file);
  assert.equal((await data.service.refreshClaude())[0].error, NOT_INSTALLED);

  const unknown = serviceFixture(t, { version: null });
  assert.equal((await unknown.service.refreshClaude())[0].ok, true);
});

// Tim's Mac Studio, 2026-12-31: the service finds Homebrew's 2.1.303 first and
// the person uses 2.1.356 from ~/.local/bin.
test('TRIPWIRE an-old-copy-does-not-hide-the-new-one: a newer Claude Code in another usual folder is used', async (t) => {
  const old = fakeClaude(t, { version: '2.1.303' });
  const data = serviceFixture(t, {}, {
    claudePath: 'claude',
    exec: async (binary, args, options) => (binary === '/usr/bin/which' ? { stdout: `${old.file}\n` } : execFileAsync(binary, args, options)),
  });
  data.service.toolPathFallbackDirs = [old.folder, '/nowhere', data.fake.folder];
  assert.equal((await data.service.refreshClaude())[0].ok, true);
  assert.deepEqual([old.starts().length, data.fake.starts().length], [0, 1]);

  // Removed later: another good copy is used, and without one the old one counts.
  const third = fakeClaude(t);
  data.service.toolPathFallbackDirs.push(third.folder);
  fs.rmSync(data.fake.file);
  data.now += 5 * 60_000;
  assert.equal((await data.service.refreshClaude())[0].ok, true);
  fs.rmSync(third.file);
  data.now += 5 * 60_000;
  assert.equal((await data.service.refreshClaude())[0].error, CLAUDE_TOO_OLD_ERROR);
  assert.deepEqual([old, data.fake, third].map((copy) => copy.starts().length), [0, 1, 1]);
});

test('Claude Code not installed at all says so on the card', async (t) => {
  const data = serviceFixture(t, {}, { claudePath: 'claude', toolPathFallbackDirs: [], childEnv: { PATH: '/nowhere' }, exec: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } });
  assert.equal((await data.service.refreshClaude())[0].error, NOT_INSTALLED);
});

// ---------------------------------------------------------------------------
// The source

test('TRIPWIRE claude-sign-ins-stay-closed: no source line reads a Claude sign-in or calls Anthropic with it', () => {
  const src = new URL('../src/', import.meta.url);
  const COMMENT = /^\s*(?:\/\/|\/?\*)/;
  const found = { 'a Keychain value': [], '.credentials.json': [], 'api.anthropic.com': [], 'oauth/usage': [], 'anthropic-beta': [], accessToken: [] };
  for (const name of fs.readdirSync(src, { recursive: true }).filter((file) => file.endsWith('.mjs')).sort()) {
    for (const line of fs.readFileSync(new URL(name, src), 'utf8').split('\n')) {
      if (COMMENT.test(line)) continue;
      for (const text of Object.keys(found)) {
        // `security` hands over a stored value only when asked with -w.
        if (text === 'a Keychain value' ? /(?<![\w-])-w(?![\w-])/.test(line) : line.includes(text)) found[text].push(name);
      }
    }
  }
  const files = (text) => [...new Set(found[text])];
  // The key for ModelDeck's own local server, and the text of the old proxy key
  // helper, which the clean-up of a settings file still has to recognize.
  assert.deepEqual(files('a Keychain value'), ['client-key-helper.mjs', 'token.mjs']);
  // Only whether the file is there.
  assert.deepEqual(files('.credentials.json'), ['adapters/claude-keychain.mjs']);
  const keychain = fs.readFileSync(new URL('adapters/claude-keychain.mjs', src), 'utf8');
  assert.doesNotMatch(keychain, /readFile|createReadStream|\bopen\(/);
  // The address the move off the proxy writes into settings, and the checks
  // that look for it. Nothing connects to it.
  assert.deepEqual(files('api.anthropic.com'), ['claude-direct.mjs', 'config-linter-snapshot.mjs', 'config-linter.mjs']);
  for (const name of files('api.anthropic.com')) assert.doesNotMatch(fs.readFileSync(new URL(name, src), 'utf8'), /\bfetch\(|https?\.request/, name);
  assert.deepEqual(files('oauth/usage'), []);
  assert.deepEqual(files('anthropic-beta'), []);
  assert.deepEqual(files('accessToken'), ['adapters/grok-usage-probe.mjs'], 'Grok only');
});
