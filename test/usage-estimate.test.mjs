import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/db.mjs';
import { createApp } from '../src/server.mjs';
import { ModelDeckService } from '../src/service.mjs';
import {
  CLAUDE_POOL_ID,
  MIN_FIT_QUALITY,
  TOKEN_CLASSES,
  apportionMeasuredTotal,
  usageEstimateReport,
} from '../src/usage-estimate.mjs';

const PORT = 43480;

function saveClaudeAccount(store, suffix) {
  return store.saveAccount({
    provider: 'claude',
    label: `Estimate Placeholder ${suffix}`,
    identity: `estimate-${suffix.toLowerCase()}@example.invalid`,
    profileRef: `claude-estimate-placeholder-${suffix.toLowerCase()}`,
  });
}

function requestRecord(account, requestId, observedAt, flows) {
  const [inputUncached, inputCacheRead, inputCacheWrite, outputTotal] = flows;
  return {
    requestId,
    machine: 'studio-placeholder',
    observedAt,
    source: account.identity,
    provider: 'claude',
    model: 'claude-estimate-placeholder-model',
    alias: null,
    reasoningEffort: null,
    endpoint: '/v1/messages',
    userAgentClass: 'claude-code',
    failed: false,
    statusCode: 200,
    latencyMs: 10,
    ttftMs: 2,
    inputUncached,
    inputCacheRead,
    inputCacheWrite,
    outputTotal,
    outputReasoning: 0,
    total: inputUncached + inputCacheRead + inputCacheWrite + outputTotal,
  };
}

const FLOWS = [[10, 0, 0, 1], [4, 12, 2, 1], [15, 3, 7, 2]];
const STORED_WEIGHTS = [0.04, 0.01, 0.025, 0.06];

/** One measured account and the weekly fit a release up to 1.1.31 stored. */
function seedStoredFit(store, suffix) {
  const account = saveClaudeAccount(store, suffix);
  store.ingestRequestUsage(FLOWS.map((flows, index) => requestRecord(
    account, `estimate-request-${suffix.toLowerCase()}-${index}`, `2026-08-01T0${index}:30:00.000Z`, flows,
  )));
  store.db.prepare(`
    INSERT INTO usage_estimate_fits(
      pool_id, provider, scope, input_uncached_weight, input_cache_read_weight,
      input_cache_write_weight, output_total_weight, fit_quality, identifiability,
      condition_ratio, intervals_used, method, reason, fitted_at
    ) VALUES (?, 'claude', 'weekly', ?, ?, ?, ?, 0.9, 'well-conditioned', 0.5, 12,
      'nnls-active-set-v1', NULL, '2026-08-10T13:00:00.000Z')
  `).run(CLAUDE_POOL_ID, ...STORED_WEIGHTS);
  return account;
}

function assertFitMetadata(payload) {
  assert.equal(Object.hasOwn(payload, 'fitQuality'), true);
  assert.equal(Object.hasOwn(payload, 'identifiability'), true);
  assert.equal(Object.hasOwn(payload, 'conditionRatio'), true);
  assert.equal(Object.hasOwn(payload, 'intervalsUsed'), true);
  assert.equal(Object.hasOwn(payload, 'method'), true);
  assert.equal(typeof payload.method, 'string');
}

test('account-grain fit schema migrates once to an empty pool-grain table', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-estimate-migration-'));
  const dbPath = path.join(root, 'legacy.sqlite');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const initial = new Store(dbPath);
  initial.close();
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    INSERT INTO accounts(
      id, provider, label, profile_ref, created_at, updated_at
    ) VALUES (
      'account-placeholder', 'claude', 'Placeholder', 'profile-placeholder',
      '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'
    );
    DROP TABLE usage_estimate_fits;
    CREATE TABLE usage_estimate_fits (
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      scope TEXT NOT NULL,
      input_uncached_weight REAL, input_cache_read_weight REAL,
      input_cache_write_weight REAL, output_total_weight REAL,
      fit_quality REAL, identifiability TEXT NOT NULL, condition_ratio REAL,
      intervals_used INTEGER NOT NULL, method TEXT NOT NULL, reason TEXT,
      fitted_at TEXT NOT NULL, PRIMARY KEY(account_id, scope)
    );
    INSERT INTO usage_estimate_fits VALUES
      ('account-placeholder', 'weekly', 1, 1, 1, 1, 1,
       'well-conditioned', 1, 8, 'legacy-placeholder', NULL,
       '2026-08-01T00:00:00.000Z');
  `);
  legacy.close();

  const store = new Store(dbPath);
  t.after(() => store.close());
  store.migrate();
  const columns = store.db.prepare('PRAGMA table_info(usage_estimate_fits)').all().map((column) => column.name);
  assert.equal(columns.includes('pool_id'), true);
  assert.equal(columns.includes('provider'), true);
  assert.equal(columns.includes('account_id'), false);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM usage_estimate_fits').get().count, 0);
});

test('#374 boundary: exactly 0.3 uses the fit and 0.299 falls back', () => {
  const items = [
    { id: 'project-alpha', tokenFlows: { inputUncached: 1 } },
    { id: 'project-beta', tokenFlows: { inputUncached: 1 } },
    { id: 'project-gamma', tokenFlows: { inputUncached: 1 } },
  ];
  const fit = {
    weights: { inputUncached: 1, inputCacheRead: 0, inputCacheWrite: 0, outputTotal: 0 },
    fitQuality: MIN_FIT_QUALITY,
  };
  const atFloor = apportionMeasuredTotal(items, 100, fit, { precision: 1 });
  assert.equal(atFloor.method, 'fitted-token-share');
  assert.deepEqual(atFloor.allocations.map((item) => item.printed), ['33.4', '33.3', '33.3']);
  assert.equal(atFloor.allocations.reduce((sum, item) => sum + item.units, 0), atFloor.totalUnits);

  const belowFloor = apportionMeasuredTotal([
    { id: 'project-alpha', tokenFlows: { inputUncached: 1, outputTotal: 9 } },
    { id: 'project-beta', tokenFlows: { inputUncached: 9, outputTotal: 1 } },
  ], 71.3, { ...fit, fitQuality: MIN_FIT_QUALITY - 0.001 }, { precision: 1 });
  assert.equal(belowFloor.method, 'token-share-fallback');
  assert.deepEqual(belowFloor.allocations.map((item) => item.printed), ['35.7', '35.6']);
  assert.equal(belowFloor.allocations.reduce((sum, item) => sum + item.units, 0), belowFloor.totalUnits);
});

test('#367 tripwire: multi-window project shares never exceed 100% of pooled measured truth', () => {
  const measuredPoolTotal = 243.7;
  const weights = { inputUncached: 0.002, inputCacheRead: 0, inputCacheWrite: 0, outputTotal: 0.4 };
  const items = [
    { id: 'project-alpha', tokenFlows: { inputUncached: 9000, outputTotal: 100 } },
    { id: 'project-beta', tokenFlows: { inputUncached: 500, outputTotal: 3000 } },
    { id: 'unattributed', tokenFlows: { inputUncached: 50, outputTotal: 50 } },
  ];

  // The #367 failure regime: raw weight-priced absolutes overflow the
  // measured pool total (the 503%+259%+... week). If this guard ever fails,
  // the fixture has drifted out of the regime and the tripwire is vacuous.
  const rawAbsoluteSum = items.reduce((sum, item) =>
    sum + Object.entries(item.tokenFlows).reduce((s, [k, v]) => s + v * weights[k], 0), 0);
  assert.ok(rawAbsoluteSum > measuredPoolTotal,
    `fixture must reproduce #367: raw absolutes (${rawAbsoluteSum}) must exceed measured total`);

  const apportioned = apportionMeasuredTotal(items, measuredPoolTotal, {
    weights,
    fitQuality: 0.8,
  }, { precision: 1 });

  // Apportionment must neutralize the overflow: rendered figures derive from
  // measured truth, sum exactly to it, and no share exceeds 100% of it. A
  // regression to rendering raw absolutes fails all three.
  assert.equal(apportioned.total, measuredPoolTotal);
  assert.equal(apportioned.allocations.reduce((sum, item) => sum + item.units, 0), apportioned.totalUnits);
  assert.ok(apportioned.allocations.every((item) => item.value <= measuredPoolTotal));
  assert.ok(apportioned.allocations.every((item) => item.value < rawAbsoluteSum));
});

test('without a stored fit the answer says so and gives no weights', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const account = saveClaudeAccount(store, 'NoFit');
  const report = usageEstimateReport(store, {
    accountId: account.id,
    since: '2026-08-03T00:00:00.000Z',
    until: '2026-08-04T00:00:00.000Z',
  });
  assert.equal(report.accounts.length, 1);
  assert.equal(report.accounts[0].estimates, null);
  assert.equal(report.pools[0].fits.length, 2);
  for (const fit of report.pools[0].fits) {
    assertFitMetadata(fit);
    assert.equal(fit.weights, null);
    assert.equal(fit.fitQuality, null);
    assert.equal(fit.identifiability, 'not-assessed');
    assert.doesNotMatch(fit.reason, /refit|run /);
  }
});

test('TRIPWIRE: the background pass leaves the last stored fit alone', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  seedStoredFit(store, 'Kept');
  const rows = () => store.db.prepare('SELECT * FROM usage_estimate_fits').all();
  const before = rows();
  const service = new ModelDeckService(store, {
    ingestTranscriptArchive: async () => ({ warnings: 0 }),
    ingestCodexRollouts: async () => ({ warnings: {} }),
    ingestGrokSessions: async () => ({ warnings: {} }),
  });
  await service.runWarehouseIngestPass();
  assert.equal(before.length, 1);
  assert.deepEqual(rows(), before);
});

async function routeRequest(app, route, { host = `127.0.0.1:${PORT}` } = {}) {
  const req = Readable.from([]);
  Object.assign(req, { socket: { remoteAddress: '127.0.0.1' }, method: 'GET', url: route, headers: { host } });
  let status;
  let headers;
  let payload;
  const res = {
    writeHead(nextStatus, nextHeaders) {
      status = nextStatus;
      headers = nextHeaders;
    },
    end(value) {
      payload = value == null || value === '' ? null : JSON.parse(String(value));
    },
  };
  await app.server.listeners('request')[0](req, res);
  return { status, headers, body: payload };
}

test('GET /api/usage/estimate validates filters and labels every estimate payload', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const known = seedStoredFit(store, 'ApiKnown');
  // /api/usage/* routes are prefix-gated behind the analytics flag (#359).
  store.saveSettings({ usageAnalyticsEnabled: true });
  const app = createApp({
    store,
    service: {
      projectsRoot: '/tmp/modeldeck-estimate-placeholder',
      startAutoRefresh() {},
      stopAutoRefresh() {},
    },
    host: '127.0.0.1',
    port: PORT,
    mutationToken: 'usage-estimate-placeholder-token',
  });

  const fitsOnly = await routeRequest(app, `/api/usage/estimate?accountId=${encodeURIComponent(known.id)}`);
  assert.equal(fitsOnly.status, 200);
  assert.equal(fitsOnly.body.range, null);
  assert.equal(fitsOnly.body.accounts.length, 1);
  assert.equal(fitsOnly.body.accounts[0].estimates, null);
  fitsOnly.body.accounts[0].fits.forEach(assertFitMetadata);

  const params = new URLSearchParams({
    accountId: known.id,
    since: '2026-08-01T00:00:00.000Z',
    until: '2026-08-01T12:30:00.000Z',
  });
  const ranged = await routeRequest(app, `/api/usage/estimate?${params}`);
  assert.equal(ranged.status, 200);
  assert.equal(ranged.headers['Cache-Control'], 'no-store');
  assert.equal(ranged.body.range.endExclusive, true);
  assert.deepEqual(ranged.body.tokenClasses, TOKEN_CLASSES);
  assert.equal(ranged.body.minimumUsableIntervals, 8);
  assert.equal(ranged.body.minimumFitQuality, MIN_FIT_QUALITY);
  assert.equal(ranged.body.pools.length, 1);
  assert.equal(ranged.body.pools[0].poolId, CLAUDE_POOL_ID);
  assert.equal(ranged.body.accounts.length, 1);
  assert.deepEqual(ranged.body.accounts[0].tokenFlows, {
    inputUncached: FLOWS.reduce((sum, row) => sum + row[0], 0),
    inputCacheRead: FLOWS.reduce((sum, row) => sum + row[1], 0),
    inputCacheWrite: FLOWS.reduce((sum, row) => sum + row[2], 0),
    outputTotal: FLOWS.reduce((sum, row) => sum + row[3], 0),
  });
  assert.equal(ranged.body.accounts[0].estimates, null);
  assert.equal(ranged.body.accounts[0].fits[0].weights, null);
  assert.match(ranged.body.accounts[0].fits[0].reason, /measured-total apportionment/);
  const poolWeekly = ranged.body.pools[0].fits.find((fit) => fit.scope === 'weekly');
  assert.equal(poolWeekly.fitQuality, 0.9);
  assert.deepEqual(Object.values(poolWeekly.weights), STORED_WEIGHTS);

  const invalidRoutes = [
    ['/api/usage/estimate?since=2026-08-01T00%3A00%3A00.000Z', /since and until must be provided together/],
    ['/api/usage/estimate?until=2026-08-01T01%3A00%3A00.000Z', /since and until must be provided together/],
    ['/api/usage/estimate?since=2026-08-01T00%3A00%3A00Z&until=2026-08-01T01%3A00%3A00.000Z', /since must be a canonical ISO timestamp/],
    ['/api/usage/estimate?since=2026-08-01T01%3A00%3A00.000Z&until=2026-08-01T01%3A00%3A00.000Z', /since must be earlier than until/],
    ['/api/usage/estimate?accountId=', /accountId must be a non-empty string/],
    ['/api/usage/estimate?accountId=missing-placeholder-account', /accountId must reference a Claude account/],
  ];
  for (const [route, pattern] of invalidRoutes) {
    const result = await routeRequest(app, route);
    assert.equal(result.status, 400);
    assert.match(result.body.error, pattern);
  }

  const hostile = await routeRequest(app, '/api/usage/estimate', { host: 'attacker.example' });
  assert.equal(hostile.status, 403);
  assert.deepEqual(hostile.body, { error: 'unexpected host header' });
});
