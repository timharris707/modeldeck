// Which shells follow a switch. A terminal app hands every new window the
// environment it was opened with, and since decision 0047 launchd carries the
// active Claude profile after every start. So the generated shell file has to
// tell that inherited profile from one a session or a person chose.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudePinnedEnvFileContent } from '../src/adapters/claude.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-shell-pin-')));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const file = path.join(root, 'claude-env.sh');
const REPORT = 'printf "%s %s %s" "${CLAUDE_CONFIG_DIR:-none}" "${CLAUDE_SECURESTORAGE_CONFIG_DIR:-none}" "${MODELDECK_LAUNCHD_CLAUDE_PIN:-unmarked}"';
const launchd = (profile) => ({ CLAUDE_CONFIG_DIR: profile, MODELDECK_LAUNCHD_CLAUDE_PIN: profile });

for (const shell of ['/bin/sh', '/bin/zsh', '/bin/bash'].filter((name) => fs.existsSync(name))) {
  const open = (env, script = `. '${file}'; ${REPORT}`) => execFileSync(shell, ['-c', script], {
    env: { PATH: '/usr/bin:/bin', HOME: root, ...env }, encoding: 'utf8',
  });

  test(`TRIPWIRE: a new window follows the switch although its app was opened before it (${path.basename(shell)})`, () => {
    fs.writeFileSync(file, claudePinnedEnvFileContent('/profiles/two'));
    assert.equal(open(launchd('/profiles/one')), '/profiles/two none unmarked');
    assert.equal(open({}), '/profiles/two none unmarked');
  });

  // Claude Code signs in as CLAUDE_SECURESTORAGE_CONFIG_DIR says, else as
  // CLAUDE_CONFIG_DIR does. Exported here, the first one made every command
  // that names another profile run on the active subscription.
  test(`TRIPWIRE: a command that names another profile's folder does not sign in as the active one (${path.basename(shell)})`, () => {
    fs.writeFileSync(file, claudePinnedEnvFileContent('/profiles/two'));
    const other = `. '${file}'; CLAUDE_CONFIG_DIR=/profiles/one; . '${file}'; ${REPORT}`;
    assert.equal(open(launchd('/profiles/one'), other), '/profiles/one none unmarked');
    assert.equal(open({ CLAUDE_SECURESTORAGE_CONFIG_DIR: '/profiles/left-by-1.1.30' }, other), '/profiles/one none unmarked');
  });

  test(`a running session's shells and a person's own choice are left alone (${path.basename(shell)})`, () => {
    fs.writeFileSync(file, claudePinnedEnvFileContent('/profiles/two'));
    for (const session of [{ CLAUDECODE: '1' }, { CLAUDE_CODE_ENTRYPOINT: 'cli' }]) {
      assert.equal(open({ ...launchd('/profiles/one'), ...session }), '/profiles/one none /profiles/one');
    }
    const own = { CLAUDE_CONFIG_DIR: '/mine', CLAUDE_SECURESTORAGE_CONFIG_DIR: '/mine' };
    assert.equal(open(own), '/mine /mine unmarked');
    assert.equal(open({ ...own, MODELDECK_LAUNCHD_CLAUDE_PIN: '/profiles/one' }), '/mine /mine /profiles/one');
  });

  // VS Code and Cursor reopen their terminals after a restart with the old
  // environment. By then the empty key in the moved settings is gone.
  test(`TRIPWIRE: an editor terminal from before the move does not keep the proxy key (${path.basename(shell)})`, () => {
    const home = path.join(root, 'moved');
    fs.mkdirSync(home, { recursive: true });
    const key = `. '${file}'; printf "%s %s" "\${ANTHROPIC_API_KEY-none}" "\${MODELDECK_MANAGED_ANTHROPIC_API_KEY-none}"`;
    const restored = { CLAUDE_CONFIG_DIR: home, CLAUDE_SECURESTORAGE_CONFIG_DIR: home, ANTHROPIC_API_KEY: 'placeholder', MODELDECK_MANAGED_ANTHROPIC_API_KEY: '1' };
    for (const routed of [false, true]) {
      fs.writeFileSync(file, claudePinnedEnvFileContent('/profiles/two', routed));
      fs.writeFileSync(path.join(home, 'settings.json'), '{}');
      assert.equal(open(restored, key), 'none none');
      assert.equal(open(restored, `set -eu; ${key}`), 'none none');
      assert.equal(open({ ...restored, CLAUDECODE: '1' }, key), 'placeholder 1', 'a running session keeps its own');
      assert.equal(open({ ...restored, MODELDECK_MANAGED_ANTHROPIC_API_KEY: '' }, key), 'placeholder ', 'a key the person set');
      fs.writeFileSync(path.join(home, 'settings.json'), '{ "apiKeyHelper": "placeholder" }');
      assert.equal(open(restored, key), 'placeholder 1', 'a profile that still uses the proxy');
      fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' } }, null, 2));
      assert.equal(open(restored, key), 'placeholder 1', 'a profile the person pointed at this Mac without a key setting');
      fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } }, null, 2));
      assert.equal(open(restored, key), 'none none');
      fs.rmSync(path.join(home, 'settings.json'));
      assert.equal(open(restored, key), 'none none');
    }
  });
}
