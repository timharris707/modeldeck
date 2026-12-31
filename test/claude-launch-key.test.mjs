import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.mjs';
import { LEGACY_CLIENT_KEY_HELPER } from '../src/client-key-helper.mjs';

const cli = fileURLToPath(new URL('../bin/modeldeck.mjs', import.meta.url));

// A stub stands in for `claude`, and the environment holds placeholders only.
test('TRIPWIRE #278: `modeldeck launch claude` drops a key ModelDeck left behind, keeps a person\'s, and fetches none', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-launch-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'profiles', 'one');
  const project = path.join(root, 'projects', 'app');
  for (const folder of [home, project]) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  // Still on the old address, which is what used to earn a key.
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' }, apiKeyHelper: LEGACY_CLIENT_KEY_HELPER,
  }), { mode: 0o600 });
  const script = (name, body) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    return file;
  };
  const claude = script('claude-stub', 'printf "%s|%s|%s" "${ANTHROPIC_API_KEY-none}" "${MODELDECK_MANAGED_ANTHROPIC_API_KEY-none}" "$CLAUDE_CONFIG_DIR"');
  const asked = path.join(root, 'asked');
  const security = script('security-stub', `: > '${asked}'; printf placeholder-from-keychain`);
  // Where Linux kept that key.
  const secrets = path.join(root, 'secrets');
  fs.mkdirSync(secrets, { mode: 0o700 });
  fs.writeFileSync(path.join(secrets, 'pool-client-key'), 'placeholder-from-file\n', { mode: 0o600 });
  const dbPath = path.join(root, 'modeldeck.sqlite');
  const store = new Store(dbPath);
  store.saveSettings({ claudeManaged: true });
  const account = store.saveAccount({ provider: 'claude', label: 'One', identity: 'user@example.com', profileRef: home });
  store.saveProject({ name: 'App', path: project, claudeAccountId: account.id });
  store.close();
  const launch = (env) => {
    const result = spawnSync(process.execPath, [cli, 'launch', 'claude', '--project', project], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin', HOME: root, MODELDECK_DB_PATH: dbPath, MODELDECK_DATA_DIR: root,
        MODELDECK_PROJECTS_ROOT: path.dirname(project), MODELDECK_CLAUDE_PATH: claude,
        MODELDECK_CLAUDE_PROFILES_DIR: path.dirname(home), MODELDECK_SECURITY_BIN: security,
        MODELDECK_SECRETS_DIR: secrets, ...env,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.equal(launch({}), `none|none|${home}`);
  assert.equal(launch({ ANTHROPIC_API_KEY: 'placeholder', MODELDECK_MANAGED_ANTHROPIC_API_KEY: '1' }), `none|none|${home}`);
  assert.equal(launch({ ANTHROPIC_API_KEY: 'placeholder' }), `placeholder|none|${home}`);
  assert.equal(fs.existsSync(asked), false);
});
