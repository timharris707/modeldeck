// Issue #385 — the Overview landing, CLICK-TESTED in a real DOM.
//
// THE NAMED TRIPWIRES of this file:
//
//   TRIPWIRE landing-answers-without-navigation (issue #366) — 'the page the
//   daemon serves IS the answer, and the why is one click away'. #366's premise
//   is that the dashboard must not be a data explorer a reader navigates into:
//   opening it, with nothing clicked and nothing typed, has to put the
//   availability verdict, the burn figure in subscriptions, the time chart and a
//   drillable project block on the page — and clicking the biggest block has to
//   land on the why, one crumb from home. The pieces are each pinned elsewhere
//   in this suite; the COMPOSITE — the landing needs no navigation — is what
//   #366 was filed for, and it is what a later slice can take away one piece at
//   a time (an app that opens on a detail view, a verdict demoted below the
//   chart, an inert block). Held on the BUILT bytes, at first paint, before any
//   event is dispatched. VERIFIED TO FAIL by seeding App's useRoute with
//   { level: 'detail' }: the served page opens on Model × effort, the crumb
//   reads that instead of Overview, and verdict, chart and blocks are all gone.
//
//   TRIPWIRE no-costs-on-the-page — stored request rows, which the page once
//   priced, bring back no Cost choice, no split by model and no dollar sign,
//   and opening the page leaves them in the database.
//
//   'provider stack order survives the load → Codex → Combined round-trip'
// Round 13's regression was that after visiting a single-provider scope and
// coming back to Combined, Codex stopped being the baseline band: Recharts
// assigns stack order by MOUNT order, so a series that leaves and re-enters the
// chart rejoins the stack on top wherever it sits in the series list. The fix is
// a chart keyed on the series set (DailyChart's stackKey) plus a fixed
// PROVIDER_STACK_ORDER; neither is observable from the source, so it is held
// here, on the drawn geometry, at the level a reader sees it.
//
// The page is driven against the REAL daemon readers — the fetch stub calls the
// app's own request listener, so these clicks also prove the landing's queries
// pass the readers' parameter validation. Placeholder identities and synthetic
// paths only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/db.mjs';
import { createApp } from '../src/server.mjs';
import { DASHBOARD_APP_HTML } from '../src/dashboard-app.mjs';
import {
  bootPage, installDom, installFetch, loadModule, waitFor,
} from '../dashboard/test-support/index.mjs';

// #450: these fixtures anchor "recent" events a couple of hours in the past
// and their tests click the chart's last ("today") bar — between 00:00 and
// 02:00 local the anchors crossed midnight, the last day emptied, and the
// suite failed two hours every day. Pin the process to a DST-free
// fixed-offset zone where it is currently early afternoon, so "a couple of
// hours ago" is always today at any wall-clock time, without disturbing the
// fixtures' hand-tuned burn/rounding numbers. (POSIX inverts the sign:
// Etc/GMT-5 means UTC+5.) The spawned daemon inherits TZ from process.env.
{
  const utcHour = new Date().getUTCHours();
  const offset = (((13 - utcHour) % 24) + 24) % 24;
  process.env.TZ = offset === 0 ? 'Etc/GMT'
    : offset <= 14 ? `Etc/GMT-${offset}` : `Etc/GMT+${24 - offset}`;
}


const PORT = 43385;
const TOKEN = 'overview-clicktest-placeholder-token';
const CLAUDE_PROJECT = '/placeholder/projects/alpha';
const CODEX_PROJECT = '/placeholder/projects/beta';
// Claude wears categorical slot 2 and Codex slot 1 (Overview's PROVIDER_SLOT).
// The marks carry the CSS variable verbatim, which makes them the series' own
// identifiers in the DOM.
const CLAUDE_INK = 'var(--cat-2)';
const CODEX_INK = 'var(--cat-1)';

function hoursAgo(hours) {
  return new Date(Date.now() - hours * 3600 * 1000).toISOString();
}

function transcriptRequest({ key, sessionId, observedAt, input, output }) {
  return {
    dedupeKey: key,
    requestId: null,
    sessionId,
    profileSlug: 'placeholder-claude-profile',
    messageId: key,
    recordUuid: null,
    model: 'claude-opus-5',
    effort: null,
    observedAt,
    inputTokens: input,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: input * 10,
    outputTokens: output,
    cacheCreationEphemeral5mInputTokens: 0,
    cacheCreationEphemeral1hInputTokens: 0,
    isSidechain: false,
    agentId: null,
  };
}

function proxyRecord({ requestId, observedAt, provider, model, source, total }) {
  return {
    requestId,
    machine: 'placeholder-machine',
    observedAt,
    source,
    provider,
    model,
    reasoningEffort: 'high',
    endpoint: '/v1/placeholder',
    userAgentClass: provider === 'claude' ? 'claude-code' : 'codex',
    failed: false,
    statusCode: 200,
    latencyMs: 10,
    ttftMs: 1,
    inputUncached: Math.round(total * 0.1),
    inputCacheRead: Math.round(total * 0.7),
    inputCacheWrite: 0,
    outputTotal: Math.round(total * 0.2),
    outputReasoning: 0,
    total,
  };
}

/**
 * A pool with both providers burning, and a project on each side, at two hours
 * inside the default 7-day range — enough for a stacked chart and a treemap.
 */
function seed(store, root) {
  const codexHome = path.join(root, 'codex-placeholder-home');
  fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  fs.chmodSync(codexHome, 0o700);
  const claude = store.saveAccount({
    provider: 'claude',
    label: 'Placeholder Claude One',
    identity: 'placeholder-claude@example.invalid',
    profileRef: path.join(root, 'claude-placeholder-home'),
  });
  const codex = store.saveAccount({
    provider: 'codex',
    label: 'Placeholder Codex One',
    identity: 'placeholder-codex@example.invalid',
    profileRef: codexHome,
  });
  // Rising weekly levels: burn is the sum of the RISES, so the first snapshot
  // only establishes the floor.
  for (const [account, levels] of [[claude, [10, 20, 40]], [codex, [5, 9, 15]]]) {
    levels.forEach((usedPercent, index) => {
      store.recordUsage(account.id, {
        scope: 'weekly',
        observedAt: hoursAgo([30, 26, 2][index]),
        usedPercent,
        resetsAt: hoursAgo(-48),
        source: 'overview-clicktest-fixture',
        detail: { fixture: 'placeholder' },
      });
    });
  }

  store.ingestTranscriptBatch({
    sessions: [{
      sessionId: 'placeholder-claude-session',
      profileSlug: 'placeholder-claude-profile',
      machine: 'placeholder-machine',
      cwd: CLAUDE_PROJECT,
      gitBranch: 'main',
      firstAt: hoursAgo(26),
      lastAt: hoursAgo(2),
    }],
    requests: [
      transcriptRequest({
        key: 'alpha-early', sessionId: 'placeholder-claude-session',
        observedAt: hoursAgo(26), input: 4000, output: 900,
      }),
      transcriptRequest({
        key: 'alpha-late', sessionId: 'placeholder-claude-session',
        observedAt: hoursAgo(2), input: 9000, output: 1800,
      }),
    ],
  });
  store.ingestCodexSession(
    {
      sessionId: 'placeholder-codex-session',
      profileSlug: 'placeholder-codex-profile',
      machine: 'placeholder-machine',
      cwd: CODEX_PROJECT,
      gitBranch: 'main',
      firstTimestamp: hoursAgo(26),
      lastTimestamp: hoursAgo(2),
      archived: false,
    },
    [
      {
        turnIndex: 0, turnId: 'turn-0', model: 'gpt-5.6-sol', reasoningEffort: 'medium',
        inputTokens: 9000, cachedInputTokens: 6000, cacheWriteInputTokens: 0,
        outputTokens: 900, reasoningOutputTokens: 300, totalTokens: 9900,
        timestamp: hoursAgo(26),
      },
      {
        turnIndex: 1, turnId: 'turn-1', model: 'gpt-5.6-sol', reasoningEffort: 'medium',
        inputTokens: 14000, cachedInputTokens: 9000, cacheWriteInputTokens: 0,
        outputTokens: 1200, reasoningOutputTokens: 400, totalTokens: 15200,
        timestamp: hoursAgo(2),
      },
    ],
  );
  // Stored request rows. Nothing on the page reads them (no-costs-on-the-page).
  store.ingestRequestUsage([
    proxyRecord({
      requestId: 'proxy-claude-1', observedAt: hoursAgo(26), provider: 'claude',
      model: 'claude-opus-5', source: 'placeholder-claude@example.invalid', total: 40000,
    }),
    proxyRecord({
      requestId: 'proxy-claude-2', observedAt: hoursAgo(2), provider: 'claude',
      model: 'claude-opus-5', source: 'placeholder-claude@example.invalid', total: 90000,
    }),
    proxyRecord({
      requestId: 'proxy-codex-1', observedAt: hoursAgo(2), provider: 'codex',
      model: 'gpt-5.6-sol', source: 'placeholder-codex-source-hash', total: 25000,
    }),
  ]);
  return { claude, codex };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-overview-click-'));
  const store = new Store(path.join(root, 'modeldeck.sqlite'));
  store.saveSettings({ usageAnalyticsEnabled: true });
  const accounts = seed(store, root);
  const service = {
    projectsRoot: root,
    startAutoRefresh() {},
    stopAutoRefresh() {},
    async state() {
      return store.state();
    },
  };
  const app = createApp({
    store,
    service,
    host: '127.0.0.1',
    port: PORT,
    mutationToken: TOKEN,
    laneManifestPath: path.join(root, 'absent-manifest.jsonl'),
  });
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { app, store, accounts };
}

/**
 * Mount the landing and wait for its first load to draw. installDom runs before
 * the bundle is imported because react-dom expects a document at module scope.
 *
 * The root and the window are torn down after each test: five live jsdom windows
 * each holding a mounted React tree (with its ResizeObserver and its timers) is a
 * leak that grows with every test added here.
 */
async function landing(t, options = {}) {
  const { forecastPayload = null } = options;
  const data = fixture(t);
  const dom = installDom({ width: 1040, height: 340 });
  installFetch(data.app, { host: `127.0.0.1:${PORT}` });
  if (forecastPayload) {
    const daemonFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (!String(url).startsWith('/api/usage/exhaustion-forecast')) return daemonFetch(url);
      const payload = typeof forecastPayload === 'function' ? forecastPayload(String(url)) : forecastPayload;
      return { ok: true, status: 200, async json() { return payload; } };
    };
  }
  const harness = await loadModule('test-support/mount.jsx');
  const root = harness.mountApp(document.getElementById('root'));
  t.after(() => {
    root.unmount();
    dom.window.close();
  });
  await waitFor(() => document.querySelector('.hero-figure'), 'the headline to load');
  await waitFor(() => seriesCount() > 0, 'the chart to draw');
  return data;
}

async function clickLabel(label, until, what) {
  const target = [...document.querySelectorAll('button')]
    .find((node) => node.textContent.trim() === label);
  assert.ok(target, 'a button labelled ' + JSON.stringify(label) + ' exists');
  target.click();
  await waitFor(until, what || 'the page to answer ' + JSON.stringify(label));
  return target;
}

/**
 * The drawn geometry of one stacked series, bucket by bucket. Every path command
 * the bar shape emits (M/L/Q/Z) takes coordinate PAIRS, so the flat number list
 * is x,y,x,y — the odd entries are the y's.
 */
function segments(ink) {
  const layer = [...document.querySelectorAll('.recharts-bar')]
    .find((node) => [...node.querySelectorAll('path')].some((mark) => mark.getAttribute('fill') === ink));
  if (!layer) return [];
  return [...layer.querySelectorAll('path')]
    .filter((mark) => mark.getAttribute('fill') === ink)
    .map((mark) => {
      const numbers = (mark.getAttribute('d').match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
      const ys = numbers.filter((value, index) => index % 2 === 1);
      return { top: Math.min(...ys), bottom: Math.max(...ys) };
    });
}

function seriesCount() {
  // The transparent full-height hit bar is a Bar too; it is not a series.
  return [...document.querySelectorAll('.recharts-bar')]
    .filter((node) => [...node.querySelectorAll('path')]
      .some((mark) => mark.getAttribute('fill') !== 'transparent')).length;
}

/** The drawn stacked series in an arbitrary document (seriesCount, unbound). */
function drawnSeriesIn(page) {
  return [...page.querySelectorAll('.recharts-bar')]
    .filter((node) => [...node.querySelectorAll('path')]
      .some((mark) => mark.getAttribute('fill') !== 'transparent')).length;
}

/** The blocks a reader can actually open, biggest first (the treemap's order). */
function openableBlocksIn(page) {
  return [...page.querySelectorAll('.treemap .block')]
    .filter((node) => node.getAttribute('aria-disabled') !== 'true');
}

test('TRIPWIRE landing-answers-without-navigation — the served page IS the answer, and the why is one click', async (t) => {
  // The BUILT bytes, in their own window, opened at /dashboard with no
  // fragment — a reader opening the app, or the daemon's URL in a browser.
  const data = fixture(t);
  const dom = bootPage(DASHBOARD_APP_HTML, data.app, { host: `127.0.0.1:${PORT}` });
  t.after(() => dom.window.close());
  const page = dom.window.document;

  // The POSITION comes first, and is asserted before anything is waited on: a
  // page that opens anywhere but the landing must fail here, naming where it
  // opened, rather than timing out downstream on a chart it never had.
  await waitFor(() => page.querySelector('.crumbs [aria-current="page"]'), 'the served page to place itself');
  assert.equal(page.querySelector('.crumbs [aria-current="page"]').textContent, 'Overview',
    'the served page opens on the landing, with nothing clicked');
  assert.equal(page.querySelectorAll('.crumbs button').length, 0, 'no level sits above the landing');

  await waitFor(() => page.querySelector('.hero-figure'), 'the served page to draw');
  await waitFor(() => drawnSeriesIn(page) > 0, 'the served page to chart the range');
  await waitFor(() => openableBlocksIn(page).length > 0, 'the served page to tile its projects');

  assert.equal(page.querySelectorAll('.uppill, .zoomout-puck').length, 0, 'and nothing offers to go up');
  assert.equal(page.querySelectorAll('.card.error').length, 0, 'and the page did not fail to load');

  // The ANSWER — "can I start heavy work now" — and the figure it is measured
  // in, both on the first paint rather than behind a tab.
  const hero = page.querySelector('.hero');
  assert.match(hero.textContent, /Can I start heavy work now\?/);
  assert.match(hero.querySelector('.verdict').textContent.trim(), /^(Yes|Thin|No)\b/);
  assert.match(page.querySelector('.hero-figure').textContent, /^\d+\.\d{2}/);
  assert.match(hero.textContent, /weekly subscriptions/);

  // Time first, then the map (amendment decision 9), and the answer above both.
  assert.deepEqual(
    [...page.querySelectorAll('.hero, .chart-wrap, .treemap')].map((node) => node.className.split(' ')[0]),
    ['hero', 'chart-wrap', 'treemap'],
  );

  // ONE CLICK to the why: the biggest block is the project the headline is
  // mostly made of, and it opens that project rather than explaining itself.
  const biggest = openableBlocksIn(page)[0];
  const name = biggest.querySelector('.block-name-text').textContent.trim();
  biggest.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await waitFor(
    () => page.querySelector('.crumbs [aria-current="page"]')?.textContent === name,
    'the block to open its project',
  );
  // The drill wears the same hero, so the landing's own question is the tell.
  assert.equal(
    /Can I start heavy work now\?/.test(page.querySelector('.hero').textContent), false,
    'the landing gave way to the drill',
  );
  assert.match(page.querySelector('.hero').textContent, /weekly subscriptions/,
    'and the drill answers in the unit the block was sized in');

  // …and one click back, from the crumb that was there the whole time.
  const home = [...page.querySelectorAll('.crumbs button')]
    .find((node) => node.textContent.trim() === 'Overview');
  assert.ok(home, 'the drill keeps a crumb home');
  home.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  // The drill wears a .hero too, so waiting on one would resolve on the page
  // being left and race the route update — wait on the position itself.
  await waitFor(
    () => page.querySelector('.crumbs [aria-current="page"]')?.textContent === 'Overview',
    'the landing to come back',
  );
  assert.match(page.querySelector('.hero').textContent, /Can I start heavy work now\?/);
});

test('provider stack order survives the load → Codex → Combined round-trip', async (t) => {
  await landing(t);

  // The landing opens on Claude: one series, and it is Claude's.
  assert.equal(seriesCount(), 1, 'the Claude scope draws exactly one series');
  assert.ok(segments(CLAUDE_INK).length > 0, 'and it is the Claude series');
  assert.equal(segments(CODEX_INK).length, 0);

  await clickLabel('Codex', () => segments(CODEX_INK).length > 0 && segments(CLAUDE_INK).length === 0,
    'the Codex scope to draw');
  assert.equal(seriesCount(), 1, 'the Codex scope draws exactly one series');

  // …and back to Combined, which is where the regression showed itself.
  for (const trip of [1, 2]) {
    await clickLabel('Combined',
      () => segments(CODEX_INK).length > 0 && segments(CLAUDE_INK).length > 0,
      'trip ' + trip + ': both series to draw');
    const codex = segments(CODEX_INK);
    const claude = segments(CLAUDE_INK);
    assert.equal(seriesCount(), 2, 'trip ' + trip + ': Combined draws both series');
    assert.ok(codex.length > 0 && claude.length > 0, 'trip ' + trip + ': both series are drawn');
    assert.equal(codex.length, claude.length, 'trip ' + trip + ': one segment each per bucket');

    const baseline = Math.max(...codex.map((cell) => cell.bottom), ...claude.map((cell) => cell.bottom));
    codex.forEach((cell, index) => {
      const above = claude[index];
      assert.ok(
        Math.abs(cell.bottom - baseline) < 1,
        'trip ' + trip + ', bucket ' + index + ': Codex sits on the plot baseline',
      );
      assert.ok(
        above.bottom < cell.top + 1,
        'trip ' + trip + ', bucket ' + index + ': Claude is stacked above Codex, never under it',
      );
    });

    // Round-trip through a single-provider scope: the second pass is the one
    // that used to come back with the stack inverted.
    if (trip === 1) {
      await clickLabel('Claude', () => segments(CODEX_INK).length === 0, 'the Claude scope to draw');
    }
  }
});

test('the landing leads with availability in subscriptions, then the chart, then the treemap', async (t) => {
  await landing(t);
  const page = document.querySelector('.page');

  // Availability headline, in subscriptions — and the word 'windows' appears
  // nowhere but its one defining tooltip.
  assert.match(page.querySelector('.hero').textContent, /Can I start heavy work now\?/);
  assert.match(page.textContent, /weekly subscriptions/);
  const surfaces = [...page.querySelectorAll('.hero, .movers, .card')]
    .map((node) => node.textContent).join(' ');
  assert.equal(/\bwindows?\b/i.test(surfaces), false, 'no rendered figure surface says "window"');
  assert.doesNotMatch(page.querySelector('.footer').textContent, /window/i);
  // Per-account headroom is a detail page, not on the landing (#387, charter d2).
  assert.equal([...page.querySelectorAll('.card-title')]
    .some((node) => node.textContent.startsWith('By subscription')), false, 'headroom is demoted');
  const tooltips = [...page.querySelectorAll('[title]')].map((node) => node.getAttribute('title')).join(' ');
  assert.match(tooltips, /usage levels across the pool/);

  // Document order: hero → chart → treemap (amendment decision 9).
  const order = [...page.querySelectorAll('.hero, .chart-wrap, .treemap')]
    .map((node) => node.className.split(' ')[0]);
  assert.deepEqual(order, ['hero', 'chart-wrap', 'treemap']);

  // A block is an activatable button and says so to a screen reader: no role
  // attribute overrides that, and each carries its own figure in its label.
  for (const block of document.querySelectorAll('.treemap .block')) {
    assert.equal(block.tagName, 'BUTTON');
    assert.equal(block.getAttribute('role'), null, 'nothing overrides the button role');
    assert.match(block.getAttribute('aria-label'), /\d/);
  }

  // Blocks are real and labelled, and the pool figure is a number.
  const names = () => [...document.querySelectorAll('.treemap .block .block-name-text')]
    .map((node) => node.textContent.trim());
  assert.deepEqual(names(), ['alpha'], 'the Claude scope shows the Claude project');
  assert.match(document.querySelector('.hero-figure').textContent, /^\d+\.\d{2}/);

  // Combined is a legitimate scope, and both projects tile it.
  await clickLabel('Combined', () => names().includes('beta'), 'the Codex project to join the map');
  assert.deepEqual(names().sort(), ['alpha', 'beta']);
});

test('every subscription shows a dry-time estimate and basis, with the pool worst case', async (t) => {
  const all = [
    {
      accountId: 'forecast-claude-placeholder', accountLabel: 'Placeholder Claude One',
      provider: 'claude', scope: 'weekly', status: 'forecast',
      dryAt: '2026-08-18T09:00:00.000Z', burnRatePercentPerHour: 10,
      resetsAt: '2026-08-18T01:00:00.000Z',
      carryover: {
        assumed: true, resetAt: '2026-08-18T01:00:00.000Z',
        note: 'Assumes the measured burn rate carries over after this reset.',
      },
      reason: null,
    },
    {
      accountId: 'forecast-codex-placeholder', accountLabel: 'Placeholder Codex One',
      provider: 'codex', scope: 'weekly', status: 'forecast',
      dryAt: '2026-08-18T12:00:00.000Z', burnRatePercentPerHour: 5,
      resetsAt: '2026-08-20T00:00:00.000Z', carryover: null, reason: null,
    },
  ];
  const forecastPayload = {
    estimateLabel: 'Estimate',
    basisWindow: { source: 'usage_snapshots', label: 'trailing 3 hours', hours: 3, minimumSpanMinutes: 30 },
    accounts: all,
    pool: { status: 'forecast', worstCase: all[0] },
  };
  await landing(t, { forecastPayload });

  const card = document.querySelector('.exhaustion-forecast');
  assert.ok(card, 'the exhaustion forecast is on the Overview');
  assert.match(card.querySelector('.card-note').textContent,
    /Pool worst.*Placeholder Claude One.*dry at ~/);
  const rows = [...card.querySelectorAll('tbody tr')];
  assert.deepEqual(rows.map((row) => row.querySelector('td').textContent.trim()), [
    'Placeholder Claude One', 'Placeholder Codex One',
  ]);
  for (const row of rows) {
    assert.match(row.querySelectorAll('td')[1].textContent, /dry at ~/);
    assert.match(row.querySelectorAll('td')[2].textContent, /Estimate.*trailing 3 hours/);
  }
  assert.match(rows[0].querySelectorAll('td')[2].textContent,
    /assumes pace carries over after .* reset/,
    'a forecast beyond the next reset states the carryover assumption on the page');
  assert.equal(card.querySelector('.recharts-wrapper, canvas'), null, 'the forecast is a time and basis, not a chart');
});

/** The Projects card's note, which says what the blocks are currently scoped to. */
function projectsNote() {
  const card = [...document.querySelectorAll('.card')]
    .find((node) => node.querySelector('.card-title')?.textContent.startsWith('Projects'));
  return card ? card.querySelector('.card-note').textContent : '';
}

test('a click on the chart re-scopes the treemap, and clears again', async (t) => {
  await landing(t);
  assert.match(projectsNote(), /full range/);

  const hit = document.querySelector('.recharts-bar path[fill="transparent"]');
  assert.ok(hit, 'the chart has a full-height hit target per bucket');
  hit.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => /scoped to /.test(projectsNote()), 'the treemap to re-scope to the clicked day');

  await clickLabel('Clear selection', () => /full range/.test(projectsNote()),
    'the selection to clear');
});

/*
 * THE NAMED TRIPWIRE of issue #411 (rule 9).
 *
 * The blocks section switches between Projects / Accounts / Providers, and the
 * one thing that must hold under all three is the treemap's contract: the blocks
 * are sized by the figure printed on them, and those figures sum EXACTLY to the
 * section's own total — the SAME total under every dimension, because all three
 * partition the same measured pool. A dimension that computes its own total a
 * second way is exactly the drift this holds the line against. It also holds the
 * #409 lesson (no affordance that strands the reader: the two dimensions with no
 * level below them are inert and say so) and the carry-through of the chart's
 * time selection and the range filter into the chosen dimension.
 */
function blocksCard() {
  return [...document.querySelectorAll('.card')]
    .find((node) => node.querySelector('[aria-label="Block dimension"]'));
}

/** The dimension the segment control currently reads as chosen. */
function chosenDimension() {
  const group = blocksCard().querySelector('[aria-label="Block dimension"]');
  const on = [...group.querySelectorAll('button')].find((node) => node.getAttribute('aria-pressed') === 'true');
  return on ? on.textContent.trim() : null;
}

/**
 * The blocks card's own dimension switch. Scoped to that group on purpose, so
 * no other control with the same label can answer for it.
 */
async function clickDimension(label, what) {
  const group = blocksCard().querySelector('[aria-label="Block dimension"]');
  const target = [...group.querySelectorAll('button')].find((node) => node.textContent.trim() === label);
  assert.ok(target, 'the block dimension switch offers ' + JSON.stringify(label));
  target.click();
  await waitFor(() => chosenDimension() === label, what || 'the ' + label + ' dimension');
}

/** The blocks card's own note — which says what the blocks are scoped to. */
function blocksNote() {
  return blocksCard().querySelector('.card-note').textContent;
}

function blockNames() {
  return [...blocksCard().querySelectorAll('.treemap .block .block-name-text')]
    .map((node) => node.textContent.trim())
    .sort();
}

/** Every printed block figure, and the section total they have to add up to. */
function blockSum() {
  const card = blocksCard();
  assert.equal(card.querySelector('.more-chip'), null,
    'this fixture is small enough that nothing folds — a fold would make the sum below partial');
  const printed = [...card.querySelectorAll('.treemap .block .block-value')]
    .map((node) => Number(node.textContent.replace(/[$,]/g, '')));
  const total = Number((card.querySelector('.card-note').textContent.match(/([\d.,]+)\s*subscriptions/) || [])[1]
    ?.replace(/,/g, ''));
  return { sum: printed.reduce((acc, value) => acc + value, 0), total, count: printed.length };
}

/** One named block's printed figure. */
function blockValue(name) {
  const block = [...blocksCard().querySelectorAll('.treemap .block')]
    .find((node) => node.querySelector('.block-name-text').textContent.trim() === name);
  assert.ok(block, 'a block named ' + JSON.stringify(name) + ' is on the map');
  return Number(block.querySelector('.block-value').textContent.replace(/[$,]/g, ''));
}

test('the blocks dimension switch: every dimension tiles, sums exactly, and survives a range change', async (t) => {
  await landing(t);

  // The landing opens on the Claude scope, so this is Claude's measured burn
  // arrived at a completely different way — by filtering the whole page. It is
  // what the Claude blocks below have to agree with: the final rounding pass
  // FORCES the blocks to sum to the section total, so a dimension that only
  // covered part of the pool would still print a tidy column of inflated
  // figures. This is the check that catches that.
  const claudeOnly = blockSum().total;
  assert.ok(claudeOnly > 0, 'the Claude scope measures some burn');

  await clickLabel('Combined', () => blockNames().includes('beta'), 'both providers in scope');

  // Projects is the default, and it is the one dimension with a level below it.
  assert.equal(chosenDimension(), 'Projects');
  assert.deepEqual(blockNames(), ['alpha', 'beta']);
  const first = blockSum();
  assert.ok(first.total > 0, 'the section prints a total');
  assert.ok(Math.abs(first.sum - first.total) < 0.005,
    'Projects blocks sum to the section total (' + first.sum + ' vs ' + first.total + ')');
  for (const block of blocksCard().querySelectorAll('.treemap .block')) {
    assert.equal(block.getAttribute('aria-disabled'), null, 'a project block opens the project drill');
  }

  // Accounts: measured per account, the pool's own labels, same total.
  await clickDimension('Subscriptions', 'the subscriptions dimension');
  assert.deepEqual(blockNames(), ['Placeholder Claude One', 'Placeholder Codex One']);
  const accounts = blockSum();
  assert.equal(accounts.total, first.total, 'the section total does not move with the dimension');
  assert.ok(Math.abs(accounts.sum - accounts.total) < 0.005,
    'Accounts blocks sum to the section total (' + accounts.sum + ' vs ' + accounts.total + ')');
  assert.ok(Math.abs(blockValue('Placeholder Claude One') - claudeOnly) < 0.011,
    'the one Claude account carries the Claude scope\'s own measured burn ('
      + blockValue('Placeholder Claude One') + ' vs ' + claudeOnly + ')');

  // Providers: whatever the data carries, never a hard-coded pair.
  await clickDimension('Providers', 'the providers dimension');
  assert.deepEqual(blockNames(), ['Claude', 'Codex']);
  const providers = blockSum();
  assert.equal(providers.total, first.total, 'the section total does not move with the dimension');
  assert.ok(Math.abs(providers.sum - providers.total) < 0.005,
    'Providers blocks sum to the section total (' + providers.sum + ' vs ' + providers.total + ')');
  assert.ok(Math.abs(blockValue('Claude') - claudeOnly) < 0.011,
    'the Claude block carries the Claude scope\'s own measured burn ('
      + blockValue('Claude') + ' vs ' + claudeOnly + ')');

  // Neither of the two carries a drill, so neither strands the reader: the
  // blocks are inert and every one of them says why on hover.
  for (const dimension of ['Subscriptions', 'Providers']) {
    await clickDimension(dimension);
    const blocks = [...blocksCard().querySelectorAll('.treemap .block')];
    assert.ok(blocks.length > 0, dimension + ' draws blocks');
    for (const block of blocks) {
      // aria-disabled, not the disabled attribute: a disabled button fires no
      // pointer events and takes no focus, so the sentence below would reach
      // neither a hovering mouse nor a keyboard.
      assert.equal(block.getAttribute('aria-disabled'), 'true',
        dimension + ': blocks are inert, not dead ends');
      assert.equal(block.disabled, false, dimension + ': and still reachable to hover and focus');
      assert.match(block.getAttribute('title'), /No level below a/,
        dimension + ': the block says on hover why it does not open');
    }
  }

  // The chart's time selection scopes the blocks under the chosen dimension too
  // (#371 carry-through) — and the total it sums to is the scoped one.
  // The LAST bucket, which is the one this fixture burns in — an empty bucket
  // would make the sum below trivially 0 = 0.
  const hits = [...document.querySelectorAll('.recharts-bar path[fill="transparent"]')];
  hits[hits.length - 1].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => /scoped to /.test(blocksNote()), 'the blocks to re-scope to the clicked bucket');
  const scoped = blockSum();
  assert.ok(scoped.total > 0 && scoped.total <= first.total, 'the slice is a part of the range');
  assert.ok(Math.abs(scoped.sum - scoped.total) < 0.005,
    'the scoped Providers blocks still sum exactly (' + scoped.sum + ' vs ' + scoped.total + ')');
  await clickLabel('Clear selection', () => /full range/.test(blocksNote()));

  // …and the chosen dimension survives a change of range, which reloads the
  // whole model underneath it.
  await clickLabel('30 days', () => chosenDimension() === 'Providers' && blockNames().length > 0,
    'the 30-day range to load with Providers still chosen');
  assert.deepEqual(blockNames(), ['Claude', 'Codex']);
  const wider = blockSum();
  assert.ok(Math.abs(wider.sum - wider.total) < 0.005,
    'and the wider range still sums exactly (' + wider.sum + ' vs ' + wider.total + ')');
  assert.deepEqual(
    [...blocksCard().querySelectorAll('[aria-label="Block dimension"] button')]
      .map((node) => node.textContent.trim()),
    ['Projects', 'Subscriptions', 'Providers'],
    'all three positions are still offered',
  );
});

test('folded alternate rows stay reachable and explain themselves', async (t) => {
  // The treemap blocks carry aria-disabled + a title instead of the native
  // disabled attribute, so inert blocks stay hoverable and focusable — but the
  // "+N more" FOLDED LIST renders through its own JSX, and review of #411
  // caught it still using native disabled there. This drives that exact path:
  // enough sliver accounts that the Accounts dimension MUST fold.
  const data = fixture(t);
  for (let index = 2; index <= 13; index += 1) {
    const sliver = data.store.saveAccount({
      provider: 'claude',
      label: 'Placeholder Claude Sliver ' + index,
      identity: 'placeholder-sliver-' + index + '@example.invalid',
      profileRef: path.join(os.tmpdir(), 'claude-sliver-' + index),
    });
    // A 0.2-point rise each: far below the minimum legible cell against the
    // main account's 30-point rise, so these can only render folded.
    [0.1, 0.2, 0.3].forEach((usedPercent, levelIndex) => {
      data.store.recordUsage(sliver.id, {
        scope: 'weekly',
        observedAt: hoursAgo([30, 26, 2][levelIndex]),
        usedPercent,
        resetsAt: hoursAgo(-48),
        source: 'overview-clicktest-fixture',
        detail: { fixture: 'placeholder' },
      });
    });
  }
  const dom = installDom({ width: 1040, height: 340 });
  installFetch(data.app, { host: `127.0.0.1:${PORT}` });
  const harness = await loadModule('test-support/mount.jsx');
  const root = harness.mountApp(document.getElementById('root'));
  t.after(() => {
    root.unmount();
    dom.window.close();
  });
  await waitFor(() => document.querySelector('.hero-figure'), 'the headline to load');
  await waitFor(() => seriesCount() > 0, 'the chart to draw');

  await clickDimension('Subscriptions');
  // The fold announces itself either as the header chip or as the map's own
  // "+N more" block, depending on whether the block fits — open whichever.
  const opener = blocksCard().querySelector('.more-chip')
    || [...blocksCard().querySelectorAll('.treemap .block')]
      .find((node) => /\+\d+ more/.test(node.textContent));
  assert.ok(opener, 'the sliver accounts fold into a +N more opener');
  opener.click();
  await waitFor(() => blocksCard().querySelectorAll('.folded-row').length > 0,
    'the folded list to open');

  const rows = [...blocksCard().querySelectorAll('.folded-row')];
  assert.ok(rows.length >= 12, 'the slivers are all in the folded list (' + rows.length + ')');
  for (const row of rows) {
    // aria-disabled, not the disabled attribute — same contract as the blocks:
    // a native-disabled row leaves the tab order and drops the hover title.
    assert.equal(row.getAttribute('aria-disabled'), 'true',
      'a folded account row is inert, not a dead end');
    assert.equal(row.disabled, false, 'and still reachable to hover and focus');
    assert.match(row.getAttribute('title') || '', /No level below a/,
      'and says on hover why it does not open');
  }
});

test('the BUILT page the daemon serves boots and draws, not just the sources', async (t) => {
  // Everything above renders dashboard/src. This one runs the compiled bytes:
  // a bundle that throws on load draws an empty page in a real browser and
  // passes every source-level test in this file.
  const data = fixture(t);
  const dom = bootPage(DASHBOARD_APP_HTML, data.app, { host: `127.0.0.1:${PORT}` });
  t.after(() => dom.window.close());
  const { document: page } = dom.window;

  await waitFor(() => page.querySelector('.hero-figure'), 'the built page to draw its headline');
  await waitFor(() => page.querySelectorAll('.treemap .block').length > 0, 'the built page to tile');
  assert.match(page.querySelector('.hero-figure').textContent, /^\d+\.\d{2}/);
  assert.match(page.querySelector('.hero').textContent, /Can I start heavy work now\?/);
  assert.equal(page.querySelectorAll('.card.error').length, 0, 'and no load error');
});

test('the theme toggle is persisted and drives the document, System leaving it to the OS', async (t) => {
  await landing(t);
  assert.equal(document.documentElement.getAttribute('data-theme'), null);

  await clickLabel('Dark', () => document.documentElement.getAttribute('data-theme') === 'dark');
  assert.equal(localStorage.getItem('modeldeck.overview.theme'), 'dark');

  await clickLabel('Light', () => document.documentElement.getAttribute('data-theme') === 'light');
  assert.equal(localStorage.getItem('modeldeck.overview.theme'), 'light');

  await clickLabel('System', () => document.documentElement.getAttribute('data-theme') === null);
  assert.equal(localStorage.getItem('modeldeck.overview.theme'), 'system');
});

test('TRIPWIRE no-costs-on-the-page — stored request rows show nowhere, and stay stored', async (t) => {
  const { app, store } = fixture(t);
  const stored = () => store.db.prepare('SELECT * FROM request_usage ORDER BY id').all();
  const before = stored();
  assert.equal(before.length, 3);
  const project = { projectKey: CLAUDE_PROJECT, projectName: 'alpha' };
  const sessionKey = ['claude', 'placeholder-claude-session', 'placeholder-claude-profile'].join('\u001f');
  for (const [route, ready] of [
    [{ level: 'overview' }, '.treemap .block'],
    [{ level: 'project', ...project }, '.session-row'],
    [{ level: 'session', ...project, sessionKey, sessionTitle: 'Placeholder' }, '.treemap .block'],
    [{ level: 'detail', detail: 'model-effort' }, 'tfoot'],
  ]) {
    const hash = '#route=' + encodeURIComponent(JSON.stringify({ rangeKey: '7d', scope: '', ...route }));
    const dom = bootPage(DASHBOARD_APP_HTML, app, { host: `127.0.0.1:${PORT}`, hash });
    t.after(() => dom.window.close());
    const page = dom.window.document;
    await waitFor(() => page.querySelector(ready), route.level + ' to draw');
    const buttons = [...page.querySelectorAll('button')].map((node) => node.textContent.trim());
    assert.equal(buttons.includes('Cost'), false, route.level + ' offers no Cost choice');
    if (route.level === 'overview') assert.equal(buttons.includes('Model'), false, 'no split by model');
    assert.equal(page.querySelector('.page').outerHTML.includes('$'), false, route.level + ' prints no dollar sign');
  }
  assert.deepEqual(stored(), before);
});
