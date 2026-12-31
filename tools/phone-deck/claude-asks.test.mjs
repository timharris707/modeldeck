// The page keeps this computer's own account folders fresh by asking Claude Code.
// Every program here is a stand-in; Claude itself never runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudeAsks, CLAUDE_GAP_MS } from './claude-asks.mjs';
import { createDeckReader } from './server.mjs';
import { collect, defaultPaths } from '../direct-usage/reader.mjs';
import { fakeClaude, usageAnswer } from '../../test/fixtures/fake-claude.mjs';

const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const MINUTE = 60_000;

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-asks-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { accountsDir, terminalDir, ...paths } = defaultPaths(home, {});
  const f = {
    home, accountsDir, terminalDir, paths: { accountsDir, terminalDir, ...paths }, now: NOW, asked: [], reply: async () => [],
    // An account folder; `ageMs` is the age of the answer Claude Code saved in it.
    folder(dir, ageMs = null, accountUuid = `uuid-${path.basename(dir)}`) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({
        oauthAccount: { accountUuid: `uuid-${path.basename(dir)}`, emailAddress: 'person@example.com' },
        ...(ageMs == null ? {} : { cachedUsageUtilization: { accountUuid, fetchedAtMs: f.now - ageMs, utilization: {} } }),
      }));
      return dir;
    },
    page: (extra = {}) => createClaudeAsks({
      home, accountsDir, now: () => f.now, sourceEnv: { HOME: home, PATH: '/usr/bin:/bin' }, copies: ['/placeholder/claude'], versionOf: async () => '2.1.356',
      ask: (request) => { f.asked.push(request); return f.reply(request); }, ...extra,
    }),
    names: () => f.asked.splice(0).map((request) => path.basename(request.claudeConfigDir)),
  };
  return f;
}

test('TRIPWIRE idle-accounts-stay-current: a folder with an old answer or none is asked, one at a time, and only one directly under the accounts folder', async (t) => {
  const f = fixture(t);
  f.folder(path.join(f.accountsDir, 'fresh'), CLAUDE_GAP_MS - 1);
  f.folder(path.join(f.accountsDir, 'never'));
  f.folder(path.join(f.accountsDir, 'old'), CLAUDE_GAP_MS);
  f.folder(path.join(f.accountsDir, 'switched'), 0, 'uuid-of-the-account-before');
  fs.mkdirSync(path.join(f.accountsDir, 'no-account'));
  // Folders elsewhere, also one the terminal readings name or a link points to.
  const elsewhere = f.folder(path.join(f.home, 'agents-home'));
  fs.symlinkSync(elsewhere, path.join(f.accountsDir, 'linked'));
  fs.mkdirSync(f.terminalDir, { recursive: true });
  fs.writeFileSync(path.join(f.terminalDir, 'agents-home.json'), JSON.stringify({ v: 1, folder: 'agents-home', dir: elsewhere }));
  let running = 0;
  let most = 0;
  f.reply = async () => {
    most = Math.max(most, running += 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
  };
  const page = f.page();
  const first = page.start();
  assert.equal(page.start(), first, 'a second read joins the running round');
  await first;
  assert.equal(most, 1);
  const [request] = f.asked;
  assert.deepEqual(f.names(), ['never', 'old', 'switched']);
  assert.equal(request.claudePath, '/placeholder/claude');
  assert.equal(request.unmanagedHome, request.claudeConfigDir);
  assert.deepEqual(fs.readdirSync(request.cwd), []);
  assert.ok(request.cwd.startsWith(path.join(f.home, '.cache/modeldeck/')));
});

test('TRIPWIRE one-ask-per-eight-minutes: also when it failed, and after the page restarted', async (t) => {
  const f = fixture(t);
  f.folder(path.join(f.accountsDir, 'one'));
  f.folder(path.join(f.accountsDir, 'two'));
  const said = [];
  f.reply = async () => { throw new Error('This subscription is signed out'); };
  const page = f.page({ log: (...words) => said.push(words.join(' ')) });
  await page.start();
  assert.deepEqual(f.names(), ['one', 'two'], 'one that fails does not cost the next');
  assert.deepEqual(said, Array(2).fill('Claude Code gave no new numbers: This subscription is signed out'));
  f.now += CLAUDE_GAP_MS - 1;
  await page.start();
  await f.page().start();
  assert.deepEqual(f.names(), []);
  f.now += 1;
  await page.start();
  assert.deepEqual(f.names(), ['one', 'two']);
  f.now -= 60 * MINUTE;
  await page.start();
  assert.deepEqual(f.names(), ['one', 'two'], 'a clock set back does not stop the asks');
  fs.rmSync(f.accountsDir, { recursive: true });
  fs.writeFileSync(f.accountsDir, 'not a folder');
  await page.start();
  assert.deepEqual(f.names(), []);
});

test('TRIPWIRE the-page-does-not-reload-for-nothing: only a try that was written down counts as asked', async (t) => {
  const f = fixture(t);
  f.folder(path.join(f.accountsDir, 'one'));
  const kept = path.join(f.home, '.cache/modeldeck/claude-asks');
  fs.mkdirSync(path.dirname(kept), { recursive: true });
  fs.writeFileSync(kept, 'in the way');
  const page = f.page();
  assert.equal(await page.start(), false);
  assert.deepEqual(f.names(), []);
  fs.rmSync(kept);
  assert.equal(await page.start(), true);
  assert.equal(await page.start(), false, 'asked just now');
  assert.deepEqual(f.names(), ['one']);
});

test('TRIPWIRE the-page-takes-the-new-copy: the same choice as the app, so an old Claude Code is never asked', async (t) => {
  const f = fixture(t);
  f.folder(path.join(f.accountsDir, 'one'));
  const old = fakeClaude(t, { version: '2.1.351' });
  const recent = fakeClaude(t);
  await f.page({ versionOf: undefined, copies: ['/nonexistent/claude', old.file, recent.file] }).start();
  assert.deepEqual(f.asked.map((request) => request.claudePath), [recent.file]);
  f.names();
  f.now += CLAUDE_GAP_MS;
  const said = [];
  await f.page({ versionOf: undefined, copies: [old.file], log: (...words) => said.push(words.join(' ')) }).start();
  assert.deepEqual(f.names(), []);
  assert.match(said[0], /Update Claude Code to 2\.1\.352 or newer/);
});

const local = (f, claudeAsks) => createDeckReader({ MACHINES: 'Studio=local' }, {
  fetch: async (url) => ({ ok: true, json: async () => ({ accounts: [], ...(url.endsWith('/state') ? { usage: [] } : {}) }) }),
  readDirectLocal: () => collect({ paths: f.paths, useCache: false }), claudeAsks,
});

test('TRIPWIRE the-page-shows-what-claude-code-saved: from one read of the page to the number on the card', async (t) => {
  const f = fixture(t);
  f.now = Date.now();
  t.mock.method(Date, 'now', () => f.now);
  const dir = f.folder(path.join(f.accountsDir, 'probe'));
  const fake = fakeClaude(t, { saves: true, answer: usageAnswer({ weekly: 41, fable: 7 }) });
  const asks = f.page({ versionOf: undefined, ask: undefined, copies: [fake.file] });
  const page = local(f, asks);
  assert.deepEqual((await page()).accounts.map((a) => [a.label, a.windows.length]), [['probe', 0]], 'the page does not wait');
  await asks.start();
  f.now += MINUTE - 1; // the page's next read comes a moment before the kept deck is a minute old
  const [card] = (await page()).accounts;
  assert.deepEqual(card.windows.map((w) => [w.title, w.remaining, w.unconfirmed ?? false, w.source]), [
    ['Weekly · all models', 59, false, 'Studio · Claude Code'], ['Weekly · Fable', 93, false, 'Studio · Claude Code'],
  ]);
  await asks.start();
  assert.equal(fake.starts().length, 1);
  assert.equal(fake.starts()[0].env.CLAUDE_CONFIG_DIR, dir);
  assert.deepEqual(fake.heard().map(({ request }) => request.subtype), ['initialize', 'get_usage'], 'no prompt');
});

test('TRIPWIRE only-this-computer-is-asked: never a remote one, and a hanging Claude Code holds up no page', async (t) => {
  t.mock.method(console, 'log', () => {});
  const f = fixture(t);
  let started = 0;
  const hanging = { start: () => { started += 1; return new Promise(() => {}); } };
  assert.deepEqual((await local(f, hanging)()).accounts, []);
  assert.equal(started, 1);
  const execFile = (_command, _args, _options, done) => { setImmediate(() => done(new Error('down'))); return { stdin: { on() {}, end() {} } }; };
  await createDeckReader({ MACHINES: 'Linux=linux,Mini agents=mini/direct' }, { claudeAsks: hanging, execFile, readerSource: async () => '' })();
  assert.equal(started, 1);
  // The real page, which no test may start: with a local machine and not on a trial run.
  const source = fs.readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');
  assert.match(source, /machines\?\.some\(\(m\) => m\.host == null\);\n.*DIRECT_NO_CACHE === '1';\n[^;]*claudeAsks: several && !trial \? createClaudeAsks\(\{ log \}\) : null,\n/);
});
