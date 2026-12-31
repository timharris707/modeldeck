// Keeps the Claude numbers of this computer's own account folders fresh, also
// for an account nobody is using. When the last answer in a folder is 8 minutes
// old, Claude Code is asked for a new one, with its own sign-in and without a
// prompt (src/adapters/claude-usage-ask.mjs). The answer is not used here: Claude
// Code saves it in the folder, where tools/direct-usage/reader.mjs finds it.
// Nothing here has a timer: a folder is looked at when the page reads it.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { askClaudeUsage, claudeChooser } from '../../src/adapters/claude-usage-ask.mjs';
import { semver } from '../../src/semver.mjs';
import { defaultPaths, readFolders } from '../direct-usage/reader.mjs';

// Longer than a Claude Code that is stuck can last (6 minutes), so there are
// never two of these in one folder.
export const CLAUDE_GAP_MS = 8 * 60_000;

const versionWith = (sourceEnv) => (copy) => new Promise((resolve, reject) => {
  execFile(copy, ['--version'], { env: sourceEnv, timeout: 10_000 }, (error, stdout) => {
    const version = semver(stdout);
    if (error || !version) reject(error ?? new Error('no version'));
    else resolve(version);
  });
});

/// `start()` looks for folders that are due and asks them one after another. It
/// never throws. The page does not wait for it; its promise says whether anyone
/// was asked.
export function createClaudeAsks({
  home = homedir(), accountsDir = defaultPaths(home).accountsDir, now = Date.now, log = () => {},
  // launchd's own PATH lacks these, and a copy installed by npm needs node.
  sourceEnv = { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH}` },
  copies = [path.join(home, '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'],
  versionOf = versionWith(sourceEnv), ask = askClaudeUsage,
} = {}) {
  const choose = claudeChooser(versionOf);
  // An empty folder for Claude Code to run in. Its date is the last try, so a
  // restarted page keeps the pause.
  const workOf = (folder) => path.join(home, '.cache/modeldeck/claude-asks', folder);
  const triedAt = (folder) => { try { return fs.statSync(workOf(folder)).mtimeMs; } catch { return null; } };
  // A time ahead of the clock does not count: the clock was set back.
  const recent = (at) => at != null && at <= now() && now() - at < CLAUDE_GAP_MS;
  let running = null;

  async function askDue() {
    const saved = new Map();
    const due = readFolders(accountsDir, saved).map((f) => f.folder)
      .filter((folder) => !recent(saved.get(folder)?.fetchedAtMs) && !recent(triedAt(folder)));
    let asked = false;
    for (const folder of due) {
      try {
        const work = workOf(folder);
        fs.mkdirSync(work, { recursive: true, mode: 0o700 });
        fs.utimesSync(work, now() / 1000, now() / 1000);
        asked = true; // not before the try is written down, or it would be due at every read
        const dir = path.join(accountsDir, folder);
        await ask({ claudePath: await choose(copies), claudeConfigDir: dir, unmanagedHome: dir, cwd: work, sourceEnv });
      } catch (error) { log('Claude Code gave no new numbers:', error.code ?? error.message); }
    }
    return asked;
  }

  return {
    start() {
      running ??= askDue().catch(() => {}).finally(() => { running = null; });
      return running;
    },
  };
}
