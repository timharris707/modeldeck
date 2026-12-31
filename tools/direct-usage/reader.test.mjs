import test from 'node:test';
import { withDirect, buildDeck } from '../phone-deck/server.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  collect, readFolders, readEntryFolders, readingsFromLine, activityFromLine, codexReadingsFromLine, KEEP_MS, MAX_READINGS,
} from './reader.mjs';

const READER = fileURLToPath(new URL('./reader.mjs', import.meta.url));
const NOW = Date.parse('2026-11-19T19:00:00.000Z');

// A saved T3 line, in the shape T3 wrote on 2026-11-19 (ids replaced).
function t3Line(at, entry, payload) {
  return `[${at}] NTIVE: ${JSON.stringify({
    provider: 'claudeAgent', protocol: 'claude-agent-sdk.query', kind: 'protocol',
    providerSessionId: `provider-session:provider-instance:${entry}:thread:mcp%3Aabc`,
    event: { direction: 'incoming', stage: 'decoded', payload },
  })}`;
}
const rateEvent = (utilization, extra = {}) => ({
  type: 'rate_limit_event',
  rate_limit_info: {
    status: 'allowed', resetsAt: 1795593600, rateLimitType: 'seven_day', isUsingOverage: false,
    unifiedWindows: { seven_day: { utilization, resetsAt: 1795593600, status: 'allowed' } },
    ...extra,
  },
  uuid: '00000000-0000-4000-8000-000000000001', session_id: '00000000-0000-4000-8000-000000000002',
});
const assistant = { type: 'assistant', message: { content: [] } };

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-direct-'));
  const accountsDir = path.join(home, '.claude-accounts');
  const t3 = path.join(home, '.t3', 'userdata');
  fs.mkdirSync(path.join(t3, 'logs', 'provider'), { recursive: true });
  for (const [name, uuid] of [['alpha', 'uuid-alpha'], ['beta', 'uuid-beta']]) {
    fs.mkdirSync(path.join(accountsDir, name), { recursive: true });
    fs.writeFileSync(path.join(accountsDir, name, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: uuid, emailAddress: `${name}@example.test`, planDisplayName: 'Ultra', organizationRateLimitTier: 'default_claude_max_20x' },
      mcpServers: { x: { env: { SECRET: 'not-for-output' } } },
    }));
  }
  fs.writeFileSync(path.join(t3, 'settings.json'), JSON.stringify({
    providerInstances: {
      'claude-alpha': { config: { homePath: path.join(accountsDir, 'alpha') } },
      'claude-beta': { config: {}, environment: [{ name: 'CLAUDE_CONFIG_DIR', value: path.join(accountsDir, 'beta') }] },
      'claude-pool': { config: { homePath: path.join(home, '.claude-pool') } },
    },
  }));
  const paths = {
    accountsDir,
    t3Settings: path.join(t3, 'settings.json'),
    t3Logs: path.join(t3, 'logs', 'provider'),
    cacheFile: path.join(home, '.cache', 'modeldeck', 'direct-usage', 'state.json'),
  };
  const log = (name, lines) => fs.appendFileSync(path.join(paths.t3Logs, name), `${lines.join('\n')}\n`);
  // Claude Code's own last answer, in the folder's .claude.json (2026-12-31).
  const save = (name, fetchedAt, utilization, extra = {}) => {
    const file = path.join(accountsDir, name, '.claude.json');
    const own = JSON.parse(fs.readFileSync(file, 'utf8'));
    own.cachedUsageUtilization = { accountUuid: own.oauthAccount.accountUuid, fetchedAtMs: Date.parse(fetchedAt), utilization, ...extra };
    fs.writeFileSync(file, JSON.stringify(own));
  };
  return { home, paths, log, save };
}

test('folders expose only the account uuid and plan, never the email or other settings', () => {
  const { paths } = fixture();
  const folders = readFolders(paths.accountsDir);
  assert.deepEqual(folders.map((f) => Object.keys(f).sort()), [
    ['accountUuid', 'folder', 'organizationUuid', 'plan', 'rateLimitTier', 'team'], ['accountUuid', 'folder', 'organizationUuid', 'plan', 'rateLimitTier', 'team'],
  ]);
  assert.doesNotMatch(JSON.stringify(folders), /example\.test|not-for-output/);
});

test('T3 entries map to folders directly under the accounts directory only', () => {
  const { paths } = fixture();
  const map = readEntryFolders(paths.t3Settings, paths.accountsDir);
  assert.deepEqual([...map], [['claude-alpha', 'alpha'], ['claude-beta', 'beta']]);
});

test('a rate-limit line becomes a weekly reading in percent with ISO times', () => {
  const map = new Map([['claude-alpha', 'alpha']]);
  const line = t3Line('2026-11-19T18:57:57.588Z', 'claude-alpha', rateEvent(0.86));
  assert.deepEqual(readingsFromLine(line, map), [{
    folder: 'alpha', accountUuid: null, organizationUuid: null, entry: 'claude-alpha', source: 't3', scope: 'weekly', usedPercent: 86,
    resetsAt: '2026-11-25T08:00:00.000Z', status: 'allowed', observedAt: '2026-11-19T18:57:57.588Z',
  }]);
  // An unmapped entry (the retired pool) yields nothing; other lines are not readings.
  assert.deepEqual(readingsFromLine(t3Line('2026-11-19T18:57:57.588Z', 'claude-pool', rateEvent(0.5)), map), []);
  assert.equal(readingsFromLine(t3Line('2026-11-19T18:57:57.588Z', 'claude-alpha', assistant), map), null);
  assert.equal(readingsFromLine('not a log line "rate_limit_event"', map), null);
});

test('a five-hour window is read when Claude Code reports one, and the older top-level shape still works', () => {
  const map = new Map([['claude-alpha', 'alpha']]);
  const both = rateEvent(0.1, { unifiedWindows: {
    seven_day: { utilization: 0.1, resetsAt: 1795593600 }, five_hour: { utilization: 0.42, resetsAt: 1795500000 },
  } });
  assert.deepEqual(readingsFromLine(t3Line('2026-11-19T18:00:00.000Z', 'claude-alpha', both), map).map((r) => [r.scope, r.usedPercent]),
    [['weekly', 10], ['5-hour', 42]]);
  const old = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: 1794988800, rateLimitType: 'seven_day', utilization: 0.86 } };
  assert.deepEqual(readingsFromLine(t3Line('2026-11-17T23:00:49.234Z', 'claude-alpha', old), map).map((r) => [r.scope, r.usedPercent, r.status]),
    [['weekly', 86, 'allowed_warning']]);
});

test('collect reads only new bytes on the next run and keeps earlier readings', () => {
  const { paths, log } = fixture();
  log('events.a.log', [
    t3Line('2026-11-19T18:00:00.000Z', 'claude-alpha', assistant),
    t3Line('2026-11-19T18:00:01.000Z', 'claude-alpha', rateEvent(0.08)),
  ]);
  let out = collect({ paths, now: NOW });
  assert.deepEqual(out.readings.map((r) => r.usedPercent), [8]);
  const cache = JSON.parse(fs.readFileSync(paths.cacheFile, 'utf8'));
  assert.equal(cache.files['events.a.log'].offset, fs.statSync(path.join(paths.t3Logs, 'events.a.log')).size);
  assert.equal(fs.statSync(paths.cacheFile).mode & 0o777, 0o600);

  log('events.a.log', [t3Line('2026-11-19T18:30:00.000Z', 'claude-alpha', rateEvent(0.09))]);
  out = collect({ paths, now: NOW });
  assert.deepEqual(out.readings.map((r) => r.usedPercent), [8, 9]);
  // The log is pruned by T3: the reading survives in the cache.
  fs.rmSync(path.join(paths.t3Logs, 'events.a.log'));
  out = collect({ paths, now: NOW });
  assert.deepEqual(out.readings.map((r) => r.usedPercent), [8, 9]);
});

test('a half-written last line waits for its newline', () => {
  const { paths } = fixture();
  const file = path.join(paths.t3Logs, 'events.b.log');
  const line = t3Line('2026-11-19T18:00:01.000Z', 'claude-beta', rateEvent(0.2));
  fs.writeFileSync(file, line.slice(0, 40));
  assert.deepEqual(collect({ paths, now: NOW }).readings, []);
  fs.appendFileSync(file, `${line.slice(40)}\n`);
  assert.deepEqual(collect({ paths, now: NOW }).readings.map((r) => [r.folder, r.usedPercent]), [['beta', 20]]);
});

test('readings older than the keep window are dropped', () => {
  const { paths, log } = fixture();
  const old = new Date(NOW - KEEP_MS - 60_000).toISOString();
  log('events.c.log', [t3Line(old, 'claude-alpha', rateEvent(0.5)), t3Line('2026-11-19T18:00:00.000Z', 'claude-alpha', rateEvent(0.6))]);
  assert.deepEqual(collect({ paths, now: NOW }).readings.map((r) => r.usedPercent), [60]);
});

test('format warning: conversations reached Claude but none left a reading', () => {
  const { paths, log } = fixture();
  log('events.d.log', [t3Line('2026-11-19T18:00:00.000Z', 'claude-alpha', assistant)]);
  log('events.e.log', [t3Line('2026-11-19T18:10:00.000Z', 'claude-beta', assistant)]);
  let health = collect({ paths, now: NOW }).health;
  assert.equal(health.conversationsLastDay, 2);
  assert.equal(health.formatWarning, true);
  log('events.e.log', [t3Line('2026-11-19T18:10:01.000Z', 'claude-beta', rateEvent(0.1))]);
  health = collect({ paths, now: NOW }).health;
  assert.equal(health.formatWarning, false);
  assert.equal(health.withoutReadingLastDay, 1);
});

test('activity counts only assistant lines on mapped entries', () => {
  const map = new Map([['claude-alpha', 'alpha']]);
  assert.deepEqual(activityFromLine(t3Line('2026-11-19T18:00:00.000Z', 'claude-alpha', assistant), map),
    { at: Date.parse('2026-11-19T18:00:00.000Z'), folder: 'alpha' });
  assert.equal(activityFromLine(t3Line('2026-11-19T18:00:00.000Z', 'claude-pool', assistant), map), null);
});

test('no-cache mode writes nothing', () => {
  const { paths, log } = fixture();
  log('events.f.log', [t3Line('2026-11-19T18:00:01.000Z', 'claude-alpha', rateEvent(0.08))]);
  assert.equal(collect({ paths, now: NOW, useCache: false }).readings.length, 1);
  assert.equal(fs.existsSync(paths.cacheFile), false);
});

test('piped over stdin as the page does over SSH, it prints one JSON object', () => {
  const { home, paths, log } = fixture();
  log('events.g.log', [t3Line(new Date().toISOString(), 'claude-alpha', rateEvent(0.08))]);
  const run = spawnSync(process.execPath, ['--input-type=module'], {
    input: fs.readFileSync(READER),
    env: { PATH: process.env.PATH, HOME: home, MD_DIRECT_READER_MAIN: '1', MD_DIRECT_NO_CACHE: '1' },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.folders.map((f) => f.folder), ['alpha', 'beta']);
  assert.deepEqual(out.readings.map((r) => [r.folder, r.usedPercent]), [['alpha', 8]]);
  assert.equal(fs.existsSync(paths.cacheFile), false);
});

// Tripwire for the safety contract (#834): the reader must never reach for a
// sign-in token or the network. A change that needs any of these is a design
// change, not a fix.
test('the reader never names a credential store or a network API', () => {
  const src = fs.readFileSync(READER, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  for (const banned of [/credentials/i, /keychain/i, /security\s/, /\bfetch\s*\(/, /node:https?/, /node:net/, /child_process/, /accessToken|refreshToken/]) {
    assert.doesNotMatch(src, banned, `reader.mjs must not use ${banned}`);
  }
});

// #834 review (CodeRabbit): an unreadable accounts folder is a failed read,
// not "no accounts", so the page keeps its last cards and warns.
test('an unreadable accounts folder fails the read; a missing one is just empty', { skip: process.getuid?.() === 0 ? 'root reads anything' : false }, () => {
  const { paths } = fixture();
  fs.chmodSync(paths.accountsDir, 0o000);
  try {
    assert.throws(() => collect({ paths, now: NOW, useCache: false }), /EACCES|EPERM/);
  } finally {
    fs.chmodSync(paths.accountsDir, 0o700);
  }
  fs.rmSync(paths.accountsDir, { recursive: true });
  assert.deepEqual(collect({ paths, now: NOW, useCache: false }).folders, []);
});

test('a folder signed in to another account drops the old account\'s readings', () => {
  const { paths, log } = fixture();
  log('events.h.log', [t3Line('2026-11-19T18:00:01.000Z', 'claude-alpha', rateEvent(0.4))]);
  assert.deepEqual(collect({ paths, now: NOW }).readings.map((r) => [r.folder, r.accountUuid]), [['alpha', 'uuid-alpha']]);
  const file = path.join(paths.accountsDir, 'alpha', '.claude.json');
  fs.writeFileSync(file, JSON.stringify({ oauthAccount: { accountUuid: 'uuid-other', planDisplayName: 'Pro' } }));
  assert.deepEqual(collect({ paths, now: NOW }).readings, []);
  log('events.h.log', [t3Line('2026-11-19T18:30:00.000Z', 'claude-alpha', rateEvent(0.05))]);
  assert.deepEqual(collect({ paths, now: NOW }).readings.map((r) => [r.accountUuid, r.usedPercent]), [['uuid-other', 5]]);
});

test('the history cap never drops a quiet account\'s latest reading', () => {
  const { paths, log } = fixture();
  const lines = [t3Line('2026-11-18T00:00:00.000Z', 'claude-alpha', rateEvent(0.3))];
  for (let i = 0; i < MAX_READINGS; i++) {
    lines.push(t3Line(new Date(Date.parse('2026-11-18T01:00:00.000Z') + i * 1000).toISOString(), 'claude-beta', rateEvent((i % 100) / 100)));
  }
  log('events.i.log', lines);
  const out = collect({ paths, now: NOW });
  assert.ok(out.readings.some((r) => r.folder === 'alpha' && r.usedPercent === 30));
  assert.equal(out.readings.length, MAX_READINGS + 1);
});

// #859 — the Studio and the Linux box, 2026-11-20: Tim's personal Insight plan
// (folder insight) and his seat on Insight's Claude Team plan (folder
// insight-team) share one account id; only the organization differs.
// TRIPWIRE direct-readings-keep-plans-apart: neither folder's readings may
// ever land on the other, and an older reading with no organization is
// dropped while the account id is shared.
test('TRIPWIRE direct-readings-keep-plans-apart: one account id, two organizations, no mixing', () => {
  const { paths, log } = fixture();
  const write = (name, org, type) => fs.writeFileSync(path.join(paths.accountsDir, name, '.claude.json'), JSON.stringify({
    oauthAccount: { accountUuid: 'uuid-shared', organizationUuid: org, organizationType: type, planDisplayName: type === 'claude_team' ? null : 'Max' },
  }));
  write('alpha', 'org-personal', 'claude_max');
  write('beta', 'org-team', 'claude_team');
  log('events.a.log', [t3Line('2026-11-19T18:57:57.000Z', 'claude-alpha', rateEvent(0.10))]);
  log('events.b.log', [t3Line('2026-11-19T18:58:57.000Z', 'claude-beta', rateEvent(0.70))]);
  const out = collect({ paths, now: NOW });
  assert.deepEqual(out.folders.map((f) => [f.folder, f.organizationUuid, f.team]), [['alpha', 'org-personal', false], ['beta', 'org-team', true]]);
  assert.deepEqual(out.readings.map((r) => [r.folder, r.organizationUuid, r.usedPercent]), [['alpha', 'org-personal', 10], ['beta', 'org-team', 70]]);
  // The personal folder signs in to the Team seat: its earlier reading goes.
  write('alpha', 'org-team', 'claude_team');
  assert.deepEqual(collect({ paths, now: NOW }).readings.map((r) => [r.folder, r.usedPercent]), [['beta', 70]]);
});

// #862: readings saved before readings carried an organization stay on their own
// folder when another folder starts sharing the account id (the Insight card
// went empty when insight-team appeared), and never show on the other folder.
test('TRIPWIRE older readings stay on their own folder when a Team folder shares the account id', () => {
  const { paths, log } = fixture();
  const write = (name, org, type) => fs.writeFileSync(path.join(paths.accountsDir, name, '.claude.json'), JSON.stringify({
    oauthAccount: { accountUuid: 'uuid-shared', organizationUuid: org, organizationType: type },
  }));
  write('alpha', 'org-personal', 'claude_max');
  write('beta', 'org-personal-other', 'claude_max');
  collect({ paths, now: NOW });
  const cache = JSON.parse(fs.readFileSync(paths.cacheFile, 'utf8'));
  cache.readings.push({ folder: 'alpha', accountUuid: 'uuid-shared', entry: 'claude-alpha', source: 't3', scope: 'weekly', usedPercent: 50, resetsAt: null, status: null, observedAt: new Date(NOW - 60_000).toISOString() });
  fs.writeFileSync(paths.cacheFile, JSON.stringify(cache));
  write('beta', 'org-team', 'claude_team'); // the Team seat's folder
  const out = collect({ paths, now: NOW + 1_000 });
  assert.deepEqual(out.readings.filter((r) => r.usedPercent === 50).map((r) => r.folder), ['alpha']);
});

// #859 review: the folder moves from the personal plan to the Team seat before
// the run that first reads an event from before the move. That event must not
// be credited to the Team organization.
test('an event from before a folder changed organization is not credited to the new one', () => {
  const { paths, log } = fixture();
  const write = (org, type) => fs.writeFileSync(path.join(paths.accountsDir, 'alpha', '.claude.json'), JSON.stringify({
    oauthAccount: { accountUuid: 'uuid-alpha', organizationUuid: org, organizationType: type },
  }));
  write('org-personal', 'claude_max');
  collect({ paths, now: NOW }); // remembers alpha's organization
  write('org-team', 'claude_team');
  log('events.late.log', [t3Line(new Date(NOW - 60_000).toISOString(), 'claude-alpha', rateEvent(0.42))]);
  const out = collect({ paths, now: NOW + 3_600_000 });
  assert.deepEqual(out.readings.filter((r) => r.folder === 'alpha'), []);
  // An event after the change is credited normally.
  log('events.after.log', [t3Line(new Date(NOW + 3_700_000).toISOString(), 'claude-alpha', rateEvent(0.05))]);
  assert.deepEqual(collect({ paths, now: NOW + 3_800_000 }).readings.filter((r) => r.folder === 'alpha').map((r) => [r.organizationUuid, r.usedPercent]), [['org-team', 5]]);
});

// #859 review: a cached reading with no organization (from before readings
// carried one) stays while the folder keeps its organization, and goes once the
// folder changes organization after it.
test('an older reading with no organization goes once its folder changes organization', () => {
  const { paths } = fixture();
  const write = (org, type) => fs.writeFileSync(path.join(paths.accountsDir, 'alpha', '.claude.json'), JSON.stringify({
    oauthAccount: { accountUuid: 'uuid-alpha', organizationUuid: org, organizationType: type },
  }));
  write('org-personal', 'claude_max');
  collect({ paths, now: NOW });
  const cache = JSON.parse(fs.readFileSync(paths.cacheFile, 'utf8'));
  cache.readings.push({ folder: 'alpha', accountUuid: 'uuid-alpha', entry: 'claude-alpha', source: 't3', scope: 'weekly', usedPercent: 33, resetsAt: null, status: null, observedAt: new Date(NOW - 60_000).toISOString() });
  fs.writeFileSync(paths.cacheFile, JSON.stringify(cache));
  assert.deepEqual(collect({ paths, now: NOW + 1_000 }).readings.filter((r) => r.folder === 'alpha').map((r) => r.usedPercent), [33], 'unchanged organization keeps it');
  write('org-team', 'claude_team');
  assert.deepEqual(collect({ paths, now: NOW + 3_600_000 }).readings.filter((r) => r.folder === 'alpha'), [], 'gone after the change');
});

// #866 TRIPWIRE fable-week-from-t3: the pair Claude Code's own /usage screen
// confirmed on 2026-11-20 (medved1971, "Current week (all models)" 21% and
// "Current week (Fable)" 30%) against T3's rate_limit_event a minute earlier
// (seven_day 0.21, seven_day_overage_included 0.30). If Anthropic renames or
// re-means the undocumented field, compare /usage again and update this.
test('TRIPWIRE fable-week-from-t3: the second weekly window becomes the Fable weekly, marked unconfirmed', () => {
  const { paths, log } = fixture();
  log('events.f.log', [t3Line('2026-11-20T23:30:27.000Z', 'claude-alpha', rateEvent(0.21, {
    unifiedWindows: {
      seven_day: { utilization: 0.21, resetsAt: 1795356000, status: 'allowed' },
      seven_day_overage_included: { utilization: 0.30, resetsAt: 1795356000, status: 'allowed' },
    },
  }))]);
  const out = collect({ paths, now: NOW + 86_400_000 });
  assert.deepEqual(out.readings.map((r) => [r.scope, r.usedPercent, r.unconfirmed ?? false, r.resetsAt]), [
    ['weekly', 21, false, '2026-11-22T14:00:00.000Z'],
    ['Fable weekly', 30, true, '2026-11-22T14:00:00.000Z'],
  ]);
  const deck = withDirect({ accounts: [], usage: [] }, out);
  assert.deepEqual(deck.usage.map((u) => [u.scope, u.detail]), [['weekly', {}], ['Fable weekly', { unconfirmed: true }]]);
});

// ---------- Claude Code's own last answer (.claude.json) ----------

const WEEK = '2026-11-25T08:00:00.000Z';
const week = (percent, resetsAt = WEEK) => ({ seven_day: { utilization: percent, resets_at: resetsAt } });
const fableWeek = (percent, extra = {}) => ({ kind: 'weekly_scoped', group: 'weekly', percent, resets_at: WEEK, scope: { model: { id: null, display_name: 'Fable' } }, ...extra });
const brief = (out) => out.readings.map((r) => [r.folder, r.scope, r.usedPercent]);
const cardOf = (out, now) => buildDeck({ Studio: {
  name: 'Studio', listed: true, ok: true, stateAt: now, directOk: true, direct: out, state: withDirect({ accounts: [], usage: [] }, out), forecast: null,
} }, now).accounts[0];

test('TRIPWIRE saved-answer-becomes-rows: Claude Code\'s own last answer gives the 5-hour, weekly and named model weeks; nothing else of its file leaves', () => {
  const { home, paths, save } = fixture();
  save('alpha', '2026-11-19T18:58:00.000Z', {
    five_hour: { utilization: 3, resets_at: '2026-11-19T22:00:00+00:00' }, ...week(28.999999999999996, '2026-11-25T08:00:00+00:00'),
    seven_day_opus: { utilization: 55, resets_at: WEEK }, extra_usage: { utilization: 12, used_credits: 900 },
    limits: [{ kind: 'weekly_all', percent: 29, resets_at: WEEK, scope: null }, fableWeek(0), { kind: 'session', percent: 3, resets_at: WEEK }],
  }, { note: 'not-for-output' });
  const out = collect({ paths, now: NOW });
  const row = { folder: 'alpha', accountUuid: 'uuid-alpha', organizationUuid: null, entry: null, source: 'claude-code', status: null, observedAt: '2026-11-19T18:58:00.000Z' };
  assert.deepEqual(out.readings, [
    { ...row, scope: '5-hour', usedPercent: 3, resetsAt: '2026-11-19T22:00:00.000Z' },
    { ...row, scope: 'weekly', usedPercent: 29, resetsAt: WEEK },
    { ...row, scope: 'Fable weekly', usedPercent: 0, resetsAt: WEEK },
  ]);
  assert.deepEqual(cardOf(out, NOW).windows.map((w) => [w.title, w.remaining, w.unconfirmed ?? false, w.source]), [
    ['5-hour limit', 97, false, 'Studio · Claude Code'], ['Weekly · all models', 71, false, 'Studio · Claude Code'], ['Weekly · Fable', 100, false, 'Studio · Claude Code'],
  ]);
  // Piped as over SSH.
  save('alpha', new Date().toISOString(), week(12));
  const run = spawnSync(process.execPath, ['--input-type=module'], {
    input: fs.readFileSync(READER), env: { PATH: process.env.PATH, HOME: home, MD_DIRECT_READER_MAIN: '1' }, encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(brief(JSON.parse(run.stdout)), [['alpha', 'weekly', 12]]);
  for (const text of [JSON.stringify(out), run.stdout, run.stderr, fs.readFileSync(paths.cacheFile, 'utf8')]) assert.doesNotMatch(text, /@|not-for-output/);
});

test('a saved answer that is not as expected gives no rows and no error', () => {
  const at = '2026-11-19T18:58:00.000Z';
  const rows = (utilization, extra, when = at) => {
    const { paths, save } = fixture();
    save('alpha', when, utilization, extra);
    return brief(collect({ paths, now: NOW }));
  };
  const five = [['alpha', 'weekly', 5]];
  assert.deepEqual(rows(week(5)), five);
  assert.deepEqual(rows(week(5), {}, new Date(NOW + 6 * 60_000).toISOString()), [], 'a time ahead of the clock');
  assert.deepEqual(rows(week(5), {}, new Date(NOW + 4 * 60_000).toISOString()), five, 'clocks differ a little');
  for (const extra of [{ fetchedAtMs: null }, { fetchedAtMs: at }, { fetchedAtMs: -1 }, { fetchedAtMs: 1e300 }, { fetchedAtMs: undefined }]) assert.deepEqual(rows(week(5), extra), [], JSON.stringify(extra));
  for (const utilization of [null, 'x', {}, [], { seven_day: null, five_hour: 7, limits: {} }, week('5'), week(-1),
    { limits: [null, 7, {}, fableWeek('5'), fableWeek(5, { scope: null }), fableWeek(5, { scope: { model: { display_name: ' ' } } }), fableWeek(5, { kind: 'weekly_new' })] },
  ]) assert.deepEqual(rows(utilization), [], JSON.stringify(utilization));
  assert.deepEqual(rows({ ...week(104, 'later'), limits: 'x' }), [['alpha', 'weekly', 100]]);
  // One odd file or reset does not cost the others.
  const { paths, save } = fixture();
  save('beta', at, week(8, 'later'));
  fs.writeFileSync(path.join(paths.accountsDir, 'alpha', '.claude.json'), 'null');
  assert.deepEqual(collect({ paths, now: NOW }).readings.map((r) => [r.folder, r.usedPercent, r.resetsAt]), [['beta', 8, null]]);
});

// The answer stays in the file when someone else signs in to the folder.
test('TRIPWIRE saved-answer-keeps-its-account: an answer from before the folder changed account is never the new account\'s', () => {
  for (const [name, before, after] of [
    ['another account', { accountUuid: 'uuid-a' }, { accountUuid: 'uuid-b' }],
    ['the Team seat of the same login', { accountUuid: 'uuid-a', organizationUuid: 'org-1' }, { accountUuid: 'uuid-a', organizationUuid: 'org-2', organizationType: 'claude_team' }],
  ]) {
    const { paths, save } = fixture();
    const file = path.join(paths.accountsDir, 'alpha', '.claude.json');
    const at = (minutes) => new Date(NOW + minutes * 60_000).toISOString();
    fs.writeFileSync(file, JSON.stringify({ oauthAccount: before }));
    save('alpha', at(-2), week(40));
    assert.deepEqual(brief(collect({ paths, now: NOW })), [['alpha', 'weekly', 40]], name);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), oauthAccount: after }));
    assert.deepEqual(brief(collect({ paths, now: NOW + 60_000 })), [], name);
    assert.deepEqual(brief(collect({ paths, now: NOW + 120_000 })), [], `${name}, on the next run too`);
    save('alpha', at(5), week(7));
    assert.deepEqual(brief(collect({ paths, now: NOW + 6 * 60_000 })), [['alpha', 'weekly', 7]], name);
  }
});

test('TRIPWIRE saved-answer-fable-confirmed: the named Fable week beats the log\'s unconfirmed one, also when a newer line arrives', () => {
  const { paths, log, save } = fixture();
  const line = (at, fable) => log('events.f.log', [t3Line(at, 'claude-alpha', rateEvent(0.21, { unifiedWindows: {
    seven_day: { utilization: 0.21, resetsAt: 1795593600 }, seven_day_overage_included: { utilization: fable, resetsAt: 1795593600 },
  } }))]);
  const fable = (now) => {
    const w = cardOf(collect({ paths, now }), now).windows.find((x) => x.title === 'Weekly · Fable');
    return [w.remaining, w.unconfirmed ?? false];
  };
  line('2026-11-19T18:50:00.000Z', 0.30);
  assert.deepEqual(fable(NOW), [70, true], 'the log alone');
  save('alpha', '2026-11-19T18:40:00.000Z', { ...week(21), limits: [fableWeek(29)] });
  assert.deepEqual(fable(NOW), [71, false], 'an answer ten minutes older than the line');
  line('2026-11-19T19:30:00.000Z', 0.33);
  assert.deepEqual(fable(NOW + 3_600_000), [71, false], 'a newer line');
  // No new answer for over 6 hours: the log's number is back, with its mark.
  line('2026-11-20T01:00:00.000Z', 0.40);
  assert.deepEqual(fable(NOW + 7 * 3_600_000), [60, true]);
});

test('TRIPWIRE saved-answer-history: repeated answers about an idle account keep the first reading of a percent and the newest', () => {
  const { paths, save } = fixture();
  let now = NOW;
  for (let i = 0; i < 50; i++) {
    now = NOW + i * 5 * 60_000;
    // The same window's reset, a moment to either side.
    save('alpha', new Date(now).toISOString(), { ...week(20, i % 2 ? WEEK : '2026-11-25T07:59:59.600Z'), limits: [fableWeek(4)] });
    collect({ paths, now });
  }
  const out = collect({ paths, now });
  assert.deepEqual(out.readings.map((r) => [r.scope, r.usedPercent, r.observedAt]), [NOW, now].flatMap((at) => [
    ['weekly', 20, new Date(at).toISOString()], ['Fable weekly', 4, new Date(at).toISOString()],
  ]));
  assert.equal(JSON.parse(fs.readFileSync(paths.cacheFile, 'utf8')).readings.length, 4);
  assert.equal(cardOf(out, now).newestObservedAt, new Date(now).toISOString(), 'the card is as old as the newest answer');
  // A changed percent is a new point, and an older answer never moves it back.
  save('alpha', new Date(now + 60_000).toISOString(), week(21));
  collect({ paths, now: now + 60_000 });
  save('alpha', new Date(now - 60_000).toISOString(), week(20));
  const last = collect({ paths, now: now + 120_000 }).readings.filter((r) => r.scope === 'weekly');
  assert.deepEqual(last.map((r) => [r.usedPercent, r.observedAt]), [
    [20, new Date(NOW).toISOString()], [20, new Date(now).toISOString()], [21, new Date(now + 60_000).toISOString()],
  ]);
  assert.deepEqual(cardOf(collect({ paths, now: now + 120_000 }), now + 120_000).history.points.map(([, left]) => left), [80, 80, 79, 79]);
});

test('TRIPWIRE saved-answer-history-keeps-the-jump: idle hours after heavy use are a flat line, not a slope', () => {
  const { paths, save } = fixture();
  const HOUR = 3_600_000;
  let out;
  let now;
  for (let hour = 0; hour <= 34; hour++) {
    now = NOW + hour * HOUR;
    save('alpha', new Date(now).toISOString(), week(hour < 10 ? 20 : 45));
    out = collect({ paths, now });
  }
  const points = cardOf(out, now).history.points.map(([at, left]) => [Math.round((Date.parse(at) - NOW) / HOUR), left]);
  assert.deepEqual(points.filter(([hour]) => hour < 34), [[0, 80], [9, 80], [10, 55]]);
  assert.ok(points.filter(([hour]) => hour >= 34).every(([, left]) => left === 55));
});

// ---------- #871: Codex's own session files ----------

const WEEK_END = 1795593600;
const codexLine = (at, used, extra = {}) => JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type: 'token_count', info: null,
  rate_limits: { limit_id: 'codex', limit_name: null, primary: { used_percent: used, window_minutes: 10080, resets_at: WEEK_END }, secondary: null, plan_type: 'pro', ...extra } } });
const metaLine = (at, extra = {}) => JSON.stringify({ timestamp: at, type: 'session_meta', payload: { id: 'x', timestamp: at, ...extra } });

function codexFixture() {
  const f = fixture();
  const homeOf = (name) => path.join(f.home, 'codex-profiles', name);
  fs.writeFileSync(f.paths.t3Settings, JSON.stringify({ providerInstances: {
    codex: { driver: 'codex', enabled: true },
    'codex-main': { driver: 'codex', enabled: true, config: { homePath: homeOf('main') } },
    'codex-closed': { driver: 'codex', enabled: true, environment: [{ name: 'CODEX_HOME', value: homeOf('closed') }] },
    'codex-pool': { driver: 'codex', enabled: false, config: { homePath: homeOf('pool') } },
    'claude-alpha': { driver: 'claudeAgent', enabled: true, config: { homePath: path.join(f.home, '.claude-accounts', 'alpha') } },
  } }));
  const session = (name, file, lines, mtime = NOW) => {
    const p = path.join(homeOf(name), 'sessions', '2026', '11', '19', `rollout-${file}.jsonl`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, `${lines.join('\n')}\n`);
    fs.utimesSync(p, mtime / 1000, mtime / 1000);
    return p;
  };
  return { ...f, homeOf, session, codex: (opts = {}) => collect({ paths: f.paths, now: NOW, codex: true, ...opts }).codex };
}

test('TRIPWIRE codex-from-session-files: switched-on homes with a reading only; the sign-in file is never opened', (t) => {
  const { homeOf, session, codex, paths } = codexFixture();
  session('main', 'a', [metaLine('2026-11-19T17:00:00Z'), codexLine('2026-11-19T17:01:00Z', 20), codexLine('2026-11-19T17:05:00Z', 21)]);
  session('pool', 'b', [codexLine('2026-11-19T18:00:00Z', 77)]);
  // A closed account: still switched on in T3, last used weeks ago.
  session('closed', 'c', [codexLine('2026-10-20T18:00:00Z', 99)], NOW - KEEP_MS - 1000);
  fs.writeFileSync(path.join(homeOf('main'), 'auth.json'), 'not json');
  const opened = [];
  for (const fn of ['openSync', 'readFileSync']) {
    const real = fs[fn];
    t.mock.method(fs, fn, (p, ...rest) => { opened.push(String(p)); return real(p, ...rest); });
  }
  assert.deepEqual(codex(), [{ folder: 'main', plan: 'pro', readings: [
    { scope: 'weekly', usedPercent: 20, resetsAt: new Date(WEEK_END * 1000).toISOString(), observedAt: '2026-11-19T17:01:00.000Z', plan: 'pro' },
    { scope: 'weekly', usedPercent: 21, resetsAt: new Date(WEEK_END * 1000).toISOString(), observedAt: '2026-11-19T17:05:00.000Z', plan: 'pro' },
  ] }]);
  assert.ok(opened.some((p) => p.includes('rollout-a')));
  assert.equal(opened.some((p) => p.endsWith('auth.json')), false);
  assert.equal('codex' in collect({ paths, now: NOW }), false, 'only when asked');
});

test('TRIPWIRE codex-fork-copies: a forked session\'s restamped history never passes for a new reading', () => {
  const { session, codex } = codexFixture();
  session('main', 'old', [metaLine('2026-11-19T10:00:00Z'), codexLine('2026-11-19T10:01:00Z', 5), codexLine('2026-11-19T12:00:00Z', 30)]);
  const start = '2026-11-19T18:00:00.000Z';
  session('main', 'fork', [metaLine(start, { forked_from_id: 'old' }), metaLine('2026-11-19T10:00:00Z'), codexLine('2026-11-19T18:00:00.500Z', 5)]);
  assert.deepEqual(codex()[0].readings.map((r) => [r.usedPercent, r.observedAt.slice(11, 16)]), [[5, '10:01'], [30, '12:00']]);
  // Its own first reply counts, also when a later run reads it.
  session('main', 'fork', [codexLine('2026-11-19T18:01:00Z', 31)]);
  assert.equal(codex()[0].readings.at(-1).usedPercent, 31);
});

test('codex: later runs read only new bytes, and an idle account keeps its last reading for 8 days', () => {
  const { session, codex, paths } = codexFixture();
  const file = session('main', 'a', [codexLine('2026-11-19T17:01:00Z', 20), codexLine('2026-11-19T17:05:00Z', 21)]);
  codex();
  const size = fs.statSync(file).size;
  assert.equal(Object.values(JSON.parse(fs.readFileSync(paths.cacheFile, 'utf8')).codex)[0].files[path.join('2026', '11', '19', 'rollout-a.jsonl')].offset, size);
  // Codex compresses old sessions; the saved reading outlives the file.
  fs.rmSync(file);
  assert.deepEqual(codex({ now: NOW + 7 * 86_400_000 })[0].readings.map((r) => r.usedPercent), [20, 21]);
  assert.deepEqual(codex({ now: NOW + 9 * 86_400_000 }), [], 'then its card goes, so a closed account leaves the page');
});

test('TRIPWIRE codex-resaved-limits: limits saved again after one of their windows ended are not a reading (#872 review)', () => {
  const { session, codex } = codexFixture();
  const both = (at, used, ends) => codexLine(at, 0, { primary: { used_percent: used, window_minutes: 300, resets_at: Date.parse(ends) / 1000 }, secondary: { used_percent: 14, window_minutes: 10080, resets_at: WEEK_END } });
  session('main', 'a', [both('2026-11-19T11:00:00Z', 38, '2026-11-19T12:00:00Z'), both('2026-11-19T17:00:00Z', 38, '2026-11-19T12:00:00Z')]);
  assert.deepEqual(codex()[0].readings.map((r) => [r.scope, r.observedAt.slice(11, 16)]), [['5-hour', '11:00'], ['weekly', '11:00']]);
});

test('codex: window names follow their length; a separate model limit carries its name; junk is skipped', () => {
  const at = '2026-11-19T17:00:00Z';
  const both = { primary: { used_percent: 3, window_minutes: 299, resets_at: WEEK_END }, secondary: { used_percent: 104, window_minutes: 10079, resets_at: WEEK_END } };
  assert.deepEqual(codexReadingsFromLine(codexLine(at, 0, both)).map((r) => [r.scope, r.usedPercent]), [['5-hour', 3], ['weekly', 100]]);
  assert.deepEqual(codexReadingsFromLine(codexLine(at, 7, { limit_name: 'Sample-Spark' })).map((r) => r.scope), ['Sample-Spark weekly']);
  assert.deepEqual(codexReadingsFromLine(codexLine(at, 0, { primary: { used_percent: 0, window_minutes: 0 } })), []);
  assert.deepEqual(codexReadingsFromLine(codexLine('not a time', 5)), []);
  const [odd] = codexReadingsFromLine(codexLine(at, 5, { primary: { used_percent: 5, window_minutes: 10080, resets_at: WEEK_END * 1000 }, plan_type: ' ' }));
  assert.deepEqual([odd.resetsAt, odd.plan], [null, null], 'a reset past year 9999 or a blank plan is none (#872 review)');
  assert.deepEqual(codexReadingsFromLine(JSON.stringify({ timestamp: at, payload: { type: 'token_count', rate_limits: null } })), []);
  // Conversation text that quotes such an event is not one.
  assert.deepEqual(codexReadingsFromLine(JSON.stringify({ timestamp: at, payload: { type: 'message', "rate_limits": { primary: { used_percent: 9, window_minutes: 10080 } }, text: '"token_count"' } })), []);
});
