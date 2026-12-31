import os from 'node:os';
import path from 'node:path';

export const HOST = process.env.MODELDECK_HOST || '127.0.0.1';
export const PORT = Number(process.env.MODELDECK_PORT || 3867);
export const PROJECTS_ROOT = path.resolve(
  process.env.MODELDECK_PROJECTS_ROOT || path.join(os.homedir(), 'projects'),
);
// macOS keeps app data under ~/Library; elsewhere the fixed folders
// ~/.local/share/modeldeck and ~/.config/modeldeck (#807). The XDG variables
// are deliberately not read: a value set in an SSH shell but not in the
// systemd unit would split the CLI and the daemon across two folders (Codex
// review of #813). MODELDECK_DATA_DIR and MODELDECK_SECRETS_DIR override.
export function defaultDataDir({ platform = process.platform, home = os.homedir() } = {}) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'ModelDeck');
  return path.join(home, '.local', 'share', 'modeldeck');
}

// Owner-only secret files, used where there is no Keychain (decision 0046).
export function defaultSecretsDir({ home = os.homedir() } = {}) {
  return path.join(home, '.config', 'modeldeck');
}

export const DATA_DIR = path.resolve(process.env.MODELDECK_DATA_DIR || defaultDataDir());
export const SECRETS_DIR = path.resolve(process.env.MODELDECK_SECRETS_DIR || defaultSecretsDir());
export const DB_PATH = process.env.MODELDECK_DB_PATH || path.join(DATA_DIR, 'modeldeck.sqlite');
// The bundled launchd job cannot expand a per-user home path in its static
// plist. The SEA bootstrap redirects fd 2 here before server imports, with
// one bounded rotation managed by src/daemon-error-log.mjs.
export const DAEMON_ERROR_LOG_PATH = path.join(DATA_DIR, 'modeldeck.err.log');
// Issue #347: the lane runner's append-only run manifest
// (.claude/lane-logs/manifest.jsonl in the orchestrated repo). Read-only, and
// only ever to TAG sessions with a plausible issue number — a missing file
// simply means no lane tags. The default points at this repo's checkout under
// the projects root; the override exists for other checkouts and for tests.
export const LANE_MANIFEST_PATH = path.resolve(
  process.env.MODELDECK_LANE_MANIFEST_PATH
    || path.join(PROJECTS_ROOT, 'modeldeck', '.claude', 'lane-logs', 'manifest.jsonl'),
);
export const CLAUDE_PATH = process.env.MODELDECK_CLAUDE_PATH || 'claude';
export const CLAUDE_PROFILES_DIR = path.resolve(
  process.env.MODELDECK_CLAUDE_PROFILES_DIR || path.join(DATA_DIR, 'claude-profiles'),
);
export const CLAUDE_ACTIVE_LINK = path.resolve(
  process.env.MODELDECK_CLAUDE_ACTIVE_LINK || path.join(os.homedir(), '.claude'),
);
export const ZSHENV_PATH = path.resolve(
  process.env.MODELDECK_ZSHENV_PATH || path.join(os.homedir(), '.zshenv'),
);
export const LAUNCHCTL_PATH = process.env.MODELDECK_LAUNCHCTL_PATH || '/bin/launchctl';
// Issue #66: shell snippet the install-shell-env.sh block sources so new
// terminal sessions launch pinned to the active profile real path. The
// generated ~/.zshenv block honors the same MODELDECK_CLAUDE_SHELL_ENV_FILE
// override with the same default, so the daemon's write path and the path
// shells source can never diverge; keep both sides in sync.
export const CLAUDE_SHELL_ENV_FILE = path.resolve(
  process.env.MODELDECK_CLAUDE_SHELL_ENV_FILE || path.join(DATA_DIR, 'claude-env.sh'),
);
// Issue #174: per-profile statusline capture files (opt-in tee). Written by
// the statusline script running inside the user's Claude Code session, read
// by the daemon's ingest — always inside ModelDeck's own data dir, never a
// provider directory.
export const CLAUDE_STATUSLINE_DIR = path.resolve(
  process.env.MODELDECK_CLAUDE_STATUSLINE_DIR || path.join(DATA_DIR, 'statusline'),
);
export const CODEX_PATH = process.env.MODELDECK_CODEX_PATH || 'codex';
// Owner-only per-account CODEX_HOME directories created by the add-account
// flow (docs/ACCOUNT_ONBOARDING.md "Codex onboarding").
export const CODEX_PROFILES_DIR = path.resolve(
  process.env.MODELDECK_CODEX_PROFILES_DIR || path.join(DATA_DIR, 'codex-profiles'),
);
export const LEGACY_CODEX_PROFILES_DIR = path.resolve(
  process.env.MODELDECK_LEGACY_CODEX_PROFILES_DIR || path.join(os.homedir(), '.codex-profiles'),
);
export const CODEX_ACTIVE_LINK = path.resolve(
  process.env.MODELDECK_CODEX_ACTIVE_LINK || path.join(os.homedir(), '.codex'),
);
// Grok owns this external session store. ModelDeck only streams
// */*/updates.jsonl read-only; the override keeps tests on fixtures.
export const GROK_SESSIONS_DIR = path.resolve(
  process.env.MODELDECK_GROK_SESSIONS_DIR || path.join(os.homedir(), '.grok', 'sessions'),
);
// Where older versions sent Claude. Kept so a profile that still points there
// is recognised and moved off it (decision 0047).
export const CLIPROXY_BASE_URL = process.env.MODELDECK_CLIPROXY_BASE_URL || 'http://127.0.0.1:8317';
// Request-usage files an older setup's puller left behind. The backfill CLI
// (scripts/ingest-usage.mjs) reads them without changing or deleting them.
export const CLIPROXY_USAGE_ARCHIVE_DIR = path.resolve(
  process.env.MODELDECK_CLIPROXY_USAGE_ARCHIVE_DIR
    || process.env.MODELDECK_USAGE_ARCHIVE_DIR
    || path.join(os.homedir(), '.config', 'cliproxyapi', 'static', 'modeldeck-test-pulls'),
);
