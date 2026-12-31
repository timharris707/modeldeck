// The setting that says whether this Mac shows another computer's usage page.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DEFAULT_SETTINGS, Store } from '../src/db.mjs';
import { ModelDeckService } from '../src/service.mjs';
import { createApp } from '../src/server.mjs';

const TOKEN = 'proxy-role-placeholder';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-proxy-role-'));
  const store = new Store(':memory:');
  const service = new ModelDeckService(store, {
    dataDir: root,
    claudeProfilesDir: path.join(root, 'claude-profiles'), codexProfilesDir: path.join(root, 'codex-profiles'),
    claudeActiveLink: path.join(root, 'active-claude'), codexActiveLink: path.join(root, 'active-codex'),
    claudeShellEnvFile: path.join(root, 'claude-env.sh'), zshenvPath: path.join(root, '.zshenv'),
    cliproxyBaseUrl: 'http://127.0.0.1:43279', platform: 'linux',
    exec: async () => { throw new Error('unexpected fixture exec'); },
    registryFetch: async () => { throw new Error('offline'); },
    poolHubFetch: async () => { throw new Error('unexpected page read'); },
    listProviderProcesses: async () => [],
  });
  const app = createApp({ store, service, host: '127.0.0.1', port: 0, mutationToken: TOKEN });
  t.after(async () => { await service.stopAutoRefresh(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { store, service, app };
}

async function request(data, route, { method = 'GET', body } = {}) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method, url: route, socket: { remoteAddress: '127.0.0.1' },
    headers: { host: 'localhost:0', 'content-type': 'application/json', 'x-modeldeck-token': TOKEN, cookie: `modeldeck_session=${TOKEN}` },
  });
  let status;
  let result;
  await data.app.server.listeners('request')[0](req, {
    writeHead: (value) => { status = value; },
    end: (value) => { result = JSON.parse(String(value)); },
  });
  return { status, body: result };
}

test('proxyRole defaults to host, validates, and round-trips through settings and state', async (t) => {
  const data = fixture(t);
  assert.equal(DEFAULT_SETTINGS.proxyRole, 'host');
  data.store.db.prepare('UPDATE settings SET value_json = ? WHERE id = 1').run(JSON.stringify({ autoRenewEnabled: false }));
  assert.equal(data.store.getSettings().proxyRole, 'host', 'an older stored settings document has no role');
  assert.deepEqual((await request(data, '/api/state')).body.proxy, { role: 'host' });
  for (const value of ['remote', 'host']) {
    const updated = await request(data, '/api/settings', { method: 'PUT', body: { proxyRole: value } });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.proxyRole, value);
    assert.equal((await request(data, '/api/settings')).body.proxyRole, value);
    assert.deepEqual((await request(data, '/api/state')).body.proxy, { role: value });
  }
  for (const value of ['client', '', null, true, 1, {}, []]) {
    const rejected = await request(data, '/api/settings', { method: 'PUT', body: { proxyRole: value } });
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.error, /proxyRole must be host or remote/);
    assert.equal(data.store.getSettings().proxyRole, 'host');
  }
});

test('a settings save that fails half way puts the role, the page address and the old queue setting back', async (t) => {
  const data = fixture(t);
  const stored = { proxyRole: 'remote', poolHubUrl: 'http://studio:3871', usageQueueConsumerEnabled: true };
  data.store.saveSettings(stored);
  const read = () => { const all = data.store.getSettings(); return Object.fromEntries(Object.keys(stored).map((key) => [key, all[key]])); };
  data.service.applySharedScopeSettings = async () => {
    assert.deepEqual(read(), { proxyRole: 'host', poolHubUrl: '', usageQueueConsumerEnabled: false }, 'saved first');
    throw Object.assign(new Error('placeholder shared-scope conflict'), { statusCode: 409 });
  };
  const rejected = await request(data, '/api/settings', { method: 'PUT', body: {
    proxyRole: 'host', poolHubUrl: '', usageQueueConsumerEnabled: false, sharedUserScopeEnabled: true,
  } });
  assert.equal(rejected.status, 409);
  assert.deepEqual(read(), stored);
});
