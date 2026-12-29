import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSea } from 'node:sea';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { extractIdentity } from './identity.mjs';
import { claudeCredentialsPresent } from './claude-keychain.mjs';
import { validateUnmanagedHome, createProviderProfileHelpers, activeLinkBlockedError } from './provider-profile.mjs';
import { LEGACY_CLIENT_KEY_SERVICE, assertClientKeyService, clientKeyShellFetch } from '../client-key-helper.mjs';

const execFileAsync = promisify(execFile);
const usageProbePath = isSea() ? null : fileURLToPath(new URL('./claude-usage-probe.mjs', import.meta.url));
const claudeProfile = createProviderProfileHelpers({
  envVar: 'CLAUDE_CONFIG_DIR',
  envRequiredError: 'CLAUDE_CONFIG_DIR is required',
  invalidProfileNameError: 'migration profile name is invalid',
  profilesDirRequiredError: 'ModelDeck Claude profiles directory is required',
  profilesDirMissingLabel: 'ModelDeck Claude profiles directory',
  profilesDirLabel: 'ModelDeck Claude profiles directory',
  profileHomeRequiredError: 'Claude profile home is required',
  profileHomeLabel: 'Claude profile home',
  destinationExistsLabel: 'Claude profile destination already exists',
  containmentErrorPrefix: "Claude profile home must be inside ModelDeck's profiles directory",
});
function errorMessage(error) {
  return error?.stderr?.trim() || error?.message || String(error);
}

// /api/oauth/usage rate-limits generic user agents into a stricter 429
// bucket; requests must identify as claude-code/<version>.
export const CLAUDE_CODE_UA_FALLBACK_VERSION = '2.1.83';
let cachedClaudeCodeVersion;
export async function resolveClaudeCodeVersion(run = execFileAsync) {
  if (cachedClaudeCodeVersion !== undefined) return cachedClaudeCodeVersion;
  try {
    const result = await run('claude', ['--version'], { timeout: 3_000, maxBuffer: 65_536 });
    cachedClaudeCodeVersion = String(result?.stdout ?? '').match(/\d+\.\d+\.\d+/)?.[0] ?? null;
  } catch {
    cachedClaudeCodeVersion = null;
  }
  return cachedClaudeCodeVersion;
}

function number(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function resetIso(window) {
  const value = window?.resetsAt ?? window?.resets_at ?? window?.resetAt ?? window?.reset_at;
  if (value == null || value === '') return null;
  const date = new Date(typeof value === 'number' && value < 10_000_000_000 ? value * 1000 : value);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}

function usedPercent(window) {
  if (!window || typeof window !== 'object') return null;
  return number(window.usedPercent ?? window.used_percent ?? window.utilization ?? window.percent ?? window.pct ?? window.usage);
}

function windowLabel(key, window) {
  const label = window?.label ?? window?.displayName ?? window?.display_name ?? window?.name ?? key;
  const normalized = String(label).toLowerCase().replaceAll('-', '_').replaceAll(' ', '_');
  if (['five_hour', '5_hour', 'session', 'primary'].includes(normalized)) return '5-hour';
  if (['seven_day', '7_day', 'weekly', 'week', 'secondary'].includes(normalized)) return 'weekly';
  const model = normalized.match(/(?:seven_day|7_day|weekly)_(.+)|(.+)_(?:seven_day|7_day|weekly)/)?.slice(1).find(Boolean);
  if (model) return `${model[0].toUpperCase()}${model.slice(1)} weekly`;
  return String(label).replaceAll('_', ' ');
}

// Issue #28: the payload's `limits` array carries kind-tagged entries —
// "session" (5-hour), "weekly_all", and model-scoped "weekly_scoped" whose
// model comes from scope.model.display_name. The scoped weekly is often the
// user's binding constraint, so it must not be dropped. Model names are
// never hardcoded — whatever the payload says is displayed.
function limitEntryScope(entry) {
  const kind = String(entry.kind ?? entry.group ?? '').toLowerCase();
  if (kind === 'weekly_scoped') {
    const model = entry.scope?.model?.display_name ?? entry.scope?.model?.displayName ?? entry.scope?.model?.id;
    if (model == null || model === '') return null;
    const label = String(model);
    return `${label[0].toUpperCase()}${label.slice(1)} weekly`;
  }
  if (['session', 'five_hour', '5_hour', 'primary'].includes(kind)) return '5-hour';
  if (['weekly_all', 'weekly', 'seven_day', '7_day', 'week', 'secondary'].includes(kind)) return 'weekly';
  return kind ? kind.replaceAll('_', ' ') : null;
}

function parseLimitEntries(limits, snapshots) {
  for (const entry of limits) {
    if (!entry || typeof entry !== 'object') continue;
    const percent = number(entry.percent) ?? usedPercent(entry);
    if (percent == null) continue;
    const scope = limitEntryScope(entry);
    if (!scope) continue;
    snapshots.push({
      scope,
      usedPercent: percent,
      resetsAt: resetIso(entry),
      source: 'claude-oauth-api',
      detail: {},
    });
  }
}

// ---------------------------------------------------------------------------
// Issue #139 — spend dollar amounts. The payload's `extra_usage` object
// (ignored by the window parser since #17) carries the extra-usage budget in
// MINOR currency units: `used_credits` / `monthly_limit` (cents when the
// exponent is 2), plus `currency` on the account variants that state it.
// Variant shapes seen in the wild: a metered `spent_usd`/`limit_usd` pair
// (major units; the field NAME states the currency) and money objects
// `{ amount_minor, currency, exponent }` under a `spend` key. Amounts are
// surfaced ONLY when the payload states the currency (explicit field, `_usd`
// field name, or money-object currency) — the deck never assumes one — and
// ride the spend snapshot's free-form `detail` additively, so old clients
// decode unchanged.

function statedCurrency(value) {
  return typeof value === 'string' && value.trim() ? value.trim().toUpperCase() : null;
}

function moneyMinor(value) {
  if (value && typeof value === 'object') {
    const minor = number(value.amount_minor ?? value.amountMinor);
    if (minor == null) return null;
    return {
      minor: Math.round(minor),
      currency: statedCurrency(value.currency),
      exponent: number(value.exponent) ?? 2,
    };
  }
  const minor = number(value);
  return minor == null ? null : { minor: Math.round(minor), currency: null, exponent: 2 };
}

function amountsFromExtraUsage(extra) {
  if (!extra || typeof extra !== 'object') return null;
  // CodeRabbit (#142): disabled extra usage can retain stale numeric values —
  // is_enabled: false means the budget is not live, so no amounts at all.
  if (extra.is_enabled === false || extra.isEnabled === false) return null;
  const currency = statedCurrency(extra.currency);
  if (currency) {
    const used = number(extra.used_credits ?? extra.usedCredits);
    const limit = number(extra.monthly_limit ?? extra.monthlyLimit ?? extra.monthly_credit_limit ?? extra.monthlyCreditLimit);
    if (used != null && limit != null && limit > 0) {
      return { usedMinor: Math.round(used), limitMinor: Math.round(limit), currency, exponent: 2 };
    }
  }
  // Metered variant: major-unit dollars, currency stated by the field name.
  const usedUsd = number(extra.spent_usd ?? extra.spentUsd ?? extra.used_usd ?? extra.usedUsd);
  const limitUsd = number(extra.limit_usd ?? extra.limitUsd ?? extra.monthly_limit_usd ?? extra.monthlyLimitUsd);
  if (usedUsd != null && limitUsd != null && limitUsd > 0) {
    return { usedMinor: Math.round(usedUsd * 100), limitMinor: Math.round(limitUsd * 100), currency: 'USD', exponent: 2 };
  }
  return null;
}

function amountsFromSpendObject(spend) {
  if (!spend || typeof spend !== 'object') return null;
  const used = moneyMinor(spend.used);
  const limit = moneyMinor(spend.limit ?? spend.monthly_limit ?? spend.monthlyLimit);
  if (!used || !limit || limit.minor <= 0) return null;
  const currency = used.currency ?? limit.currency;
  if (!currency) return null; // unstated currency: never assumed
  if (used.currency && limit.currency && used.currency !== limit.currency) return null;
  // CodeRabbit (#142): each money object carries its OWN scale — combining a
  // used at exponent 2 with a limit at exponent 3 under one exponent shows a
  // wrong-by-10x dollar figure, which is worse than no figure. Normalize both
  // minors to the larger exponent (exact integer scaling); reject exponents
  // outside the sane 0..6 integer range rather than guess.
  const exponents = [used.exponent, limit.exponent];
  if (exponents.some((exp) => !Number.isInteger(exp) || exp < 0 || exp > 6)) return null;
  const exponent = Math.max(...exponents);
  const rescale = (money) => money.minor * 10 ** (exponent - money.exponent);
  return { usedMinor: rescale(used), limitMinor: rescale(limit), currency, exponent };
}

export function parseClaudeSpendAmounts(data, usage) {
  for (const source of [data, usage]) {
    if (!source || typeof source !== 'object') continue;
    const parsed = amountsFromExtraUsage(source.extra_usage ?? source.extraUsage)
      ?? amountsFromSpendObject(source.spend);
    if (parsed) return parsed;
  }
  return null;
}

function unwrapUsage(payload) {
  if (typeof payload !== 'string') return payload;
  const trimmed = payload.trim();
  if (!trimmed) throw new Error('Claude usage output was empty');
  try { return JSON.parse(trimmed); }
  catch { throw new Error('Claude usage output was not valid JSON'); }
}

export function parseClaudeUsage(payload) {
  const data = unwrapUsage(payload);
  const usage = data?.usage ?? data?.rateLimits ?? data?.rate_limits ?? data;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    throw new Error('Claude usage output did not contain usage windows');
  }
  const ignored = new Set(['extra_usage', 'extraUsage', 'plan', 'organization', 'account', 'status', 'limits', 'expiresAt']);
  const snapshots = [];
  const limits = [data?.limits, usage?.limits].find(Array.isArray);
  if (limits) parseLimitEntries(limits, snapshots);
  for (const [key, window] of Object.entries(usage)) {
    if (ignored.has(key) || !window || typeof window !== 'object') continue;
    if (key === 'weekly_scoped' || key === 'weeklyScoped') {
      const rows = Array.isArray(window)
        ? window
        : Object.entries(window).map(([name, value]) => ({ name, ...value }));
      for (const row of rows) {
        const percent = usedPercent(row);
        const name = row.model ?? row.name ?? row.label ?? row.display_name ?? row.displayName;
        if (percent == null || !name) continue;
        const label = String(name);
        snapshots.push({
          scope: `${label[0].toUpperCase()}${label.slice(1)} weekly`,
          usedPercent: percent,
          resetsAt: resetIso(row),
          source: 'claude-oauth-api',
          detail: {},
        });
      }
      continue;
    }
    const percent = usedPercent(window);
    if (percent == null) continue;
    snapshots.push({
      scope: windowLabel(key, window),
      usedPercent: percent,
      resetsAt: resetIso(window),
      source: 'claude-oauth-api',
      detail: {},
    });
  }
  const unique = snapshots.filter((snapshot, index, all) => all.findIndex((item) => item.scope === snapshot.scope) === index);
  // Issue #139: attach payload-stated spend amounts to the spend snapshot
  // (additive detail — old clients ignore it). When the payload carries
  // amounts but no percent-bearing spend entry, a percent-less spend
  // snapshot is created so the amounts still reach the deck.
  const spendAmounts = parseClaudeSpendAmounts(data, usage);
  if (spendAmounts) {
    const spendRow = unique.find((row) => row.scope.toLowerCase().includes('spend'));
    if (spendRow) spendRow.detail = { ...spendRow.detail, spend: spendAmounts };
    else {
      unique.push({
        scope: 'spend',
        usedPercent: null,
        resetsAt: null,
        source: 'claude-oauth-api',
        detail: { spend: spendAmounts },
      });
    }
  }
  if (!unique.length) throw new Error('Claude usage output did not contain usage windows');
  const expiresAt = number(data?.expiresAt);
  if (expiresAt != null && expiresAt > 0) {
    // Credential-derived and scheduler-only: callers can read the additive
    // field, while JSON serialization (including every API response) sees a
    // plain snapshots array and cannot expose the timestamp.
    Object.defineProperty(unique, 'expiresAt', { value: expiresAt, enumerable: false });
  }
  return unique;
}

const assertOwnerOnlyDirectory = claudeProfile.assertOwnerOnlyDirectory;

// Issue #66 — shell-layer session pinning. Claude Code resolves its config
// dir once at startup without realpath(), then re-resolves the transcript
// path (through any symlink) on every append. A session launched through the
// managed ~/.claude symlink therefore splits its transcript across profiles
// when ModelDeck flips the symlink, and a later resume silently loses the
// pre-flip half. Exporting CLAUDE_CONFIG_DIR pinned to the profile's real
// path insulates the session (and every subagent — the CLI forwards the var
// into spawned subprocesses) from later flips.
//
// CLAUDE_SECURESTORAGE_CONFIG_DIR is only set for a process ModelDeck starts
// itself, always to the same string. In a shell or Mac-wide it would outlive
// the folder it belongs to: an app or alias that names another profile with
// CLAUDE_CONFIG_DIR alone would show that profile and sign in as this one.
// Without it Claude Code takes the sign-in from CLAUDE_CONFIG_DIR (measured on
// 2.1.216 to 2.1.356; undocumented, so check again on CLI upgrades).
/// The one-line form of the guarded #277 pointer, for launch PREVIEWS
/// (CodeRabbit, PR #301): same absolute-path lookup, same non-empty-only
/// export, same stale-managed-key clear, and xtrace suspended around the
/// credential handling — a preview a user pastes under `zsh -x` must be
/// exactly as trace-safe as the generated env file.
/// Issue #522: the Keychain SERVICE is per-profile
/// (`cli-proxy-api-client.<slug>`); callers pass the service their profile's
/// recorded helper state names, and the default keeps a caller that has no
/// record on the pre-#522 shared item. `assertClientKeyService` refuses any
/// name ModelDeck did not derive, so nothing unvalidated is interpolated
/// into this command string (design §3.5).
export function claudeProxyPointerShellSnippet(keychainService = LEGACY_CLIENT_KEY_SERVICE) {
  const service = assertClientKeyService(keychainService);
  return [
    // An inherited stale __modeldeck_xtrace=1 must not re-enable tracing
    // for a shell that never had it on (CodeRabbit, PR #301).
    'unset __modeldeck_xtrace',
    'case $- in *x*) __modeldeck_xtrace=1; set +x;; esac',
    `__modeldeck_key="$(${clientKeyShellFetch(service)} 2>/dev/null || true)"`,
    'if [ -n "${__modeldeck_key:-}" ]; then export ANTHROPIC_API_KEY="$__modeldeck_key" MODELDECK_MANAGED_ANTHROPIC_API_KEY=1',
    'elif [ "${MODELDECK_MANAGED_ANTHROPIC_API_KEY:-}" = "1" ]; then unset ANTHROPIC_API_KEY MODELDECK_MANAGED_ANTHROPIC_API_KEY; fi',
    'unset __modeldeck_key',
    'if [ "${__modeldeck_xtrace:-}" = "1" ]; then set -x; fi',
    'unset __modeldeck_xtrace',
  ].join('; ');
}

/// Set in launchd next to CLAUDE_CONFIG_DIR, with the same path.
export const CLAUDE_LAUNCHD_PIN_MARK = 'MODELDECK_LAUNCHD_CLAUDE_PIN';

export function claudePinnedEnvFileContent(
  profileRealPath,
  proxyRouted = false,
  keychainService = LEGACY_CLIENT_KEY_SERVICE,
) {
  if (!profileRealPath || typeof profileRealPath !== 'string') {
    throw new Error('Claude profile real path is required');
  }
  // Issue #522: validated even when the block is not emitted, so a caller
  // that resolved a bad service name fails at the writer rather than
  // silently pinning the wrong profile's key on the next activation.
  const service = assertClientKeyService(keychainService);
  const quoted = `'${profileRealPath.replaceAll("'", `'\\''`)}'`;
  return [
    '# Written by ModelDeck at account activation. Do not edit.',
    '# Pins new Claude Code sessions to the active profile real path so a',
    '# later account switch cannot split their session storage (issue #66).',
    '# The sign-in follows that folder, so a command that names another one',
    '# gets that one\'s sign-in.',
    '#',
    '# The whole block is skipped when a pin is already exported: a nested',
    '# shell belongs to the SESSION that started it, and repinning it to',
    '# whatever account is active NOW would split that session across',
    '# profiles and strip its inherited credential state (adversarial',
    '# review of #278, blocker 3). Only pin-less shells — fresh terminals —',
    '# adopt the active account.',
    '#',
    '# A pin that came from launchd is not such a choice: every window of a',
    '# terminal app inherits the one from when the app was opened. ModelDeck',
    '# marks it, so those windows follow a later switch. Shells a running',
    '# session starts never do.',
    'if [ -z "${CLAUDE_CONFIG_DIR:-}" ] || {',
    `  [ "\${CLAUDE_CONFIG_DIR:-}" = "\${${CLAUDE_LAUNCHD_PIN_MARK}:-}" ] &&`,
    '  [ -z "${CLAUDECODE:-}${CLAUDE_CODE_ENTRYPOINT:-}" ]',
    '}; then',
    `  unset ${CLAUDE_LAUNCHD_PIN_MARK}`,
    `  export CLAUDE_CONFIG_DIR=${quoted}`,
    '  unset CLAUDE_SECURESTORAGE_CONFIG_DIR',
    // An inherited stale __modeldeck_xtrace=1 must not re-enable tracing
    // for a shell that never had it on (CodeRabbit, PR #301).
    '  unset __modeldeck_xtrace',
    // The credential lines run with xtrace suspended: `zsh -x` (or a user's
    // `setopt xtrace` in .zshrc) would otherwise print the expanded key
    // assignment to stderr (adversarial review of #278, major 1).
    '  case $- in *x*) __modeldeck_xtrace=1; set +x;; esac',
    ...(proxyRouted ? [
      '',
      '  # Proxy-routed profile: headless children need a key the apiKeyHelper',
      '  # cannot supply without an interactive approval (issue #277). Pointer',
      '  # only — the value is fetched from the Keychain (or, on Linux, the',
      '  # owner-only key file) at shell startup and',
      '  # never written to disk. A missing/empty item exports NOTHING (an',
      '  # empty ANTHROPIC_API_KEY would override stored OAuth and break the',
      '  # session). The marker records that WE set it, so the unproxied',
      '  # branch below can clear ours without touching a key the user set',
      '  # for their own tooling.',
      // Absolute path by default — a bare `security` would be PATH/function
      // resolved for a credential read. The override exists ONLY so tests
      // can stand in a fake without touching the real Keychain; it carries
      // no security cost (anyone who controls the sourcing environment
      // already controls PATH).
      `  __modeldeck_key="$(${clientKeyShellFetch(service)} 2>/dev/null || true)"`,
      '  if [ -n "${__modeldeck_key:-}" ]; then',
      '    export ANTHROPIC_API_KEY="$__modeldeck_key"',
      '    export MODELDECK_MANAGED_ANTHROPIC_API_KEY=1',
      '  elif [ "${MODELDECK_MANAGED_ANTHROPIC_API_KEY:-}" = "1" ]; then',
      '    # The Keychain item vanished since a parent exported it: a stale',
      '    # managed key must not outlive its source.',
      '    unset ANTHROPIC_API_KEY MODELDECK_MANAGED_ANTHROPIC_API_KEY',
      '  fi',
      '  unset __modeldeck_key',
    ] : [
      '',
      '  # Not proxy-routed: this profile authenticates with its stored OAuth,',
      '  # and an API key would OVERRIDE that and break it. Guarded on our own',
      '  # marker so a key the user exported for their own tooling is never',
      '  # touched.',
      '  if [ "${MODELDECK_MANAGED_ANTHROPIC_API_KEY:-}" = "1" ]; then',
      '    unset ANTHROPIC_API_KEY MODELDECK_MANAGED_ANTHROPIC_API_KEY',
      '  fi',
    ]),
    '  if [ "${__modeldeck_xtrace:-}" = "1" ]; then set -x; fi',
    '  unset __modeldeck_xtrace',
    '#',
    '# Editors (VS Code, Cursor) reopen their terminals after a restart with',
    '# the environment they had: pinned, and with a proxy key ModelDeck set.',
    '# For a profile that uses neither a key setting nor an address on this',
    '# Mac, that key would go to Anthropic and be refused. A running session',
    '# keeps what it started with.',
    'elif [ "${MODELDECK_MANAGED_ANTHROPIC_API_KEY:-}" = "1" ] &&',
    '  [ -z "${CLAUDECODE:-}${CLAUDE_CODE_ENTRYPOINT:-}" ] &&',
    '  ! command grep -Eq \'"apiKeyHelper"|"ANTHROPIC_BASE_URL"[[:space:]]*:[[:space:]]*"http:\' "$CLAUDE_CONFIG_DIR/settings.json" 2>/dev/null; then',
    '  unset ANTHROPIC_API_KEY MODELDECK_MANAGED_ANTHROPIC_API_KEY',
    'fi',
    '',
  ].join('\n');
}

export function claudeProfileEnv(claudeConfigDir, sourceEnv = process.env) {
  const env = claudeProfile.profileEnv(claudeConfigDir, sourceEnv);
  // Issue #66: the secure-storage scope must always equal the config dir —
  // never inherit an ambient value pointing at a different profile.
  env.CLAUDE_SECURESTORAGE_CONFIG_DIR = claudeConfigDir;
  return env;
}

export async function validateClaudeProfileHome({ profileRef, profilesDir } = {}) {
  return claudeProfile.validateProfileHome({ profileRef, profilesDir });
}

// Issue #185: the SEA probe re-execs the daemon's own binary. When that
// spawn fails ENOENT, the daemon's executable itself is gone (launched from
// a since-deleted bundle — e.g. a temp release worktree) and the raw
// "spawn /private/var/…/modeldeckd ENOENT" leaks a dead path the user can't
// act on. This phrase replaces it; the Mac app pattern-matches it for the
// friendly card copy, and the /api/state `daemon.binaryPresent` self-report
// (src/service.mjs) drives the automatic re-register repair.
export const HELPER_MISSING_ERROR = "Claude usage refresh failed: ModelDeck's background helper is missing on disk — ModelDeck reinstalls it automatically (or quit and reopen ModelDeck)";

export async function fetchClaudeUsage({
  claudeConfigDir,
  profilesDir,
  unmanagedHome,
  timeoutMs = 20_000,
  run = execFileAsync,
  lstat = fs.promises.lstat,
  platform = process.platform,
  sea = isSea(),
} = {}) {
  if (!claudeConfigDir) throw new Error('CLAUDE_CONFIG_DIR is required');
  if (profilesDir) await validateClaudeProfileHome({ profileRef: claudeConfigDir, profilesDir });
  else if (unmanagedHome) await validateUnmanagedHome(claudeConfigDir, unmanagedHome);
  else await assertOwnerOnlyDirectory(claudeConfigDir, 'Claude profile home');
  const credentialsPath = path.join(claudeConfigDir, '.credentials.json');
  let credentialStat = null;
  try {
    credentialStat = await lstat(credentialsPath);
  } catch (error) {
    if (platform === 'darwin') {
      // Native Claude profiles store credentials in the login Keychain. The
      // isolated usage probe resolves that item without exposing it here.
    } else if (error.code === 'ENOENT') {
      throw new Error('Claude profile does not contain stored OAuth credentials; sign in explicitly before refreshing');
    } else {
      throw error;
    }
  }
  if (credentialStat && (!credentialStat.isFile() || credentialStat.isSymbolicLink())) {
    throw new Error('Claude profile credentials must be a regular file inside the selected profile home');
  }
  let result;
  try {
    const env = claudeProfileEnv(claudeConfigDir);
    env.MODELDECK_CLAUDE_UA_VERSION = (await resolveClaudeCodeVersion()) ?? CLAUDE_CODE_UA_FALLBACK_VERSION;
    const probeArgs = sea ? ['modeldeck-internal-claude-usage-probe'] : [usageProbePath];
    result = await run(process.execPath, probeArgs, {
      env,
      timeout: timeoutMs,
      maxBuffer: 2_000_000,
    });
  } catch (error) {
    // Issue #185: in SEA mode the spawned executable IS this daemon —
    // ENOENT means our own binary vanished, not an account problem.
    if (sea && error?.code === 'ENOENT') {
      throw new Error(HELPER_MISSING_ERROR);
    }
    throw new Error(`Claude usage refresh failed: ${errorMessage(error)}`);
  }
  return parseClaudeUsage(result?.stdout ?? result);
}

async function lstatOrNull(target) {
  try { return await fs.promises.lstat(target); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function activateClaudeProfile({ profileRef, activeLink, profilesDir } = {}) {
  if (!profileRef) throw new Error('Claude profile home is required');
  if (!activeLink) throw new Error('Claude active profile link is not configured');
  if (profilesDir) await validateClaudeProfileHome({ profileRef, profilesDir });
  else await assertOwnerOnlyDirectory(profileRef, 'Claude profile home');

  const activeStat = await lstatOrNull(activeLink);
  if (activeStat && !activeStat.isSymbolicLink()) {
    throw activeLinkBlockedError('Claude', activeLink);
  }

  await fs.promises.mkdir(path.dirname(activeLink), { recursive: true });
  const temporaryLink = path.join(
    path.dirname(activeLink),
    `.${path.basename(activeLink)}.modeldeck-${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    await fs.promises.symlink(await fs.promises.realpath(profileRef), temporaryLink, 'dir');
    await fs.promises.rename(temporaryLink, activeLink);
  } catch (error) {
    await fs.promises.unlink(temporaryLink).catch(() => {});
    throw new Error(`Claude account activation failed: ${errorMessage(error)}`);
  }
}

const safeProfileName = claudeProfile.safeProfileName;

export async function createClaudeProfileHome({ profilesDir, profileName } = {}) {
  return claudeProfile.createProfileHome({ profilesDir, profileName });
}

async function rejectSymlinks(directory) {
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`approved cswap profile home contains a symbolic link: ${entryPath}`);
    if (entry.isDirectory()) await rejectSymlinks(entryPath);
  }
}

async function enforceOwnerOnlyTree(directory) {
  await fs.promises.chmod(directory, 0o700);
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) await enforceOwnerOnlyTree(entryPath);
    else await fs.promises.chmod(entryPath, 0o600);
  }
}

async function copyApprovedHome(sourceDir, destination) {
  const source = await fs.promises.lstat(sourceDir);
  if (!source.isDirectory() || source.isSymbolicLink()) throw new Error(`approved cswap profile home must be a real directory: ${sourceDir}`);
  await rejectSymlinks(sourceDir);
  await fs.promises.cp(sourceDir, destination, { recursive: true, dereference: false, errorOnExist: true, force: false });
  await rejectSymlinks(destination);
  // cp preserves source mode bits; a permissive legacy home must not leak
  // group/world access into the ModelDeck-owned profile.
  await enforceOwnerOnlyTree(destination);
}

export async function importClaudeSwapProfiles({ selections, profilesDir } = {}) {
  if (!Array.isArray(selections) || !selections.length) throw new Error('at least one user-approved cswap profile home is required');
  if (!profilesDir) throw new Error('ModelDeck Claude profiles directory is required');
  await fs.promises.mkdir(profilesDir, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(profilesDir, 0o700);
  const root = await fs.promises.realpath(profilesDir);
  const names = new Set();
  const planned = selections.map((selection) => {
    if (!selection?.sourceDir) throw new Error('each migration selection requires a sourceDir');
    const name = safeProfileName(selection.profileName ?? selection.label);
    if (names.has(name)) throw new Error(`duplicate migration profile name: ${name}`);
    names.add(name);
    return { selection, name, destination: path.join(root, name) };
  });
  for (const item of planned) {
    if (await lstatOrNull(item.destination)) throw new Error(`Claude profile destination already exists: ${item.destination}`);
  }

  const imported = [];
  try {
    for (const item of planned) {
      const temporary = path.join(root, `.${item.name}.modeldeck-import-${crypto.randomUUID()}`);
      try {
        await copyApprovedHome(path.resolve(item.selection.sourceDir), temporary);
        await fs.promises.rename(temporary, item.destination);
      } catch (error) {
        await fs.promises.rm(temporary, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      imported.push({
        label: item.selection.label || item.name,
        profileRef: item.destination,
        sourceDir: path.resolve(item.selection.sourceDir),
      });
    }
    return imported;
  } catch (error) {
    for (const item of imported) await fs.promises.rm(item.profileRef, { recursive: true, force: true }).catch(() => {});
    throw new Error(`Claude profile migration failed: ${errorMessage(error)}`);
  }
}

// Issue #586 — first-run adoption: copy the user's legacy real `~/.claude`
// into an already-created (empty) profile home. Same safety envelope as the
// cswap import: symlink-free source, owner-only result, copy-then-swap so the
// profile home is never half-written. The legacy source is never mutated here
// — moving it aside is the service's separate step, ordered after this copy.
export async function adoptLegacyClaudeHome({
  sourceDir, profileRef, profilesDir,
  // Entries the CALLER proved ModelDeck authored (shared-scope artifacts in
  // a just-created home); the explainer is always ModelDeck's. Everything
  // else counts as populated.
  replaceableEntries = [],
} = {}) {
  if (!sourceDir) throw new Error('legacy Claude home path is required');
  const canonical = await validateClaudeProfileHome({ profileRef, profilesDir });
  // Review #590 blocker: the swap below discards the displaced profile home,
  // so adoption is only ever legal into an effectively-empty one. A populated
  // home (an established account passed by id) is refused — its credentials
  // and history are not this function's to destroy.
  const replaceable = new Set(['CLAUDE.md', ...replaceableEntries]);
  const populated = (await fs.promises.readdir(canonical))
    .filter((entry) => !replaceable.has(entry));
  if (populated.length) {
    throw new Error(`Claude profile home is not empty — adoption would destroy its contents: ${canonical}`);
  }
  const source = path.resolve(sourceDir);
  const sourceStat = await fs.promises.lstat(source);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new Error(`legacy Claude home must be a real directory: ${source}`);
  }
  const root = path.dirname(canonical);
  const name = path.basename(canonical);
  const staged = path.join(root, `.${name}.modeldeck-adopt-${crypto.randomUUID()}`);
  const discarded = path.join(root, `.${name}.modeldeck-adopt-discard-${crypto.randomUUID()}`);
  try {
    await copyApprovedHome(source, staged);
    await fs.promises.rename(canonical, discarded);
    // Review #590 round 2: the emptiness check above ran BEFORE a copy that
    // can take minutes. Anything non-replaceable that landed in the profile
    // home during the copy is not this function's to destroy — put the
    // displaced home back and refuse instead of deleting it below.
    const appearedDuringCopy = (await fs.promises.readdir(discarded))
      .filter((entry) => !replaceable.has(entry));
    if (appearedDuringCopy.length) {
      await fs.promises.rename(discarded, canonical);
      throw new Error(`Claude profile home is not empty — adoption would destroy its contents: ${canonical}`);
    }
    try {
      await fs.promises.rename(staged, canonical);
    } catch (error) {
      await fs.promises.rename(discarded, canonical).catch(() => {});
      throw error;
    }
  } catch (error) {
    await fs.promises.rm(staged, { recursive: true, force: true }).catch(() => {});
    // The safety envelope's messages talk about "approved cswap profile
    // homes" — wrong words for this call path, where the directory is the
    // user's own ~/.claude and the reader is a first-run user (review #590).
    if (/symbolic link/.test(errorMessage(error))) {
      throw new Error(
        'Your existing Claude folder contains a symbolic link, which adoption '
        + "can't safely copy. Choose Start Fresh instead, or remove the link "
        + `and try again. (${errorMessage(error)})`,
      );
    }
    throw new Error(`Claude legacy home adoption failed: ${errorMessage(error)}`);
  }
  await fs.promises.rm(discarded, { recursive: true, force: true }).catch(() => {});
  return canonical;
}

// ---------------------------------------------------------------------------
// Issue #8 — add-account flow, step 3: read back the authenticated identity
// from the provider's own status command. This extends the #17 adapter seam
// without touching its core logic. Known pitfall (docs/HANDOFF.md /
// docs/ACCOUNT_ONBOARDING.md): NEVER run `claude auth logout` between
// captures — this module only ever invokes `auth status`.

/// Issue #26 (Claude half) — plan/tier facts captured with zero extra
/// provider calls: `subscriptionType` from the `claude auth status` JSON
/// output and `organizationRateLimitTier` from the profile's local
/// `.claude.json` (`oauthAccount.organizationRateLimitTier`, e.g.
/// "default_claude_max_20x"). Both best-effort; absent fields stay null.
export function extractClaudeSubscriptionType(output) {
  const text = String(output ?? '').trim();
  if (!text) return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  const search = (value, depth = 0) => {
    if (depth > 4 || value == null || typeof value !== 'object') return null;
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = search(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    const direct = value.subscriptionType ?? value.subscription_type;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    for (const item of Object.values(value)) {
      const found = search(item, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return search(parsed);
}

/// Reads `oauthAccount.organizationRateLimitTier` from the profile's
/// `.claude.json`. Local file read only — never a provider call, never the
/// credentials file. Returns null on any miss (absent file, bad JSON,
/// missing field).
export async function readClaudeRateLimitTier({ claudeConfigDir, readFile = fs.promises.readFile } = {}) {
  if (!claudeConfigDir) return null;
  let parsed;
  try { parsed = JSON.parse(await readFile(path.join(claudeConfigDir, '.claude.json'), 'utf8')); }
  catch { return null; }
  const tier = parsed?.oauthAccount?.organizationRateLimitTier;
  return typeof tier === 'string' && tier.trim() ? tier.trim() : null;
}

/// Issue #825: the plan name Claude Code saves beside the tier code
/// (`oauthAccount.planDisplayName`, e.g. "Ultra"). Anthropic renamed Max 20x
/// to Ultra without changing the tier code, so this is the only local fact
/// that names the plan. Same local read as the tier; null on any miss.
export async function readClaudePlanDisplayName({ claudeConfigDir, readFile = fs.promises.readFile } = {}) {
  if (!claudeConfigDir) return null;
  let parsed;
  try { parsed = JSON.parse(await readFile(path.join(claudeConfigDir, '.claude.json'), 'utf8')); }
  catch { return null; }
  const name = parsed?.oauthAccount?.planDisplayName;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

/// Credential-free identity truth written by Claude Code into the profile
/// home after a runtime session. Missing or malformed data is intentionally
/// represented as null; callers must never infer an identity from credentials.
export async function readClaudeProfileIdentity({ claudeConfigDir, readFile = fs.promises.readFile } = {}) {
  if (!claudeConfigDir) return null;
  let parsed;
  try { parsed = JSON.parse(await readFile(path.join(claudeConfigDir, '.claude.json'), 'utf8')); }
  catch { return null; }
  const email = parsed?.oauthAccount?.emailAddress;
  const accountUuid = parsed?.oauthAccount?.accountUuid;
  const normalizedEmail = typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null;
  if (!normalizedEmail && !(typeof accountUuid === 'string' && accountUuid.trim())) return null;
  return {
    identity: normalizedEmail,
    accountUuid: typeof accountUuid === 'string' && accountUuid.trim() ? accountUuid.trim() : null,
  };
}

/// `claude auth status` under the profile's CLAUDE_CONFIG_DIR.
/// `authenticated` is true when the status command succeeds; if the command
/// fails for a reason other than a missing CLI, we fall back to credential
/// presence. On macOS that is a metadata-only Keychain lookup: no credential
/// value is requested, read, copied, or logged. The result also carries
/// `plan` (subscriptionType + rateLimitTier + displayName) for issue #26's
/// tier line.
export async function readClaudeAuthStatus({
  claudePath = 'claude',
  claudeConfigDir,
  profilesDir,
  unmanagedHome,
  timeoutMs = 20_000,
  run = execFileAsync,
  lstat = fs.promises.lstat,
  securityRun = execFileAsync,
  platform = process.platform,
  homeDirectory = os.homedir(),
  userInfo = os.userInfo,
  readFile = fs.promises.readFile,
} = {}) {
  if (!claudeConfigDir) throw new Error('CLAUDE_CONFIG_DIR is required');
  if (profilesDir) await validateClaudeProfileHome({ profileRef: claudeConfigDir, profilesDir });
  else if (unmanagedHome) await validateUnmanagedHome(claudeConfigDir, unmanagedHome);
  else await assertOwnerOnlyDirectory(claudeConfigDir, 'Claude profile home');

  const username = userInfo().username;
  const credentialsPresent = await claudeCredentialsPresent({
    claudeConfigDir,
    platform,
    homeDirectory,
    userInfo,
    lstat,
    runSecurity: securityRun,
  });

  const rateLimitTier = await readClaudeRateLimitTier({ claudeConfigDir, readFile });
  const displayName = await readClaudePlanDisplayName({ claudeConfigDir, readFile });
  try {
    const env = claudeProfileEnv(claudeConfigDir);
    // Native Claude resolves the Keychain item's account from USER. launchd
    // does not supply it, and the normal adapter allowlist intentionally
    // strips ambient identity variables, so restore only the OS username.
    env.USER = username;
    const result = await run(claudePath, ['auth', 'status'], {
      env,
      timeout: timeoutMs,
      maxBuffer: 1_000_000,
    });
    const output = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
    return {
      authenticated: true,
      identity: extractIdentity(output),
      plan: { subscriptionType: extractClaudeSubscriptionType(result?.stdout ?? ''), rateLimitTier, displayName },
    };
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Claude Code is not installed — install it (npm install -g @anthropic-ai/claude-code), then try again');
    return {
      authenticated: credentialsPresent,
      identity: extractIdentity(`${error?.stdout ?? ''}\n${error?.stderr ?? ''}`),
      plan: { subscriptionType: extractClaudeSubscriptionType(error?.stdout ?? ''), rateLimitTier, displayName },
      detail: error?.stderr?.trim() || error?.message || null,
    };
  }
}
