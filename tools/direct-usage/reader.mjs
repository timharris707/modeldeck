// Direct usage reader (#834): what Claude Code itself reported about an
// account's plan limits, read on the machine where the account is signed in.
//
// Sources, all handed over by Claude Code. Anthropic documents the first two:
//   - T3 conversations (Agent SDK): the `rate_limit_event` message, which T3
//     saves in ~/.t3/userdata/logs/provider/*.log. Each line names the T3
//     entry; T3's settings.json gives that entry's account folder.
//   - terminal `claude`: the status line payload's `rate_limits`, which
//     statusline.mjs saves per folder under ~/.cache/modeldeck/direct-usage/
//     terminal/ (#838).
//   - Claude Code's own last answer about the limits, which it keeps in the
//     account folder's .claude.json, with its time and account, whoever asked
//     for it: T3, a terminal, ModelDeck or the usage page.
// With MD_DIRECT_CODEX=1, also what Codex reported about a ChatGPT account:
// the `rate_limits` it saves in its own session files (#871).
//
// Safety contract: this file never opens a credential file or the Keychain
// and never makes a network call. From each account folder's .claude.json it
// keeps only the account and organization ids, the plan name and the limits. It is
// self-contained (Node built-ins only) so the Studio's page can pipe it over SSH:
//   ssh host 'MD_DIRECT_READER_MAIN=1 node --input-type=module' < reader.mjs
// It prints one JSON object. A small cache under ~/.cache/modeldeck lets each
// run read only new log bytes; MD_DIRECT_NO_CACHE=1 reads everything and
// writes nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const READER_VERSION = 1;
const DAY = 86_400_000;
export const KEEP_MS = 8 * DAY;          // a weekly window plus a day
export const MAX_READINGS = 4000;
const UNATTRIBUTED = 'unattributed';
const CHUNK = 8 * 1024 * 1024;
const CLOCK_SKEW_MS = 5 * 60_000;
const LINE_HEAD = /^\[([^\]]{10,40})\] [A-Z]{1,12}: /;
const INSTANCE = /provider-instance:([A-Za-z0-9._-]{1,80})/;
// #866 (Tim, 2026-11-21: "use it"): T3's undocumented second weekly window,
// seven_day_overage_included, matches Claude Code's own /usage "Current week
// (Fable)" (21% vs 30% on 2026-11-20). Saved as the Fable weekly, marked
// unconfirmed because Anthropic does not document it.
const WINDOWS = [['seven_day', 'weekly'], ['five_hour', '5-hour'], ['seven_day_overage_included', 'Fable weekly']];
const UNCONFIRMED = new Set(['seven_day_overage_included']);

export function defaultPaths(home = os.homedir(), env = process.env) {
  const t3 = env.MD_T3_USERDATA || path.join(home, '.t3', 'userdata');
  return {
    accountsDir: env.MD_CLAUDE_ACCOUNTS_DIR || path.join(home, '.claude-accounts'),
    t3Settings: path.join(t3, 'settings.json'),
    t3Logs: path.join(t3, 'logs', 'provider'),
    cacheFile: path.join(home, '.cache', 'modeldeck', 'direct-usage', 'state.json'),
    terminalDir: path.join(home, '.cache', 'modeldeck', 'direct-usage', 'terminal'),
  };
}

// The account folders: every directory under ~/.claude-accounts whose
// .claude.json names an account. Only identity-free display fields leave.
// `saved` gets Claude Code's own last answer about the limits, per folder.
export function readFolders(accountsDir, saved = new Map()) {
  let names;
  // No accounts folder means no direct sign-ins; any other failure must reach
  // the page as a failed read, so it keeps its last cards and warns (#834 review).
  try { names = fs.readdirSync(accountsDir, { withFileTypes: true }); } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const folders = [];
  for (const d of names) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue;
    const f = folderAccount(path.join(accountsDir, d.name), d.name, saved);
    if (f) folders.push(f);
  }
  return folders.sort((a, b) => a.folder.localeCompare(b.folder));
}

// One account folder's identity-free display fields, or null.
function folderAccount(dir, folder, saved) {
  let file;
  try { file = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8')); } catch { return null; }
  const oauth = file?.oauthAccount;
  if (!oauth || typeof oauth.accountUuid !== 'string') return null;
  const answer = file.cachedUsageUtilization;
  if (answer?.accountUuid === oauth.accountUuid) saved.set(folder, answer); // not one from an account before
  return {
    folder,
    accountUuid: oauth.accountUuid,
    // #859: one login can hold a personal plan and a Team seat (same account
    // id, different organization); readings are kept apart by both.
    organizationUuid: typeof oauth.organizationUuid === 'string' ? oauth.organizationUuid : null,
    team: oauth.organizationType === 'claude_team',
    plan: typeof oauth.planDisplayName === 'string' ? oauth.planDisplayName : null,
    rateLimitTier: typeof oauth.organizationRateLimitTier === 'string' ? oauth.organizationRateLimitTier : null,
  };
}

// #853: account folders outside the accounts directory that a terminal capture
// names by absolute path (agent homes). Their account is read at read time,
// like every other folder's, so a reading stays with the account that made it.
export function captureFolders(terminalDir, known, saved = new Map()) {
  let names;
  try { names = fs.readdirSync(terminalDir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const name of names) {
    let c;
    try { c = JSON.parse(fs.readFileSync(path.join(terminalDir, name), 'utf8')); } catch { continue; }
    if (typeof c?.dir !== 'string' || !path.isAbsolute(c.dir) || `${c.folder}.json` !== name
      || path.basename(c.dir).replace(/^\.+/, '') !== c.folder || known.has(c.folder)) continue;
    const f = folderAccount(c.dir, c.folder, saved);
    if (f) { out.push(f); known.add(c.folder); }
  }
  return out;
}

// T3 entry name -> account folder name, for entries whose folder sits
// directly under the accounts directory. Other entries (the retired pool,
// the default home) map to nothing and their lines are ignored.
export function readEntryFolders(t3Settings, accountsDir) {
  let settings;
  try { settings = JSON.parse(fs.readFileSync(t3Settings, 'utf8')); } catch { return new Map(); }
  const map = new Map();
  for (const [entry, inst] of Object.entries(settings?.providerInstances || {})) {
    const env = Array.isArray(inst?.environment) ? inst.environment : [];
    const dir = inst?.config?.homePath
      || env.find((e) => e?.name === 'CLAUDE_CONFIG_DIR')?.value
      || env.find((e) => e?.name === 'CLAUDE_SECURESTORAGE_CONFIG_DIR')?.value;
    if (typeof dir !== 'string') continue;
    const resolved = path.resolve(dir.replace(/^~(?=\/)/, os.homedir()));
    if (path.dirname(resolved) === path.resolve(accountsDir)) map.set(entry, path.basename(resolved));
  }
  return map;
}

const finite = (n) => (typeof n === 'number' && Number.isFinite(n) ? n : null);
// An out-of-range reset is no reset, never a thrown read (#838 review).
const isoSec = (s) => {
  const at = finite(s) != null && s > 0 && s < 253402300800 ? new Date(s * 1000) : null; // to year 9999
  return at && Number.isFinite(at.getTime()) ? at.toISOString() : null;
};

// One saved log line -> readings, or null when it is not a rate-limit event.
// utilization is a fraction (0.86 = 86% used); resetsAt is epoch seconds.
export function readingsFromLine(line, entryFolders, uuidOf = new Map(), orgOf = new Map(), orgSince = new Map()) {
  if (!line.includes('"rate_limit_event"')) return null;
  const head = LINE_HEAD.exec(line);
  if (!head) return null;
  let rec;
  try { rec = JSON.parse(line.slice(head[0].length)); } catch { return null; }
  const payload = rec?.event?.payload;
  if (payload?.type !== 'rate_limit_event' || !payload.rate_limit_info) return null;
  const entry = INSTANCE.exec(String(rec.providerSessionId || ''))?.[1];
  const folder = entry && entryFolders.get(entry);
  const observedMs = Date.parse(head[1]);
  if (!folder || Number.isNaN(observedMs)) return [];
  const info = payload.rate_limit_info;
  const out = [];
  for (const [key, scope] of WINDOWS) {
    let w = info.unifiedWindows?.[key];
    if (!w && info.rateLimitType === key) w = { utilization: info.utilization, resetsAt: info.resetsAt, status: info.status };
    const used = finite(w?.utilization);
    if (used == null) continue;
    out.push({
      // #859 review: an event from before the folder's organization last
      // changed cannot be credited to the new one; it is left unattributed.
      folder, accountUuid: uuidOf.get(folder) ?? null,
      organizationUuid: observedMs < (orgSince.get(folder) ?? 0) ? UNATTRIBUTED : (orgOf.get(folder) ?? null),
      entry, source: 't3', scope, ...(UNCONFIRMED.has(key) ? { unconfirmed: true } : {}),
      usedPercent: Math.round(used * 1000) / 10,
      resetsAt: isoSec(w.resetsAt),
      status: typeof w.status === 'string' ? w.status : null,
      observedAt: new Date(observedMs).toISOString(),
    });
  }
  return out;
}

// An assistant message on a mapped entry: proof the conversation reached
// Claude, so a rate-limit event should exist somewhere in the same file.
export function activityFromLine(line, entryFolders) {
  if (!line.includes('"payload":{"type":"assistant"')) return null;
  const head = LINE_HEAD.exec(line);
  const entry = INSTANCE.exec(line)?.[1];
  if (!head || !entry || !entryFolders.has(entry)) return null;
  const at = Date.parse(head[1]);
  return Number.isNaN(at) ? null : { at, folder: entryFolders.get(entry) };
}

// Claude Code's own last answer per folder -> readings. It names a model's own
// week ("Fable"), so that row is confirmed. It does not name the organization, so
// one from before its folder moved to another plan of the same login is skipped.
export function savedReadings(folders, saved, orgSince, now) {
  const out = [];
  for (const { folder, accountUuid, organizationUuid } of folders) {
    const { fetchedAtMs, utilization } = saved.get(folder) ?? {};
    const at = finite(fetchedAtMs);
    if (at == null || at > now + CLOCK_SKEW_MS || at < (orgSince.get(folder) ?? 0)) continue;
    const rows = [['5-hour', 'five_hour'], ['weekly', 'seven_day']]
      .map(([scope, key]) => [scope, utilization?.[key]?.utilization, utilization?.[key]?.resets_at]);
    for (const w of Array.isArray(utilization?.limits) ? utilization.limits : []) {
      const name = w?.kind === 'weekly_scoped' ? w.scope?.model?.display_name : null;
      const model = typeof name === 'string' ? name.trim().slice(0, 40) : '';
      if (model) rows.push([`${model[0].toUpperCase()}${model.slice(1)} weekly`, w.percent, w.resets_at]);
    }
    for (const [scope, percent, resetsAt] of rows) {
      const used = finite(percent);
      if (used == null || used < 0) continue;
      out.push({
        folder, accountUuid, organizationUuid, entry: null, source: 'claude-code', scope,
        usedPercent: Math.min(100, Math.round(used * 10) / 10),
        resetsAt: isoSec(Date.parse(resetsAt) / 1000),
        status: null,
        observedAt: new Date(at).toISOString(),
      });
    }
  }
  return out;
}

// #838: the terminal status line's last capture per folder -> readings. Each
// capture names the account it was made under; percent is already 0-100.
export function readTerminal(terminalDir) {
  let names;
  try { names = fs.readdirSync(terminalDir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const name of names) {
    let c;
    try { c = JSON.parse(fs.readFileSync(path.join(terminalDir, name), 'utf8')); } catch { continue; }
    if (c?.v !== 1 || typeof c.folder !== 'string' || `${c.folder}.json` !== name
      || typeof c.accountUuid !== 'string' || Number.isNaN(Date.parse(c.observedAt))) continue;
    for (const [key, scope] of WINDOWS) {
      const used = finite(c.windows?.[key]?.used_percentage);
      if (used == null || used < 0 || used > 100) continue;
      out.push({
        folder: c.folder, accountUuid: c.accountUuid, organizationUuid: typeof c.organizationUuid === 'string' ? c.organizationUuid : null, entry: null, source: 'terminal', scope,
        usedPercent: Math.round(used * 10) / 10,
        resetsAt: isoSec(c.windows[key].resets_at),
        status: null,
        observedAt: new Date(Date.parse(c.observedAt)).toISOString(),
      });
    }
  }
  return out;
}

// #859: a reading belongs to its folder's account AND organization, so a
// personal plan and a Team seat never mix.
export function belongs(r, folders, orgSince = new Map()) {
  const f = folders.find((x) => x.folder === r.folder);
  if (!f || !r.accountUuid || r.accountUuid !== f.accountUuid) return false;
  if (r.organizationUuid != null) return r.organizationUuid === f.organizationUuid;
  // A reading saved before readings carried an organization belongs to its own
  // folder unless that folder changed organization after it (#862: dropping all
  // of them whenever another folder shares the account id emptied the Insight
  // card once the Team seat's folder appeared).
  return !(Date.parse(r.observedAt) < (orgSince.get(r.folder) ?? 0));
}

// #871: the Codex homes T3 has switched on, by folder name. The retired pool
// and default entries are off or name no home, so they are skipped.
export function readCodexHomes(t3Settings) {
  let settings;
  try { settings = JSON.parse(fs.readFileSync(t3Settings, 'utf8')); } catch { return new Map(); }
  const homes = new Map();
  for (const inst of Object.values(settings?.providerInstances || {})) {
    if (inst?.driver !== 'codex' || inst.enabled !== true) continue;
    const env = Array.isArray(inst.environment) ? inst.environment : [];
    const dir = inst.config?.homePath || env.find((e) => e?.name === 'CODEX_HOME')?.value;
    if (typeof dir !== 'string' || !dir) continue;
    const resolved = path.resolve(dir.replace(/^~(?=\/)/, os.homedir()));
    homes.set(path.basename(resolved), resolved);
  }
  return homes;
}

const codexWindowName = (minutes) => {
  if (Math.abs(minutes - 10_080) <= 60) return 'weekly';
  if (Math.abs(minutes - 300) <= 5) return '5-hour';
  return `${minutes}-minute`;
};

// One Codex session line -> readings, or [] when it carries no limits.
export function codexReadingsFromLine(line) {
  if (!line.includes('"token_count"') || !line.includes('"rate_limits"')) return [];
  let rec;
  try { rec = JSON.parse(line); } catch { return []; }
  const limits = rec?.payload?.type === 'token_count' ? rec.payload.rate_limits : null;
  const at = Date.parse(rec?.timestamp);
  if (!limits || Number.isNaN(at)) return [];
  // An interrupted turn saves the session's last limits again under the new
  // time. A line with a window that had already ended is such a copy.
  const pair = [limits.primary, limits.secondary];
  if (pair.some((w) => finite(w?.resets_at) != null && w.resets_at * 1000 <= at)) return [];
  // A limit of its own for one model is named after it, as the daemon does.
  const name = typeof limits.limit_name === 'string' && limits.limit_name.toLowerCase() !== 'codex' ? limits.limit_name.trim().slice(0, 40) : '';
  const out = [];
  for (const w of pair) {
    const used = finite(w?.used_percent);
    const minutes = finite(w?.window_minutes);
    if (used == null || used < 0 || !(minutes > 0)) continue;
    out.push({
      scope: `${name} ${codexWindowName(minutes)}`.trim(),
      usedPercent: Math.min(100, Math.round(used * 10) / 10),
      resetsAt: isoSec(w.resets_at),
      observedAt: new Date(at).toISOString(),
      plan: (typeof limits.plan_type === 'string' && limits.plan_type.trim()) || null,
    });
  }
  return out;
}

// A forked or child session opens with a copy of its parent's history, stamped
// with the copy's own time (38 of 326 such files on the Studio, 2026-12-22), so
// an old limit would pass for a new one. The copy is written as the session starts.
const FORK_COPY_MS = 10_000;
function forkCopyUntil(firstLine) {
  let meta;
  try { meta = JSON.parse(firstLine).payload; } catch { return 0; }
  const start = Date.parse(meta?.timestamp);
  return (meta?.forked_from_id || meta?.parent_thread_id) && !Number.isNaN(start) ? start + FORK_COPY_MS : 0;
}

// #871: each switched-on Codex home with a reading. The session files name no
// account, so a home signed in to another one shows the old account's number
// until its first new reading (known limit). Compressed files (.zst) are old.
export function collectCodex(cache, t3Settings, now) {
  const homes = readCodexHomes(t3Settings);
  const saved = (cache.codex ||= {});
  for (const dir of Object.keys(saved)) if (![...homes.values()].includes(dir)) delete saved[dir];
  const out = [];
  for (const [folder, dir] of homes) {
    const sessions = path.join(dir, 'sessions');
    let names;
    try { names = fs.readdirSync(sessions, { recursive: true }).filter((n) => /(^|\/)rollout-[^/]*\.jsonl$/.test(n)); } catch { names = []; }
    const c = (saved[dir] ||= { files: {}, readings: [] });
    // One reading per percent of each window, at its newest time.
    const readings = new Map();
    const add = (r) => {
      const key = `${r.scope}|${r.resetsAt}|${r.usedPercent}`;
      if (!(readings.get(key)?.observedAt >= r.observedAt)) readings.set(key, r);
    };
    c.readings.forEach(add);
    for (const name of names) {
      try {
        const file = path.join(sessions, name);
        const st = fs.statSync(file);
        let prev = c.files[name];
        if (prev && (prev.ino !== st.ino || st.size < prev.offset)) prev = null; // rewritten
        if (prev ? st.size === prev.offset : now - st.mtimeMs > KEEP_MS) continue;
        let copyUntil = prev?.copyUntil ?? null;
        const offset = readNewLines(file, prev?.offset ?? 0, st.size, (line) => {
          copyUntil ??= forkCopyUntil(line);
          for (const r of codexReadingsFromLine(line)) if (Date.parse(r.observedAt) > copyUntil) add(r);
        });
        c.files[name] = { ino: st.ino, offset, copyUntil };
      } catch { /* unreadable now; try again next run */ }
    }
    const present = new Set(names);
    for (const name of Object.keys(c.files)) if (!present.has(name)) delete c.files[name];
    const sorted = [...readings.values()].sort((a, b) => a.observedAt.localeCompare(b.observedAt));
    // With no reading in the last 8 days there is no card, so a closed account
    // leaves the page (#871).
    c.readings = sorted.filter((r) => Date.parse(r.observedAt) >= now - KEEP_MS);
    if (c.readings.length) out.push({ folder, plan: c.readings.at(-1).plan, readings: c.readings });
  }
  return out;
}

function loadCache(file) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (c?.v === READER_VERSION && c.files && Array.isArray(c.readings) && c.activity) return c;
  } catch { /* absent or unreadable: start over */ }
  return { v: READER_VERSION, files: {}, readings: [], activity: {} };
}

function saveCache(file, cache) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Read a log file from `offset`, calling onLine for each complete line.
// Returns the offset just past the last complete line.
function readNewLines(file, offset, size, onLine) {
  const fd = fs.openSync(file, 'r');
  try {
    let pos = offset;
    let carry = Buffer.alloc(0);
    while (pos < size) {
      const buf = Buffer.alloc(Math.min(CHUNK, size - pos));
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      pos += n;
      let data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let start = 0;
      for (let nl = data.indexOf(10, start); nl !== -1; nl = data.indexOf(10, start)) {
        onLine(data.toString('utf8', start, nl));
        start = nl + 1;
      }
      carry = Buffer.from(data.subarray(start));
    }
    return pos - carry.length;
  } finally {
    fs.closeSync(fd);
  }
}

export function collect({ paths = defaultPaths(), now = Date.now(), useCache = true, codex = false } = {}) {
  const cache = useCache ? loadCache(paths.cacheFile) : loadCache('');
  const saved = new Map();
  const folders = readFolders(paths.accountsDir, saved);
  folders.push(...captureFolders(paths.terminalDir, new Set(folders.map((f) => f.folder)), saved));
  const uuidOf = new Map(folders.map((f) => [f.folder, f.accountUuid]));
  const orgOf = new Map(folders.map((f) => [f.folder, f.organizationUuid]));
  // #859 review: remember each folder's organization between runs; when it
  // changes, events dated before the change are not credited to the new one.
  // A reader with no saved state cannot see an earlier change (known limit).
  cache.folderOrgs ||= {};
  const orgSince = new Map();
  for (const f of folders) {
    const prev = cache.folderOrgs[f.folder];
    if (prev && prev.org !== f.organizationUuid) cache.folderOrgs[f.folder] = { org: f.organizationUuid, since: now };
    else if (!prev) cache.folderOrgs[f.folder] = { org: f.organizationUuid, since: 0 };
    orgSince.set(f.folder, cache.folderOrgs[f.folder].since);
  }
  const entryFolders = readEntryFolders(paths.t3Settings, paths.accountsDir);
  let logNames = [];
  let t3Logs = true;
  try { logNames = fs.readdirSync(paths.t3Logs).filter((n) => n.endsWith('.log')); } catch { t3Logs = false; }

  const seen = new Set();
  for (const name of logNames) {
    const file = path.join(paths.t3Logs, name);
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    seen.add(name);
    let prev = cache.files[name];
    if (prev && (prev.ino !== st.ino || st.size < prev.offset)) prev = null; // rotated or rewritten
    if (!prev && now - st.mtimeMs > KEEP_MS) { cache.files[name] = { ino: st.ino, offset: st.size }; continue; }
    const offset = prev?.offset ?? 0;
    if (st.size === offset) continue;
    try {
      const next = readNewLines(file, offset, st.size, (line) => {
        const rs = readingsFromLine(line, entryFolders, uuidOf, orgOf, orgSince);
        if (rs) {
          for (const r of rs) cache.readings.push(r);
          if (rs.length) (cache.activity[name] ||= { at: 0, folder: rs[0].folder, reading: 0 }).reading = Date.parse(rs[0].observedAt);
          return;
        }
        const act = activityFromLine(line, entryFolders);
        if (act) {
          const a = (cache.activity[name] ||= { at: 0, folder: act.folder, reading: 0 });
          a.at = Math.max(a.at, act.at);
          a.folder = act.folder;
        }
      });
      cache.files[name] = { ino: st.ino, offset: next };
    } catch { /* unreadable now; try again next run */ }
  }
  for (const name of Object.keys(cache.files)) if (!seen.has(name)) delete cache.files[name];
  for (const r of readTerminal(paths.terminalDir)) cache.readings.push(r);
  for (const r of savedReadings(folders, saved, orgSince, now)) cache.readings.push(r);

  const cutoff = now - KEEP_MS;
  // Idle accounts are asked about too, so saved answers keep two readings per
  // percent of each window and do not fill the cap: the newest, and the first,
  // which is when the graph moved. To the minute, as one window's reset can
  // differ by a second.
  const keyOf = (r) => (r.source === 'claude-code'
    ? `${r.folder}|${r.accountUuid}|${r.organizationUuid}|${r.scope}|${r.source}|${Math.round(Date.parse(r.resetsAt) / 60_000)}|${r.usedPercent}`
    : `${r.folder}|${r.scope}|${r.source}|${r.observedAt}|${r.usedPercent}`);
  const unique = new Map();
  const first = new Map();
  for (const r of cache.readings) {
    if (Date.parse(r.observedAt) < cutoff) continue;
    const key = keyOf(r);
    if (!(unique.get(key)?.observedAt > r.observedAt)) unique.set(key, r);
    if (r.source === 'claude-code' && !(first.get(key)?.observedAt <= r.observedAt)) first.set(key, r);
  }
  for (const [key, r] of first) if (r.observedAt !== unique.get(key).observedAt) unique.set(`${key}|first`, r);
  // The cap trims history, never a window's latest reading (#834 review).
  const sorted = [...unique.values()].sort((a, b) => a.observedAt.localeCompare(b.observedAt));
  const latest = new Map(sorted.map((r) => [`${r.folder}|${r.scope}`, r]));
  const kept = new Set(sorted.slice(-MAX_READINGS));
  for (const r of latest.values()) kept.add(r);
  cache.readings = sorted.filter((r) => kept.has(r));
  for (const [name, a] of Object.entries(cache.activity)) {
    if (Math.max(a.at, a.reading) < cutoff) delete cache.activity[name];
  }
  const codexAccounts = codex ? collectCodex(cache, paths.t3Settings, now) : null;
  if (useCache) {
    try { saveCache(paths.cacheFile, cache); } catch { /* read-only home: still answer */ }
  }

  // Format tripwire: conversations that reached Claude in the last day
  // whose log has no rate-limit event at all. Every conversation sends one
  // with its first reply, so a run of these means T3 changed its log.
  const dayAgo = now - DAY;
  const active = Object.values(cache.activity).filter((a) => a.at >= dayAgo);
  const silent = active.filter((a) => !a.reading);
  return {
    v: READER_VERSION,
    readAt: new Date(now).toISOString(),
    folders,
    // A folder signed in to another account since a reading drops that
    // reading: it belongs to the old account (#834 review).
    readings: cache.readings.filter((r) => belongs(r, folders, orgSince)),
    ...(codexAccounts ? { codex: codexAccounts } : {}),
    health: {
      t3Logs,
      t3Entries: entryFolders.size,
      conversationsLastDay: active.length,
      withoutReadingLastDay: silent.length,
      formatWarning: active.length >= 2 && silent.length === active.length,
    },
  };
}

function startedAsScript() {
  if (process.env.MD_DIRECT_READER_MAIN === '1') return true;
  try { return !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}
const isMain = startedAsScript();
if (isMain) {
  process.stdout.write(`${JSON.stringify(collect({ useCache: process.env.MD_DIRECT_NO_CACHE !== '1', codex: process.env.MD_DIRECT_CODEX === '1' }))}\n`);
}
