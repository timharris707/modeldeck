// The guard `npm test` loads before every test file (fixtures/own-home.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

test('TRIPWIRE: a test that reaches for a live port fails, also when the error is swallowed', () => {
  for (const port of [3867, 3871, 8317]) {
    for (const script of [
      `await fetch('http://127.0.0.1:${port}/').catch(() => {})`,
      `(await import('node:net')).connect(${port}, '127.0.0.1')`,
      `await new Promise((done) => { (async () => (await import('node:http')).get({ host: '127.0.0.1', port: '${port}' }).on('error', done))().catch(done); })`,
      `(await import('node:net')).createServer().listen(${port}, '127.0.0.1')`,
      `(await import('node:http')).createServer().listen({ port: ${port}, host: '127.0.0.1' })`,
    ]) {
      const { status, stderr } = run(script);
      assert.equal(status, 1, script);
      assert.match(stderr, new RegExp(`TRIPWIRE tests-stay-off-live-ports: .*${port}`), script);
    }
  }
  const own = run(`
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => res.end('ok')).listen(0, '127.0.0.1');
    await new Promise((done) => server.on('listening', done));
    if (await (await fetch('http://127.0.0.1:' + server.address().port)).text() !== 'ok') process.exit(2);
    server.close();
  `);
  assert.equal(own.status, 0, own.stderr);
});

test('npm test and the release checks both load the guard', () => {
  const read = (file) => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  assert.match(JSON.parse(read('package.json')).scripts.test, /--import \.\/test\/fixtures\/own-home\.mjs --test$/);
  assert.match(read('scripts/release-checks.mjs'), /\['--import', '\.\/test\/fixtures\/own-home\.mjs', '--test', file\]/);
});
