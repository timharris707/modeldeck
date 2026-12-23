// #873: the Google card. Every program here is a stand-in; Google's own never runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createGoogleUsage, parseGoogleUsage, googleProgram, googleEntry, GOOGLE_GAP_MS } from './google-usage.mjs';
import { createDeckReader, handle } from './server.mjs';

const NOW = Date.parse('2026-12-22T22:00:00Z');
const RELEASE = 'ab'.repeat(32);
const answer = (weekly = 0.75, fiveHour = 0.9, extra = {}) => JSON.stringify({
  status: 'SUCCESS', num_turns: 0, usage: { total_tokens: 0 }, command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: weekly, reset_time: '2026-12-29T22:29:54Z' },
      { id: 'gemini-5h', window: '5h', remaining_fraction: fiveHour, reset_time: '2026-12-23T01:29:54Z' }] },
    { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1 }] },
  ] } }, ...extra,
});

function fixture(t, { version = '1.6.2', installed = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'google-usage-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  const entry = (extra = {}) => write(path.join(home, '.t3/userdata/settings.json'), { providerInstances: {
    codex: { driver: 'codex', enabled: true },
    'google-sample': { driver: 'antigravity', enabled: true, displayName: 'Gemini: sample (Ultra, personal)', ...extra },
  } });
  const install = (v) => {
    const root = path.join(home, '.t3/tools/antigravity-acp/test-os');
    write(path.join(root, 'active.json'), { releaseId: RELEASE });
    write(path.join(root, 'versions', RELEASE, '.install-complete.json'), { version: v, executable: { name: 'antigravity' } });
    write(path.join(root, 'versions', RELEASE, 'antigravity'), 'never run');
  };
  entry();
  if (installed) install(version);
  const f = { home, entry, install, now: NOW, runs: [], reply: [null, answer(), ''] };
  f.run = (file, args, options, done) => { f.runs.push({ file, args, options }); setImmediate(() => done(...f.reply)); return { stdin: { on() {}, end() {} } }; };
  f.start = (extra = {}) => createGoogleUsage({ home, platform: 'test-os', now: () => f.now, run: f.run, ...extra });
  return f;
}

test('TRIPWIRE google-only-when-opened: one run per 15 minutes, also across a restart, and none from reading the card', async (t) => {
  const f = fixture(t);
  let google = f.start();
  assert.equal(google.card(), null);
  assert.equal(f.runs.length, 0, 'starting up runs nothing');
  const first = google.opened();
  assert.equal(google.opened(), first, 'a second open joins the run');
  assert.equal(google.busy(), true);
  await first;
  assert.equal(google.busy(), false);
  google.card();
  f.now += GOOGLE_GAP_MS - 1;
  assert.equal(google.opened(), null);
  google = f.start();
  assert.equal(google.opened(), null, 'a restarted page remembers the last run');
  const other = f.start();
  assert.equal(f.runs.length, 1);
  f.now += 1;
  await google.opened();
  assert.equal(other.opened(), null, 'a second page on this Mac sees that run');
  assert.equal(f.runs.length, 2);
});

test('the run is Google\'s own program with no arguments but usage, and none of this process\'s environment', async (t) => {
  const f = fixture(t);
  await f.start().opened();
  const [{ file, args, options }] = f.runs;
  assert.equal(file, path.join(f.home, '.t3/tools/antigravity-acp/test-os/versions', RELEASE, 'antigravity'));
  assert.deepEqual(args, ['usage', '--json']);
  assert.deepEqual(options.env, { HOME: f.home, PATH: '/usr/bin:/bin',
    GEMINI_HOME: path.join(f.home, '.t3/userdata/providers/antigravity', createHash('sha256').update('google-sample').digest('hex')) });
  assert.deepEqual(fs.readdirSync(options.cwd), []);
  assert.equal(options.timeout, 30_000);
});

test('the card: both limits, the plan word only, and the time of the reading', async (t) => {
  const f = fixture(t);
  const google = f.start();
  await google.opened();
  const observedAt = new Date(NOW).toISOString();
  assert.deepEqual(google.card(), { plan: 'Ultra', email: null, problem: null, readings: [
    { scope: '5h', usedPercent: 10, resetsAt: '2026-12-23T01:29:54.000Z', observedAt },
    { scope: 'weekly', usedPercent: 25, resetsAt: '2026-12-29T22:29:54.000Z', observedAt },
  ] });
  f.entry({ displayName: 'Gemini' });
  assert.equal(google.card().plan, null, 'an unnamed plan is not guessed');
  f.entry({ enabled: false });
  assert.equal(google.card(), null, 'switched off in T3, no card');
  f.now += GOOGLE_GAP_MS;
  assert.equal(google.opened(), null, 'and no run');
});

test('TRIPWIRE google-failures-keep-last-reading: each failure keeps the last good number, its time, and says why', async (t) => {
  const killed = Object.assign(new Error('timeout'), { killed: true });
  const exit = Object.assign(new Error('exit 1'), { code: 1 });
  for (const [reply, problem] of [
    [[exit, '', 'Error: Please sign in to view account usage.'], 'Google’s program is signed out'],
    [[killed, '', ''], 'Google’s program took too long to answer'],
    [[exit, '', 'Error: something else'], 'Google’s program stopped with an error'],
    [[null, 'Weekly limit: plenty', ''], 'Google’s program answered in a new format'],
    [[null, answer(1.5), ''], 'Google’s program answered in a new format'],
  ]) {
    const f = fixture(t);
    const google = f.start();
    await google.opened();
    const good = google.card().readings;
    f.now += GOOGLE_GAP_MS; f.reply = reply;
    await google.opened();
    assert.deepEqual(google.card(), { plan: 'Ultra', email: null, problem, readings: good });
    assert.deepEqual(f.start().card(), google.card(), 'the same after a restart');
    f.now += GOOGLE_GAP_MS; f.reply = [null, answer(0.5), ''];
    await google.opened();
    assert.equal(google.card().problem, null, 'a good reading clears it');
  }
});

test('program missing or too old: nothing runs, and it is tried again once T3 installs one', async (t) => {
  const f = fixture(t, { installed: false });
  const google = f.start();
  await google.opened();
  assert.deepEqual(google.card(), { plan: 'Ultra', email: null, problem: 'Google’s program isn’t installed here', readings: [] });
  for (const old of ['1.5.21', '0.9.40', 'unknown']) {
    f.install(old);
    await google.opened();
    assert.equal(google.card().problem, 'Google’s program is too old to report usage');
  }
  assert.equal(f.runs.length, 0);
  f.install('1.5.22');
  await google.opened();
  assert.equal(google.card().readings.length, 2);
});

test('TRIPWIRE google-never-spends: an answer that used tokens or a turn stops that version for good', async (t) => {
  const f = fixture(t);
  const google = f.start();
  f.reply = [null, answer(0.7, 0.9, { usage: { total_tokens: 12 } }), ''];
  await google.opened();
  assert.deepEqual([google.card().problem, google.card().readings], ['Google’s usage check used plan allowance, so it is turned off', []]);
  f.now += GOOGLE_GAP_MS;
  await f.start().opened();
  assert.equal(f.runs.length, 1);
  const failed = fixture(t);
  failed.reply = [Object.assign(new Error('exit 1'), { code: 1 }), answer(0.7, 0.9, { num_turns: 1 }), ''];
  for (let i = 0; i < 3; i++) { await failed.start().opened(); failed.now += GOOGLE_GAP_MS; }
  assert.equal(failed.runs.length, 1, 'also when it then exits with an error');
  f.install('1.6.3'); f.reply = [null, answer(), ''];
  await f.start().opened();
  assert.equal(f.runs.length, 2, 'a new version is tried again');
  f.now += GOOGLE_GAP_MS; f.install('1.6.4'); f.reply = [null, answer(0.7, 0.9, { num_turns: 1 }), ''];
  await f.start().opened();
  f.reply = [null, answer(), ''];
  for (const blocked of ['1.6.2', '1.6.4']) { f.now += GOOGLE_GAP_MS; f.install(blocked); await f.start().opened(); }
  assert.equal(f.runs.length, 3, 'every version that used allowance stays blocked, also after going back to it (#874 review)');
});

test('a clock set back waits one full gap: no early run, and no wait until the old time (#874 review)', async (t) => {
  const f = fixture(t);
  await f.start().opened();
  f.now -= 30 * 24 * 60 * 60_000;
  assert.equal(f.start().opened(), null);
  f.now += GOOGLE_GAP_MS - 1;
  assert.equal(f.start().opened(), null);
  f.now += 1;
  await f.start().opened();
  assert.equal(f.runs.length, 2);
});

test('parse: a missing, doubled or malformed limit is a new format, never a number', () => {
  assert.equal(parseGoogleUsage(answer()).windows.length, 2);
  const broken = (change) => { const a = JSON.parse(answer()); change(a.command.data.groups[0].buckets, a); return parseGoogleUsage(JSON.stringify(a)); };
  for (const change of [(b) => b.pop(), (b) => b.push(b[0]), (b) => { b[0].remaining_fraction = '0.5'; }, (b) => { delete b[1].remaining_fraction; },
    (b) => { b[0].reset_time = 'soon'; }, (b, a) => { a.status = 'ERROR'; }, (b, a) => { delete a.usage; }, (b, a) => { delete a.num_turns; }, (b, a) => { a.command.data.groups = {}; }]) {
    assert.deepEqual(broken(change), { problem: 'changed' });
  }
  assert.equal(broken((b) => { delete b[0].reset_time; }).windows[1].resetsAt, null, 'an unused limit has no reset yet');
  assert.deepEqual(parseGoogleUsage('null'), { problem: 'changed' });
});

test('the email is the one the program logged on this run, and the only one the page sends', async (t) => {
  const f = fixture(t);
  f.now = Date.now();
  const log = path.join(f.home, '.gemini/antigravity-cli/cli.log');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const write = (ageMs) => { fs.writeFileSync(log, 'I1222 server_oauth.go:221] applyAuthResult: email=sample@example.invalid, authMethod=consumer\n'); fs.utimesSync(log, new Date(f.now - ageMs), new Date(f.now - ageMs)); };
  const google = f.start();
  write(60_000);
  await google.opened();
  assert.equal(google.card().email, null, 'an older log may name another account');
  f.now += GOOGLE_GAP_MS; write(-1000);
  await google.opened();
  assert.equal(google.card().email, 'sample@example.invalid');
  const readDeck = pageOf(google, { accounts: [{ id: 'x', provider: 'claude', label: 'other@example.invalid', enabled: true, identity: 'other@example.invalid' }], usage: [] });
  const deck = await get(readDeck, '/api/deck');
  assert.deepEqual(deck.accounts.map((a) => [a.label, a.email]), [['[redacted]', undefined], ['Google AI', 'sample@example.invalid']]);
  const status = JSON.stringify(await get(readDeck, '/api/status'));
  assert.deepEqual(status.match(/[a-z]+@/g), ['sample@']);
  // TRIPWIRE google-card-named-like-the-account (Tim, 2026-12-22).
  const named = await get(pageOf(google, { accounts: [
    { id: 'x', provider: 'claude', label: 'Other', enabled: true, identity: 'other@example.invalid' },
    { id: 'y', provider: 'claude', label: 'Sample1971', enabled: false, identity: 'Sample@example.invalid' }], usage: [] }), '/api/status');
  assert.deepEqual(named.usage.planCards.map((c) => [c.provider, c.label, c.email]), [['google', 'Sample1971', 'sample@example.invalid']]);
});

test('trial shows the saved reading, runs nothing and writes nothing', async (t) => {
  const f = fixture(t);
  await f.start().opened();
  f.now += GOOGLE_GAP_MS;
  const before = fs.statSync(path.join(f.home, '.cache/modeldeck/google-usage/state.json')).mtimeMs;
  const google = f.start({ trial: true });
  assert.equal(google.opened(), null);
  assert.equal(google.card().readings.length, 2);
  assert.equal(f.runs.length, 1);
  assert.equal(fs.statSync(path.join(f.home, '.cache/modeldeck/google-usage/state.json')).mtimeMs, before);
});

test('a program or release name that leaves its folder is refused', (t) => {
  const f = fixture(t);
  const t3 = path.join(f.home, '.t3');
  const root = path.join(t3, 'tools/antigravity-acp/test-os');
  assert.equal(googleProgram(t3, 'test-os').version, '1.6.2');
  fs.writeFileSync(path.join(root, 'versions', RELEASE, '.install-complete.json'), JSON.stringify({ version: '1.6.2', executable: { name: '../../run' } }));
  assert.equal(googleProgram(t3, 'test-os'), null);
  fs.writeFileSync(path.join(root, 'active.json'), JSON.stringify({ releaseId: '../x' }));
  assert.equal(googleProgram(t3, 'test-os'), null);
  fs.writeFileSync(path.join(t3, 'userdata/settings.json'), 'not json');
  assert.equal(googleEntry(t3), null);
});

// ---------- through the page ----------

const daemonState = { accounts: [], usage: [] };
const pageOf = (google, state = daemonState) => createDeckReader({ MACHINES: 'Studio=local' }, {
  fetch: async () => new Response(JSON.stringify(state)),
  readDirectLocal: async () => ({ folders: [], readings: [], codex: [], health: {} }), google,
});
const get = async (readDeck, url, headers = {}) => {
  let body;
  await handle({ method: 'GET', url, headers: { host: 'localhost', ...headers } }, { writeHead() {}, end: (b) => { body = b; } }, readDeck);
  return JSON.parse(body);
};

test('TRIPWIRE polling-never-runs-google: only a request marked as opened starts a run, from the page or a Mac', async (t) => {
  const f = fixture(t);
  const google = f.start();
  const readDeck = pageOf(google);
  for (const url of ['/api/deck', '/api/status', '/api/deck?opened=1']) await get(readDeck, url);
  assert.equal(f.runs.length, 0);
  const opened = await get(readDeck, '/api/deck', { 'x-modeldeck-opened': '1' });
  assert.deepEqual([opened.refreshing, opened.accounts.length], [true, 0], 'answers at once with what it has');
  while (google.busy()) await new Promise(setImmediate);
  const { accounts: [card], refreshing } = await get(readDeck, '/api/deck');
  assert.equal(refreshing, undefined);
  assert.deepEqual([card.provider, card.label, card.plan, card.windows.map((w) => [w.title, w.remaining, w.source])],
    ['google', 'Google AI', 'Ultra', [['5-hour limit', 90, 'Studio · Google'], ['Weekly · all models', 75, 'Studio · Google']]]);
  f.now += GOOGLE_GAP_MS; f.reply = [Object.assign(new Error('x'), { killed: true }), '', ''];
  assert.equal((await get(readDeck, '/api/status', { 'x-modeldeck-opened': '1' })).refreshing, true);
  while (google.busy()) await new Promise(setImmediate);
  const status = await get(readDeck, '/api/status');
  assert.deepEqual(status.usage.accounts, [], 'app 1.1.28 lists these as Claude');
  const [plan] = status.usage.planCards;
  assert.deepEqual([plan.provider, plan.label, plan.plan, plan.problem, plan.windows.map((w) => w.usedPercent)],
    ['google', 'Google AI', 'Ultra', 'Google’s program took too long to answer', [10, 25]]);
  assert.equal(f.runs.length, 2);
});

test('TRIPWIRE google-first-failure-is-told: a card never read yet reaches the Macs with its reason (#874 review)', async (t) => {
  const f = fixture(t);
  f.reply = [Object.assign(new Error('exit 1'), { code: 1 }), '', 'Please sign in'];
  const google = f.start();
  await google.opened();
  const { usage: { planCards } } = await get(pageOf(google), '/api/status');
  assert.deepEqual(planCards.map(({ id, ...card }) => card), [{ provider: 'google', label: 'Google AI', plan: 'Ultra', problem: 'Google’s program is signed out', windows: [] }]);
});

test('a reading that lands while a slow deck is being built is still announced', async (t) => {
  const f = fixture(t);
  const google = f.start();
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const readDeck = createDeckReader({ MACHINES: 'Studio=local,Far=far' }, {
    fetch: async () => new Response(JSON.stringify(daemonState)),
    readDirectLocal: async () => ({ folders: [], readings: [], codex: [], health: {} }), readerSource: async () => '',
    execFile: (_cmd, _args, _options, done) => { slow.then(() => done(new Error('offline'))); return { stdin: { on() {}, end() {} } }; }, google,
  });
  const first = get(readDeck, '/api/deck', { 'x-modeldeck-opened': '1' });
  while (google.busy() || !f.runs.length) await new Promise(setImmediate);
  release();
  assert.equal((await first).refreshing, true);
  const next = await get(readDeck, '/api/deck');
  assert.deepEqual([next.refreshing, next.accounts.map((a) => a.provider)], [undefined, ['google']]);
});
