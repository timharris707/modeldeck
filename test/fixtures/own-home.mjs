// `npm test` loads this before every test file. Each one gets its own home
// with one active Claude profile that still uses the proxy. A test that
// forgets to pass a folder then finds that profile instead of the real ones on
// this Mac, and fails for whatever it changed there.
import fs from 'node:fs';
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

process.on('exit', () => {
  const changed = [...before.symmetricDifference(new Set(files()))].map((file) => file.replace(/ \d+ [\d.]+$/, ''));
  fs.rmSync(home, { recursive: true, force: true });
  if (!changed.length) return;
  console.error(`TRIPWIRE tests-stay-out-of-the-real-home: ${path.basename(process.argv[1] ?? '')} changed ${[...new Set(changed)].join(', ')}`);
  process.exitCode ||= 1;
});
