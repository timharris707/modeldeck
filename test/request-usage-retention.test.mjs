import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.mjs';
import {
  ModelDeckService,
  USAGE_SNAPSHOT_PRUNE_INTERVAL_MS,
} from '../src/service.mjs';

function requestUsage(requestId, observedAt) {
  return {
    requestId,
    machine: 'placeholder-machine',
    observedAt,
    source: 'placeholder-source',
    provider: 'codex',
    model: 'placeholder-model',
    alias: null,
    reasoningEffort: null,
    endpoint: '/v1/placeholder',
    userAgentClass: 'codex',
    failed: false,
    statusCode: 200,
    latencyMs: 1,
    ttftMs: 1,
    inputUncached: 1,
    inputCacheRead: 0,
    inputCacheWrite: 0,
    outputTotal: 1,
    outputReasoning: 0,
    total: 2,
  };
}

function requestIds(store) {
  return store.db.prepare(`
    SELECT request_id FROM request_usage ORDER BY observed_at, id
  `).all().map((row) => row.request_id);
}

// Nothing writes this table any more, so the history in it is kept for good.
test('TRIPWIRE request-usage-is-kept: the daily clean-up deletes no request row, however old', async () => {
  class FakeClock {
    time = Date.parse('2026-08-03T00:00:00.000Z');
    nextId = 1;
    timers = new Map();
    now = () => this.time;
    setTimeout = (callback, delay) => {
      const id = this.nextId++;
      this.timers.set(id, { callback, dueAt: this.time + delay });
      return id;
    };
    clearTimeout = (id) => this.timers.delete(id);
    async flush() {
      for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    }
    async advance(ms) {
      const target = this.time + ms;
      const next = [...this.timers.entries()]
        .filter(([, timer]) => timer.dueAt <= target)
        .sort((left, right) => left[1].dueAt - right[1].dueAt)[0];
      if (next) {
        this.time = next[1].dueAt;
        this.timers.delete(next[0]);
        next[1].callback();
        await this.flush();
      }
      this.time = target;
      await this.flush();
    }
  }

  const store = new Store(':memory:');
  store.ingestRequestUsage([
    requestUsage('years-old', '2020-01-01T00:00:00.000Z'),
    requestUsage('over-400-days-old', '2025-06-28T23:59:59.999Z'),
    requestUsage('current', '2026-08-02T00:00:00.000Z'),
  ]);
  const clock = new FakeClock();
  let passes = 0;
  const service = new ModelDeckService(store, {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    logUsageSnapshotPrune: () => { passes += 1; },
  });
  try {
    service.startUsageSnapshotRetention();
    await clock.advance(30_000); // first pass waits for state or the startup deadline
    await clock.advance(USAGE_SNAPSHOT_PRUNE_INTERVAL_MS);
    assert.equal(passes, 2, 'the clean-up ran twice');
    assert.deepEqual(requestIds(store), ['years-old', 'over-400-days-old', 'current']);
  } finally {
    await service.stopUsageSnapshotRetention();
    store.close();
  }
});
