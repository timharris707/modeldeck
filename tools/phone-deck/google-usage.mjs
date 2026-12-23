// The Google card (#873): Tim's Google AI plan, as Google's own program reports it.
//
// It runs `antigravity usage --json` from the copy T3 Code installs, unmodified,
// and reads only what the program prints. The program uses its own sign-in; this
// file never opens one, and never starts a sign-in. It runs when Model Deck is
// opened, at most once every 15 minutes. Nothing here has a timer.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';

export const GOOGLE_GAP_MS = 15 * 60_000;
const RUN_LIMIT_MS = 30_000;
const FIRST_VERSION = [1, 5, 22]; // the first release whose `usage --json` runs no prompt

const PROBLEMS = {
  missing: 'Google’s program isn’t installed here',
  old: 'Google’s program is too old to report usage',
  signedOut: 'Google’s program is signed out',
  slow: 'Google’s program took too long to answer',
  failed: 'Google’s program stopped with an error',
  changed: 'Google’s program answered in a new format',
  spent: 'Google’s usage check used plan allowance, so it is turned off',
};

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

const versionAtLeast = (version, floor) => {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')?.slice(1).map(Number);
  if (!parts) return false;
  const at = parts.findIndex((n, i) => n !== floor[i]);
  return at < 0 || parts[at] > floor[at];
};

/// T3's switched-on Google entry: its folder and the plan its name gives, or null.
/// The rest of the name can hold an account name, so only the plan word is kept.
export function googleEntry(t3) {
  const instances = readJson(path.join(t3, 'userdata/settings.json'))?.providerInstances;
  for (const [id, entry] of Object.entries(instances && typeof instances === 'object' ? instances : {})) {
    if (entry?.driver !== 'antigravity' || entry.enabled !== true) continue;
    const plan = /\b(ultra|pro)\b/i.exec(entry.displayName ?? '')?.[1];
    return {
      home: path.join(t3, 'userdata/providers/antigravity', createHash('sha256').update(id).digest('hex')),
      plan: plan ? plan[0].toUpperCase() + plan.slice(1).toLowerCase() : null,
    };
  }
  return null;
}

/// The program T3 has in use: `{ file, version }`, or null. Its folder is named
/// by a hash that changes with every T3 update, so T3's own record is followed.
export function googleProgram(t3, platform = `${process.platform}-${process.arch}`) {
  const root = path.join(t3, 'tools/antigravity-acp', platform);
  const release = readJson(path.join(root, 'active.json'))?.releaseId;
  if (typeof release !== 'string' || !/^[0-9a-f]{64}$/.test(release)) return null;
  const folder = path.join(root, 'versions', release);
  const installed = readJson(path.join(folder, '.install-complete.json'));
  const name = installed?.executable?.name;
  if (typeof name !== 'string' || !/^[A-Za-z0-9][\w.-]*$/.test(name)) return null;
  const file = path.join(folder, name);
  return fs.existsSync(file) ? { file, version: String(installed.version ?? '') } : null;
}

/// The Gemini limits in the program's answer, or a problem name. Every Gemini
/// model shares them. Anything not exactly as known is "changed", never a guess.
export function parseGoogleUsage(text) {
  let answer;
  try { answer = JSON.parse(text); } catch { return { problem: 'changed' }; }
  const spent = [answer?.num_turns, answer?.usage?.total_tokens];
  if (spent.some((n) => n > 0)) return { problem: 'spent' };
  // An answer that no longer says it was free is not trusted either.
  const groups = answer?.status === 'SUCCESS' && spent.every((n) => n === 0) ? answer.command?.data?.groups : null;
  const buckets = (Array.isArray(groups) ? groups : []).flatMap((g) => (Array.isArray(g?.buckets) ? g.buckets : []));
  const windows = [];
  for (const [id, scope] of [['gemini-5h', '5h'], ['gemini-weekly', 'weekly']]) {
    const found = buckets.filter((b) => b?.id === id);
    const left = found[0]?.remaining_fraction;
    const reset = found[0]?.reset_time ?? null;
    if (found.length !== 1 || typeof left !== 'number' || !(left >= 0 && left <= 1)
      || !(reset === null || (typeof reset === 'string' && Number.isFinite(Date.parse(reset))))) return { problem: 'changed' };
    windows.push({ scope, usedPercent: Math.round((1 - left) * 1000) / 10, resetsAt: reset && new Date(reset).toISOString() });
  }
  return { windows };
}

/// The email of the Google account the program just used, from the line it logs
/// at each start, or null. Only a log written since `since` counts.
function accountOf(home, since) {
  try {
    const log = path.join(home, '.gemini/antigravity-cli/cli.log');
    if (fs.statSync(log).mtimeMs < since) return null;
    return /applyAuthResult: email=([^\s,@]{1,64}@[^\s,@]{1,64})(?=[\s,]|$)/.exec(fs.readFileSync(log, 'utf8'))?.[1] ?? null;
  } catch { return null; }
}

/// `opened()` starts a reading if one is due and resolves when it is done;
/// `card()` is the last good reading and what went wrong since, or null with no
/// Google entry in T3; `busy()` is true while the program runs. `trial` shows the
/// saved reading and neither runs the program nor writes.
export function createGoogleUsage({
  home = homedir(), platform, now = Date.now, run = execFile, trial = false,
  folder = path.join(home, '.cache/modeldeck/google-usage'),
} = {}) {
  const t3 = path.join(home, '.t3');
  const file = path.join(folder, 'state.json');
  const load = () => {
    const saved = readJson(file);
    return {
      triedAt: Number.isFinite(saved?.triedAt) ? saved.triedAt : 0,
      reading: Number.isFinite(saved?.reading?.readAt) && Array.isArray(saved.reading.windows) ? saved.reading : null,
      problem: saved?.problem in PROBLEMS ? saved.problem : null,
      // Every version that ever used allowance, so going back to one stays blocked.
      spentVersions: Array.isArray(saved?.spentVersions) ? saved.spentVersions.filter((v) => typeof v === 'string') : [],
    };
  };
  let state = load();
  let running = null;

  const save = () => {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  };

  const ask = (program, entry) => new Promise((resolve) => {
    const work = path.join(folder, 'empty'); // nothing of a project's for the program to load
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });
    const child = run(program.file, ['usage', '--json'], {
      cwd: work, env: { HOME: home, PATH: '/usr/bin:/bin', GEMINI_HOME: entry.home },
      timeout: RUN_LIMIT_MS, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      const parsed = parseGoogleUsage(stdout);
      if (!error || parsed.problem === 'spent') return resolve(parsed);
      if (error.killed) return resolve({ problem: 'slow' });
      resolve({ problem: /sign in|not logged in/i.test(`${stderr}`) ? 'signedOut' : 'failed' });
    });
    child?.stdin?.on?.('error', () => {});
    child?.stdin?.end();
  });

  async function read(entry) {
    const program = googleProgram(t3, platform);
    let result;
    if (!program) result = { problem: 'missing' };
    else if (!versionAtLeast(program.version, FIRST_VERSION)) result = { problem: 'old' };
    else if (state.spentVersions.includes(program.version)) result = { problem: 'spent' };
    else {
      // Saved before the run, so a restart in the middle can't start another.
      state.triedAt = now();
      save();
      result = await ask(program, entry);
      if (result.problem === 'spent') state.spentVersions.push(program.version);
      if (result.windows) state.reading = { readAt: now(), windows: result.windows, email: accountOf(home, state.triedAt) };
    }
    state.problem = result.problem ?? null;
    save();
  }

  return {
    opened() {
      if (running) return running;
      if (fs.existsSync(file)) state = load(); // another page on this Mac may have asked since
      if (trial) return null;
      // The clock was set back: wait a full gap from now, neither at once nor until the old time comes round.
      if (state.triedAt > now()) {
        state.triedAt = now();
        try { save(); } catch { /* the next open tries again */ }
      }
      const entry = now() - state.triedAt < GOOGLE_GAP_MS ? null : googleEntry(t3);
      if (!entry) return null;
      running = read(entry).catch(() => { state.problem = 'failed'; }).finally(() => { running = null; });
      return running;
    },
    busy: () => running != null,
    card() {
      const entry = googleEntry(t3);
      if (!entry || (!state.reading && !state.problem)) return null;
      return {
        plan: entry.plan,
        email: state.reading?.email ?? null,
        problem: state.problem && PROBLEMS[state.problem],
        readings: (state.reading?.windows ?? []).map((w) => ({ ...w, observedAt: new Date(state.reading.readAt).toISOString() })),
      };
    },
  };
}
