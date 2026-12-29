// The Claude sign-ins left in the proxy's folder, and whether anything still
// needs ModelDeck's own proxy (decision 0047).
//
// From a sign-in file only `type` and `email` are read. From config.yaml only
// "lists an API-key provider" leaves this module: one is there, none is, or
// it could not tell. No token, key or other file content is returned, logged
// or put in an error.
//
// deleteProxyClaudeSignin is the one place ModelDeck removes a proxy sign-in
// file: one named file, on the person's own click.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectJsonObjectDocument } from './shared-scope.mjs';

function refusal(message, statusCode = 409, code = null) {
  return Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
}

function refuseOffPoolHost(service) {
  const remote = service.proxyRoleRemote();
  if (remote) throw refusal(remote.reason, 409, remote.code);
}

const nameList = (names) => new Intl.ListFormat('en').format(names);

const DEFAULT_CLIPROXY_BASE_URL = 'http://127.0.0.1:8317';

// For an address already known to be on this Mac, so the port decides.
function isThisProxy(service, address) {
  return [service.cliproxyBaseUrl, DEFAULT_CLIPROXY_BASE_URL].some((own) => URL.parse(own)?.port === URL.parse(address)?.port);
}

const ACTIVE_FOLDER = '~/.claude';

// The listed Claude subscriptions, plus the folder ~/.claude leads to. A
// folder left behind by a removed subscription does not count: nothing in the
// app can connect it. `unreadable` ones may or may not use a proxy, so callers
// assume they do. `onThisProxy` are the `routed` ones at this proxy's own
// address; the others use another local one, which may still lead here.
async function claudeProfilesOnLocalProxy(service) {
  const profiles = new Map();
  const add = (folder, name) => {
    let real = folder;
    try { real = fs.realpathSync(folder); } catch { /* the settings read below judges it */ }
    if (!profiles.has(real)) profiles.set(real, name);
  };
  for (const account of service.store.listAccounts()) {
    if (account.provider === 'claude') add(account.profileRef, account.label);
  }
  add(service.claudeActiveLink, ACTIVE_FOLDER);
  const routed = [];
  const onThisProxy = [];
  const unreadable = [];
  for (const [folder, name] of profiles) {
    const settings = await service.claudeAuthOverrideState(folder);
    if (!settings.readable) unreadable.push(name);
    else if (settings.cliproxyRouted) {
      routed.push(name);
      if (isThisProxy(service, settings.settings.env.ANTHROPIC_BASE_URL)) onThisProxy.push(name);
    }
  }
  return { routed, onThisProxy, unreadable };
}

// Throws on anything but a regular JSON file. The caller words the failure:
// a JSON error can quote the file.
async function readSignin(file) {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('not a regular file');
    const source = await handle.readFile('utf8');
    const { properties } = inspectJsonObjectDocument(source);
    const text = (name) => {
      const item = properties.findLast((property) => property.key === name);
      return item && source[item.start] === '"' ? JSON.parse(source.slice(item.start, item.end)).trim() || null : null;
    };
    return { type: text('type'), email: text('email'), stat };
  } finally {
    await handle.close();
  }
}

async function jsonFiles(folder, inside = '') {
  const found = [];
  for (const entry of await fs.promises.readdir(path.join(folder, inside), { withFileTypes: true })) {
    const name = path.join(inside, entry.name);
    if (entry.isDirectory()) found.push(...await jsonFiles(folder, name));
    // A link can lead to a folder with sign-ins; reading it as a file fails,
    // which counts as unclear.
    else if (entry.isSymbolicLink() || /\.json$/i.test(entry.name)) found.push(name);
  }
  return found.sort();
}

// Throws when the folder cannot be read.
async function proxySignins(folder) {
  const claude = [];
  let other = false;
  let unclear = false;
  for (const file of await jsonFiles(folder)) {
    try {
      const { type, email } = await readSignin(path.join(folder, file));
      if (!type) unclear = true;
      else if (type !== 'claude') other = true;
      else if (path.basename(file) === file) claude.push({ file, email });
    } catch { unclear = true; }
  }
  return { claude, other, unclear };
}

const YAML_KEY_LINE = /^( *)(?:"([^"\\]+)"|'([^']+)'|([A-Za-z0-9_.-]+))[ \t]*:(?:[ \t]+(.*))?$/;

function yamlKeyLine(line) {
  const match = YAML_KEY_LINE.exec(line);
  return match && {
    indent: match[1].length,
    name: match[2] ?? match[3] ?? match[4],
    value: (match[5] ?? '').replace(/(^|[ \t])#.*$/, '').trim(),
  };
}

// 'some' | 'none' | 'unknown', for the two layouts the bundled proxy reads:
// `codex-api-key:` and its siblings at the top, or v8's `api-keys:` holding
// one group per provider (a plain list there is the keys clients send). A
// sign-in folder other than `authDir`, or a plugin, makes it unknown.
export function proxyApiKeyProviders(source, authDir) {
  const settings = [];
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line) || line === '---') continue;
    const top = yamlKeyLine(line);
    if (top?.indent === 0) settings.push({ ...top, lines: [] });
    else if (settings.length && /^[ \t-]/.test(line)) settings.at(-1).lines.push(line);
    else return 'unknown';
  }
  const isSet = ({ value, lines }) => lines.length > 0 || !['', '[]', '{}', 'null', '~'].includes(value);
  const child = (parent, name) => {
    const items = parent.lines.map(yamlKeyLine).filter(Boolean);
    return items.filter((item) => item.indent === items[0].indent && item.name === name).map((item) => item.value);
  };
  if (settings.some((setting) => isSet(setting) && (setting.name === 'api-keys'
    ? !/^\s*[-[]/.test(setting.value || setting.lines[0])
    : /api-?key|compat/i.test(setting.name)))) return 'some';
  const real = (folder) => { try { return fs.realpathSync(folder); } catch { return path.resolve(folder); } };
  const authDirs = settings
    .flatMap((setting) => (setting.name === 'auth-dir' ? [setting.value] : setting.name === 'oauth' ? child(setting, 'auth-dir') : []))
    .map((value) => value.replace(/^(['"])(.*)\1$/, '$2').replaceAll("''", "'").replace(/^~(?=\/)/, os.homedir()));
  const pluginsOff = settings.every((setting) => {
    if (setting.name !== 'plugins' || !isSet(setting)) return true;
    const enabled = setting.value ? [] : child(setting, 'enabled');
    return enabled.length > 0 && enabled.every((value) => value === 'false');
  });
  return pluginsOff && authDirs.length > 0
    && authDirs.every((folder) => path.isAbsolute(folder) && real(folder) === real(authDir)) ? 'none' : 'unknown';
}

async function apiKeyProviders(service) {
  if (!service.cliproxyConfigDir) return 'unknown';
  try {
    return proxyApiKeyProviders(
      await fs.promises.readFile(path.join(service.cliproxyConfigDir, 'config.yaml'), 'utf8'),
      service.cliproxyAuthDir,
    );
  } catch (error) {
    return error.code === 'ENOENT' ? 'none' : 'unknown';
  }
}

// What the app needs to decide whether to start its proxy, and the facts
// Settings words. `needed` is false only when every check was read and came
// back empty; anything unclear counts as needed. `otherThanClaude` is null
// when it could not tell.
export async function managedProxyNeed(service) {
  if (!service.cliproxyAuthDir) {
    return { needed: true, otherThanClaude: null, claudeStillUsing: [], claudeUnreadable: [], claudeSignins: 0, clientKeys: 0 };
  }
  const [profiles, apiKeys, signins] = await Promise.all([
    claudeProfilesOnLocalProxy(service),
    apiKeyProviders(service),
    proxySignins(service.cliproxyAuthDir).catch(() => null),
  ]);
  const unclear = !signins || signins.unclear || apiKeys === 'unknown';
  const otherThanClaude = signins?.other || apiKeys === 'some' ? true : unclear ? null : false;
  const clientKeys = service.store.poolClientKeys().filter((entry) => !entry.revokedAt).length;
  return {
    needed: otherThanClaude !== false || profiles.routed.length > 0 || profiles.unreadable.length > 0 || clientKeys > 0,
    otherThanClaude,
    claudeStillUsing: profiles.routed,
    claudeUnreadable: profiles.unreadable,
    claudeSignins: signins?.claude.length ?? 0,
    clientKeys,
  };
}

export async function listProxyClaudeSignins(service) {
  refuseOffPoolHost(service);
  if (!service.cliproxyAuthDir) return [];
  try {
    return (await proxySignins(service.cliproxyAuthDir)).claude;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw refusal("ModelDeck couldn't read the proxy's sign-in folder.");
  }
}

export async function deleteProxyClaudeSignin(service, input) {
  const { file, email, choice } = input ?? {};
  if (typeof file !== 'string' || path.basename(file) !== file || /[\\\0]/.test(file) || !/\.json$/i.test(file)) {
    throw refusal('file must be the plain name of one sign-in file', 400);
  }
  if (email !== null && typeof email !== 'string') throw refusal('email must be the one listed for this file, or null', 400);
  if (choice !== 'managedEnabled') {
    throw refusal('ModelDeck only deletes sign-ins from a proxy it set up itself. Nothing was deleted.');
  }
  refuseOffPoolHost(service);
  if (!service.cliproxyAuthDir) throw refusal('ModelDeck knows of no proxy sign-in folder here. Nothing was deleted.');
  // The saved choice can be old. A linked folder, or a program outside the
  // app, means the person runs this proxy now, whatever its file is called
  // (CLIProxyAPI's own download is `cli-proxy-api`). No program at all is
  // fine: nothing runs.
  const inOurApp = (program) => program.split(path.sep).some((part) => part.startsWith('ModelDeck') && part.endsWith('.app'));
  const linked = () => [service.cliproxyConfigDir, service.cliproxyAuthDir]
    .some((folder) => folder && fs.lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink());
  let persons;
  try {
    persons = linked();
    if (!persons) {
      const programs = await service.proxyPortPrograms();
      if (programs.includes(null)) throw new Error('one of them has no name');
      persons = !programs.every(inOurApp);
    }
  } catch {
    throw refusal("ModelDeck couldn't tell which program runs the proxy, so it left the file alone. Quit and reopen ModelDeck, then try again.");
  }
  if (persons) {
    throw refusal(`You run this proxy yourself, so ModelDeck leaves its files alone. Nothing was deleted. You can delete the file yourself in ${service.cliproxyAuthDir}.`);
  }
  let target;
  let found;
  try {
    target = path.join(await fs.promises.realpath(service.cliproxyAuthDir), file);
    found = await readSignin(target);
  } catch (error) {
    throw error.code === 'ENOENT'
      ? refusal('That sign-in is already gone.', 404)
      : refusal("ModelDeck couldn't confirm that this file is a Claude sign-in, so it left the file alone.");
  }
  if (found.type !== 'claude' || found.email?.toLowerCase() !== email?.trim().toLowerCase()) {
    throw refusal('This file is no longer the Claude sign-in you picked, so ModelDeck left it alone.');
  }
  if (found.stat.uid !== process.getuid()) throw refusal('This file belongs to another user of this Mac, so ModelDeck left it alone.');
  const { routed, onThisProxy, unreadable } = await claudeProfilesOnLocalProxy(service);
  // The active folder of a subscription removed here: Settings has no row for it.
  if (onThisProxy.length === 1 && onThisProxy[0] === ACTIVE_FOLDER) {
    throw refusal(`Claude still goes through this proxy for ${ACTIVE_FOLDER}, which is no subscription listed here. Switch to another subscription, or sign in with \`claude\` in Terminal, then try again. Nothing was deleted.`);
  }
  if (onThisProxy.length) {
    const it = onThisProxy.length === 1 ? 'it' : 'them';
    throw refusal(`Claude still goes through this proxy for ${nameList(onThisProxy)}. Open Settings → Subscriptions to sign in to ${it} or connect ${it} directly, then try again. Nothing was deleted.`);
  }
  if (routed.length) {
    throw refusal(`Claude still uses an address on this Mac for ${nameList(routed)}, and ModelDeck can't tell whether it leads to this proxy. Nothing was deleted.`);
  }
  if (unreadable.length) {
    throw refusal(`ModelDeck couldn't read the Claude settings of ${nameList(unreadable)}, so it can't tell whether the proxy is still in use. Nothing was deleted.`);
  }
  // All of it can have changed meanwhile, so look once more, with nothing
  // between this and the delete.
  refuseOffPoolHost(service);
  const current = fs.lstatSync(target, { throwIfNoEntry: false });
  if (linked() || ['ino', 'dev', 'size', 'mtimeMs', 'ctimeMs'].some((name) => current?.[name] !== found.stat[name])) {
    throw refusal('This file changed while ModelDeck was checking it, so ModelDeck left it alone.');
  }
  try { fs.unlinkSync(target); }
  catch { throw refusal("ModelDeck couldn't delete this file.", 500); }
  return listProxyClaudeSignins(service);
}
