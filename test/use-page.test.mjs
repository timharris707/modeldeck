import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.mjs';
import { ModelDeckService } from '../src/service.mjs';
import { createApp } from '../src/server.mjs';

// tools/phone-deck/use-page.mjs against a daemon of this test's own.
const script = fileURLToPath(new URL('../tools/phone-deck/use-page.mjs', import.meta.url));
const TOKEN = 'use-page-placeholder-token';
const PAGE = 'http://100.64.0.10:3871';

const run = (daemonUrl, ...args) => new Promise((resolve) => {
  execFile(process.execPath, [script, ...args], { env: { PATH: '/usr/bin:/bin', DAEMON_URL: daemonUrl }, encoding: 'utf8', timeout: 15_000 },
    (error, stdout, stderr) => {
      assert.ok(!`${stdout}${stderr}`.includes(TOKEN), 'the token is never printed');
      resolve({ status: error?.code ?? 0, stdout, stderr });
    });
});

async function daemon(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-use-page-'));
  const store = new Store(':memory:');
  const service = new ModelDeckService(store, {
    dataDir: root, claudeProfilesDir: path.join(root, 'claude-profiles'), codexProfilesDir: path.join(root, 'codex-profiles'),
    claudeActiveLink: path.join(root, 'claude'), codexActiveLink: path.join(root, 'codex'),
    claudeShellEnvFile: path.join(root, 'claude-env.sh'), zshenvPath: path.join(root, '.zshenv'),
    exec: async () => ({ stdout: '' }), listProviderProcesses: async () => [],
    poolHubFetch: async () => { throw new Error('no page in this test'); },
  });
  const app = createApp({ store, service, host: '127.0.0.1', port: 0, mutationToken: TOKEN });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve));
    await service.stopAutoRefresh();
    try { store.close(); } catch { /* the server may have closed it */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const saved = () => { const { proxyRole, poolHubUrl } = store.getSettings(); return { proxyRole, poolHubUrl }; };
  return { url: `http://127.0.0.1:${app.server.address().port}`, saved };
}

test('sets the usage page, and off takes it away again', async (t) => {
  const { url, saved } = await daemon(t);
  const on = await run(url, PAGE);
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stdout, new RegExp(PAGE.replaceAll('.', '\\.')));
  assert.deepEqual(saved(), { proxyRole: 'remote', poolHubUrl: PAGE });

  // ModelDeck refuses an address it would not read, and keeps the old one.
  const refused = await run(url, 'https://example.com/');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Nothing changed/);
  assert.deepEqual(saved(), { proxyRole: 'remote', poolHubUrl: PAGE });

  const off = await run(url, 'off');
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stdout, /after-the-proxy\.md/);
  assert.deepEqual(saved(), { proxyRole: 'host', poolHubUrl: '' });
});

test('talks only to ModelDeck on this computer, and follows no redirect', async (t) => {
  for (const address of ['http://192.0.2.1:9', 'https://127.0.0.1:9', 'http://user@127.0.0.1:9', 'http://127.0.0.1.example.invalid:9', 'nonsense']) {
    const result = await run(address, PAGE);
    assert.equal(result.status, 1, address);
    assert.match(result.stderr, /DAEMON_URL must be/, address);
  }
  const asked = [];
  const elsewhere = http.createServer((req, res) => {
    asked.push(req.url);
    res.writeHead(302, { Location: '/elsewhere' }).end();
  });
  await new Promise((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => elsewhere.close(resolve)));
  const result = await run(`http://127.0.0.1:${elsewhere.address().port}`, PAGE);
  assert.equal(result.status, 1);
  assert.deepEqual(asked, ['/api/session']);
});

test('says so when something other than ModelDeck answers, or nothing does', async (t) => {
  const answers = { '<html>hi</html>': 200, 'not found': 404, '{"message":"no"}': 404, '{}': 200, 'never answers': 0 };
  await Promise.all(Object.entries(answers).map(async ([body, status]) => {
    const asked = [];
    const other = http.createServer((req, res) => {
      asked.push(req.url);
      if (status) res.writeHead(status).end(body);
    });
    await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
    t.after(() => { other.closeAllConnections(); other.close(); });
    const url = `http://127.0.0.1:${other.address().port}`;
    assert.deepEqual(await run(url, 'off'), { status: 1, stdout: '', stderr: `ModelDeck does not answer at ${url}.\n` }, body);
    assert.deepEqual(asked, ['/api/session'], body);
  }));
});

test('says how to use it when the page is missing or misspelled as an option', async () => {
  for (const args of [[], ['--off'], [PAGE, 'extra']]) {
    const result = await run('http://127.0.0.1:9', ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Usage:/);
  }
});
