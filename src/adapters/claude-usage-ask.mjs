// Decision 0049: ModelDeck asks the person's own Claude Code for the usage
// numbers. It opens no Claude sign-in and calls no Anthropic address itself.
// Claude Code uses its own sign-in, and renews it when it has to. No prompt is
// ever sent. Anthropic calls the request experimental, so it can change.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import {
  CLAUDE_NOT_INSTALLED_ERROR,
  claudeProfileEnv,
  parseClaudeUsage,
  validateClaudeProfileHome,
} from './claude.mjs';
import { isPlainClaudeHome } from './claude-keychain.mjs';
import { validateUnmanagedHome } from './provider-profile.mjs';
import { compareSemver } from '../semver.mjs';

// Older ones can be signed out when a program stops them right after their
// first answer, which is what happens here (Anthropic's changelog for 2.1.352).
export const CLAUDE_USAGE_MIN_VERSION = '2.1.352';
export const CLAUDE_TOO_OLD_ERROR = `Update Claude Code to ${CLAUDE_USAGE_MIN_VERSION} or newer to see this subscription's numbers.`;
// A version older than the request, or one that no longer has it.
export const CLAUDE_REFUSED_ERROR = "This version of Claude Code can't report usage. Try updating it.";
// The ending is what SIGN_IN_REQUIRED_ERROR_PATTERN in src/service.mjs matches.
export const CLAUDE_SIGNED_OUT_ERROR = 'This subscription is signed out; sign in explicitly before refreshing';

const LIMIT_MS = 60_000;
// Told to stop, Claude Code first finishes saving a renewed sign-in. After this
// long ModelDeck stops waiting for it.
const STOP_WAIT_MS = 15_000;
// No renewal takes this long. A program still there is stuck, and would keep
// its folder busy for good.
const FORCE_AFTER_MS = 5 * 60_000;

/// An organization's own list of MCP servers. Claude Code refuses
/// --strict-mcp-config where this file exists.
function managedMcpFile(platform) {
  return platform === 'darwin'
    ? '/Library/Application Support/ClaudeCode/managed-mcp.json'
    : '/etc/claude-code/managed-mcp.json';
}

/// None of the person's settings, hooks, tools or MCP servers, and no saved
/// conversation.
export function claudeAskArgs({ platform = process.platform, exists = fs.existsSync } = {}) {
  return [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--setting-sources', '',
    ...(exists(managedMcpFile(platform)) ? [] : ['--strict-mcp-config']),
    '--no-session-persistence',
    '--tools', '',
    '--settings', '{"disableAllHooks":true}',
  ];
}

export function claudeAskEnv(claudeConfigDir, { sourceEnv = process.env, userInfo = os.userInfo } = {}) {
  const env = {
    ...claudeProfileEnv(claudeConfigDir, sourceEnv),
    USER: userInfo().username,
    DISABLE_AUTOUPDATER: '1',
    // The connectors of the claude.ai account are MCP servers too.
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  };
  // With either one set, even to ~/.claude itself, Claude Code looks for
  // another Keychain item and answers "signed out".
  if (isPlainClaudeHome(claudeConfigDir, sourceEnv.HOME || os.homedir())) {
    delete env.CLAUDE_CONFIG_DIR;
    delete env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  }
  return env;
}

/// Picks the copy of Claude Code to ask: the first one new enough. An old copy
/// (Homebrew's, say) can come first while the person uses a newer one in another
/// usual folder. `versionOf` runs `<copy> --version`. A version new enough is
/// remembered while that copy is there; an old one is read again, as it may have
/// been updated.
export function claudeChooser(versionOf) {
  const known = new Map();
  const recentEnough = (copy) => known.has(copy) && compareSemver(known.get(copy), CLAUDE_USAGE_MIN_VERSION) >= 0;
  return async (copies) => {
    for (const copy of new Set(copies)) {
      if (!recentEnough(copy) || !fs.existsSync(copy)) {
        try { known.set(copy, await versionOf(copy)); }
        // Only a copy that is gone has no version. Any other failure, too busy
        // to answer in time say, tells nothing new.
        catch (error) { if (error?.code === 'ENOENT') known.delete(copy); }
      }
      if (recentEnough(copy)) return copy;
    }
    if (copies.some((copy) => known.has(copy))) throw new Error(CLAUDE_TOO_OLD_ERROR);
    // None says its version. Starting the first one tells what is wrong.
    return copies[0];
  };
}

/// Asks once and waits until the program has ended by itself: stopping it early
/// could lose a sign-in it is just renewing.
function converse(child, { limitMs, stopWaitMs, forceAfterMs }) {
  return new Promise((resolve, reject) => {
    let account = null;
    let usage = null;
    let failure = null;
    let timer = null;
    const settle = () => {
      clearTimeout(timer);
      if (usage) resolve({ account, usage });
      else reject(failure ?? new Error('Claude Code stopped before it answered.'));
    };
    timer = setTimeout(() => {
      failure ??= new Error('Claude Code did not answer in time.');
      child.stdin?.end();
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), forceAfterMs);
      force.unref();
      child.once('exit', () => clearTimeout(force));
      timer = setTimeout(settle, stopWaitMs);
    }, limitMs);
    const send = (requestId, request) => child.stdin?.write(
      `${JSON.stringify({ type: 'control_request', request_id: requestId, request })}\n`,
    );
    const hear = (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.type !== 'control_response') return;
      const reply = message.response;
      if (reply?.request_id === 'initialize') {
        account = reply.response?.account ?? null;
        send('usage', { subtype: 'get_usage', skip_behaviors: true });
      } else if (reply?.request_id === 'usage') {
        if (reply.subtype === 'success') usage = reply.response ?? {};
        else failure = new Error(CLAUDE_REFUSED_ERROR);
        child.stdin.end();
      }
    };

    child.on('error', (error) => {
      failure = new Error(error.code === 'ENOENT' ? CLAUDE_NOT_INSTALLED_ERROR : 'Claude Code could not be started.');
      settle();
    });
    child.on('close', settle);
    // A program that ends early closes this pipe; 'close' reports that.
    child.stdin?.on('error', () => {});
    let rest = '';
    child.stdout?.setEncoding('utf8').on('data', (text) => {
      const lines = (rest + text).split('\n');
      rest = lines.pop();
      lines.forEach(hear);
    });
    send('initialize', { subtype: 'initialize' });
  });
}

/// `onStart` gets the started program. It can outlive the returned promise when
/// it does not end within the limits above.
export async function askClaudeUsage({
  claudePath = 'claude',
  claudeConfigDir,
  profilesDir,
  unmanagedHome,
  cwd,
  sourceEnv = process.env,
  userInfo = os.userInfo,
  spawnImpl = spawn,
  onStart = () => {},
  limitMs = LIMIT_MS,
  stopWaitMs = STOP_WAIT_MS,
  forceAfterMs = FORCE_AFTER_MS,
} = {}) {
  if (profilesDir) await validateClaudeProfileHome({ profileRef: claudeConfigDir, profilesDir });
  else await validateUnmanagedHome(claudeConfigDir, unmanagedHome);
  // Its error output can name the account, so it is not even collected.
  // Detached: when ModelDeck stops, for an update say, macOS ends everything in
  // its process group. Left alone, Claude Code finishes and leaves by itself.
  const child = spawnImpl(claudePath, claudeAskArgs(), {
    detached: true,
    cwd,
    env: claudeAskEnv(claudeConfigDir, { sourceEnv, userInfo }),
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  onStart(child);
  const { account, usage } = await converse(child, { limitMs, stopWaitMs, forceAfterMs });
  if (usage.rate_limits_available !== true) {
    throw new Error(account?.tokenSource === 'none'
      ? CLAUDE_SIGNED_OUT_ERROR
      : 'Claude Code has no subscription numbers for this sign-in.');
  }
  // Without `limits`, Claude Code answered from its own copy, up to an hour
  // old, and does not say so.
  if (!Array.isArray(usage.rate_limits?.limits)) {
    throw new Error('Claude Code could not get fresh numbers from Anthropic.');
  }
  return parseClaudeUsage(usage.rate_limits);
}
