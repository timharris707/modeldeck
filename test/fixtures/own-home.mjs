// `npm test` loads this before every test file. Each one gets its own home
// with one active Claude profile that still uses the proxy. A test that
// forgets to pass a folder then finds that profile instead of the real ones on
// this Mac, and fails for whatever it changed there. It also keeps every test
// off the ports of a live ModelDeck, its usage page and a proxy.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modeldeck-test-home-'));
const profile = path.join(home, ...(process.platform === 'darwin' ? ['Library', 'Application Support', 'ModelDeck'] : ['.local', 'share', 'modeldeck']), 'claude-profiles', 'untouched');
fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' }, apiKeyHelper: 'placeholder' }), { mode: 0o600 });
fs.symlinkSync(profile, path.join(home, '.claude'));
const files = () => fs.readdirSync(home, { recursive: true, withFileTypes: true })
  .filter((entry) => !entry.isDirectory())
  .map((entry) => path.join(entry.parentPath, entry.name))
  .map((file) => `${path.relative(home, file)} ${fs.lstatSync(file).ino} ${fs.lstatSync(file).mtimeMs}`);
const before = new Set(files());
process.env.HOME = home;

const LIVE_PORTS = [3867, 3871, 8317];
const reached = new Set();
for (const [owner, method] of [[net.Socket.prototype, 'connect'], [net.Server.prototype, 'listen']]) {
  const original = owner[method];
  owner[method] = function guarded(...args) {
    const target = Array.isArray(args[0]) ? args[0][0] : args[0];
    const port = Number(target?.port ?? target);
    if (LIVE_PORTS.includes(port)) {
      reached.add(port);
      throw new Error(`TRIPWIRE tests-stay-off-live-ports: ${method} on port ${port}`);
    }
    return original.apply(this, args);
  };
}

process.on('exit', () => {
  // Said again here: the code under test may have swallowed the error.
  if (reached.size) {
    console.error(`TRIPWIRE tests-stay-off-live-ports: ${path.basename(process.argv[1] ?? '')} reached for ${[...reached].join(', ')}`);
    process.exitCode ||= 1;
  }
  const changed = [...before.symmetricDifference(new Set(files()))].map((file) => file.replace(/ \d+ [\d.]+$/, ''));
  fs.rmSync(home, { recursive: true, force: true });
  if (!changed.length) return;
  console.error(`TRIPWIRE tests-stay-out-of-the-real-home: ${path.basename(process.argv[1] ?? '')} changed ${[...new Set(changed)].join(', ')}`);
  process.exitCode ||= 1;
});
