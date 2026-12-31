// Issue #836 — a remote Mac's deck shows the usage page's Claude numbers,
// read from the page's /api/status, so a Mac with no ModelDeck sign-ins
// (the Studio) still shows every account.
//
// TRIPWIRE remote-deck-hub-usage: the page side is the real usage-page code
// (tools/phone-deck/server.mjs) in several-machine mode, answering
// /api/status from a fixture daemon state plus one direct (T3) reading. Labels
// differ between the page and the remote Mac on purpose, so only the email or
// account-id tag can pair them. If remote decks lose the page's numbers, the
// first test fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/db.mjs';
import { ModelDeckService, POOL_HUB_FRESH_MS } from '../src/service.mjs';
import { claudeUsageTags, planCardTag } from '../src/pool-member-tag.mjs';
import { buildDeck, createDeckReader, handle } from '../tools/phone-deck/server.mjs';

const HUB = 'http://100.72.124.113:3871';
const DECK_UUID = '00000000-0000-4000-8000-00000000d3c4';
const RESET = '2026-12-01T00:00:00.000Z';
const flush = async () => { for (let turn = 0; turn < 80; turn++) await Promise.resolve(); };
const ago = (ms) => new Date(Date.now() - ms).toISOString();

// The page machine's daemon: one account read by token five minutes ago, one
// with an older token reading that its direct T3 reading below overtakes.
const pageDaemonState = () => ({
  accounts: [
    { id: 'p1', provider: 'claude', label: 'ClickAI Skills', enabled: true, identity: 'Click@Example.invalid', authState: 'ok' },
    { id: 'p2', provider: 'claude', label: 'Model Deck', enabled: true, identity: 'deck@example.invalid', authState: 'signin-required',
      metadata: { claudeAccountUuid: DECK_UUID } },
    { id: 'p3', provider: 'claude', label: 'Quiet', enabled: true, identity: 'quiet@example.invalid', authState: 'ok' },
  ],
  usage: [
    { accountId: 'p1', scope: 'weekly', usedPercent: 40, resetsAt: RESET, observedAt: ago(5 * 60_000), source: 'claude-oauth-api', detail: {} },
    { accountId: 'p2', scope: 'weekly', usedPercent: 80, resetsAt: RESET, observedAt: ago(60 * 60_000), source: 'claude-oauth-api', detail: {} },
  ],
});

const directReading = () => ({
  v: 1, readAt: ago(0),
  folders: [{ folder: 'modeldeck', accountUuid: DECK_UUID, plan: 'Ultra', rateLimitTier: null }],
  readings: [{ folder: 'modeldeck', accountUuid: DECK_UUID, entry: 'claude-modeldeck', source: 't3', scope: 'weekly',
    usedPercent: 12, resetsAt: RESET, status: 'allowed', observedAt: ago(60_000) }],
  activity: [],
  health: { t3Logs: true, t3Entries: 1, conversationsLastDay: 1, withoutReadingLastDay: 0, formatWarning: false },
});

/** The page's /api/status body, via the real handler in several-machine mode. */
async function pageStatusBody(state = pageDaemonState()) {
  const reader = createDeckReader({ MACHINES: 'Studio=local', DIRECT_NO_CACHE: '1' }, {
    fetch: async (url) => {
      const pathname = new URL(url).pathname;
      return { ok: true, json: async () => (pathname === '/api/state' ? state : { accounts: [], rows: [] }) };
    },
    readDirectLocal: () => directReading(),
    execFile: () => { throw new Error('a local-only page must not SSH'); },
  });
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  await handle({ method: 'GET', url: '/api/status', headers: { host: '100.72.124.113:3871' } }, res, reader);
  assert.equal(res.status, 200);
  return String(res.body);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-hub-usage-'));
  const store = new Store(':memory:');
  store.saveSettings({ autoRenewEnabled: false, autoRefreshEnabled: false });
  const profile = (name) => { const dir = path.join(root, 'profiles', name); fs.mkdirSync(dir, { recursive: true }); return dir; };
  const accounts = {
    // This Mac knows Click AI only by email and ModelDeck only by account id.
    click: store.saveAccount({ provider: 'claude', label: 'Click AI', identity: 'click@example.invalid', profileRef: profile('click') }),
    deck: store.saveAccount({ provider: 'claude', label: 'ModelDeck', profileRef: profile('deck'), metadata: { claudeAccountUuid: DECK_UUID } }),
    quiet: store.saveAccount({ provider: 'claude', label: 'Quiet', identity: 'quiet@example.invalid', profileRef: profile('quiet') }),
  };
  // Old local rows from when this Mac still read usage itself.
  store.recordUsage(accounts.click.id, { scope: 'weekly', usedPercent: 5, resetsAt: '2026-11-01T00:00:00.000Z', observedAt: ago(20 * 86_400_000), source: 'claude-oauth-api' });
  store.recordUsage(accounts.quiet.id, { scope: 'weekly', usedPercent: 33, resetsAt: RESET, observedAt: ago(60_000), source: 'claude-oauth-api' });
  let now = Date.now();
  const timers = new Map();
  let reply = async () => new Response(await pageStatusBody());
  const unexpected = (name) => async () => { throw new Error(`unexpected ${name}`); };
  const service = new ModelDeckService(store, {
    dataDir: root, claudeProfilesDir: path.join(root, 'profiles'), codexProfilesDir: path.join(root, 'profiles'),
    claudeActiveLink: path.join(root, 'active-claude'), codexActiveLink: path.join(root, 'active-codex'),
    claudeShellEnvFile: path.join(root, 'env.sh'), zshenvPath: path.join(root, '.zshenv'),
    cliproxyBaseUrl: 'http://127.0.0.1:43279',
    platform: 'linux', exec: unexpected('exec'),
    fetchClaude: unexpected('fetchClaude'), fetchCodex: unexpected('fetchCodex'), fetchGrok: unexpected('fetchGrok'),
    fetcher: unexpected('fetcher'), registryFetch: unexpected('registryFetch'),
    poolHubFetch: async (...args) => reply(...args),
    logPoolHub: () => {},
    listProviderProcesses: async () => [],
    now: () => now,
    setTimeout: (callback, delay) => {
      const timer = { callback, due: now + delay, unref() {} };
      timers.set(timer, timer);
      return timer;
    },
    clearTimeout: (timer) => timers.delete(timer),
  });
  t.after(async () => { await service.stopAutoRefresh(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const weekly = async () => {
    const value = await service.state();
    await flush();
    return Object.fromEntries(Object.entries(accounts).map(([key, account]) => {
      const row = value.usage.find((u) => u.accountId === account.id && u.scope === 'weekly');
      return [key, row && { used: row.usedPercent, source: row.source, hubSource: row.hubSource ?? null }];
    }));
  };
  async function advance(ms) {
    now += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.due > now) continue;
      timers.delete(id);
      timer.callback();
    }
    await flush();
  }
  return {
    store, service, accounts, weekly, advance,
    // Time passes with no timer firing: a sleeping Mac.
    jump: (ms) => { now += ms; },
    clock: () => now,
    nextRead: () => service.poolHubTimer.due - now,
    setReply: (fn) => { reply = fn; },
    goRemote: async () => { store.saveSettings({ proxyRole: 'remote', poolHubUrl: HUB }); service.startAutoRefresh(); await flush(); },
  };
}

test('TRIPWIRE remote deck shows the usage page numbers, matched by email or account id, not by name', async (t) => {
  const d = fixture(t);
  await d.goRemote();
  assert.deepEqual(await d.weekly(), {
    click: { used: 40, source: 'pool-hub', hubSource: 'Studio' },
    deck: { used: 12, source: 'pool-hub', hubSource: 'Studio · T3' },
    // This Mac's own reading is newer than anything the page has.
    quiet: { used: 33, source: 'claude-oauth-api', hubSource: null },
  });
  // The menu bar's lowest-left number counts the page's readings too.
  const { worst } = d.service.worstCapacity();
  assert.deepEqual([worst.accountId, worst.remainingPercent], [d.accounts.click.id, 60]);
});

// #836 review: the page may name a window differently from this Mac ('week'
// against 'weekly'); a newer page reading still replaces the old row, and a
// model window stays its own row.
test('a page reading replaces this Mac\'s row for the same window under another spelling', async (t) => {
  const d = fixture(t);
  const state = pageDaemonState();
  state.usage[0] = { ...state.usage[0], scope: 'week' };
  state.usage.push({ accountId: 'p1', scope: 'Fable weekly', usedPercent: 70, resetsAt: RESET, observedAt: ago(5 * 60_000), source: 'claude-oauth-api', detail: {} });
  d.setReply(async () => new Response(await pageStatusBody(state)));
  d.store.recordUsage(d.accounts.click.id, { scope: 'weekly', usedPercent: 95, resetsAt: RESET, observedAt: ago(60 * 60_000), source: 'claude-oauth-api' });
  await d.goRemote();
  const value = await d.service.state();
  const click = value.usage.filter((u) => u.accountId === d.accounts.click.id).map((u) => [u.scope, u.usedPercent, u.source]);
  assert.deepEqual(click.sort(), [['Fable weekly', 70, 'pool-hub'], ['weekly', 40, 'pool-hub']]);
  assert.equal(d.service.worstCapacity().worst.remainingPercent, 30, 'the old 95% row no longer counts');
});

// #847: on the M5, the page's newest reading for an account was the M5's own
// (same time, same number). The card kept its own row and fell back to "Uses
// the pool on <host>". An equal page reading now replaces it and names its source.
test('a page reading equal to this Mac\'s own replaces it, so the card names its source', async (t) => {
  const d = fixture(t);
  const state = pageDaemonState();
  d.setReply(async () => new Response(await pageStatusBody(state)));
  const own = state.usage[0];
  d.store.recordUsage(d.accounts.click.id, { scope: 'weekly', usedPercent: own.usedPercent, resetsAt: own.resetsAt, observedAt: own.observedAt, source: 'claude-oauth-api' });
  await d.goRemote();
  assert.deepEqual((await d.weekly()).click, { used: 40, source: 'pool-hub', hubSource: 'Studio' });
});

test('the page sends card names and one-way tags, never an email or account id', async () => {
  // The long one would lose its '@' to the 64-character cut (#869 review).
  for (const email of ['boss@example.invalid', `${'b'.repeat(64)}@example.invalid`]) {
    const state = pageDaemonState();
    state.accounts[1].label = email;
    const status = JSON.parse(await pageStatusBody(state));
    assert.deepEqual(status.usage.accounts.map((a) => a.label ?? null).sort(), ['ClickAI Skills', null], `${email.length}-character email stays home`);
  }
  const state = pageDaemonState();
  state.accounts[1].label = 'boss@example.invalid';
  const body = await pageStatusBody(state);
  const status = JSON.parse(body);
  assert.ok(!/example\.invalid|d3c4/i.test(JSON.stringify(status.usage)), 'no identity in the usage block');
  const [click] = claudeUsageTags('click@example.invalid');
  assert.ok(status.usage.accounts.some((a) => a.matches.includes(click)));
  assert.equal(status.usage.accounts.length, 2, 'an account with no readings is left out');
});

test('page numbers go away when the page is 10 minutes old, stops answering, or was never asked', async (t) => {
  const d = fixture(t);
  assert.equal((await d.weekly()).click.used, 5, 'a host Mac (not remote) keeps its own rows');
  await d.goRemote();
  assert.equal((await d.weekly()).click.used, 40);
  d.setReply(async () => { throw new Error('offline'); });
  await d.advance(60_000);
  assert.equal((await d.weekly()).click.used, 5, 'a failed read drops the page numbers');
  d.setReply(async () => new Response(await pageStatusBody()));
  await d.advance(60_000);
  assert.equal((await d.weekly()).click.used, 40);
  d.setReply(async () => new Promise(() => {}));
  await d.advance(POOL_HUB_FRESH_MS);
  assert.equal((await d.weekly()).click.used, 5, 'a page silent for 10 minutes shows nothing');
});

// Pages up to 1.1.31 also send a `pool` block. This Mac no longer looks at it,
// so nothing in it, or missing from it, may cost the page's usage numbers.
test('TRIPWIRE old-pool-block-ignored: a page with an old, missing or malformed pool block still gives its usage', async (t) => {
  const d = fixture(t);
  const status = JSON.parse(await pageStatusBody());
  // A Codex account that 1.1.31 would have paired with this member.
  const codex = d.store.saveAccount({ provider: 'codex', label: 'Codex', profileRef: path.join(os.tmpdir(), 'modeldeck-no-such-codex') });
  d.service.codexAccountIdentifiers.set(codex.id, 'acct-1');
  const match = createHash('sha256').update('modeldeck-pool-member-v1\ncodex\nacct-1').digest('hex').slice(0, 24);
  const member = { provider: 'codex', match, weight: 9, fableExcluded: false, credential: 'ok', credentialDetail: null };
  const pool = { readAt: ago(0), members: [member] };
  let reply = status;
  d.setReply(async () => new Response(JSON.stringify(reply)));
  await d.goRemote();
  const plain = await d.weekly();
  assert.equal(plain.click.used, 40);
  for (const old of [pool, undefined, null, 'gone', [], 7, { ...pool, readAt: 'yesterday' }, { ...pool, readAt: ago(24 * 3_600_000) },
    { ...pool, members: null }, { ...pool, members: [{ ...member, weight: -1 }] }, { ...pool, members: [member, member] }]) {
    // Clear the last answer first, so the numbers below can only be this one's.
    reply = 'broken';
    await d.advance(60_000);
    assert.equal((await d.weekly()).click.used, 5);
    reply = { ...status, usage: { ...status.usage, readAt: new Date(d.clock()).toISOString() }, pool: old };
    await d.advance(60_000);
    assert.deepEqual(await d.weekly(), plain, JSON.stringify(old));
    assert.equal(d.service.poolHubState().hub.lastReadOk, true);
    const { accounts } = await d.service.state();
    assert.ok(accounts.every((account) => !Object.keys(account).some((key) => /^proxy(?:Pool|Weight|Credential|Relogin)/.test(key))));
  }
});

test('a usage block with a bad time, too many cards or windows, or an email as a name is refused whole', async (t) => {
  const d = fixture(t);
  const status = JSON.parse(await pageStatusBody());
  const [card] = status.usage.accounts;
  let usage = status.usage;
  d.setReply(async () => new Response(JSON.stringify({ ...status, usage })));
  await d.goRemote();
  for (const [name, change] of [
    ['a bad time', { readAt: 'yesterday' }],
    ['201 cards', { accounts: Array.from({ length: 201 }, (_, i) => ({ ...card, matches: [i.toString(16).padStart(24, '0')] })) }],
    ['13 windows', { accounts: [{ ...card, windows: Array.from({ length: 13 }, (_, i) => ({ ...card.windows[0], scope: `window ${i}` })) }] }],
    ['an email as a name', { accounts: [{ ...card, label: 'boss@example.invalid' }] }],
  ]) {
    usage = status.usage;
    await d.advance(60_000);
    assert.equal((await d.weekly()).click.used, 40, `before ${name}`);
    usage = { ...status.usage, ...change };
    await d.advance(60_000);
    assert.equal(d.service.poolHubStatus.lastFailedAt, new Date(d.clock()).toISOString(), name);
    assert.equal(d.service.poolHubUsage, null, name);
    assert.equal((await d.weekly()).click.used, 5, name);
  }
});

test('a page reading more than 5 minutes ahead never replaces this Mac\'s own row', async (t) => {
  const d = fixture(t);
  const status = JSON.parse(await pageStatusBody());
  let ahead;
  d.setReply(async () => new Response(JSON.stringify({ ...status, usage: { ...status.usage, accounts: status.usage.accounts.map((card) => ({
    ...card, windows: card.windows.map((w) => ({ ...w, observedAt: new Date(d.clock() + ahead).toISOString() })) })) } })));
  ahead = 5 * 60_000;
  await d.goRemote();
  assert.equal((await d.weekly()).click.used, 40, '5 minutes ahead is a clock difference');
  ahead += 1;
  await d.advance(60_000);
  assert.equal(d.service.poolHubState().hub.lastReadOk, true);
  assert.equal((await d.weekly()).click.used, 5);
});

// TRIPWIRE page-tags-never-change: a page and a daemon of different versions
// must hash alike. The values were computed with 1.1.31, not with this code.
test('TRIPWIRE page-tags-never-change: the tags are the ones 1.1.31 computes', () => {
  assert.deepEqual(claudeUsageTags('a@example.invalid', 'u-1'), ['1558af94031bc2f3f671e272', 'd7fc0ffe1b97e6ce36ea3e13']);
  assert.deepEqual(claudeUsageTags('a@example.invalid', 'u-1', 'o-1'), ['a78d2928518da1c9d0c9da6f']);
  assert.equal(planCardTag('codex', 'x'), 'c234d56f8c5c33712d65343d');
});

test('page numbers go away when the page could not read its own machines', async (t) => {
  const d = fixture(t);
  const status = JSON.parse(await pageStatusBody());
  await d.goRemote();
  assert.equal((await d.weekly()).click.used, 40);
  d.setReply(async () => new Response(JSON.stringify({ ...status, sources: status.sources.map((source) => ({ ...source, ok: false })) })));
  await d.advance(60_000);
  assert.equal(d.service.poolHubState().hub.lastReadOk, false);
  assert.equal((await d.weekly()).click.used, 5);
});

test('the page\'s own record counts for 10 minutes by its time, and never longer than 10 minutes from arrival', async (t) => {
  const d = fixture(t);
  const status = JSON.parse(await pageStatusBody());
  let age = 0;
  d.setReply(async () => new Response(JSON.stringify({ ...status, usage: { ...status.usage, readAt: new Date(d.clock() - age).toISOString() } })));
  await d.goRemote();
  for (const [next, used] of [[POOL_HUB_FRESH_MS - 1, 40], [POOL_HUB_FRESH_MS, 5], [0, 40]]) {
    age = next;
    await d.advance(60_000);
    assert.equal((await d.weekly()).click.used, used, `a record ${next} ms old`);
  }
  // A page clock a day ahead: shown now, but not kept alive by it.
  age = -24 * 3_600_000;
  await d.advance(60_000);
  assert.equal((await d.weekly()).click.used, 40);
  // Asleep: no timer fires, and the read a state call starts never answers.
  d.setReply(() => new Promise(() => {}));
  d.jump(POOL_HUB_FRESH_MS - 1);
  assert.equal((await d.weekly()).click.used, 40);
  d.jump(1);
  assert.equal((await d.weekly()).click.used, 5);
});

test('a Mac switched back to its own numbers never shows a page record left over', async (t) => {
  const d = fixture(t);
  await d.goRemote();
  assert.equal((await d.weekly()).click.used, 40);
  d.store.saveSettings({ proxyRole: 'host' });
  assert.equal((await d.weekly()).click.used, 5);
  assert.deepEqual((await d.service.state()).pageCards, []);
});

test('a page without a usage block, a malformed one, or a tag two cards share pairs nothing', async (t) => {
  const d = fixture(t);
  const status = JSON.parse(await pageStatusBody());
  const replies = [
    { ...status, usage: undefined },
    { ...status, usage: { ...status.usage, accounts: [{ matches: ['not-a-tag'], windows: [] }] } },
    { ...status, usage: { ...status.usage, accounts: [...status.usage.accounts, { ...status.usage.accounts[0], windows: [] }] } },
  ];
  let reply = replies[0];
  d.setReply(async () => new Response(JSON.stringify(reply)));
  await d.goRemote();
  for (const [index, next] of replies.entries()) {
    reply = next;
    await d.advance(60_000);
    const cards = await d.weekly();
    assert.equal(cards.click.used, 5, `reply ${index}`);
  }
});

// #850 — the Studio, 2026-11-20: four cards lost their weekly numbers once a
// minute. The M5's only copy of a reading came back to the page as a
// 'pool-hub' row naming the M5 (its daemon takes the page's equal copy), the
// page dropped every 'pool-hub' row, the window vanished, the M5 showed its
// own row again, and round it went.
//
// TRIPWIRE page-daemon-loop-keeps-windows: real page build -> real remote
// daemon merge -> real page build, three rounds. A window must never vanish.
test('TRIPWIRE page-daemon-loop-keeps-windows: a reading only one machine holds survives the round trip', async (t) => {
  const d = fixture(t);
  const observedAt = ago(13 * 3_600_000);
  d.store.recordUsage(d.accounts.click.id, { scope: 'weekly', usedPercent: 0, resetsAt: RESET, observedAt, source: 'claude-oauth-api' });
  // The M5's daemon state as the page reads it: this test's remote daemon.
  const m5State = async () => {
    const value = await d.service.state();
    return { accounts: value.accounts, usage: value.usage };
  };
  const page = async () => buildDeck({
    Studio: { name: 'Studio', remote: false, ok: true, stateAt: Date.now(), state: { accounts: [], usage: [] }, forecast: null },
    M5: { name: 'M5', remote: true, ok: true, stateAt: Date.now(), state: await m5State(), forecast: null },
  }, Date.now());
  let deck = await page();
  d.setReply(async () => new Response(JSON.stringify({
    generatedAt: deck.generatedAt, sources: deck.sources.map(({ name, ok, reachable, readAt }) => ({ name, ok, reachable, readAt })),
    usage: deck.hubUsage,
  })));
  await d.goRemote();
  for (let round = 1; round <= 3; round += 1) {
    const click = deck.accounts.find((a) => a.label === 'Click AI');
    const weekly = click?.windows.find((w) => w.title === 'Weekly · all models');
    assert.ok(weekly, `round ${round}: the weekly window is on the card`);
    assert.deepEqual([weekly.remaining, weekly.source], [100, 'M5'], `round ${round}`);
    await d.advance(60_000);
    deck = await page();
  }
  const row = (await d.service.state()).usage.find((u) => u.accountId === d.accounts.click.id && u.scope === 'weekly');
  assert.deepEqual([row.source, row.hubSource], ['pool-hub', 'M5'], 'the daemon did swap in the echo, so the loop really ran');
});

// #866 review: the daemon's copy of a page reading kept the percent and source
// but wrote detail {}, so the Fable weekly lost its "unconfirmed" flag on the way.
test('a page reading marked unconfirmed keeps the mark on the daemon row', async (t) => {
  const d = fixture(t);
  const state = pageDaemonState();
  state.usage.push({ accountId: 'p1', scope: 'Fable weekly', usedPercent: 30, resetsAt: RESET, observedAt: ago(5 * 60_000), source: 'claude-oauth-api', detail: { unconfirmed: true } });
  d.setReply(async () => new Response(await pageStatusBody(state)));
  await d.goRemote();
  const click = (await d.service.state()).usage.filter((u) => u.accountId === d.accounts.click.id).map((u) => [u.scope, u.detail]);
  assert.deepEqual(click.sort(), [['Fable weekly', { unconfirmed: true }], ['weekly', {}]]);
});

// #868 (Tim, 2026-11-21): the Mac app lists every card the page has. A card no
// account on this Mac matches (here a Team seat) comes through read-only.
test('TRIPWIRE every-page-card: a page card this Mac has no account for is listed read-only with its name', async (t) => {
  const d = fixture(t);
  const state = pageDaemonState();
  state.accounts.push({ id: 'p4', provider: 'claude', label: 'Team Seat', enabled: true, identity: 'deck@example.invalid',
    metadata: { claudeAccountUuid: DECK_UUID, claudeTeamOrganizationUuid: '00000000-0000-4000-8000-0000000000aa' } });
  state.usage.push({ accountId: 'p4', scope: 'weekly', usedPercent: 30, resetsAt: RESET, observedAt: ago(2 * 60_000), source: 'claude-oauth-api', detail: {} });
  d.setReply(async () => new Response(await pageStatusBody(state)));
  await d.goRemote();
  const value = await d.service.state();
  assert.deepEqual(value.pageCards.map((c) => [c.label, c.team, c.provider, c.usage.map((u) => [u.accountId === c.id, u.scope, u.usedPercent, u.source])]),
    [['Team Seat', true, 'claude', [[true, 'weekly', 30, 'pool-hub']]]], 'only the card no local account matches');
  assert.ok(value.pageCards[0].id.startsWith('page:') && !value.accounts.some((a) => a.id === value.pageCards[0].id), 'never an account');
  assert.equal(value.usage.some((u) => u.accountId === value.pageCards[0].id), false, 'its rows stay off the account usage');
});

// #869 review: two page cards listing one local tag pair with nothing, so
// both stay listed instead of showing nowhere.
test('page cards an account here cannot take unambiguously stay listed', async (t) => {
  const d = fixture(t);
  const status = JSON.parse(await pageStatusBody());
  const click = status.usage.accounts.find((a) => a.label === 'ClickAI Skills');
  status.usage.accounts.push({ ...click, label: 'Click Twin' });
  d.setReply(async () => new Response(JSON.stringify(status)));
  await d.goRemote();
  const value = await d.service.state();
  assert.deepEqual(value.pageCards.map((c) => c.label).sort(), ['Click Twin', 'ClickAI Skills']);
  assert.equal(new Set(value.pageCards.map((c) => c.id)).size, 2, 'each card has its own id');
  for (const card of value.pageCards) assert.ok(card.usage.every((u) => u.accountId === card.id));
  assert.equal((await d.weekly()).click.used, 5, 'and neither overlays the account');
  assert.equal((await d.weekly()).deck.used, 12, 'a unique match still overlays and is not listed');
});

// #869 review: the page cuts a long name to 64 characters, never through an
// emoji, and the remote Mac accepts that name rather than the whole block.
test('a long card name with an emoji reaches the remote Mac whole', async (t) => {
  const d = fixture(t);
  const state = pageDaemonState();
  state.accounts[0].label = `${'a'.repeat(63)}\u{1F600}tail`;
  const status = JSON.parse(await pageStatusBody(state));
  const click = status.usage.accounts.find((a) => a.label?.startsWith('aaa'));
  assert.equal(click.label, `${'a'.repeat(63)}\u{1F600}`, 'cut after the emoji, not inside it');
  status.usage.accounts = status.usage.accounts.map((a) => (a === click ? { ...a, matches: ['f'.repeat(24)] } : a));
  d.setReply(async () => new Response(JSON.stringify(status)));
  await d.goRemote();
  assert.deepEqual((await d.service.state()).pageCards.map((c) => c.label), [`${'a'.repeat(63)}\u{1F600}`]);
});

test('page-only cards go away with the page numbers', async (t) => {
  const d = fixture(t);
  assert.deepEqual((await d.service.state()).pageCards, [], 'a Mac that never asked the page lists none');
});

// #868, the page's rule from #864: a fresh reading hides the account's windows
// read 6 hours or more before it; an all-old account keeps every window.
test('a window 6 hours behind the account\'s fresh newest reading is dropped; an all-old account keeps its windows', async (t) => {
  const d = fixture(t);
  d.store.recordUsage(d.accounts.click.id, { scope: 'Fable weekly', usedPercent: 50, resetsAt: RESET, observedAt: ago(10 * 3_600_000), source: 'claude-oauth-api' });
  const old = d.store.saveAccount({ provider: 'claude', label: 'Old', identity: 'old@example.invalid', profileRef: path.join(os.tmpdir(), 'modeldeck-hub-usage-old') });
  d.store.recordUsage(old.id, { scope: 'weekly', usedPercent: 33, resetsAt: RESET, observedAt: ago(30 * 3_600_000), source: 'claude-oauth-api' });
  d.store.recordUsage(old.id, { scope: '5-hour', usedPercent: 9, resetsAt: RESET, observedAt: ago(40 * 3_600_000), source: 'claude-oauth-api' });
  await d.goRemote();
  const scopes = (id) => (d.service.state().then((v) => v.usage.filter((u) => u.accountId === id).map((u) => u.scope).sort()));
  assert.deepEqual(await scopes(d.accounts.click.id), ['weekly'], 'the page\'s fresh weekly hides the 10-hour-old Fable weekly');
  assert.deepEqual(await scopes(old.id), ['5-hour', 'weekly'], 'nothing fresh, so nothing dropped');
});

// #871: the page's Codex card reaches the deck as a Codex card, and one bad or
// unknown entry is handled without mixing it into the Claude cards.
const planCard = (extra = {}) => ({ provider: 'codex', id: 'a'.repeat(24), label: 'Sample Plan', plan: 'Pro',
  windows: [{ scope: 'weekly', usedPercent: 21, resetsAt: RESET, observedAt: ago(60_000), source: 'Linux · Codex' }], ...extra });

test('TRIPWIRE codex-card-on-the-deck: a page plan card is listed under its own provider, read-only', async (t) => {
  const d = fixture(t);
  const status = JSON.parse(await pageStatusBody());
  status.usage.planCards = [planCard(), planCard({ provider: 'some-later-provider', id: 'not an id' })];
  d.setReply(async () => new Response(JSON.stringify(status)));
  await d.goRemote();
  const value = await d.service.state();
  assert.deepEqual(value.pageCards.map(({ usage, ...c }) => [c, usage.map((u) => [u.accountId === c.id, u.scope, u.remainingPercent, u.hubSource])]), [[
    { id: `page:codex:${'a'.repeat(12)}`, provider: 'codex', label: 'Sample Plan', team: false, plan: 'Pro' }, [[true, 'weekly', 79, 'Linux · Codex']],
  ]], 'a provider this daemon does not know is left out');
  assert.equal(value.accounts.some((a) => a.provider === 'codex'), false, 'registers no account, so nothing runs codex');
  assert.equal((await d.weekly()).click.used, 40, 'the Claude cards are unchanged');
});

test('TRIPWIRE codex-bad-card-stays-alone: a malformed plan card is left out and costs no other card (#872 review)', async (t) => {
  for (const bad of [{ id: 'x' }, { label: 'someone@example.invalid' }, { plan: ' ' }, { windows: [{ scope: 'weekly', usedPercent: 101 }] },
    { windows: [{ scope: 'weekly', usedPercent: 21, resetsAt: '+058942-11-21T00:00:00.000Z', observedAt: ago(60_000), source: null }] }]) {
    const d = fixture(t);
    const status = JSON.parse(await pageStatusBody());
    status.usage.planCards = [null, planCard(bad), planCard(), planCard()];
    d.setReply(async () => new Response(JSON.stringify(status)));
    await d.goRemote();
    const first = `page:codex:${'a'.repeat(12)}`;
    assert.deepEqual((await d.service.state()).pageCards.map((c) => c.id), [first, `${first}:2`], JSON.stringify(bad));
    assert.equal((await d.weekly()).click.used, 40);
  }
});

// #873: the Google card, and the "a person opened the deck" note it depends on.
test('TRIPWIRE google-opened-note: only an opened deck tells the page, and a coming reading is fetched soon after', async (t) => {
  const d = fixture(t);
  const status = JSON.parse(await pageStatusBody());
  const notes = [];
  let refreshing = false;
  d.setReply(async (_url, options) => { notes.push(options.headers?.['X-ModelDeck-Opened'] ?? null); return new Response(JSON.stringify({ ...status, ...(refreshing ? { refreshing } : {}) })); });
  assert.deepEqual(await d.service.deckOpened(), { refreshing: false }, 'a Mac with no usage page asks nobody');
  await d.goRemote();
  await d.service.state();
  await d.service.readPoolHub();
  assert.deepEqual(notes, [null, null], 'polls and state reads never say so');
  assert.deepEqual(await d.service.deckOpened(), { refreshing: false });
  refreshing = true;
  assert.deepEqual(await d.service.deckOpened(), { refreshing: true });
  assert.equal(d.nextRead(), 5_000, 'the next read comes soon');
  refreshing = false;
  await d.service.readPoolHub();
  assert.deepEqual(notes, [null, null, '1', '1', null], 'said once per open');
  assert.equal(d.nextRead(), 60_000);
  void d.service.readPoolHub();
  await d.service.deckOpened();
  assert.deepEqual(notes.slice(5), [null, '1'], 'opened during a poll: said right after it, not a minute later');
});

test('google card: listed under Google with its plan and what went wrong', async (t) => {
  const d = fixture(t);
  const status = JSON.parse(await pageStatusBody());
  status.usage.planCards = [planCard({ provider: 'google', label: 'Google AI', plan: 'Ultra', problem: 'Google’s program is signed out', email: 'sample@example.invalid' }),
    planCard({ provider: 'google', id: 'b'.repeat(24), email: 'no email' }),
    { provider: 'google', id: 'c'.repeat(24), label: 'Google AI', plan: 'Ultra', problem: 'Google’s program isn’t installed here', windows: [] }];
  d.setReply(async () => new Response(JSON.stringify(status)));
  await d.goRemote();
  const [{ usage, ...card }, second, neverRead] = (await d.service.state()).pageCards;
  assert.equal('email' in second, false, 'anything but an email is dropped');
  assert.deepEqual([neverRead.problem, neverRead.usage], ['Google’s program isn’t installed here', []], 'a card never read yet keeps its reason (#874 review)');
  assert.deepEqual(card, { id: `page:google:${'a'.repeat(12)}`, provider: 'google', label: 'Google AI', team: false, plan: 'Ultra', problem: 'Google’s program is signed out', email: 'sample@example.invalid' });
  assert.equal(usage[0].remainingPercent, 79);
});
