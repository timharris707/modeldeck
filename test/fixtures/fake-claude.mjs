// A stand-in for Claude Code: a real program in a temp folder that answers the
// question ModelDeck asks and writes down how it was started and what it was
// told. It knows no account and reaches no network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROGRAM = String.raw`#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const here = path.dirname(process.argv[1]);
const all = JSON.parse(fs.readFileSync(path.join(here, 'act.json'), 'utf8'));
// The folder whose sign-in is used; a check through a scratch folder names it here.
const folder = path.basename(process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? '.claude');
const act = { ...all, ...all.folders?.[folder] };
const args = process.argv.slice(2);
const log = (entry) => fs.appendFileSync(path.join(here, 'log.jsonl'), JSON.stringify({ pid: process.pid, folder, ...entry }) + '\n');
if (args[0] === '--version') {
  log({ did: 'version' });
  if (act.version) process.stdout.write(act.version + ' (Claude Code)\n');
  else process.exitCode = 1;
} else if (args[0] === 'auth') {
  log({ did: 'start', args });
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ loggedIn: true, email: 'person@example.com' }) + '\n');
    log({ did: 'end' });
  }, act.statusTakesMs ?? 0);
} else {
  log({ did: 'start', args, cwd: process.cwd(), env: process.env });
  process.stderr.write('signed in as person@example.com\n');
  const say = (message) => process.stdout.write(typeof message === 'string' ? message : JSON.stringify(message) + '\n');
  const reply = (requestId, response) => say({ type: 'control_response', response: { request_id: requestId, ...response } });
  const end = () => { log({ did: 'end' }); process.exit(0); };
  // As Claude Code does: its last answer stays in the folder, with time and account.
  const save = () => {
    const file = path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
    const own = JSON.parse(fs.readFileSync(file, 'utf8'));
    own.cachedUsageUtilization = { accountUuid: own.oauthAccount.accountUuid, fetchedAtMs: Date.now(), utilization: act.answer.rate_limits };
    fs.writeFileSync(file, JSON.stringify(own));
  };
  // Stays until the test makes the file "leave", and never longer than 20 s.
  const stay = () => {
    setInterval(() => { if (fs.existsSync(path.join(here, 'leave'))) end(); }, 10);
    setTimeout(end, 20_000);
  };
  process.on('SIGTERM', () => { log({ did: 'told to stop' }); if (!act.ignoresStop) end(); });
  if (act.endsEarly) end();
  let rest = '';
  process.stdin.setEncoding('utf8').on('data', (text) => {
    const lines = (rest + text).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      log({ did: 'heard', line });
      const { request_id: id, request } = JSON.parse(line);
      if (request?.subtype === 'initialize') {
        for (const extra of act.extraLines ?? []) say(extra);
        reply(id, { subtype: 'success', response: { commands: [], account: { email: 'person@example.com', tokenSource: act.tokenSource } } });
      } else if (act.hangs) stay();
      else if (act.refuses) reply(id, { subtype: 'error', error: 'Unsupported control request subtype: get_usage' });
      else {
        if (act.saves) save();
        reply(id, { subtype: 'success', response: act.answer });
      }
    }
  }).on('end', () => {
    log({ did: 'heard the end' });
    if (act.stays) stay();
    else if (!act.hangs) setTimeout(end, act.leavesAfterMs ?? 0);
  });
}
`;

/// Trimmed from a real answer of Claude Code 2.1.356.
export function usageAnswer({ weekly = 29, fable = 3, ...rateLimits } = {}) {
  const resetsAt = '2027-01-03T14:00:00+00:00';
  return {
    session: { total_cost_usd: 0 },
    subscription_type: 'max',
    rate_limits_available: true,
    rate_limits: {
      five_hour: null,
      seven_day: { utilization: weekly, resets_at: resetsAt },
      extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, currency: null },
      limits: [
        { kind: 'weekly_all', group: 'weekly', percent: weekly, resets_at: resetsAt, scope: null, is_active: true },
        { kind: 'weekly_scoped', group: 'weekly', percent: fable, resets_at: resetsAt, scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: false },
      ],
      ...rateLimits,
    },
    behaviors: null,
  };
}

export function fakeClaude(t, act = {}) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-fake-claude-')));
  const file = path.join(folder, 'claude');
  const logFile = path.join(folder, 'log.jsonl');
  fs.writeFileSync(file, PROGRAM, { mode: 0o755 });
  // Whole lines only: the program may be writing one, or have just made the file.
  const log = () => (fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line)) : []);
  const fake = {
    file,
    folder,
    log,
    act: (next) => fs.writeFileSync(path.join(folder, 'act.json'), JSON.stringify({
      version: '2.1.356', tokenSource: 'claude.ai', answer: usageAnswer(), ...next,
    })),
    starts: () => log().filter((entry) => entry.did === 'start'),
    did: () => log().map((entry) => entry.did),
    heard: () => log().filter((entry) => entry.did === 'heard').map((entry) => JSON.parse(entry.line)),
    leave: () => fs.writeFileSync(path.join(folder, 'leave'), ''),
  };
  fake.act(act);
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return fake;
}
