// The guard `npm test` loads before every test file (fixtures/own-home.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const guard = new URL('./fixtures/own-home.mjs', import.meta.url).href;
const run = (script) => spawnSync(process.execPath, ['--import', guard, '--input-type=module', '-e', `
  import fs from 'node:fs';
  import path from 'node:path';
  const settings = path.join(process.env.HOME, '.claude', 'settings.json');
  ${script}
`], { encoding: 'utf8' });

test('TRIPWIRE: a test that adds, changes or deletes something in its home fails', () => {
  assert.equal(run('fs.readFileSync(settings)').status, 0);
  for (const [name, script] of [
    ['added', "fs.writeFileSync(path.join(process.env.HOME, 'added'), '')"],
    ['settings.json', "fs.writeFileSync(settings, '{}')"],
    ['settings.json', 'fs.rmSync(settings)'],
    ['.claude', "fs.rmSync(path.join(process.env.HOME, '.claude'))"],
  ]) {
    const { status, stderr } = run(script);
    assert.equal(status, 1, script);
    assert.ok(stderr.includes('TRIPWIRE tests-stay-out-of-the-real-home') && stderr.includes(name), stderr);
  }
});
