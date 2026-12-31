import test, { mock, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { realpathSync, readFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Read only these test inputs before installing the fail-closed runtime guards.
const installer = await fs.readFile(new URL('./launch-agent.sh', import.meta.url), 'utf8');
const configSource = await fs.readFile(new URL('./config.mjs', import.meta.url), 'utf8');
const readme = await fs.readFile(new URL('./README.md', import.meta.url), 'utf8');
const page = await fs.readFile(new URL('./index.html', import.meta.url), 'utf8');

// Fail closed: importing or building a deck must never do live I/O.
const forbidden = () => { throw new Error('Live I/O is forbidden in phone deck tests'); };
mock.method(http, 'createServer', forbidden);
mock.method(childProcess, 'execFile', forbidden);
mock.method(fs, 'readdir', forbidden);
mock.method(fs, 'readFile', forbidden);
mock.method(globalThis, 'fetch', forbidden);
syncBuiltinESMExports();
const {
  createDeckReader, buildDeck, mergeAccounts, headlineOf, windowTitle, windowRank,
  severity, hidden, planLabel, signInOf, hostAllowed, SAFE_PATH, DOWN_AFTER, handle, isMain,
  withDirect, directWarning,
} = await import('./server.mjs');
after(() => {
  try {
    for (const fn of [http.createServer, childProcess.execFile, fs.readdir, fs.readFile, globalThis.fetch]) {
      assert.equal(fn.mock.callCount(), 0, 'No live I/O may even be attempted');
    }
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

// The installer runs /usr/bin/plutil, which exists only on macOS (CodeRabbit, PR #793).
const MACOS_ONLY = process.platform === 'darwin' ? false : 'installer runs /usr/bin/plutil (macOS only)';
const NOW = Date.parse('2026-10-22T12:00:00Z');
const machine = (name, accounts = [], usage = []) => ({
  name, remote: name === 'M5', ok: true, stateAt: NOW,
  state: { accounts, usage }, forecast: null,
});
const account = (id, extra = {}) => ({ id, provider: 'claude', label: 'Probe', enabled: true, ...extra });
const usage = (accountId, scope, remainingPercent, age = 0) => ({
  accountId, scope, remainingPercent,
  observedAt: new Date(NOW - age).toISOString(),
  resetsAt: '2026-10-24T12:00:00Z',
});

test('merge: same account on both Macs becomes one card with freshest reading per window', () => {
  const states = {
    M5: machine('M5', [account('remote')], [usage('remote', 'week', 70), usage('remote', '5h', 40, 60_000)]),
    M1: machine('M1', [account('local')], [usage('local', 'week', 90, 60_000), usage('local', '5h', 20)]),
  };
  const deck = buildDeck(states, NOW);
  assert.equal(deck.accounts.length, 1);
  assert.deepEqual(deck.accounts[0].windows.map((w) => [w.title, w.remaining, w.source]), [
    ['5-hour limit', 20, 'M1'], ['Weekly · all models', 70, 'M5'],
  ]);
});

test('import and pure deck building perform no network, process, or filesystem reads', () => {
  assert.deepEqual(buildDeck({ M5: machine('M5'), M1: machine('M1') }, NOW).accounts, []);
});

test('merge: accounts present on only one Mac survive; disabled accounts do not', () => {
  const states = {
    M5: machine('M5', [account('remote', { label: 'Remote' })]),
    M1: machine('M1', [account('local', { label: 'Local' }), account('disabled', { enabled: false })]),
  };
  assert.deepEqual(buildDeck(states, NOW).accounts.map((a) => a.label), ['Remote', 'Local']);
});

test('merge: UUID match wins over renamed labels, distinct UUIDs stay separate', () => {
  const metadata = { claudeAccountUuid: '11111111-2222-4333-8444-555555555555' };
  const states = {
    M5: machine('M5', [account('remote', { metadata })]),
    M1: machine('M1', [account('local', { label: 'Renamed', metadata })]),
  };
  assert.equal(mergeAccounts(states).length, 1);
  assert.equal(buildDeck(states, NOW).accounts[0].label, 'Probe');
  states.M1.state.accounts[0] = account('other', { metadata: { claudeAccountUuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' } });
  assert.equal(mergeAccounts(states).length, 2);
});

const window = (scope, remaining, resetsAt = null) => ({
  title: windowTitle(scope), rank: windowRank(scope), remaining, resetsAt, spend: scope === 'spend',
});
test('headline: on a Claude card the weekly all-models leads even when another window is lower', () => {
  assert.equal(headlineOf([window('5h', 5), window('week', 80), window('week:model', 10)], 'claude'), 1);
});
test('headline: a Codex card leads with its lowest window, as on the Mac deck', () => {
  assert.equal(headlineOf([window('5h', 3), window('week', 80)], 'codex'), 0);
  assert.equal(headlineOf([window('5h', 90), window('week', 80)], 'codex'), 1);
});
test('headline: monthly and usage-period windows do not masquerade as the weekly lead', () => {
  assert.equal(headlineOf([window('month', 90), window('week', 80), window('5h', 5)], 'claude'), 1);
  assert.equal(headlineOf([window('month', 90), window('usage period', 80), window('5h', 5)], 'claude'), 2);
});
test('headline: lowest non-spend window leads without a weekly; earlier reset breaks ties', () => {
  assert.equal(headlineOf([window('5h', 40), window('week:model', 10), window('spend', 1)], 'claude'), 1);
  assert.equal(headlineOf([window('5h', 10, NOW + 2000), window('week:model', 10, NOW + 1000)], 'claude'), 1);
  assert.equal(headlineOf([], 'claude'), -1);
});

// TRIPWIRE no-pool-on-the-page: ModelDeck has no proxy pool any more. The page
// may read a daemon of 1.1.31 or older, which still reports one, or a newer
// one, which says nothing; neither may bring back a weight, a pool record or
// the "Outside the proxy pool" mark. A page left open since 1.1.31 lists only
// accounts that say `reads`, and draws that mark when `weight` is null.
test('TRIPWIRE no-pool-on-the-page: no weight, pool record or pool mark, whatever the daemon says', async () => {
  const pools = [{}, { proxyPool: 'member', proxyWeight: 7, proxyCredential: 'error' }, { proxyPool: 'absent' }];
  const accounts = pools.flatMap((extra, i) => [account(`c${i}`, extra), account(`x${i}`, { provider: 'codex', codexAccountId: `acct-${i}`, ...extra })]);
  for (const states of [{ Studio: machine('Studio', accounts) }, { M5: machine('M5', accounts), M1: machine('M1') },
    { Studio: listedMachine('Studio', { accounts, usage: [] }, null) }]) {
    const deck = buildDeck(states, NOW);
    assert.equal(deck.accounts.length, accounts.length);
    for (const card of deck.accounts) assert.deepEqual([Object.hasOwn(card, 'weight'), card.reads], [false, true]);
    assert.doesNotMatch(JSON.stringify(deck), /pool|"weight"/i);
  }
  const { reader } = fixtureReader({ SOURCES: 'local' }, { accounts, usage: [] });
  assert.doesNotMatch((await response(reader, '/api/status')).body, /pool|"weight"/i);
  assert.doesNotMatch(page, /proxy pool|routing weight|signed in to the pool/i);
});

test('privacy: serialized deck excludes emails, UUIDs, credentials, and identity fields', () => {
  const uuid = '11111111-2222-4333-8444-555555555555';
  const a = account(uuid, {
    email: 'probe@example.invalid', token: 'placeholder-token', key: 'placeholder-key',
    credential: 'placeholder-credential', profileRef: '/placeholder/profile', identity: 'probe@example.invalid',
    metadata: { claudeAccountUuid: uuid, email: 'probe@example.invalid', plan: 'pro' },
  });
  const states = { M5: machine('M5', [a], [usage(uuid, 'week', 70)]), M1: machine('M1') };
  const histories = new Map([[`M5:${uuid}:2026-10-24T12:00:00.000Z`, { rows: [
    { bucketStart: '2026-10-21T12:00:00Z', lastUsedPercent: 10, token: 'placeholder-token' },
    { bucketStart: '2026-10-22T11:00:00Z', lastUsedPercent: 20 },
  ] }]]);
  states.M5.forecast = { accounts: [{ accountId: uuid, scope: 'week', status: 'forecast', dryAt: '2026-10-23T12:00:00Z' }] };
  const deck = buildDeck(states, NOW, { histories });
  assert.ok(deck.accounts[0].history);
  assert.ok(deck.accounts[0].forecast);
  const json = JSON.stringify(deck);
  assert.doesNotMatch(json, /@|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i);
  assert.doesNotMatch(json, /"[^"\\]*(?:token|key|credential|profileRef|identity)[^"\\]*"\s*:/i);
  assert.doesNotMatch(json, /placeholder/);
});

test('reachability: a failed read stays reachable inside DOWN_AFTER, then expires', () => {
  const states = { M5: { ...machine('M5'), ok: false }, M1: machine('M1') };
  assert.equal(buildDeck(states, NOW + DOWN_AFTER - 1).sources[0].reachable, true);
  assert.equal(buildDeck(states, NOW + DOWN_AFTER).sources[0].reachable, false);
  assert.equal(buildDeck(states, NOW + DOWN_AFTER + 1).sources[0].reachable, false);
  states.M5.stateAt = 0;
  assert.equal(buildDeck(states, NOW).sources[0].reachable, false);
});

test('SAFE_PATH accepts daemon paths and rejects quotes, semicolons, spaces, backticks, and command substitution', () => {
  assert.equal(SAFE_PATH.test('/api/usage/history?accountId=probe&since=2026-10-22T12%3A00%3A00Z'), true);
  for (const suffix of ["'", '"', ';id', ' space', '`id`', '$(id)', '\n', '\r']) {
    assert.equal(SAFE_PATH.test(`/api/state${suffix}`), false, JSON.stringify(suffix));
  }
  assert.equal(SAFE_PATH.test('https://example.invalid/api/state'), false);
});
test('SAFE_PATH accepts the + that URLSearchParams writes for a space in a window scope', () => {
  const q = new URLSearchParams({ accountId: 'probe', scope: 'usage period', bucket: 'hour' });
  assert.equal(SAFE_PATH.test(`/api/usage/history?${q}`), true);
  assert.equal(SAFE_PATH.test('/api/usage/history?scope=usage+period'), true);
});

const request = async (url, headers = { host: '127.0.0.1:3871' }) => {
  const res = { status: 0, writeHead(status) { this.status = status; }, end() {} };
  await handle({ method: 'GET', url, headers }, res);
  return res.status;
};
test('http: a malformed request path answers 400 instead of crashing the server', async () => {
  for (const url of ['//', '//x%20y', '//[', '//?x', '//a:99999']) assert.equal(await request(url), 400, url);
});
test('http: answers only to an IP address, localhost or a tailnet name', async () => {
  for (const host of ['100.97.205.116:3871', '127.0.0.1:3871', 'localhost:3871', '[fd7a::1]:3871',
    hostname().split('.')[0], 'probe-mac.tail0000.ts.net:3871']) {
    assert.equal(await request('/missing', { host }), 404, host);
  }
  for (const host of ['attacker.example', 'attacker.example:3871', '100.97.205.116.attacker.example', '']) {
    assert.equal(await request('/missing', { host }), 403, host);
  }
  assert.equal(await request('/missing', {}), 403, 'no Host header');
});

test('the server starts when node is given a symlinked path to it', async () => {
  const real = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const dir = await fs.mkdtemp(join(tmpdir(), 'phone-deck-'));
  try {
    const link = join(dir, 'server.mjs');
    await fs.symlink(real, link);
    const url = pathToFileURL(realpathSync(real)).href;
    assert.equal(isMain(link, url), true);
    assert.equal(isMain(real, url), true);
    assert.equal(isMain(fileURLToPath(import.meta.url), url), false);
    assert.equal(isMain(undefined, url), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('window titles and ranks preserve session, weekly, model, and spend ordering', () => {
  assert.deepEqual(['session', 'weekly', 'week:model', 'spend'].map(windowTitle),
    ['5-hour limit', 'Weekly · all models', 'Weekly · Model', 'Spend']);
  assert.deepEqual(['5h', '7d', 'model weekly', 'spend'].map(windowRank), [0, 1, 2, 3]);
  assert.equal(windowTitle('unknown-scope'), 'unknown-scope');
});
test('severity uses the 10 and 25 percent boundaries', () => {
  assert.deepEqual([null, 0, 10, 10.1, 25, 25.1].map(severity),
    ['unknown', 'critical', 'critical', 'warning', 'warning', 'healthy']);
});
test('hidden windows suppress unused Codex models and meaningless unknown windows', () => {
  const w = { scope: 'week:model', rank: 2, remaining: 100 };
  assert.equal(hidden(w, 'codex'), true);
  assert.equal(hidden({ ...w, remaining: null }, 'codex'), true);
  assert.equal(hidden({ ...w, remaining: 99 }, 'codex'), false);
  assert.equal(hidden(w, 'claude'), false);
  assert.equal(hidden({ scope: 'unknown', remaining: 100 }, 'claude'), true);
  assert.equal(hidden({ scope: 'spend', spend: true, spendText: '$1 of $5' }, 'claude'), false);
});
test('plan labels format subscription tiers without exposing metadata', () => {
  assert.equal(planLabel({ claudePlan: { subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' } }), 'Max (20x)');
  // Issue #799: Max 20x renamed Ultra.
  assert.equal(planLabel({ claudePlan: { rateLimitTier: 'default_claude_ultra' } }), 'Ultra');
  assert.equal(planLabel({ codexPlan: 'pro' }), 'Pro');
  assert.equal(planLabel({}), null);
});
test('sign-in state distinguishes idle expiry, repeated renewal failure, and duplicates', () => {
  assert.deepEqual(signInOf(account('a')), { state: 'ok', text: null });
  const expired = account('a', { authState: 'signin-required', signinReason: 'expired' });
  assert.equal(signInOf(expired).state, 'idle');
  assert.equal(signInOf({ ...expired, renew: { consecutiveFailures: 2 } }).state, 'needed');
  assert.equal(signInOf(account('a', { authState: 'duplicate-token' })).state, 'needed');
});
// ModelDeck renews no Claude sign-in from 1.1.33 on, but the time of its last
// renewal stays saved with the account, so it would sit on the card for good.
test('TRIPWIRE no-renewal-time-on-the-page: a saved renewal, or an older ModelDeck, puts no renewal time on a card', () => {
  const lastAttempt = { outcome: 'renewed', at: '2026-10-22T11:00:00.000Z' };
  const deck = buildDeck({ M5: machine('M5'), M1: machine('M1', [account('a', { renew: { lastAttempt }, metadata: { claudeRenewal: { lastAttempt } } })], [usage('a', 'weekly', 70)]) }, NOW);
  assert.doesNotMatch(JSON.stringify(deck), /renew|11:00:00/i);
  assert.doesNotMatch(page, /sign-in renewed|renewedAt/i);
});
test('a Claude card says what holds up its move off the proxy, without the email', () => {
  const email = 'other@example.invalid';
  assert.deepEqual(signInOf(account('a', { proxyMove: 'wrong-login', proxyMoveSignedInAs: email })), { state: 'needed', text: 'Signed in as someone else' });
  assert.deepEqual(signInOf(account('a', { proxyMove: 'waiting', authState: 'ok' })), { state: 'needed', text: "Claude can't connect here" });
  const waits = { proxyMove: 'signin' };
  assert.deepEqual(signInOf(account('a', waits)), { state: 'needed', text: 'Sign in needed' });
  assert.deepEqual(signInOf(account('a', { ...waits, authState: 'signin-required', signinReason: 'expired' })), { state: 'needed', text: 'Sign in needed' });
  assert.deepEqual(signInOf(account('a', { ...waits, authState: 'keychain-denied' })), { state: 'needed', text: 'Sign-in problem' });
  for (const proxyMove of ['moved', 'own-address', 'unreadable']) assert.equal(signInOf(account('a', { proxyMove })).state, 'ok');
});

// Injected spies never delegate to the live implementations blocked above.
const response = async (reader, url = '/api/deck', method = 'GET', host = 'localhost') => {
  const res = {
    status: 0, headers: {}, body: undefined,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; },
  };
  await handle({ method, url, headers: { host } }, res, reader);
  return res;
};
const fixtureReader = (env = { SOURCES: 'local' }, state) => {
  const now = Date.now();
  state ??= { accounts: [account('probe')], usage: [{
    ...usage('probe', 'week', 70), observedAt: new Date(now).toISOString(),
    resetsAt: new Date(now + 86_400_000).toISOString(),
  }] };
  const calls = { fetch: [], exec: [] };
  const reader = createDeckReader(env, {
    fetch: async (url, options) => {
      calls.fetch.push([url, options]);
      const path = new URL(url).pathname;
      assert.equal(new URL(url).origin, 'http://127.0.0.1:3867');
      assert.equal(options.method ?? 'GET', 'GET');
      assert.ok(['/api/state', '/api/usage/exhaustion-forecast', '/api/usage/history'].includes(path));
      return { ok: true, json: async () => path === '/api/state' ? state : path.endsWith('history') ? { rows: [] } : { accounts: [] } };
    },
    execFile: (...args) => { calls.exec.push(args); args.at(-1)(new Error('offline fixture')); },
  });
  return { reader, calls };
};

test('TRIPWIRE hub mode: zero SSH; only local daemon GETs', async () => {
  const { reader, calls } = fixtureReader({ SOURCES: 'local', MACHINE_LABEL: 'Pool Studio' });
  const res = await response(reader);
  assert.equal(res.status, 200);
  assert.equal(calls.exec.length, 0);
  assert.equal(calls.fetch.length, 3, 'state, forecast and weekly history');
  const deck = JSON.parse(res.body);
  assert.deepEqual(deck.sources.map((s) => s.name), ['Pool Studio']);
  assert.equal(deck.accounts.length, 1);
  assert.deepEqual(deck.accounts[0].feeds, ['Pool Studio']);
  assert.equal(deck.accounts[0].windows[0].source, 'Pool Studio');
});

test('status: cold build, allowlist, shared cache, HEAD, host and method guards, no CORS', async () => {
  const { reader, calls } = fixtureReader();
  const first = await response(reader, '/api/status');
  assert.equal(first.status, 200);
  const status = JSON.parse(first.body);
  assert.deepEqual(Object.keys(status), ['generatedAt', 'sources']);
  assert.deepEqual(Object.keys(status.sources[0]), ['name', 'ok', 'reachable', 'readAt']);
  assert.deepEqual(status.sources, [{ name: 'Studio', ok: true, reachable: true, readAt: status.sources[0].readAt }]);
  assert.ok(Number.isFinite(Date.parse(status.generatedAt)));
  assert.ok(Number.isFinite(Date.parse(status.sources[0].readAt)));
  assert.equal(calls.fetch.length, 3);
  const deckResponse = await response(reader);
  const deck = JSON.parse(deckResponse.body);
  assert.equal(status.generatedAt, deck.generatedAt);
  assert.equal(status.sources[0].readAt, deck.sources[0].readAt);
  assert.deepEqual(first.headers, deckResponse.headers);
  assert.equal(first.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(first.headers['Referrer-Policy'], 'no-referrer');
  assert.match(first.headers['Content-Security-Policy'], /connect-src 'self'/);
  assert.equal(first.headers['Cache-Control'], 'no-store');
  assert.ok(!Object.keys(first.headers).some((k) => k.toLowerCase().startsWith('access-control-')));
  const head = await response(reader, '/api/status', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body, undefined);
  assert.deepEqual(head.headers, first.headers);
  assert.deepEqual(JSON.parse((await response(reader, '/api/status')).body), status);
  assert.equal(calls.fetch.length, 3, 'status/deck/HEAD share the cached build');
  const post = await response(forbidden, '/api/status', 'POST');
  assert.equal(post.status, 405);
  assert.equal(post.headers.Allow, 'GET, HEAD');
  for (const method of ['GET', 'HEAD']) {
    assert.equal((await response(forbidden, '/api/status', method, 'attacker.example')).status, 403);
  }
});

test('MACHINE_LABEL: default, boundaries, safe characters, invalid values rejected before I/O', async () => {
  for (const name of ['S', 'Pool Studio-2', 'A '.repeat(12), 'Studio-Pool-Mac-M4-Pro', 'M1', 'M5', 'constructor']) {
    const { reader } = fixtureReader({ SOURCES: 'local', MACHINE_LABEL: name });
    assert.equal((await reader()).sources[0].name, name);
  }
  for (const name of ['', 'A'.repeat(25), 'Studio\n', '<Studio>', 'probe@example.invalid', 'a/b', 'a_b', 'Stúdio']) {
    assert.throws(() => createDeckReader({ SOURCES: 'local', MACHINE_LABEL: name }), /MACHINE_LABEL/);
  }
});

test('default mode retains both sources, remote reads and output', async () => {
  const { reader, calls } = fixtureReader({});
  const deck = await reader();
  assert.deepEqual(deck.sources.map((s) => s.name), ['M5', 'M1']);
  assert.equal(calls.exec.length, 2);
  assert.equal(calls.exec[0][0], 'ssh');
  assert.equal(deck.accounts.length, 1);
});

test('TRIPWIRE privacy: sensitive daemon fields cannot reach deck or status, including display text', async () => {
  const secrets = ['probe@example.invalid', '11111111-2222-4333-8444-555555555555',
    '/Users/probe/private/profile', 'sk-probe-placeholder-secret', 'abcdef0123456789'.repeat(4)];
  for (const secret of secrets) {
    const extra = { identity: secret, purpose: secret, profileRef: secret, notes: secret };
    const a = account(secret, { ...extra, label: secret, metadata: {
      ...extra, claudeAccountUuid: secret, claudePlan: { displayName: secret }, codexPlan: secret, plan: secret,
    } });
    const state = { ...extra, accounts: [a], usage: [
      { ...usage(secret, 'week', 70), ...extra, detail: extra },
      { ...usage(secret, `week:${secret}`, 60), ...extra },
    ] };
    const states = { M5: machine('M5', state.accounts, state.usage), M1: machine('M1') };
    states.M5.forecast = { ...extra, basisWindow: { label: secret }, estimateLabel: secret,
      accounts: [{ ...extra, accountId: secret, scope: 'week', status: 'forecast', dryAt: '2026-10-23T12:00:00Z' }] };
    const histories = new Map([[`M5:${secret}:2026-10-24T12:00:00.000Z`, { rows: [
      { ...extra, bucketStart: '2026-10-21T12:00:00Z', lastUsedPercent: 10 },
      { ...extra, bucketStart: '2026-10-22T11:00:00Z', lastUsedPercent: 20 },
    ] }]]);
    const pureDeck = buildDeck(states, NOW, { histories });
    assert.ok(pureDeck.accounts[0].history);
    assert.ok(pureDeck.accounts[0].forecast);
    const { reader } = fixtureReader({ SOURCES: 'local' }, state);
    for (const json of [JSON.stringify(pureDeck), (await response(reader)).body,
      (await response(reader, '/api/status')).body]) {
      assert.ok(!json.toLowerCase().includes(secret.toLowerCase()), `sensitive value leaked: ${secret}`);
      assert.doesNotMatch(json, /"(?:identity|metadata|purpose|profileRef|notes)"\s*:/);
    }
  }
});

const renderPlist = (env) => {
  const program = installer.match(/<<'NODE'\n([\s\S]*?)\nNODE/)[1];
  let output;
  vm.runInNewContext(program, {
    process: { argv: ['node', '-', '/fixture/deck', '/fixture/home'], env },
    console: { log: (s) => { output = s; } },
  });
  return output;
};
test('installer: optional source variables are XML-escaped; unset plist stays byte-identical', () => {
  const original = renderPlist({});
  assert.equal(createHash('sha256').update(original).digest('hex'), '60e3de41a7ed3b576059f33d43e3c40b5cdf2b6c8d3a8388cf70786721a430c5');
  const configured = renderPlist({ SOURCES: 'local', MACHINE_LABEL: 'Pool Studio' });
  assert.match(configured, /<key>SOURCES<\/key><string>local<\/string>/);
  assert.match(configured, /<key>MACHINE_LABEL<\/key><string>Pool Studio<\/string>/);
  assert.match(renderPlist({ MACHINE_LABEL: '<&"\'>' }), /&lt;&amp;&quot;&apos;&gt;/);
  assert.match(renderPlist({ SOURCES: '' }), /<key>SOURCES<\/key><string><\/string>/);
});

test('page: all three views and offline copy use the configured source label', () => {
  const context = vm.createContext({});
  vm.runInContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], context);
  const deck = buildDeck({ Studio: { ...machine('Studio'), ok: false, stateAt: 0 } }, NOW);
  context.deck = deck;
  context.now = NOW;
  for (const render of ['renderA', 'renderB', 'renderC']) {
    const html = vm.runInContext(`${render}(deck, now, 390)`, context);
    assert.match(html, /Studio/);
    assert.doesNotMatch(html, /the M[15]|other Mac/);
  }
  assert.doesNotMatch(page, /Reading the M5 and the M1/);
});

// index.html is read from disk for each visit, so an updated folder shows it
// while a 1.1.31 server still runs. That one lists accounts with no windows.
test('page: every view still draws from a 1.1.31 server that lists an account nobody reads', async () => {
  const deck = buildDeck({ Studio: machine('Studio', [account('a')], [usage('a', 'week', 70)]) }, NOW);
  const unread = (id) => ({ id, provider: 'grok', label: 'Old sign-in', reads: false, note: 'placeholder' });
  deck.accounts.push(unread('g1'), unread('g2'));
  for (const variant of ['A', 'B', 'C']) {
    const elements = {};
    const element = (id) => (elements[id] ??= { innerHTML: '', style: { setProperty() {} }, classList: { add() {}, remove() {} },
      addEventListener() {}, querySelectorAll: () => [] });
    const context = vm.createContext({
      document: { getElementById: element, addEventListener() {}, visibilityState: 'visible' },
      location: { href: `http://localhost/?variant=${variant}` }, history: { replaceState() {} }, URL,
      window: { innerWidth: 390, addEventListener() {} }, matchMedia: () => ({ matches: true }),
      localStorage: { getItem: () => null, setItem() {} }, setInterval() {}, setTimeout() {}, clearTimeout() {},
      fetch: async () => ({ ok: true, json: async () => structuredClone(deck) }),
    });
    vm.runInContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], context);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(elements.app.innerHTML, /Probe/, variant);
    assert.doesNotMatch(elements.app.innerHTML, /Old sign-in/, variant);
  }
});

test('default projection: serialized fixture remains byte-identical to the pre-hub server', () => {
  const states = {
    M5: machine('M5', [account('remote', { metadata: { plan: 'pro' }, proxyPool: 'member', proxyWeight: 3 })],
      [usage('remote', 'week', 70), usage('remote', '5h', 40)]),
    M1: machine('M1', [account('local')], [usage('local', 'week', 80)]),
  };
  const deck = buildDeck(states, NOW);
  for (const source of deck.sources) delete source.ok; // New status field; preserve every pre-hub field.
  // The pool left on purpose: put back the weight, in its old place, and the
  // three cards of pool sign-ins nobody read. Every other byte stays.
  // So did the time of ModelDeck's last sign-in renewal, null here.
  const [{ id, provider, label, color, plan, forecast, history, ...rest }] = deck.accounts;
  deck.accounts[0] = { id, provider, label, color, plan, weight: 3, ...rest, renewedAt: null, forecast, history };
  const unread = (key, name, text) => ({ id: key, provider: name, label: text, reads: false, note: 'Signed in to the M1 proxy pool. ModelDeck doesn’t read its usage yet.' });
  deck.accounts.push(unread('g1', 'grok', 'Grok'), unread('ag1', 'antigravity', 'Antigravity 1'), unread('ag2', 'antigravity', 'Antigravity 2'));
  const json = JSON.stringify(deck);
  // Captured from HEAD's server before this change, with exactly this fixture.
  assert.equal(createHash('sha256').update(json).digest('hex'), '27251b4acfd152f6462d20e528b7cfa05e82ed3a24d05a1ab978b1ac2ea4858b');
});


test('config: invalid SOURCES and orphan MACHINE_LABEL refuse before I/O', () => {
  for (const SOURCES of ['Local', 'local ', 'hub', '']) {
    assert.throws(() => createDeckReader({ SOURCES }), /SOURCES must be exactly local/);
  }
  for (const MACHINE_LABEL of ['Studio', '']) {
    assert.throws(() => createDeckReader({ MACHINE_LABEL }), /MACHINE_LABEL needs SOURCES=local/);
  }
});

test('http: intranet refused, own short hostname allowed', async () => {
  assert.equal(await request('/missing', { host: 'intranet' }), 403);
  assert.equal(await request('/missing', { host: hostname().split('.')[0].toUpperCase() }), 404);
  for (const host of ['[not-ip]', '999.999.999.999', '12345']) {
    assert.equal(await request('/missing', { host }), 403, host);
  }
});

test('privacy: token formats and private paths are redacted from display text', () => {
  const values = [
    'AbcDef0123456789_-'.repeat(2), 'AbcDef0123456789+/'.repeat(2) + '=',
    'q3ZtV9x_Lw2kRb7nHc4PdY8mEf1sJg6aUo0iTe5rWyN', 'Bearer short-secret', 'eyJhbGciOiJub25lIn0.eyJhIjoxfQ.signature',
    'ghp_example', 'gho_example', 'github_pat_example', 'xai-example', 'AIzaExample', 'ya29.example',
    'a1'.repeat(16), 'b2'.repeat(20),
    '/home/probe/profile', '~/profile', '/private/probe', '/Volumes/probe', '/var/probe',
    'probe%40example.invalid',
  ];
  for (const label of values) {
    const deck = buildDeck({ Studio: machine('Studio', [account('probe', { label })]) }, NOW);
    assert.equal(deck.accounts[0].label, '[redacted]', `format ${values.indexOf(label)}`);
  }
});

test('privacy: ordinary labels and display texts stay byte-identical', () => {
  for (const label of ['Business', 'Hobby Account', 'Side1971', 'Side Instead', 'HomeLab',
    'Demo AI', 'Studio AI', 'School', 'Personal Max', 'Weekly · all models',
    'Resets Sat 5:58 AM', '2026-10-30T12:34:56.000Z', '#aabbcc', 'five_hour', 'seven_day_opus',
    // Ordinary words the first redaction pass blanked (#787 re-check).
    'Aizawa', 'SK-Hynix', 'xAI-Grok', 'Task-sk-1', 'Bearer of bad news', 'Eyjafjallajokull',
    'seven_day_claude_design_artifacts', 'Studio-Pool-Mac-M4-Pro']) {
    assert.equal(buildDeck({ Studio: machine('Studio', [account('probe', { label })]) }, NOW).accounts[0].label, label);
  }
});

test('status: ok tracks latest state attempt while reachable and readAt retain last success', async (t) => {
  let now = NOW, fail = true;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'log', () => {});
  const reader = createDeckReader({ SOURCES: 'local' }, {
    fetch: async () => {
      if (fail) throw new Error('offline fixture');
      return { ok: true, json: async () => ({ accounts: [], usage: [] }) };
    },
  });
  const status = async () => JSON.parse((await response(reader, '/api/status')).body).sources[0];
  assert.deepEqual(await status(), { name: 'Studio', ok: false, reachable: false, readAt: null });
  fail = false; now += 60_001;
  const success = await status();
  assert.deepEqual(success, { name: 'Studio', ok: true, reachable: true, readAt: new Date(now).toISOString() });
  fail = true; now += 60_001;
  assert.deepEqual(await status(), { ...success, ok: false });
  now += DOWN_AFTER;
  assert.deepEqual(await status(), { ...success, ok: false, reachable: false });
});

test('logs: non-JSON response bodies never appear in either mode', async (t) => {
  const lines = [];
  t.mock.method(console, 'log', (...args) => lines.push(args.join(' ')));
  const body = 'PRIVATE_BODY';
  for (const env of [{ SOURCES: 'local' }, {}]) {
    const reader = createDeckReader(env, {
      fetch: async () => ({ ok: true, json: async () => JSON.parse(body) }),
      execFile: (...args) => args.at(-1)(null, body),
    });
    await reader();
  }
  assert.ok(lines.length >= 3);
  assert.ok(lines.every((line) => !line.includes(body)), 'response body leaked into log');
  assert.ok(lines.every((line) => /read failed$/.test(line)), 'failure message must be fixed');
});


test('http: ALLOWED_NAMES permits listed short names and rejects invalid lists', () => {
  assert.equal(hostAllowed('intranet'), false);
  assert.equal(hostAllowed('phone-alias:3871', ['phone-alias']), true);
  assert.equal(hostAllowed('intranet', ['phone-alias']), false);
  for (const ALLOWED_NAMES of ['a.b', 'a,b c', 'A', 'a,,b', ',a', 'a,', 'a\n', '<a>']) {
    assert.throws(() => createDeckReader({ ALLOWED_NAMES }), /ALLOWED_NAMES/);
  }
  assert.doesNotThrow(() => createDeckReader({ ALLOWED_NAMES: 'phone-alias,studio-2' }));
  assert.doesNotThrow(() => createDeckReader({ ALLOWED_NAMES: '' }));
});

// Execute only a sandbox copy: all service/network commands are replaced before
// bash sees it. plutil reads/writes fixture plists under the temporary HOME only.
async function installFixture(env, { installedEnv, twoMac = false } = {}) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'phone-deck-install-'));
  try {
    const agents = join(dir, 'Library/LaunchAgents');
    const plist = join(agents, 'ai.modeldeck.phone-deck.plist');
    const calls = join(dir, 'service-calls');
    await fs.mkdir(agents, { recursive: true });
    const previous = installedEnv === undefined ? null : renderPlist(installedEnv);
    if (previous !== null) await fs.writeFile(plist, previous);
    await fs.writeFile(join(dir, 'config.mjs'), configSource);
    const script = installer
      .replace('NODE=/opt/homebrew/bin/node', `NODE='${process.execPath}'`)
      .replace(/serve_hint\(\) \{[\s\S]*?\n\}/, 'serve_hint() { :; }')
      .replaceAll('/bin/launchctl', 'fixture_launchctl')
      .replaceAll('/usr/sbin/lsof', 'fixture_lsof');
    assert.doesNotMatch(script, /\/bin\/launchctl|\/usr\/sbin\/lsof|\$tailscale/);
    const stubs = `fixture_launchctl() { printf '%s\\n' "$*" >> "$HOME/service-calls"; [[ "$1" != print ]]; }
fixture_lsof() { :; }
`;
    const path = join(dir, 'launch-agent.sh');
    await fs.writeFile(path, stubs + script);
    let output, code = 0;
    try {
      output = childProcess.execFileSync('/bin/bash', [path, 'install', ...(twoMac ? ['--two-mac'] : [])], {
        env: { PATH: '/usr/bin:/bin', HOME: dir, ...env }, encoding: 'utf8', stdio: 'pipe',
      });
    } catch (error) {
      code = error.status;
      output = String(error.stdout) + String(error.stderr);
    }
    const read = (path) => { try { return readFileSync(path, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
    return { code, output, plist: read(plist), calls: read(calls), previous };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('installer: reinstall preserves hub settings and ALLOWED_NAMES with notice', { skip: MACOS_ONLY }, async () => {
  const result = await installFixture({}, { installedEnv: { SOURCES: 'local', MACHINE_LABEL: 'Pool Studio', ALLOWED_NAMES: 'phone-alias,studio-2' } });
  assert.equal(result.code, 0, result.output);
  for (const [key, value] of Object.entries({ SOURCES: 'local', MACHINE_LABEL: 'Pool Studio', ALLOWED_NAMES: 'phone-alias,studio-2' })) {
    assert.ok(result.plist.includes(`<key>${key}</key><string>${value}</string>`), key);
    assert.match(result.output, new RegExp(`Preserving ${key} from installed plist`));
  }
});

test('installer: explicit overrides win and --two-mac alone clears carried hub mode', { skip: MACOS_ONLY }, async () => {
  const installedEnv = { SOURCES: 'local', MACHINE_LABEL: 'Old Studio', ALLOWED_NAMES: 'old-alias' };
  const override = await installFixture({ MACHINE_LABEL: 'New Studio', ALLOWED_NAMES: 'new-alias' }, { installedEnv });
  assert.equal(override.code, 0, override.output);
  assert.match(override.plist, /<key>MACHINE_LABEL<\/key><string>New Studio<\/string>/);
  assert.match(override.plist, /<key>ALLOWED_NAMES<\/key><string>new-alias<\/string>/);
  const reset = await installFixture({}, { installedEnv, twoMac: true });
  assert.equal(reset.code, 0, reset.output);
  assert.doesNotMatch(reset.plist, /<key>(SOURCES|MACHINE_LABEL)<\/key>/);
  assert.match(reset.plist, /<key>ALLOWED_NAMES<\/key><string>old-alias<\/string>/);
  const clearedNames = await installFixture({ ALLOWED_NAMES: '' }, { installedEnv });
  assert.equal(clearedNames.code, 0, clearedNames.output);
  assert.match(clearedNames.plist, /<key>ALLOWED_NAMES<\/key><string><\/string>/);
});

test('installer: invalid config refuses before plist or service changes', { skip: MACOS_ONLY }, async () => {
  for (const [env, reason] of [
    ...['Local', 'local ', 'hub', ''].map((SOURCES) => [{ SOURCES }, /SOURCES must be exactly local/]),
    [{ MACHINE_LABEL: 'Studio' }, /MACHINE_LABEL needs SOURCES=local/],
    [{ SOURCES: 'local', MACHINE_LABEL: '<Studio>' }, /MACHINE_LABEL must be/],
    [{ ALLOWED_NAMES: 'bad.name' }, /ALLOWED_NAMES/],
  ]) {
    const result = await installFixture(env);
    assert.notEqual(result.code, 0, 'invalid config installed');
    assert.match(result.output, reason);
    assert.equal(result.plist, null);
    assert.equal(result.calls, null);
  }
  const invalid = { SOURCES: 'hub' };
  const result = await installFixture({}, { installedEnv: invalid });
  assert.notEqual(result.code, 0);
  assert.match(result.output, /SOURCES must be exactly local/);
  assert.equal(result.plist, result.previous);
  assert.equal(result.calls, null);
});

test('docs: hub cutover command, Studio address, read modes and status contract', () => {
  const hub = readme.split('## Run for one computer (hub mode)')[1].split('## Open on')[0];
  assert.match(hub, /tailscale serve --bg --tcp=3871 tcp:\/\/127\.0\.0\.1:3871/);
  assert.match(hub, /Tim.s OK at cutover/);
  assert.match(hub, /never use[\s\S]*Funnel/);
  assert.match(hub, /Studio.s tailnet address/);
  assert.match(hub, /`ok`/);
  assert.doesNotMatch(readme, /Mac app can fetch it natively/);
  const reads = readme.split('## What it reads')[1].split('## Stop')[0];
  assert.match(reads, /Hub mode/);
  assert.match(reads, /Two-Mac mode/);
  assert.match(readme, /--two-mac/);
});

// #809: a scratch hub page reads a daemon on another loopback port.
import { validateConfig as validateDeckConfig } from './config.mjs';
test('config: DAEMON_PORT defaults to 3867 and accepts only a port number', () => {
  assert.equal(validateDeckConfig({}).daemonPort, 3867);
  assert.equal(validateDeckConfig({ DAEMON_PORT: '13867' }).daemonPort, 13867);
  for (const DAEMON_PORT of ['', '0', '65536', '3867x', ' 3867', '-1']) {
    assert.throws(() => validateDeckConfig({ DAEMON_PORT }), /DAEMON_PORT must be a port number/, DAEMON_PORT);
  }
});

// CodeRabbit on #814: the reader reads the daemon on the port from its own
// settings, not the server process's.
test('reader: DAEMON_PORT from its settings picks the daemon it reads', async () => {
  const origins = new Set();
  const reader = createDeckReader({ SOURCES: 'local', DAEMON_PORT: '13867' }, {
    fetch: async (url) => {
      origins.add(new URL(url).origin);
      const path = new URL(url).pathname;
      return { ok: true, json: async () => (path === '/api/state' ? { accounts: [], usage: [] } : path.endsWith('history') ? { rows: [] } : { accounts: [] }) };
    },
    execFile: (...args) => args.at(-1)(new Error('offline fixture')),
  });
  assert.equal((await response(reader)).status, 200);
  assert.deepEqual([...origins], ['http://127.0.0.1:13867']);
});

// Codex review of #814: the Mac installer keeps DAEMON_PORT, like the other
// optional settings, across installs.
test('installer: DAEMON_PORT is written and preserved', { skip: MACOS_ONLY }, async () => {
  const fresh = await installFixture({ SOURCES: 'local', DAEMON_PORT: '13867' });
  assert.equal(fresh.code, 0, fresh.output);
  assert.match(fresh.plist, /<key>DAEMON_PORT<\/key><string>13867<\/string>/);
  const again = await installFixture({}, { installedEnv: { SOURCES: 'local', DAEMON_PORT: '13867' } });
  assert.equal(again.code, 0, again.output);
  assert.match(again.plist, /<key>DAEMON_PORT<\/key><string>13867<\/string>/);
  const bad = await installFixture({ DAEMON_PORT: 'x' });
  assert.notEqual(bad.code, 0);
  assert.equal(bad.plist, null);
  // CodeRabbit on #814: leaving hub mode drops a carried scratch port; an
  // explicit one still applies.
  const twoMac = await installFixture({}, { installedEnv: { SOURCES: 'local', DAEMON_PORT: '13867' }, twoMac: true });
  assert.equal(twoMac.code, 0, twoMac.output);
  assert.doesNotMatch(twoMac.plist, /DAEMON_PORT/);
  const explicit = await installFixture({ DAEMON_PORT: '13868' }, { installedEnv: { SOURCES: 'local', DAEMON_PORT: '13867' }, twoMac: true });
  assert.match(explicit.plist, /<key>DAEMON_PORT<\/key><string>13868<\/string>/);
});

// ---------- #834: several machines and direct sign-in readings ----------

const UUID = 'aaaaaaaa-0000-4000-8000-000000000001';
const directOut = (folder, readings, health = {}) => ({
  v: 1, readAt: new Date(NOW).toISOString(),
  folders: [{ folder, accountUuid: UUID, plan: 'Ultra', rateLimitTier: 'default_claude_max_20x' }],
  readings: readings.map(([usedPercent, ageMs]) => ({
    folder, entry: `claude-${folder}`, source: 't3', scope: 'weekly', usedPercent,
    resetsAt: '2026-10-24T12:00:00.000Z', status: 'allowed', observedAt: new Date(NOW - ageMs).toISOString(),
  })),
  health: { t3Logs: true, t3Entries: 1, conversationsLastDay: 1, withoutReadingLastDay: 0, formatWarning: false, ...health },
});
const listedMachine = (name, state, direct, extra = {}) => ({
  name, listed: true, remote: name !== 'Studio', ok: true, stateAt: NOW, directOk: true, direct,
  state: withDirect(state, direct), forecast: null, ...extra,
});

test('config: MACHINES lists named machines and refuses unsafe or mixed settings', () => {
  assert.doesNotThrow(() => createDeckReader({ MACHINES: 'Studio=local,Linux=linux,M5=m5,M1=tim-m1-worker' }));
  for (const MACHINES of ['Studio', 'Studio=local,Other=local', 'A=local,A=linux', 'X=bad host', 'Y=-oProxyCommand=x', "Z=host'x", 'Studio=local,']) {
    assert.throws(() => createDeckReader({ MACHINES }), /MACHINES/, MACHINES);
  }
  assert.throws(() => createDeckReader({ MACHINES: 'Studio=local', SOURCES: 'local' }), /cannot be combined/);
  assert.throws(() => createDeckReader({ MACHINES: 'Studio=local', MACHINE_LABEL: 'Studio' }), /cannot be combined/);
});

test('direct: a folder feeds the daemon account with the same uuid and counts as signed in', () => {
  const state = { accounts: [account('d1', { label: 'Model Deck', authState: 'signin-required', metadata: { claudeAccountUuid: UUID } })], usage: [] };
  const merged = withDirect(state, directOut('modeldeck', [[1, 0]]));
  assert.equal(merged.accounts.length, 1);
  assert.equal(merged.accounts[0].directFolder, true);
  assert.deepEqual(signInOf(merged.accounts[0]), { state: 'ok', text: null });
  assert.deepEqual(merged.usage.map((u) => [u.accountId, u.scope, u.usedPercent, u.via]), [['d1', 'weekly', 1, 'T3']]);
  assert.equal(withDirect(state, null), state, 'no direct read leaves the daemon state as it was');
});

test('TRIPWIRE one-card-per-account: a daemon account with no id yet takes its same-named folder, never a second empty card', () => {
  const studio = { accounts: [account('d1', { label: 'Click AI' })], usage: [] };
  const deck = buildDeck({
    Studio: listedMachine('Studio', studio, directOut('clickai', [])),
    Linux: listedMachine('Linux', { accounts: [], usage: [] }, directOut('clickai', [[4, 0]])),
  }, NOW);
  assert.deepEqual(deck.accounts.map((a) => [a.label, a.windows[0].remaining]), [['Click AI', 96]]);
  const known = { accounts: [account('d1', { label: 'Click AI', metadata: { claudeAccountUuid: 'other' } })], usage: [] };
  assert.equal(withDirect(known, directOut('clickai', [])).accounts.length, 2, 'a known different id still keeps them apart');
});

test('direct: a folder no daemon knows becomes its own account, named after the folder', () => {
  const merged = withDirect({ accounts: [], usage: [] }, directOut('probe', [[10, 0]]));
  assert.deepEqual(merged.accounts.map((a) => [a.id, a.label, a.directFolder]), [['direct:probe', 'probe', true]]);
  assert.equal(planLabel(merged.accounts[0].metadata), 'Ultra');
});

test('deck: Studio labels, Linux readings; one card, no sign-in warning, source and age shown', () => {
  const studio = { accounts: [account('s1', { label: 'Probe Account', authState: 'signin-required', metadata: { claudeAccountUuid: UUID } })], usage: [] };
  const machines = {
    Studio: listedMachine('Studio', studio, { ...directOut('probe', []), folders: [] }),
    Linux: listedMachine('Linux', { accounts: [], usage: [] }, directOut('probe', [[8, 3_600_000], [9, 1_800_000], [10, 600_000]])),
  };
  const deck = buildDeck(machines, NOW);
  assert.equal(deck.accounts.length, 1);
  const card = deck.accounts[0];
  assert.equal(card.label, 'Probe Account');
  assert.equal(card.signIn, null);
  assert.deepEqual(card.windows.map((w) => [w.title, w.remaining, w.source]), [['Weekly · all models', 90, 'Linux · T3']]);
  assert.deepEqual(card.feeds, ['Linux · T3']);
  assert.equal(card.direct, true, 'the page shows this card’s age even when fresh');
  assert.equal(card.newestObservedAt, new Date(NOW - 600_000).toISOString());
  assert.deepEqual(deck.sources.map((s) => [s.name, s.warning]), [['Studio', null], ['Linux', null]]);
});

test('deck: a direct weekly draws its history from its own readings on every machine', () => {
  const machines = {
    Studio: listedMachine('Studio', { accounts: [], usage: [] }, directOut('probe', [[5, 20 * 3_600_000]])),
    Linux: listedMachine('Linux', { accounts: [], usage: [] }, directOut('probe', [[8, 3_600_000], [10, 600_000]])),
  };
  const built = mergeAccounts(machines);
  assert.equal(built.length, 1, 'same uuid on two machines is one account');
  const deck = buildDeck(machines, NOW);
  assert.deepEqual(deck.accounts[0].history.points.map(([, r]) => r), [95, 92, 90, 90]);
});

test('deck: the newest reading wins between the daemon probe and a direct reading', () => {
  const studio = { accounts: [account('s1', { metadata: { claudeAccountUuid: UUID } })], usage: [usage('s1', 'weekly', 85, 0)] };
  const machines = { Studio: listedMachine('Studio', studio, directOut('modeldeck', [[10, 60_000]])) };
  const card = buildDeck(machines, NOW).accounts[0];
  assert.deepEqual(card.windows.map((w) => [w.remaining, w.source]), [[85, 'Studio']]);
  assert.equal('direct' in card, false);
});

test('TRIPWIRE direct warnings: reader failure and the T3 log-format warning reach the page', () => {
  assert.equal(directWarning(listedMachine('Linux', { accounts: [], usage: [] }, directOut('x', []))), null);
  assert.match(directWarning(listedMachine('Linux', { accounts: [], usage: [] }, null, { directOk: false })), /Couldn’t read its Claude sign-ins/);
  assert.match(directWarning(listedMachine('Linux', { accounts: [], usage: [] }, directOut('x', [], { formatWarning: true }))), /T3 update may have changed its log/);
  assert.equal(directWarning({ ...machine('M1'), listed: false }), null, 'other modes have no direct reader');
  assert.equal('warning' in buildDeck({ M5: machine('M5'), M1: machine('M1') }, NOW).sources[0], false, 'other modes keep their JSON shape');
});

test('reader: listed machines read daemons and direct sign-ins; the reader goes over SSH on stdin', async (t) => {
  t.mock.method(console, 'log', () => {});
  const execs = [];
  const studioState = { accounts: [account('s1', { label: 'Probe Account', authState: 'signin-required', metadata: { claudeAccountUuid: UUID } })], usage: [] };
  const reader = createDeckReader({ MACHINES: 'Studio=local,Linux=linux', DIRECT_NO_CACHE: '1' }, {
    fetch: async (url) => {
      const path = new URL(url).pathname;
      return { ok: true, json: async () => path === '/api/state' ? studioState : { accounts: [] } };
    },
    readDirectLocal: () => ({ ...directOut('probe', []), folders: [] }),
    readerSource: async () => 'READER SOURCE',
    execFile: (cmd, args, options, callback) => {
      const stdin = { data: null, on(event, fn) { if (event === 'error') this.onError = fn; }, end(d) { this.data = d; } };
      execs.push({ cmd, args, stdin });
      const remote = args.at(-1);
      // The Linux daemon is down; its direct reader answers.
      if (remote.startsWith('curl')) setImmediate(() => callback(new Error('down')));
      else setImmediate(() => callback(null, JSON.stringify(directOut('probe', [[10, 0]]))));
      return { stdin };
    },
  });
  const deck = await reader();
  const direct = execs.find((e) => !e.args.at(-1).startsWith('curl'));
  assert.equal(direct.cmd, 'ssh');
  assert.deepEqual(direct.args.slice(0, 5), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', 'linux']);
  assert.match(direct.args.at(-1), /^MD_DIRECT_READER_MAIN=1 MD_DIRECT_CODEX=1 MD_DIRECT_NO_CACHE=1 PATH=.* node --input-type=module$/);
  assert.equal(direct.stdin.data, 'READER SOURCE');
  assert.equal(typeof direct.stdin.onError, 'function', 'a remote that closes early (EPIPE) must not crash the page');
  assert.ok(execs.every((e) => e.args[4] === 'linux'), 'only the listed host is contacted');
  assert.deepEqual(deck.sources.map((s) => [s.name, s.ok, s.warning]), [['Studio', true, null], ['Linux', true, null]]);
  assert.deepEqual(deck.accounts.map((a) => [a.label, a.signIn, a.windows[0]?.source]), [['Probe Account', null, 'Linux · T3']]);
});

test('deck: daemon and direct names for the same window merge, and the newer one wins either way (#834 review)', () => {
  const studio = (age) => ({ accounts: [account('s1', { metadata: { claudeAccountUuid: UUID } })], usage: [usage('s1', 'week', 85, age)] });
  const newerDirect = buildDeck({ Studio: listedMachine('Studio', studio(600_000), directOut('modeldeck', [[10, 60_000]])) }, NOW).accounts[0];
  assert.deepEqual(newerDirect.windows.map((w) => [w.title, w.remaining, w.source]), [['Weekly · all models', 90, 'Studio · T3']]);
  const newerDaemon = buildDeck({ Studio: listedMachine('Studio', studio(0), directOut('modeldeck', [[10, 60_000]])) }, NOW).accounts[0];
  assert.deepEqual(newerDaemon.windows.map((w) => [w.title, w.remaining, w.source]), [['Weekly · all models', 85, 'Studio']]);
  const perModel = { accounts: [account('s1', { metadata: { claudeAccountUuid: UUID } })], usage: [usage('s1', 'Fable weekly', 70)] };
  const both = buildDeck({ Studio: listedMachine('Studio', perModel, directOut('modeldeck', [[10, 60_000]])) }, NOW).accounts[0];
  assert.deepEqual(both.windows.map((w) => w.title), ['Weekly · all models', 'Weekly · Fable'], 'per-model weeklies stay separate');
});

test('installer: choosing MACHINES drops saved hub settings, and choosing the hub drops saved MACHINES (#834 review)', { skip: MACOS_ONLY }, async () => {
  const toList = await installFixture({ MACHINES: 'Studio=local,Linux box=linux' }, { installedEnv: { SOURCES: 'local', MACHINE_LABEL: 'Studio', ALLOWED_NAMES: 'alias' } });
  assert.equal(toList.code, 0, toList.output);
  assert.match(toList.plist, /<key>MACHINES<\/key><string>Studio=local,Linux box=linux<\/string>/);
  assert.doesNotMatch(toList.plist, /<key>(SOURCES|MACHINE_LABEL)<\/key>/);
  assert.match(toList.plist, /<key>ALLOWED_NAMES<\/key><string>alias<\/string>/);
  const toHub = await installFixture({ SOURCES: 'local' }, { installedEnv: { MACHINES: 'Studio=local' } });
  assert.equal(toHub.code, 0, toHub.output);
  assert.doesNotMatch(toHub.plist, /<key>MACHINES<\/key>/);
  const same = await installFixture({}, { installedEnv: { MACHINES: 'Studio=local,M5=m5' } });
  assert.equal(same.code, 0, same.output);
  assert.match(same.plist, /<key>MACHINES<\/key><string>Studio=local,M5=m5<\/string>/);
  const reset = await installFixture({}, { installedEnv: { MACHINES: 'Studio=local' }, twoMac: true });
  assert.equal(reset.code, 0, reset.output);
  assert.doesNotMatch(reset.plist, /<key>MACHINES<\/key>/);
});

test('reader: a failed direct read keeps the last direct card and warns while the daemon answers (#834 review)', async (t) => {
  let now = NOW;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'log', () => {});
  let fail = false;
  const reader = createDeckReader({ MACHINES: 'Studio=local' }, {
    fetch: async (url) => ({ ok: true, json: async () => (new URL(url).pathname === '/api/state' ? { accounts: [], usage: [] } : { accounts: [] }) }),
    readDirectLocal: () => {
      if (fail) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return directOut('probe', [[10, 60_000]]);
    },
  });
  const first = await reader();
  assert.deepEqual(first.accounts.map((a) => [a.label, a.windows[0].remaining]), [['probe', 90]]);
  assert.equal(first.sources[0].warning, null);
  fail = true; now += 60_001;
  const second = await reader();
  assert.deepEqual(second.accounts.map((a) => [a.label, a.windows[0].remaining]), [['probe', 90]], 'the card stays');
  assert.equal(second.sources[0].ok, true, 'the daemon still answers');
  assert.match(second.sources[0].warning, /Couldn’t read its Claude sign-ins/);
});

// The Studio, 2026-11-19: its daemon reads this page (poolHubUrl) and returns
// the page's readings as 'pool-hub' rows. The page read them back and every
// card said "· Studio" for numbers that came from the M5. They are skipped.
test('TRIPWIRE the page skips readings a daemon took from this page, so the source machine keeps its name', () => {
  const echo = { ...usage('s1', 'weekly', 63), source: 'pool-hub', hubSource: 'M5' };
  const deck = buildDeck({
    Studio: { ...machine('Studio', [account('s1', { metadata: { claudeAccountUuid: 'uuid-x' } })], [echo]), remote: false },
    M5: machine('M5', [account('m1', { metadata: { claudeAccountUuid: 'uuid-x' } })], [usage('m1', 'weekly', 63)]),
  }, NOW);
  assert.deepEqual(deck.accounts.map((a) => a.windows.map((w) => [w.title, w.remaining, w.source])), [[['Weekly · all models', 63, 'M5']]]);
});

// #856: the Mini's agents user answers the daemon read with another user's
// daemon on the shared loopback port. A "host/direct" entry reads only that
// machine's direct sign-ins, so no stale foreign card or "Sign in needed" row.
test('TRIPWIRE a direct-only machine is never asked for a daemon state', async (t) => {
  t.mock.method(console, 'log', () => {});
  assert.throws(() => createDeckReader({ MACHINES: 'Studio=local/direct' }), /MACHINES/);
  const remoteCommands = [];
  const studioState = { accounts: [account('s1', { label: 'Probe Account', authState: 'signin-required', metadata: { claudeAccountUuid: UUID } })], usage: [] };
  const agentsDirect = {
    v: 1, readAt: new Date(NOW).toISOString(),
    folders: [{ folder: 'claude-insight-agents', accountUuid: UUID, plan: 'Max', rateLimitTier: null }],
    readings: [{ folder: 'claude-insight-agents', accountUuid: UUID, entry: null, source: 'terminal', scope: 'weekly', usedPercent: 30,
      resetsAt: '2026-10-24T12:00:00.000Z', status: null, observedAt: new Date(NOW - 60_000).toISOString() }],
    health: { t3Logs: false, t3Entries: 0, conversationsLastDay: 0, withoutReadingLastDay: 0, formatWarning: false },
  };
  const reader = createDeckReader({ MACHINES: 'Studio=local,Mini agents=mini-agents/direct', DIRECT_NO_CACHE: '1' }, {
    fetch: async (url) => ({ ok: true, json: async () => (new URL(url).pathname === '/api/state' ? studioState : { accounts: [] }) }),
    readDirectLocal: () => ({ ...directOut('probe', []), folders: [] }),
    readerSource: async () => 'READER SOURCE',
    execFile: (cmd, args, options, callback) => {
      const remote = args.at(-1);
      remoteCommands.push(remote);
      const stdin = { on() {}, end() {} };
      // A daemon read here would return the Mini's other user's state.
      if (remote.startsWith('curl')) setImmediate(() => callback(null, JSON.stringify({ accounts: [account('x', { label: 'ClickAI Skills', authState: 'signin-required' })], usage: [] })));
      else setImmediate(() => callback(null, JSON.stringify(agentsDirect)));
      return { stdin };
    },
  });
  const deck = await reader();
  assert.equal(remoteCommands.filter((c) => c.startsWith('curl')).length, 0, 'no daemon read on the direct-only machine');
  assert.equal(remoteCommands.some((c) => c.includes('MD_DIRECT_CODEX')), false, 'another user\'s home is read for Claude only (#871)');
  assert.deepEqual(deck.accounts.filter((a) => a.provider === 'claude').map((a) => a.label), ['Probe Account'], 'no foreign card');
  const card = deck.accounts[0];
  assert.deepEqual(card.windows.map((w) => [w.title, w.remaining, w.source]), [['Weekly · all models', 70, 'Mini agents · Terminal']]);
  assert.deepEqual(card.machines.map((m) => [m.name, m.signIn]), [['Studio', 'needed'], ['Mini agents', 'ok']]);
  assert.equal(card.signIn, null);
});

// #859 TRIPWIRE page-keeps-team-seat-apart: Tim's personal Insight plan and his
// seat on Insight's Team plan share one email and account id. The Team folder
// is its own card, and its match tags never pair with a personal-plan account.
test('TRIPWIRE page-keeps-team-seat-apart: a Team seat with the same account id is its own card', async () => {
  const { claudeUsageTags } = await import('../../src/pool-member-tag.mjs');
  const studio = { accounts: [account('s1', { label: 'Insight', identity: 'tim@example.invalid', metadata: { claudeAccountUuid: UUID } })], usage: [] };
  const direct = {
    v: 1, readAt: new Date(NOW).toISOString(),
    folders: [
      { folder: 'insight', accountUuid: UUID, organizationUuid: 'org-personal', team: false, plan: 'Ultra', rateLimitTier: null },
      { folder: 'insight-team', accountUuid: UUID, organizationUuid: 'org-team', team: true, plan: null, rateLimitTier: null },
    ],
    readings: [
      { folder: 'insight', accountUuid: UUID, organizationUuid: 'org-personal', entry: 'claude-insight', source: 't3', scope: 'weekly', usedPercent: 10, resetsAt: '2026-10-24T12:00:00.000Z', status: 'allowed', observedAt: new Date(NOW - 60_000).toISOString() },
      { folder: 'insight-team', accountUuid: UUID, organizationUuid: 'org-team', entry: 'claude-insight-team', source: 't3', scope: 'weekly', usedPercent: 70, resetsAt: '2026-10-25T12:00:00.000Z', status: 'allowed', observedAt: new Date(NOW - 60_000).toISOString() },
    ],
    health: { t3Logs: true, t3Entries: 2, conversationsLastDay: 2, withoutReadingLastDay: 0, formatWarning: false },
  };
  const deck = buildDeck({ Studio: listedMachine('Studio', studio, direct) }, NOW);
  const cards = deck.accounts.filter((a) => a.provider === 'claude').map((a) => [a.label, a.windows.map((w) => [w.remaining, w.source])]);
  assert.deepEqual(cards.sort(), [['Insight', [[90, 'Studio · T3']]], ['insight-team', [[30, 'Studio · T3']]]]);
  // Another Mac's personal Insight account matches the personal card only.
  const personalTags = new Set(claudeUsageTags('tim@example.invalid', UUID));
  const owners = deck.hubUsage.accounts.filter((a) => a.matches.some((tag) => personalTags.has(tag)));
  assert.deepEqual(owners.map((a) => a.windows[0].usedPercent), [10]);
});

// #859 review: with no ModelDeck accounts, a Team folder listed first must not
// absorb the personal folder; and across machines a personal account with no
// account id must not join a Team card by its label.
test('a Team card never absorbs a personal account, by account id or by label', () => {
  const folder = (name, org, team) => ({ folder: name, accountUuid: UUID, organizationUuid: org, team, plan: null, rateLimitTier: null });
  const reading = (name, org, used) => ({ folder: name, accountUuid: UUID, organizationUuid: org, entry: `claude-${name}`, source: 't3', scope: 'weekly', usedPercent: used, resetsAt: '2026-10-24T12:00:00.000Z', status: 'allowed', observedAt: new Date(NOW - 60_000).toISOString() });
  const direct = { v: 1, readAt: new Date(NOW).toISOString(), folders: [folder('a-team', 'org-team', true), folder('z-personal', 'org-personal', false)],
    readings: [reading('a-team', 'org-team', 70), reading('z-personal', 'org-personal', 10)], health: { t3Logs: true, t3Entries: 2, conversationsLastDay: 2, withoutReadingLastDay: 0, formatWarning: false } };
  const lone = buildDeck({ Studio: listedMachine('Studio', { accounts: [], usage: [] }, direct) }, NOW);
  assert.deepEqual(lone.accounts.map((a) => [a.label, a.windows.map((w) => w.remaining)]).sort(), [['a-team', [30]], ['z-personal', [90]]]);
  const teamOnly = { ...direct, folders: [folder('insight', 'org-team', true)], readings: [reading('insight', 'org-team', 70)] };
  const cross = buildDeck({
    Studio: listedMachine('Studio', { accounts: [], usage: [] }, teamOnly),
    M5: machine('M5', [account('m1', { label: 'Insight' })], [usage('m1', 'weekly', 95)]),
  }, NOW);
  assert.deepEqual(cross.accounts.map((a) => [a.label, a.windows.map((w) => w.remaining)]).sort(), [['Insight', [95]], ['insight', [30]]]);
});

// #864 TRIPWIRE page-drops-left-behind-windows: the token check is off, so the
// per-model Fable weekly keeps Thursday's reading while the all-models weekly
// comes fresh from T3. The old window must not sit on the card as if current;
// a card whose windows are all old keeps them (its age line says so).
test('TRIPWIRE page-drops-left-behind-windows: a window far older than the card\'s newest is left off', () => {
  const fresh = { accounts: [account('s1', { metadata: { claudeAccountUuid: UUID } })], usage: [usage('s1', 'Fable weekly', 9, 17 * 3_600_000)] };
  const card = buildDeck({ Studio: listedMachine('Studio', fresh, directOut('probe', [[20, 60_000]])) }, NOW).accounts[0];
  assert.deepEqual(card.windows.map((w) => w.title), ['Weekly · all models']);
  const allOld = { accounts: [account('s1')], usage: [usage('s1', 'weekly', 63, 17 * 3_600_000), usage('s1', 'Fable weekly', 52, 24 * 3_600_000)] };
  const old = buildDeck({ Studio: listedMachine('Studio', allOld, null) }, NOW).accounts[0];
  assert.deepEqual(old.windows.map((w) => w.title), ['Weekly · all models', 'Weekly · Fable']);
});

// TRIPWIRE confirmed-fable-wins: T3's log names its second weekly window by no
// model, so it shows as "unconfirmed". Once Claude Code itself has named the Fable
// week, on any machine, a newer log line must not bring that mark back.
test('TRIPWIRE confirmed-fable-wins: a newer unconfirmed Fable never replaces a confirmed one that is still shown', () => {
  const HOUR = 3_600_000;
  const direct = (rows) => ({ ...directOut('probe', []), readings: rows.map(([scope, usedPercent, ageMs, unconfirmed, resetsAt = '2026-10-24T12:00:00.000Z']) => ({
    folder: 'probe', entry: 'claude-probe', source: unconfirmed ? 't3' : 'claude-code', scope, usedPercent, ...(unconfirmed ? { unconfirmed } : {}),
    resetsAt, status: null, observedAt: new Date(NOW - ageMs).toISOString(),
  })) });
  const fable = (here, there = []) => {
    const [card] = buildDeck({
      Studio: listedMachine('Studio', { accounts: [], usage: [] }, direct(here)),
      Linux: listedMachine('Linux', { accounts: [], usage: [] }, direct(there)),
    }, NOW).accounts;
    const w = card.windows.find((x) => x.title === 'Weekly · Fable');
    return w && [w.remaining, w.unconfirmed ?? false, w.source];
  };
  assert.deepEqual(fable([['Fable weekly', 30, 60_000], ['Fable weekly', 33, 0, true]]), [70, false, 'Studio · Claude Code']);
  assert.deepEqual(fable([['Fable weekly', 30, 60_000]], [['Fable weekly', 33, 0, true]]), [70, false, 'Studio · Claude Code'], 'also from another machine');
  assert.deepEqual(fable([['Fable weekly', 30, 5 * HOUR], ['weekly', 40, 0], ['Fable weekly', 33, 0, true]]), [70, false, 'Studio · Claude Code']);
  assert.deepEqual(fable([['weekly', 40, 0], ['Fable weekly', 33, 0, true]]), [67, true, 'Studio · T3'], 'alone it shows, marked');
  // The 6-hour rule leaves the old confirmed one off the card; the row must not vanish with it.
  assert.deepEqual(fable([['Fable weekly', 30, 7 * HOUR], ['weekly', 40, 0], ['Fable weekly', 33, 2 * HOUR, true]]), [67, true, 'Studio · T3']);
  // A week that ended says nothing about the new one, whichever is read first.
  const ended = ['Fable weekly', 90, HOUR, undefined, new Date(NOW - HOUR / 2).toISOString()];
  assert.deepEqual(fable([ended, ['Fable weekly', 1, 0, true]]), [99, true, 'Studio · T3']);
  assert.deepEqual(fable([['Fable weekly', 1, 0, true], ended]), [99, true, 'Studio · T3']);
  assert.deepEqual(fable([ended, ['Fable weekly', 80, 2 * HOUR]]), [10, false, 'Studio · Claude Code'], 'between two confirmed ones the newest still counts');
});

// ---------- #871: the Codex card ----------

const codexDirect = (rows, folder = 'loanmeld') => ({ ...directOut('probe', []), folders: [], codex: [{ folder, plan: 'pro',
  readings: rows.map(([usedPercent, ageMs, resetsAt = '2026-10-24T12:00:00.000Z']) => ({ scope: 'weekly', usedPercent, resetsAt, observedAt: new Date(NOW - ageMs).toISOString(), plan: 'pro' })) }] });

test('TRIPWIRE codex-card: one Codex card per home across machines, newest reading, never in the Claude list', () => {
  const studio = { accounts: [account('s1', { label: 'LoanMeld', metadata: { claudeAccountUuid: UUID } })], usage: [usage('s1', 'weekly', 40, 0)] };
  const machines = {
    Studio: listedMachine('Studio', studio, codexDirect([[12, 9 * 3_600_000], [19, 8 * 3_600_000]])),
    Linux: listedMachine('Linux', { accounts: [], usage: [] }, codexDirect([[21, 60_000]])),
  };
  const deck = buildDeck(machines, NOW);
  assert.deepEqual(deck.accounts.map((a) => [a.provider, a.label, a.plan]), [['claude', 'LoanMeld', null], ['codex', 'LoanMeld', 'Pro']]);
  const card = deck.accounts[1];
  assert.deepEqual(card.windows.map((w) => [w.title, w.remaining, w.source]), [['Weekly · all models', 79, 'Linux · Codex']]);
  assert.equal(card.direct, true, 'its age always shows');
  assert.equal(card.signIn, null);
  assert.deepEqual(card.history.points.map(([, left]) => left), [88, 81, 79, 79], 'its graph uses both machines');
  // App 1.1.28 lists everything in `accounts` as Claude.
  assert.equal(deck.hubUsage.accounts.length, 1);
  assert.deepEqual(deck.hubUsage.planCards.map(({ id, ...c }) => [/^[0-9a-f]{24}$/.test(id), c]), [[true, {
    provider: 'codex', label: 'LoanMeld', plan: 'Pro',
    windows: [{ scope: 'weekly', usedPercent: 21, resetsAt: '2026-10-24T12:00:00.000Z', observedAt: new Date(NOW - 60_000).toISOString(), source: 'Linux · Codex' }],
  }]]);
});

test('TRIPWIRE codex-old-limit-never-wins: a lower percent or an earlier reset saved after a better reading is left out (#872 review)', () => {
  const HOUR = 3_600_000, reset = (ms) => new Date(Date.parse('2026-10-24T12:00:00Z') + ms).toISOString();
  const left = (here, there = []) => buildDeck({
    Studio: listedMachine('Studio', { accounts: [], usage: [] }, codexDirect(here)),
    Linux: listedMachine('Linux', { accounts: [], usage: [] }, codexDirect(there)),
  }, NOW).accounts[0].windows[0].remaining;
  assert.equal(left([[22, 7_000], [15, 0]]), 78, 'use never falls within a window');
  assert.equal(left([[15, 0]], [[22, 7_000]]), 78, 'also across machines');
  assert.equal(left([[22, 7_000, reset(1000)], [15, 0]]), 78, 'a second of difference is the same window');
  assert.equal(left([[3, 7_000, reset(24 * HOUR)], [60, 0]]), 97, 'an earlier reset is the older window');
  assert.equal(left([[60, 7_000], [3, 0, reset(24 * HOUR)]]), 97, 'a new window starts low');
  assert.equal(left([[22, 7 * HOUR], [15, 0]]), 85, 'believed once no better reading is within 6 hours');
});

test('codex card: the graph leaves out the old limits the card left out (#872 review)', () => {
  const { history } = buildDeck({ Studio: listedMachine('Studio', { accounts: [], usage: [] }, codexDirect([[12, 9e6], [19, 6e6], [22, 7_000], [15, 0]])) }, NOW).accounts[0];
  assert.deepEqual(history.points.map(([, l]) => l), [88, 81, 78, 78]);
});

test('codex card: a reset one second off keeps the weekly graph (#872 review)', () => {
  const second = '2026-10-24T12:00:01Z';
  const { history } = buildDeck({ Studio: listedMachine('Studio', { accounts: [], usage: [] }, codexDirect([[12, 9e6], [19, 6e6], [21, 3e6], [22, 6e4, second]])) }, NOW).accounts[0];
  assert.deepEqual(history.points.map(([, l]) => l), [88, 81, 79, 78, 78]);
});

test('codex card: once its week has ended it says so instead of showing the old percent as current', () => {
  const machines = { Studio: listedMachine('Studio', { accounts: [], usage: [] }, codexDirect([[90, 5 * 86_400_000, new Date(NOW - 3_600_000).toISOString()]])) };
  const [w] = buildDeck(machines, NOW).accounts[0].windows;
  assert.deepEqual([w.state, w.severity, w.idleText], ['idle', 'unknown', 'Weekly window reset since last use']);
});
