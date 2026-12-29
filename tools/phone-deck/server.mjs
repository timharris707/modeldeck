// Phone Deck — read-only phone and tablet usage page.
//
// GET-only daemon reads: by default the M1 locally and the M5 over SSH;
// SOURCES=local reads only this host's daemon, with no SSH or pool directory scan.
// /api/deck projects display fields; /api/status reports cached source health
// and, on the pool host, each member's weight and sign-in state under a
// one-way identity tag for remote Macs' decks (#827).
// Identity fields are omitted and sensitive display-text patterns are redacted
// (see README). No provider calls, refreshes, sign-ins or credential writes,
// except Google's own usage command when Model Deck is opened (google-usage.mjs).
//
//   node tools/phone-deck/server.mjs            (binds 127.0.0.1:3871)
//   PORT=3871 HOSTS=127.0.0.1 node .../server.mjs
import http from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { isIP } from 'node:net';
import { validateConfig } from './config.mjs';
import { claudeUsageTags, planCardTag, poolCredentialDetail, poolMemberTag } from '../../src/pool-member-tag.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { collect as collectDirect } from '../direct-usage/reader.mjs';
import { createGoogleUsage } from './google-usage.mjs';

const PORT = Number(process.env.PORT || 3871);
const HOSTS = (process.env.HOSTS || '127.0.0.1').split(',').map((h) => h.trim()).filter(Boolean);
const HERE = new URL('./', import.meta.url);
const MARKS = new URL('../../macos/ModelDeckMac/Sources/ModelDeckMacCore/Resources/', import.meta.url);
const POOL_AUTH_DIR = join(homedir(), '.config/cliproxyapi/auth');
const READER_FILE = new URL('../direct-usage/reader.mjs', import.meta.url);
const M5_HOST = process.env.M5_HOST || 'm5'; // overridable only to test the asleep path

const STATE_TTL = 60_000;          // upstream state cache
const FORECAST_TTL = 5 * 60_000;
const HISTORY_TTL = 10 * 60_000;
const M5_RETRY = 2 * 60_000;       // after a failed M5 read, wait this long before trying again
const LEFT_BEHIND = 6 * 3_600_000; // #864: a window this much older than the card's newest is dropped
const SAME_RESET = 60_000;         // one window's reset can differ by a second between readings
const STALE_AFTER = 10 * 60_000;   // Mac app: 2x its 5-minute fallback refresh interval
export const DOWN_AFTER = 5 * 60_000;     // one slow answer isn't "asleep": banner only after this long without a good read

// ---------- the Mac app's window rules (macos/.../DeckPopoverModel.swift) ----------

const isSpend = (scope) => scope.toLowerCase().includes('spend');
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// DeckBuilder.knownTitle: the deck's name for a daemon scope, or null when the
// deck has no title for that kind (codenames like "nimbus quill").
export function knownTitle(scope) {
  const lower = scope.toLowerCase();
  if (['5h', '5hr', '5-hour', 'five_hour', 'session'].includes(lower)) return '5-hour limit';
  if (['week', 'weekly', '7d'].includes(lower)) return 'Weekly · all models';
  if (lower === 'spend') return 'Spend';
  if (['month', 'monthly', '30d'].includes(lower)) return 'Monthly · all models';
  if (lower === 'usage period') return 'Usage period';
  for (const sep of [':', '_', '-', ' ']) {
    if (lower.startsWith(`week${sep}`)) {
      const model = scope.slice(4 + sep.length);
      if (model) return `Weekly · ${cap(model)}`;
    }
  }
  for (const sep of [' ', '_', '-']) {
    if (lower.endsWith(`${sep}weekly`)) {
      const model = scope.slice(0, scope.length - 6 - sep.length);
      if (model && !isSpend(model)) return `Weekly · ${cap(model)}`;
    }
  }
  return null;
}
export const windowTitle = (scope) => knownTitle(scope) ?? scope;

// DeckBuilder.windowRank: 5-hour, then the whole-pool weekly, then model
// windows; spend is always last.
export function windowRank(scope) {
  if (isSpend(scope)) return 3;
  const t = windowTitle(scope);
  if (t === '5-hour limit') return 0;
  if (t === 'Weekly · all models' || t === 'Monthly · all models' || t === 'Usage period') return 1;
  return 2;
}

export function windowDurationMs(scope, detailMins) {
  if (detailMins > 0) return detailMins * 60_000;
  const t = windowTitle(scope);
  if (t === '5-hour limit') return 5 * 3_600_000;
  if (t.startsWith('Weekly · ')) return 7 * 86_400_000;
  const m = scope.toLowerCase().match(/(\d+)[ -]minute$/);
  return m ? Number(m[1]) * 60_000 : null;
}

// WindowPresentation.anchor: a fresh, untouched window reports a placeholder
// reset ("Starts on first use"); a just-rolled window gets a rollover note.
export function anchorOf(remaining, resetsAt, observedAt, duration, now) {
  if (!duration || remaining == null) return { kind: 'anchored' };
  const used = 100 - remaining;
  if (resetsAt == null) return used <= 0.05 ? { kind: 'unanchored' } : { kind: 'anchored' };
  if (used <= 0.05) {
    if (observedAt == null) return { kind: 'unanchored' };
    if (Math.abs(resetsAt - observedAt - duration) <= 5 * 60_000) return { kind: 'unanchored' };
  }
  if (used <= 1) {
    const rolledAt = resetsAt - duration;
    const age = now - rolledAt;
    if (age > 0 && age <= Math.min(duration / 4, 3 * 3_600_000)) return { kind: 'rolled', rolledAt };
  }
  return { kind: 'anchored' };
}

// IdleRollforward.notice: the stored window has provably ended since it was read.
export function idleNotice(scope, anchor, resetsAt, observedAt, now) {
  if (isSpend(scope) || anchor.kind !== 'anchored' || resetsAt == null || observedAt == null) return null;
  if (!(observedAt < resetsAt && resetsAt <= now)) return null;
  const t = windowTitle(scope);
  if (t === '5-hour limit') return '5-hour window reset since last use';
  if (t.startsWith('Weekly · ')) return 'Weekly window reset since last use';
  return 'Window reset since last use';
}

export function spendText(spend) {
  if (!spend || !(spend.limitMinor > 0) || spend.usedMinor == null || !spend.currency) return null;
  const div = 10 ** (spend.exponent ?? 2);
  try {
    const f = new Intl.NumberFormat('en-US', { style: 'currency', currency: spend.currency });
    return `${f.format(spend.usedMinor / div)} of ${f.format(spend.limitMinor / div)}`;
  } catch { return null; }
}

export function severity(remaining) {
  if (remaining == null) return 'unknown';
  if (remaining <= 10) return 'critical';
  if (remaining <= 25) return 'warning';
  return 'healthy';
}

// DeckBuilder.isMeaninglessWindow + isUnusedCodexModelWindow.
export function hidden(w, provider) {
  if (w.spend) {
    if (w.resetsAt != null || w.spendText) return false;
  } else if (knownTitle(w.scope) != null) {
    if (provider === 'codex' && w.rank === 2) return w.remaining == null || w.remaining >= 100;
    return false;
  }
  return w.remaining == null || w.remaining >= 100;
}

// PlanTierFormatter.label: "Max (20x)", "Pro".
export function planLabel(meta) {
  for (const plan of [meta?.claudePlan, meta?.codexPlan, meta?.plan]) {
    if (!plan) continue;
    if (typeof plan === 'string') return cap(plan);
    if (plan.displayName) return plan.displayName;
    const sub = (plan.subscriptionType || plan.planType || '').trim();
    const tokens = String(plan.rateLimitTier || '').toLowerCase().split(/[^a-z0-9]+/);
    let base = sub ? cap(sub) : null;
    if (!base) {
      // 'ultra' is Max 20x renamed (Anthropic, 2026-10-30, issue #799).
      const word = ['ultra', 'max', 'pro', 'plus', 'team', 'enterprise', 'free'].find((p) => tokens.includes(p));
      base = word ? cap(word) : null;
    }
    if (!base) continue;
    const mult = tokens.find((t) => /^\d+x$/.test(t));
    return mult ? `${base} (${mult})` : base;
  }
  return null;
}

// DeckFreshness.signInRecovery, per machine. A direct sign-in folder
// (~/.claude-accounts, #834) is a working sign-in that Claude Code renews
// itself, whatever ModelDeck's own profile folder says.
export function signInOf(a) {
  if (a.directFolder) return { state: 'ok', text: null };
  // Both hold up the move off the proxy (decision 0047). The email stays home.
  if (a.proxyMove === 'wrong-login') return { state: 'needed', text: 'Signed in as someone else' };
  const waitsForSignIn = a.proxyMove === 'signin';
  const auth = a.authState;
  if (!auth || auth === 'ok') return waitsForSignIn ? { state: 'needed', text: 'Sign in needed' } : { state: 'ok', text: null };
  if (auth === 'signin-required') {
    const failures = a.provider === 'claude' ? (a.renew?.consecutiveFailures ?? 0) : 0;
    const expired = String(a.signinReason || '').toLowerCase() === 'expired';
    if (expired && failures >= 2) return { state: 'needed', text: 'Renewal failed — sign in needed' };
    if (expired && !waitsForSignIn) return { state: 'idle', text: 'Idle — renews on next use' };
    return { state: 'needed', text: 'Sign in needed' };
  }
  if (auth === 'duplicate-token') return { state: 'needed', text: 'Same sign-in as another account' };
  return { state: 'needed', text: 'Sign-in problem' };
}

const normProvider = (p) => {
  const s = String(p || '').toLowerCase();
  if (s === 'anthropic') return 'claude';
  if (s === 'openai') return 'codex';
  if (s === 'xai') return 'grok';
  return s;
};
const normLabel = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
const round1 = (n) => (n == null ? null : Math.round(n * 10) / 10);

// ---------- merge the configured sources ----------

const twoMac = (machines) => Object.keys(machines).length === 2 && machines.M5 && machines.M1 && !machines.M5.listed;
const machineList = (machines) => twoMac(machines) ? [machines.M5, machines.M1] : Object.values(machines);

// #834: fold one machine's direct readings (tools/direct-usage/reader.mjs)
// into its daemon state. A folder whose account the daemon already knows
// (same Claude account uuid) feeds that account; any other folder becomes an
// account of its own, named after the folder.
// `google` (#873) is this machine's Google plan, a card of its own.
export function withDirect(state, direct, google = null) {
  if (!direct && !google) return state;
  const accounts = [...(state?.accounts || [])];
  const usage = [...(state?.usage || [])];
  if (google) {
    // Named like the account here with the same email, as the Codex card below
    // is by its folder, even a turned-off one (Tim, 2026-12-22). A name with an email in it stays home.
    const email = google.email?.toLowerCase();
    const label = (email && accounts.find((a) => String(a.identity ?? '').trim().toLowerCase() === email && a.label && !a.label.includes('@'))?.label) || 'Google AI';
    accounts.push({ id: 'google', provider: 'google', label, enabled: true, directFolder: true, problem: google.problem, email: google.email, metadata: { plan: google.plan } });
    for (const r of google.readings) usage.push({ accountId: 'google', ...r, via: 'Google', detail: {} });
  }
  for (const f of direct?.folders || []) {
    // #859: a Team seat shares its account id with the person's personal plan.
    // ModelDeck's own accounts are personal plans, so a Team folder never
    // joins one; it is its own card, keyed by account id and organization.
    const at = f.team ? -1 : accounts.findIndex((a) => a.enabled && normProvider(a.provider) === 'claude'
      && !a.metadata?.claudeTeamOrganizationUuid && (a.metadata?.claudeAccountUuid
        ? a.metadata.claudeAccountUuid === f.accountUuid
        // The daemon may not know an account's id yet; then its name decides,
        // as between machines. Otherwise the folder made a second, empty card.
        : normLabel(a.label) === normLabel(f.folder)));
    let id;
    if (at >= 0) {
      id = accounts[at].id;
      accounts[at] = { ...accounts[at], directFolder: true, metadata: { ...accounts[at].metadata, claudeAccountUuid: f.accountUuid } };
    } else {
      id = `direct:${f.folder}`;
      accounts.push({
        id, provider: 'claude', label: f.folder, enabled: true, directFolder: true,
        metadata: {
          claudeAccountUuid: f.accountUuid, claudePlan: f.plan ? { displayName: f.plan } : null,
          ...(f.team ? { claudeTeamOrganizationUuid: f.organizationUuid } : {}),
        },
      });
    }
    for (const r of direct?.readings || []) {
      if (r.folder !== f.folder) continue;
      usage.push({ accountId: id, scope: r.scope, usedPercent: r.usedPercent, resetsAt: r.resetsAt, observedAt: r.observedAt, via: r.source === 'terminal' ? 'Terminal' : 'T3', detail: r.unconfirmed ? { unconfirmed: true } : {} });
    }
  }
  // #871: a Codex home's own session readings are a card of their own. It takes
  // the spelling of a same-named account here ("LoanMeld", not "loanmeld").
  for (const c of direct?.codex || []) {
    const id = `codex:${c.folder}`;
    const label = accounts.find((a) => normLabel(a.label) === normLabel(c.folder))?.label ?? c.folder;
    accounts.push({ id, provider: 'codex', label, enabled: true, directFolder: true, metadata: { codexPlan: c.plan } });
    for (const r of c.readings) {
      usage.push({ accountId: id, scope: r.scope, usedPercent: r.usedPercent, resetsAt: r.resetsAt, observedAt: r.observedAt, via: 'Codex', detail: {} });
    }
  }
  return { ...state, accounts, usage };
}

export function mergeAccounts(machines) {
  const list = [];
  for (const m of machineList(machines)) { // M5 first in two-Mac mode: its display labels win
    if (!m.state) continue;
    for (const a of m.state.accounts) {
      if (!a.enabled) continue;
      const provider = normProvider(a.provider);
      // #859: a Team seat's key carries its organization, so it never merges
      // with the same person's personal plan (same account id).
      const team = a.metadata?.claudeTeamOrganizationUuid || null;
      const uuid = a.metadata?.claudeAccountUuid ? `${a.metadata.claudeAccountUuid}${team ? `|${team}` : ''}` : null;
      const norm = normLabel(a.label);
      const target = list.find((x) => x.provider === provider && !x.from.has(m.name)
        && (uuid && x.uuids.size ? x.uuids.has(uuid) : !team && !x.team && x.norms.has(norm)));
      const acct = target || { provider, label: a.label, color: a.color, team: !!team, uuids: new Set(), norms: new Set(), from: new Map() };
      if (!target) list.push(acct);
      acct.from.set(m.name, a);
      if (uuid) acct.uuids.add(uuid);
      acct.norms.add(norm);
    }
  }
  return list;
}

export function headlineOf(windows, provider) {
  const measurable = windows.filter((w) => w.remaining != null);
  const rateLimits = measurable.filter((w) => !w.spend);
  const eligible = rateLimits.length ? rateLimits : measurable;
  let headline = provider === 'claude'
    ? windows.findIndex((w) => w.title === 'Weekly · all models' && w.remaining != null && !w.spend)
    : -1;
  if (headline >= 0) {
    // the weekly leads
  } else if (eligible.length) {
    const worst = Math.min(...eligible.map((w) => w.remaining));
    const tied = eligible.filter((w) => w.remaining === worst);
    const withReset = tied.filter((w) => w.resetsAt != null).sort((a, b) => a.resetsAt - b.resetsAt)[0];
    headline = windows.indexOf(withReset || tied[0]);
  } else {
    headline = windows.findIndex((w) => w.spendText);
  }

  return headline;
}

// Claude is never in the pool (decision 0047), so it has no weight. Undefined,
// not null: null draws "Outside the proxy pool".
export function weightOf(account) {
  if (!account || account.provider === 'claude') return undefined;
  return account.proxyPool === 'member' ? account.proxyWeight ?? null : null;
}

// #871: Codex can save an old limit under a new time (a long or interrupted
// turn). Within one window use never falls and a reset never moves back, so a
// reading that says so within 6 hours of a better one is left out. After 6 hours
// it is believed: a plan change or a granted reset looks the same.
function overtaken(u, rows) {
  const at = Date.parse(u.observedAt);
  return rows.some((b) => {
    const before = at - Date.parse(b.observedAt);
    const later = Date.parse(b.resetsAt) - Date.parse(u.resetsAt);
    return windowTitle(b.scope) === windowTitle(u.scope) && before > 0 && before <= LEFT_BEHIND
      && (later > SAME_RESET || (Math.abs(later) <= SAME_RESET && b.usedPercent > u.usedPercent));
  });
}

const codexRowsOf = (acct, machines) => [...acct.from].flatMap(([mname, a]) => (machines[mname].state.usage || [])
  .filter((u) => u.accountId === a.id && u.via === 'Codex'));

export function buildAccount(acct, idx, now, machines) {
  // Freshest reading per window across both machines.
  const best = new Map();
  const codexRows = codexRowsOf(acct, machines);
  for (const [mname, a] of acct.from) {
    for (const u of machines[mname].state.usage || []) {
      // A daemon reading this page shows its readings back as 'pool-hub' rows
      // (#836); they are this page's own, so the original machine keeps the label.
      // One naming this machine is its own reading, which the daemon swapped for
      // the page's equal copy (#848); dropping it erased the window (#850).
      if (u.accountId !== a.id || (u.source === 'pool-hub' && u.hubSource !== mname)) continue;
      if (u.via === 'Codex' && overtaken(u, codexRows)) continue;
      const obs = Date.parse(u.observedAt);
      // Equivalent scope names ('week', 'weekly') are one window (#834 review).
      const key = knownTitle(u.scope) ?? u.scope;
      const prev = best.get(key);
      if (!prev || obs > prev.obs) best.set(key, { u, obs, machine: mname, accountId: a.id });
    }
  }
  let newest = null;
  const windows = [];
  for (const { u, obs, machine, accountId } of best.values()) {
    const src = u.via ? `${machine} · ${u.via}` : machine;
    if (newest == null || obs > newest) newest = obs;
    const remaining = u.remainingPercent ?? (u.usedPercent != null ? 100 - u.usedPercent : null);
    const resetsAt = u.resetsAt ? Date.parse(u.resetsAt) : null;
    const duration = isSpend(u.scope) ? null : windowDurationMs(u.scope, u.detail?.windowDurationMins);
    const anchor = isSpend(u.scope) ? { kind: 'anchored' } : anchorOf(remaining, resetsAt, obs, duration, now);
    const idle = idleNotice(u.scope, anchor, resetsAt, obs, now);
    const w = {
      scope: u.scope, rank: windowRank(u.scope), spend: isSpend(u.scope),
      remaining, resetsAt, spendText: isSpend(u.scope) ? spendText(u.detail?.spend) : null,
      unconfirmed: u.detail?.unconfirmed === true,
    };
    if (hidden(w, acct.provider)) continue;
    windows.push({
      ...w, title: windowTitle(u.scope), observedAt: obs, machine, src, direct: !!u.via, accountId, duration,
      state: idle ? 'idle' : anchor.kind, rolledAt: anchor.rolledAt ?? null, idleText: idle,
      severity: idle ? 'unknown' : severity(remaining),
    });
  }
  // #864: with the token check off, a window no clean source reports (the
  // per-model Fable weekly) keeps its last token reading for days. Next to a
  // fresh weekly it looked current; a window this far behind the card's newest
  // reading is left off the card.
  windows.sort((l, r) => (l.rank - r.rank) || l.scope.localeCompare(r.scope, 'en', { sensitivity: 'base' }));
  // The weekly graph is chosen from every window, sorted, before any is left off.
  const allWindows = [...windows];
  const newestObs = Math.max(...windows.map((w) => w.observedAt));
  // Only a card with a fresh reading drops the old ones; an all-old card keeps
  // every window, and its age line says how old they are (#864 review).
  if (now - newestObs <= LEFT_BEHIND) {
    for (let i = windows.length - 1; i >= 0; i--) {
      if (newestObs - windows[i].observedAt > LEFT_BEHIND) windows.splice(i, 1);
    }
  }

  // Claude cards lead with the all-models weekly, as Tim's Mac deck does (his
  // chosen lead window, #746); Codex cards, and Claude cards with no weekly,
  // lead with the lowest window, also as on the Mac.
  const headline = headlineOf(windows, acct.provider);

  // Sign-in, per machine and overall (trouble only when no machine is signed in).
  const perMachine = [...acct.from].map(([mname, a]) => ({ name: mname, ...signInOf(a) }));
  const anyOk = perMachine.some((p) => p.state === 'ok');
  const feeds = [...new Set(windows.map((w) => w.src))];
  const lead = perMachine.find((p) => p.name === windows[0]?.machine) || perMachine[0];
  let renewedAt = null;
  for (const a of acct.from.values()) {
    const last = a.renew?.lastAttempt || a.metadata?.claudeRenewal?.lastAttempt;
    if (last?.outcome === 'renewed' && last.at) renewedAt = Math.max(renewedAt ?? 0, Date.parse(last.at));
  }

  // Forecast: only when, at the measured pace, a shown window runs out before it resets.
  let forecast = null;
  for (const w of windows) {
    if (w.state !== 'anchored' || w.spend || w.resetsAt == null) continue;
    const report = machines[w.machine].forecast;
    const f = report?.accounts?.find((e) => e.accountId === w.accountId && e.scope === w.scope);
    if (!f || f.status !== 'forecast' || !f.dryAt) continue;
    const dry = Date.parse(f.dryAt);
    if (!(dry > now && dry < w.resetsAt - 10 * 60_000)) continue;
    if (!forecast || dry < forecast.dryAt) {
      forecast = { title: w.title, dryAt: dry, resetsAt: w.resetsAt, basis: report.basisWindow?.label || null, label: report.estimateLabel || 'Estimate' };
    }
  }

  const weekly = allWindows.find((w) => w.rank === 1 && w.state === 'anchored' && w.resetsAt > now && w.duration);
  return {
    out: {
      id: `a${idx + 1}`,
      provider: acct.provider,
      label: acct.label,
      color: /^#[0-9a-f]{6}$/i.test(acct.color || '') ? acct.color : null,
      plan: planLabel([...acct.from.values()][0]?.metadata) || planLabel([...acct.from.values()][1]?.metadata),
      // The pool host's weight (M5 in two-Mac mode): null when outside it.
      // The several-machine mode reads no pool host, so it shows none.
      weight: weightOf(acct.from.get(twoMac(machines) ? 'M5'
        : machineList(machines).length === 1 ? machineList(machines)[0].name : undefined)),
      reads: true,
      windows: windows.map((w) => ({
        title: w.title, rank: w.rank, spend: w.spend, remaining: round1(w.remaining),
        ...(w.unconfirmed ? { unconfirmed: true } : {}),
        resetsAt: iso(w.resetsAt), observedAt: iso(w.observedAt), source: w.src,
        state: w.state, rolledAt: iso(w.rolledAt), idleText: w.idleText, spendText: w.spendText,
        severity: w.severity,
      })),
      headline,
      newestObservedAt: iso(newest),
      stale: newest != null && now - newest > STALE_AFTER,
      // #834: a direct reading updates on use, so its card always shows its age.
      ...(windows.some((w) => w.direct) ? { direct: true } : {}),
      feeds,
      machines: perMachine.map((p) => ({ name: p.name, signIn: p.state, text: p.text })),
      signIn: anyOk ? null : { text: lead?.text || 'Sign in needed', state: lead?.state || 'needed' },
      // #873: why the reading could not be renewed; the last good one stays.
      ...(problemOf(acct) ? { problem: problemOf(acct) } : {}),
      renewedAt: iso(renewedAt),
      forecast: forecast && { ...forecast, dryAt: iso(forecast.dryAt), resetsAt: iso(forecast.resetsAt) },
      history: null,
    },
    _weekly: weekly ? {
      machine: weekly.machine, accountId: weekly.accountId, scope: weekly.scope,
      resetsAt: new Date(weekly.resetsAt).toISOString(), durationMs: weekly.duration,
      title: weekly.title, observedAt: weekly.observedAt, remaining: weekly.remaining,
      // A direct weekly's history is its own readings, from every machine.
      rows: weekly.direct ? directRows(acct, machines, weekly) : null,
    } : null,
    _usage: acct.provider === 'claude' ? hubUsageOf(acct, windows) : null,
    // A Google card that has never been read still says why (#874 review).
    _plan: (['codex', 'google'].includes(acct.provider) && windows.some((w) => w.direct)) || (acct.provider === 'google' && problemOf(acct))
      ? planCardOf(acct, windows) : null,
  };
}

// #868: a card's name for remote Macs. A name that looks like an email stays home.
// The whole name is checked before the cut, so no part of an email goes out.
function cardLabel(acct) {
  const fullLabel = typeof acct.label === 'string' ? acct.label.trim() : '';
  // Cut by code point, so an emoji is never split in half (#869 review).
  return fullLabel.includes('@') ? '' : [...fullLabel].slice(0, 64).join('');
}

const problemOf = (acct) => [...acct.from.values()].find((a) => a.problem)?.problem ?? null;

const hubWindows = (windows) => windows.filter((w) => !w.spend && w.remaining != null).slice(0, 12).map((w) => ({
  scope: w.scope, usedPercent: round1(100 - w.remaining), resetsAt: iso(w.resetsAt),
  ...(w.unconfirmed ? { unconfirmed: true } : {}),
  observedAt: iso(w.observedAt), source: w.src,
}));

// #871: a card that is no account on any Mac, for remote Macs to list as it is.
function planCardOf(acct, windows) {
  const label = cardLabel(acct);
  const shown = hubWindows(windows);
  if (!label || !(shown.length || problemOf(acct))) return null;
  const plan = planLabel([...acct.from.values()][0]?.metadata);
  return { provider: acct.provider, id: planCardTag(acct.provider, normLabel(label)), label, ...(plan ? { plan } : {}), ...(problemOf(acct) ? { problem: problemOf(acct) } : {}), windows: shown };
}

// #836: a Claude card's readings for remote Macs' decks, named only by
// one-way tags of the account's email and Claude account id.
function hubUsageOf(acct, windows) {
  const matches = new Set();
  for (const a of acct.from.values()) {
    const tags = a.metadata?.claudeTeamOrganizationUuid
      ? claudeUsageTags(null, a.metadata.claudeAccountUuid, a.metadata.claudeTeamOrganizationUuid)
      : claudeUsageTags(a.identity, a.metadata?.claudeAccountUuid);
    for (const tag of tags) matches.add(tag);
  }
  const shown = hubWindows(windows);
  if (!matches.size || matches.size > 8 || !shown.length) return null;
  const label = cardLabel(acct);
  return {
    matches: [...matches],
    // #868: the card's name and Team flag, so a Mac with no account for this
    // card can still list it.
    ...(label ? { label } : {}),
    ...(acct.team ? { team: true } : {}),
    windows: shown,
  };
}

function directRows(acct, machines, weekly) {
  const rows = [];
  const codexRows = codexRowsOf(acct, machines);
  for (const [mname, a] of acct.from) {
    for (const u of machines[mname].state.usage || []) {
      if (u.via === 'Codex' && overtaken(u, codexRows)) continue; // the card left it out too
      if (u.via && u.accountId === a.id && windowTitle(u.scope) === weekly.title && Math.abs(Date.parse(u.resetsAt) - weekly.resetsAt) <= SAME_RESET) {
        rows.push({ bucketStart: u.observedAt, lastUsedPercent: u.usedPercent });
      }
    }
  }
  return rows;
}

export function historyFor(w, histories) {
  if (!w) return null;
  const hit = w.rows ? { rows: w.rows } : histories.get(`${w.machine}:${w.accountId}:${w.resetsAt}`);
  if (!hit) return null;
  const end = Date.parse(w.resetsAt);
  const start = end - w.durationMs;
  const points = hit.rows
    .map((r) => [Date.parse(r.bucketStart), r.lastUsedPercent])
    .filter(([t, used]) => t >= start - 3_600_000 && used != null)
    .sort((a, b) => a[0] - b[0])
    .map(([t, used]) => [Math.max(t, start), round1(100 - used)]);
  points.push([w.observedAt, round1(w.remaining)]);
  if (points.length < 3) return null;
  return { title: w.title, start: iso(start), end: iso(end), points: points.map(([t, r]) => [iso(t), r]) };
}

// Guard display text as well as omitted identity fields: daemon labels and plan
// names can themselves contain an identity or credential. Ordinary text is unchanged:
// token prefixes match case-sensitively, and a long unbroken run counts as a key only
// when it mixes digits with letters the way random keys do (#787 review).
const IDENTITY_TEXT = /[^\s@]+(?:@|%40)[^\s@]+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\/(?:Users|home|private|Volumes|var)\/|~\//i;
const TOKEN_TEXT = /(?<![A-Za-z0-9])(?:ghp_|gho_|github_pat_|AIza|ya29\.)\S{6,}|(?<![A-Za-z0-9])(?:[Ss][Kk]-|[Xx][Aa][Ii]-)\S{6,}|\bBearer [A-Za-z0-9._~+\/-]{8,}|\beyJ[A-Za-z0-9_-]{8,}/;
const keyLike = (run) => /\d/.test(run) && (/^[0-9a-f]+$/i.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run)));
function displaySafe(value) {
  if (typeof value === 'string') {
    const secret = IDENTITY_TEXT.test(value) || TOKEN_TEXT.test(value)
      || (value.match(/[A-Za-z0-9_+\/-]{32,}={0,2}/g) || []).some(keyLike);
    return secret ? '[redacted]' : value;
  }
  if (Array.isArray(value)) return value.map(displaySafe);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, displaySafe(v)]));
  return value;
}

// Issue #827: on the pool host (one local source), the pool's own record of
// each member, for remote Macs' decks. Members are named only by a one-way
// tag of their identity; accounts outside the pool are left out entirely, and
// so is Claude (decision 0047).
export function hubPoolOf(machines) {
  const list = machineList(machines);
  if (list.length !== 1 || list[0].remote || list[0].listed || !list[0].state) return undefined;
  const m = list[0];
  const members = [];
  for (const a of m.state.accounts) {
    const provider = normProvider(a.provider);
    if (!a.enabled || a.proxyPool !== 'member' || provider === 'claude') continue;
    const match = poolMemberTag(provider, a.codexAccountId);
    if (!match) continue;
    const credential = ['ok', 'error', 'resting', 'disabled'].includes(a.proxyCredential) ? a.proxyCredential : null;
    members.push({
      provider, match,
      weight: Number.isInteger(a.proxyWeight) && a.proxyWeight >= 0 ? a.proxyWeight : null,
      fableExcluded: a.proxyFableExcluded === true,
      credential,
      // Never the proxy's own text: only a retry time or "provider overloaded".
      credentialDetail: poolCredentialDetail(credential, a.proxyCredentialDetail),
    });
  }
  return { readAt: m.stateAt ? iso(m.stateAt) : null, members };
}

// #834: say when a machine's direct readings may be missing, so an old number
// is never mistaken for a quiet account.
export function directWarning(m) {
  if (!m.listed || !m.ok) return null;
  if (!m.directOk) return 'Couldn’t read its Claude sign-ins; its numbers may be out of date';
  if (m.direct?.health?.formatWarning) return 'Its T3 conversations left no usage readings today; a T3 update may have changed its log';
  return null;
}

// Pure projection: callers supply machine snapshots, time, and optional cached data.
export function buildDeck(machines, now, { pool = {}, histories = new Map(), generatedAt = now } = {}) {
  const built = mergeAccounts(machines).map((a, i) => buildAccount(a, i, now, machines));
  const accounts = built.map((b) => ({ ...b.out, history: historyFor(b._weekly, histories) }));

  const poolName = machineList(machines).find((m) => !m.remote)?.name;
  const poolNote = `Signed in to the ${poolName} proxy pool. ModelDeck doesn’t read its usage yet.`;
  for (let i = 0; i < pool.grok; i++) {
    accounts.push({ id: `g${i + 1}`, provider: 'grok', label: pool.grok > 1 ? `Grok ${i + 1}` : 'Grok', reads: false, note: poolNote });
  }
  for (let i = 0; i < pool.antigravity; i++) {
    accounts.push({ id: `ag${i + 1}`, provider: 'antigravity', label: pool.antigravity > 1 ? `Antigravity ${i + 1}` : 'Antigravity', reads: false, note: poolNote });
  }

  const hubPool = hubPoolOf(machines);
  const usageCards = built.map((b) => b._usage).filter(Boolean);
  // #871: apart from `accounts`, which app 1.1.28 and older show as Claude cards.
  const planCards = built.map((b) => b._plan).filter(Boolean);
  const out = displaySafe({
    generatedAt: iso(generatedAt),
    sources: machineList(machines).map((m) => ({
      name: m.name,
      ok: m.ok,
      reachable: m.ok || (m.stateAt > 0 && generatedAt - m.stateAt < DOWN_AFTER),
      readAt: m.stateAt ? iso(m.stateAt) : null,
      note: m.ok ? null : (m.remote ? 'Asleep or offline' : 'Not answering'),
      ...(m.listed ? { warning: directWarning(m) } : {}),
    })),
    accounts,
    ...(hubPool ? { hubPool } : {}),
    ...(usageCards.length || planCards.length ? { hubUsage: {
      readAt: iso(generatedAt), accounts: usageCards, ...(planCards.length ? { planCards } : {}),
    } } : {}),
  });
  // Tim asked for his Google email on its card (2026-12-22). It is the one email
  // this page sends, so it is added after the guard that removes the others.
  const email = machineList(machines).flatMap((m) => m.state?.accounts ?? []).find((a) => a.provider === 'google')?.email;
  if (email) for (const card of [...out.accounts, ...(out.hubUsage?.planCards ?? [])]) if (card.provider === 'google') card.email = email;
  return out;
}

export const SAFE_PATH = /^\/api\/[A-Za-z0-9/?=&:.\-_%+]+$/;
const log = (...a) => console.log(new Date().toISOString(), ...a);

// Each reader owns its caches; injected I/O keeps offline tests fail-closed.
export function createDeckReader(env = process.env, {
  fetch = globalThis.fetch, execFile: run = execFile, readdir: list = readdir,
  readDirectLocal = () => collectDirect({ useCache: env.DIRECT_NO_CACHE !== '1', codex: true }), readerSource = () => readFile(READER_FILE, 'utf8'),
  google = null, // #873: only the real page passes one, so a test can never run Google's program
} = {}) {
  const { local, name, daemonPort, machines: listed } = validateConfig(env);
  const daemon = `http://127.0.0.1:${daemonPort}`;
  const fresh = (n, extra) => ({ name: n, state: null, stateAt: 0, lastTry: 0, ok: false, error: null, forecast: null, forecastAt: 0, ...extra });
  const machines = listed ? Object.fromEntries(listed.map((m) => [m.name, fresh(m.name, {
    remote: m.host != null, host: m.host, listed: true, directOnly: m.directOnly, daemonState: null, direct: null, directOk: false,
  })])) : local ? {
    [name]: fresh(name, { remote: false }),
  } : {
    M5: fresh('M5', { remote: true, host: M5_HOST }),
    M1: fresh('M1', { remote: false }),
  };
  // DIRECT_NO_CACHE=1 makes every reader write nothing (a trial run).
  // #871: a `/direct` machine is another user's home, read for Claude only.
  const remoteReader = (m) => `MD_DIRECT_READER_MAIN=1${m.directOnly ? '' : ' MD_DIRECT_CODEX=1'}${env.DIRECT_NO_CACHE === '1' ? ' MD_DIRECT_NO_CACHE=1' : ''} PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH node --input-type=module`;
  let source = null;
  const historyCache = new Map(); // `${machine}:${accountId}:${resetsAt}` -> { at, rows }
  let deck = null;
  let deckAt = 0;
  let inflight = null;
  let outdated = false; // a Google reading arrived after the kept deck was built

  // ---------- upstream reads (GET only) ----------

  async function localGet(path) {
    const res = await fetch(daemon + path, { method: 'GET', signal: AbortSignal.timeout(25_000) }); // slow for a while after a restart
    if (!res.ok) throw new Error(`${local ? name : 'M1'} ${path} -> HTTP ${res.status}`);
    try { return await res.json(); } catch { throw new Error('Invalid daemon JSON'); }
  }

  // One ssh round trip for several GETs on a remote machine's daemon. Paths are
  // checked to be shell-safe before they go inside the remote single quotes.
  async function sshGetMany(host, paths) {
    for (const p of paths) if (!SAFE_PATH.test(p)) throw new Error('unsafe path');
    const cmd = paths.map((p) => `curl -s -m 15 'http://127.0.0.1:3867${p}'; printf '\\n\\036\\n'`).join('; ');
    return new Promise((resolve, reject) => {
      run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host, cmd],
        { timeout: 25_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
          if (err) return reject(new Error(err.killed ? 'ssh timed out' : 'ssh failed'));
          const parts = stdout.split('\n\x1e\n');
          resolve(paths.map((_, i) => { try { return JSON.parse(parts[i]); } catch { return null; } }));
        });
    });
  }

  // #834: the direct reader runs where the sign-ins are. A remote machine
  // gets the reader's source on stdin, so it needs only Node, no checkout.
  async function readDirect(m) {
    if (!m.remote) return readDirectLocal();
    source ??= await readerSource();
    return new Promise((resolve, reject) => {
      const child = run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', m.host, remoteReader(m)],
        { timeout: 25_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
          if (err) return reject(new Error(err.killed ? 'ssh timed out' : 'ssh failed'));
          try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Invalid reader JSON')); }
        });
      // A remote side that closes early must not crash the page (EPIPE).
      child?.stdin?.on?.('error', () => {});
      child?.stdin?.end(source);
    });
  }

  // A listed machine (#834) answers if either its daemon or its direct
  // reader does; each keeps its last good result when the other fails.
  async function readListed(m, now) {
    m.lastTry = now;
    const wantForecast = now - m.forecastAt > FORECAST_TTL;
    // #856: a direct-only machine has no daemon of its own to read.
    const daemonRead = m.directOnly ? Promise.resolve([null, null]) : m.remote
      ? Promise.all([
        sshGetMany(m.host, ['/api/state']),
        wantForecast ? sshGetMany(m.host, ['/api/usage/exhaustion-forecast']).catch(() => [null]) : [null],
      ]).then(([[state], [forecast]]) => [state, forecast])
      : Promise.all([localGet('/api/state'), wantForecast ? localGet('/api/usage/exhaustion-forecast').catch(() => null) : null]);
    const [daemonResult, directResult] = await Promise.allSettled([daemonRead, readDirect(m)]);
    const [state, forecast] = daemonResult.status === 'fulfilled' ? daemonResult.value : [null, null];
    const daemonOk = !!state && Array.isArray(state.accounts);
    if (daemonOk) m.daemonState = state;
    if (daemonOk && wantForecast && forecast && Array.isArray(forecast.accounts)) { m.forecast = forecast; m.forecastAt = Date.now(); }
    const directOk = directResult.status === 'fulfilled' && Array.isArray(directResult.value?.folders);
    if (directOk) m.direct = directResult.value;
    m.directOk = directOk;
    if (!daemonOk && !m.directOnly) log(`${m.name} daemon read failed`);
    if (!directOk) log(`${m.name} direct read failed`);
    if (daemonOk || directOk) {
      m.state = withDirect(m.daemonState || { accounts: [], usage: [] }, m.direct, m.remote ? null : google?.card());
      m.stateAt = Date.now(); m.ok = true; m.error = null;
    } else {
      m.ok = false; m.error = 'Read failed';
    }
  }

  async function readMachine(m, now) {
    if (m.remote && !m.ok && m.lastTry && now - m.lastTry < M5_RETRY && now - m.stateAt > DOWN_AFTER) return; // asleep: don't stall every page load
    if (m.listed) return readListed(m, now);
    m.lastTry = now;
    const wantForecast = now - m.forecastAt > FORECAST_TTL;
    try {
      let state, forecast;
      if (m.remote) {
        // Separate round trips, so a slow forecast can't time out the state read.
        [[state], [forecast]] = await Promise.all([
          sshGetMany(m.host, ['/api/state']),
          wantForecast ? sshGetMany(m.host, ['/api/usage/exhaustion-forecast']).catch(() => [null]) : [null],
        ]);
      } else {
        [state, forecast] = await Promise.all([
          localGet('/api/state'),
          wantForecast ? localGet('/api/usage/exhaustion-forecast').catch(() => null) : null,
        ]);
      }
      if (!state || !Array.isArray(state.accounts)) throw new Error('no state');
      m.state = state; m.stateAt = Date.now(); m.ok = true; m.error = null;
      if (wantForecast && forecast && Array.isArray(forecast.accounts)) { m.forecast = forecast; m.forecastAt = Date.now(); }
    } catch {
      m.ok = false; m.error = 'Read failed';
      log(`${m.name} read failed`);
    }
  }

  async function readHistories(accounts, now) {
    // The all-models weekly of each account, from the machine whose reading we show.
    const wants = Object.fromEntries(machineList(machines).map((m) => [m.name, []]));
    for (const acct of accounts) {
      const w = acct._weekly;
      if (!w || w.rows) continue; // a direct weekly carries its own readings
      const key = `${w.machine}:${w.accountId}:${w.resetsAt}`;
      const hit = historyCache.get(key);
      if (hit && now - hit.at < HISTORY_TTL) continue;
      const since = new Date(Date.parse(w.resetsAt) - w.durationMs).toISOString().replace(/\.\d+Z$/, 'Z');
      const until = new Date(now).toISOString().replace(/\.\d+Z$/, 'Z');
      const q = new URLSearchParams({ accountId: w.accountId, scope: w.scope, since, until, bucket: 'hour' });
      wants[w.machine].push({ key, path: `/api/usage/history?${q}` });
    }
    const store = (key, body) => {
      if (body && Array.isArray(body.rows)) historyCache.set(key, { at: Date.now(), rows: body.rows });
    };
    const jobs = [];
    for (const m of machineList(machines)) {
      const wanted = wants[m.name];
      if (!wanted.length) continue;
      if (!m.remote) {
        jobs.push(Promise.all(wanted.map(async (x) => store(x.key, await localGet(x.path).catch(() => null)))));
      } else if (m.ok) {
        jobs.push(sshGetMany(m.host, wanted.map((x) => x.path))
          .then((bodies) => bodies.forEach((b, i) => store(wanted[i].key, b)))
          .catch(() => log(`${m.name} history failed`)));
      }
    }
    await Promise.all(jobs);
    for (const [k, v] of historyCache) if (now - v.at > 6 * HISTORY_TTL) historyCache.delete(k);
  }

  // The pool's Grok and Antigravity sign-ins, counted from file NAMES only.
  // The files themselves are never opened.
  async function poolSignins() {
    try {
      const names = await list(POOL_AUTH_DIR);
      return {
        grok: names.filter((n) => /^xai-.*\.json$/.test(n)).length,
        antigravity: names.filter((n) => /^antigravity-.*\.json$/.test(n)).length,
      };
    } catch {
      return { grok: 0, antigravity: 0 };
    }
  }

  async function build() {
    const now = Date.now();
    await Promise.all(machineList(machines).map((m) => readMachine(m, now)));
    const built = mergeAccounts(machines).map((a, i) => buildAccount(a, i, now, machines));
    await readHistories(built, now);
    const pool = local || listed ? {} : await poolSignins();
    return buildDeck(machines, now, { pool, histories: historyCache, generatedAt: Date.now() });
  }

  // `opened`: a person just opened the page or a Mac's deck (#873), not a poll.
  async function getDeck({ opened = false } = {}) {
    if (opened) google?.opened()?.then(() => { outdated = true; });
    const current = await currentDeck();
    // `outdated`: the reading landed while this deck was being built.
    return google?.busy() || outdated ? { ...current, refreshing: true } : current;
  }

  async function currentDeck() {
    if (deck && !outdated && Date.now() - deckAt < STATE_TTL) return deck;
    if (!inflight) {
      outdated = false;
      inflight = build()
        .then((d) => { deck = d; deckAt = Date.now(); return d; })
        .finally(() => { inflight = null; });
    }
    return inflight;
  }

  return getDeck;
}
// #873: Google's program runs only on the several-machine host, on its own machine.
const getDeck = createDeckReader(process.env, {
  google: validateConfig(process.env).machines?.some((m) => m.host == null)
    ? createGoogleUsage({ trial: process.env.DIRECT_NO_CACHE === '1' }) : null,
});

// ---------- HTTP ----------

const STATIC = {
  '/manifest.webmanifest': { file: new URL('manifest.webmanifest', HERE), type: 'application/manifest+json', maxAge: 3600 },
  '/icons/apple-touch-icon.png': { file: new URL('icons/apple-touch-icon.png', HERE), type: 'image/png', maxAge: 86400 },
  '/icons/icon-192.png': { file: new URL('icons/icon-192.png', HERE), type: 'image/png', maxAge: 86400 },
  '/icons/icon-512.png': { file: new URL('icons/icon-512.png', HERE), type: 'image/png', maxAge: 86400 },
  '/icons/favicon-32.png': { file: new URL('icons/favicon-32.png', HERE), type: 'image/png', maxAge: 86400 },
  '/marks/claude.png': { file: new URL('provider-claude-128.png', MARKS), type: 'image/png', maxAge: 86400 },
  '/marks/codex.png': { file: new URL('provider-codex-128.png', MARKS), type: 'image/png', maxAge: 86400 },
  '/marks/google.png': { file: new URL('provider-google-128.png', MARKS), type: 'image/png', maxAge: 86400 },
  '/marks/grok.png': { file: new URL('provider-grok-128.png', MARKS), type: 'image/png', maxAge: 86400 },
};
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self'",
};

// Host checking limits DNS rebinding to explicitly trusted names.
const shortHostname = hostname().split('.')[0].toLowerCase();
const { allowedNames } = validateConfig(process.env);
export function hostAllowed(host = '', names = allowedNames) {
  const name = host.toLowerCase().replace(/:\d+$/, '');
  const ip = name.startsWith('[') && name.endsWith(']') ? name.slice(1, -1) : name;
  return name === 'localhost' || isIP(ip) !== 0 || name.endsWith('.ts.net')
    || (/^[a-z0-9-]+$/.test(name) && (name === shortHostname || names.includes(name)));
}

export async function handle(req, res, readDeck = getDeck) {
  const send = (status, type, body, extra = {}) => {
    res.writeHead(status, { 'Content-Type': type, ...SECURITY, ...extra });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
  if (!hostAllowed(req.headers.host)) return send(403, 'text/plain', 'Forbidden\n');
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'Read-only\n', { Allow: 'GET, HEAD' });
  const path = URL.parse(req.url, 'http://local')?.pathname;
  if (!path) return send(400, 'text/plain', 'Bad request\n');
  try {
    if (path === '/' || path === '/index.html') {
      return send(200, 'text/html; charset=utf-8', await readFile(new URL('index.html', HERE)), { 'Cache-Control': 'no-store' });
    }
    if (path === '/api/deck' || path === '/api/status') {
      // A header, not a query: a link or image on another site can't send it.
      const deck = await readDeck({ opened: req.headers['x-modeldeck-opened'] === '1' });
      const { hubPool, hubUsage, ...page } = deck;
      const body = path === '/api/status' ? {
        generatedAt: deck.generatedAt,
        sources: deck.sources.map(({ name, ok, reachable, readAt }) => ({ name, ok, reachable, readAt })),
        ...(hubPool ? { pool: hubPool } : {}),
        ...(hubUsage ? { usage: hubUsage } : {}),
        ...(deck.refreshing ? { refreshing: true } : {}),
      } : page;
      return send(200, 'application/json; charset=utf-8', JSON.stringify(body), { 'Cache-Control': 'no-store' });
    }
    const s = STATIC[path];
    if (s) return send(200, s.type, await readFile(s.file), { 'Cache-Control': `public, max-age=${s.maxAge}` });
    return send(404, 'text/plain', 'Not found\n');
  } catch {
    log('request failed');
    return send(500, 'text/plain', 'Server error\n');
  }
}

// True when node was started with this file, also through a symlinked path.
export const isMain = (argv1, url = import.meta.url) => !!argv1 && url === pathToFileURL(realpathSync(argv1)).href;

if (isMain(process.argv[1])) {
  for (const host of HOSTS) {
    http.createServer(handle).listen(PORT, host, () => log(`phone deck on http://${host}:${PORT}`));
  }
}
