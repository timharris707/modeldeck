// Issue #348: share a measured total out over projects, and read the stored fit.
// The fit was learned from requests the proxy measured (up to 1.1.31). Nothing
// measures them any more, so nothing fits again: the last stored fit stays.

export const ESTIMATE_SCOPES = Object.freeze(['weekly', '5-hour']);
export const TOKEN_CLASSES = Object.freeze([
  'inputUncached',
  'inputCacheRead',
  'inputCacheWrite',
  'outputTotal',
]);

const MIN_USABLE_INTERVALS = 8;
const ESTIMATE_METHOD = 'nnls-active-set-v1';
export const CLAUDE_POOL_ID = 'claude';
export const MIN_FIT_QUALITY = 0.3;

const FEATURE_COLUMNS = Object.freeze([
  'input_uncached',
  'input_cache_read',
  'input_cache_write',
  'output_total',
]);
const WEIGHT_COLUMNS = Object.freeze([
  'input_uncached_weight',
  'input_cache_read_weight',
  'input_cache_write_weight',
  'output_total_weight',
]);

function finiteNonNegative(value, label) {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be a finite non-negative number`);
  return value;
}

function canonicalTimestamp(value, label) {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) {
    throw new Error(`usage estimate ${label} must be a canonical ISO timestamp`);
  }
  return value;
}

function tokenFlowObject(values) {
  return Object.fromEntries(TOKEN_CLASSES.map((tokenClass, index) => [tokenClass, Number(values[index] || 0)]));
}

function weightObject(values) {
  return Object.fromEntries(TOKEN_CLASSES.map((tokenClass, index) => [tokenClass, Number(values[index])]));
}

function tokenFlowScore(tokenFlows, weights = null) {
  return TOKEN_CLASSES.reduce((total, tokenClass) => (
    total + finiteNonNegative(Number(tokenFlows?.[tokenClass] || 0), `usage estimate ${tokenClass}`)
      * (weights == null ? 1 : weights[tokenClass])
  ), 0);
}

/**
 * Divide measured provider truth without changing its total. Fitted weights
 * rank the recipients; a weak/unavailable fit falls back to plain token share.
 * Integer printed units are assigned by largest remainder, so the figures a
 * reader can add always equal the printed measured total exactly.
 */
export function apportionMeasuredTotal(items, measuredTotal, fit, { precision = 1 } = {}) {
  if (!Array.isArray(items)) throw new Error('usage estimate apportionment items must be an array');
  finiteNonNegative(measuredTotal, 'usage estimate measuredTotal');
  if (!Number.isInteger(precision) || precision < 0 || precision > 6) {
    throw new Error('usage estimate precision must be an integer from 0 to 6');
  }
  if (!items.length && measuredTotal > 0) {
    throw new Error('usage estimate cannot apportion a positive total without items');
  }
  const scale = 10 ** precision;
  const totalUnits = Math.round(measuredTotal * scale);
  const fitted = fit?.weights != null && fit.fitQuality != null && fit.fitQuality >= MIN_FIT_QUALITY;
  let method = fitted ? 'fitted-token-share' : 'token-share-fallback';
  let scores = items.map((item) => tokenFlowScore(item.tokenFlows, fitted ? fit.weights : null));
  let scoreTotal = scores.reduce((sum, score) => sum + score, 0);
  if (fitted && scoreTotal === 0) {
    method = 'token-share-fallback';
    scores = items.map((item) => tokenFlowScore(item.tokenFlows));
    scoreTotal = scores.reduce((sum, score) => sum + score, 0);
  }
  const rawUnits = scores.map((score) => scoreTotal === 0 ? 0 : totalUnits * score / scoreTotal);
  const allocatedUnits = rawUnits.map(Math.floor);
  const remainder = totalUnits - allocatedUnits.reduce((sum, units) => sum + units, 0);
  const largestRemainders = rawUnits.map((units, index) => ({ index, remainder: units - Math.floor(units) }))
    .sort((left, right) => right.remainder - left.remainder || left.index - right.index);
  for (let index = 0; index < remainder; index += 1) {
    allocatedUnits[largestRemainders[index % largestRemainders.length]?.index ?? 0] += 1;
  }
  return {
    method,
    fitQuality: fit?.fitQuality ?? null,
    precision,
    totalUnits,
    total: totalUnits / scale,
    totalPrinted: (totalUnits / scale).toFixed(precision),
    allocations: items.map((item, index) => ({
      id: item.id,
      units: allocatedUnits[index],
      value: allocatedUnits[index] / scale,
      printed: (allocatedUnits[index] / scale).toFixed(precision),
    })),
  };
}

function selectClaudeAccounts(store, accountId) {
  const accounts = store.listAccounts().filter((account) => account.provider === 'claude');
  if (accountId == null) return accounts;
  if (typeof accountId !== 'string' || !accountId.trim()) {
    throw new Error('usage estimate accountId must be a non-empty string');
  }
  const normalized = accountId.trim();
  const account = accounts.find((candidate) => candidate.id === normalized);
  if (!account) throw new Error('usage estimate accountId must reference a Claude account');
  return [account];
}

function persistedFit(row, scope) {
  if (!row) {
    return {
      scope,
      weights: null,
      fitQuality: null,
      identifiability: 'not-assessed',
      conditionRatio: null,
      intervalsUsed: 0,
      method: ESTIMATE_METHOD,
      reason: 'no fit is stored, and none is made any more',
      fittedAt: null,
    };
  }
  return {
    scope,
    weights: row.reason == null ? weightObject(WEIGHT_COLUMNS.map((column) => row[column])) : null,
    fitQuality: row.fit_quality == null ? null : Number(row.fit_quality),
    identifiability: row.identifiability,
    conditionRatio: row.condition_ratio == null ? null : Number(row.condition_ratio),
    intervalsUsed: Number(row.intervals_used),
    method: row.method,
    reason: row.reason,
    fittedAt: row.fitted_at,
  };
}

function rangeTokenFlows(statement, accountId, since, until) {
  const row = statement.get(accountId, since, until);
  return tokenFlowObject(FEATURE_COLUMNS.map((column) => Number(row[column] || 0)));
}

function accountFitPayload(fit) {
  if (fit.weights == null) return fit;
  return {
    ...fit,
    weights: null,
    reason: 'pool fit is available only for measured-total apportionment',
  };
}

/**
 * Read the persisted Claude-pool fits and, when a complete range is supplied,
 * expose each account's component token flow under that one shared model.
 */
export function usageEstimateReport(store, { since = null, until = null, accountId = null } = {}) {
  if (!store?.db) throw new Error('usage estimate store is required');
  const rangeRequested = since != null || until != null;
  if ((since == null) !== (until == null)) {
    throw new Error('usage estimate since and until must be provided together');
  }
  if (rangeRequested) {
    since = canonicalTimestamp(since, 'since');
    until = canonicalTimestamp(until, 'until');
    if (since >= until) throw new Error('usage estimate since must be earlier than until');
  }
  const accounts = selectClaudeAccounts(store, accountId);
  const fitStatement = store.db.prepare(`
    SELECT * FROM usage_estimate_fits WHERE pool_id = ? ORDER BY scope
  `);
  const tokenStatement = rangeRequested ? store.db.prepare(`
    SELECT
      COALESCE(SUM(input_uncached), 0) AS input_uncached,
      COALESCE(SUM(input_cache_read), 0) AS input_cache_read,
      COALESCE(SUM(input_cache_write), 0) AS input_cache_write,
      COALESCE(SUM(output_total), 0) AS output_total
    FROM request_usage INDEXED BY request_usage_account_observed
    WHERE account_id = ? AND provider = 'claude'
      AND observed_at >= ? AND observed_at < ?
  `) : null;

  store.db.exec('BEGIN');
  try {
    const rows = new Map(fitStatement.all(CLAUDE_POOL_ID).map((row) => [row.scope, row]));
    const fits = ESTIMATE_SCOPES.map((scope) => persistedFit(rows.get(scope), scope));
    const accountFits = fits.map(accountFitPayload);
    const accountPayloads = accounts.map((account) => {
      const tokenFlows = rangeRequested ? rangeTokenFlows(tokenStatement, account.id, since, until) : null;
      return {
        accountId: account.id,
        accountLabel: account.label,
        poolId: CLAUDE_POOL_ID,
        fits: accountFits,
        tokenFlows,
        estimates: null,
      };
    });
    store.db.exec('COMMIT');
    return {
      range: rangeRequested ? { since, until, endExclusive: true } : null,
      tokenClasses: [...TOKEN_CLASSES],
      minimumUsableIntervals: MIN_USABLE_INTERVALS,
      minimumFitQuality: MIN_FIT_QUALITY,
      pools: [{ poolId: CLAUDE_POOL_ID, provider: 'claude', fits }],
      accounts: accountPayloads,
    };
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}
