import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { CLAUDE_DIRECT_ONLY, claudeDirectOnlyError } from './claude-direct-refusal.mjs';
import { assertClientKeySlug } from './client-key-helper.mjs';
import { codexPoolConfigPath, CODEX_POOL_KEY_ERRORS, CODEX_POOL_KEY_SCRIPT } from './codex-pool-key.mjs';

const EMPTY_KEY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

class PoolClientKeyError extends Error {}

function invalid(message) {
  return Object.assign(new PoolClientKeyError(message), { statusCode: 400 });
}

export function assertPoolKeyHash(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value) || value === EMPTY_KEY_HASH) {
    throw invalid('keySha256 must be 64 lowercase hex characters and not the empty-key hash');
  }
  return value;
}

export function assertPoolMachine(value) {
  if (typeof value !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value)) {
    throw invalid('machine must be 1–64 characters from [a-z0-9-]');
  }
  return value;
}

function poolKeyRow(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('pool key entry must be an object');
  const keySha256 = assertPoolKeyHash(input.keySha256);
  const machine = assertPoolMachine(input.machine);
  let profileSlug = null;
  if (input.profileSlug != null) {
    try { profileSlug = slug(input.profileSlug); }
    catch { throw invalid('profileSlug must be a profile id or t3-<instanceId>'); }
  }
  const profileLabel = input.profileLabel ?? null;
  if (profileLabel != null && (typeof profileLabel !== 'string' || profileLabel.length > 128 || /[\p{Cc}\p{Cf}]/u.test(profileLabel))) {
    throw invalid('profileLabel must be at most 128 characters and free of control or format characters');
  }
  return { keySha256, machine, profileSlug, profileLabel };
}

// A key to add. Codex only (decision 0047). The daemon does not know an id
// made on another machine, so that entry has to say it is Codex.
export function poolKeyEntry(input, providerOf) {
  const entry = poolKeyRow(input);
  if (!entry.profileSlug || entry.profileSlug.startsWith('t3-')
    || (providerOf(entry.profileSlug) ?? input.provider) !== 'codex') throw claudeDirectOnlyError();
  return entry;
}

export function poolKeySelection(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['machine', 'profileSlug', 'keySha256s', 'hashPrefixes'].includes(key))
    || !Array.isArray(input.keySha256s) || !Array.isArray(input.hashPrefixes)) {
    throw invalid('invalid pool key selection');
  }
  const machine = assertPoolMachine(input.machine);
  const keySha256s = input.keySha256s.map(assertPoolKeyHash);
  if (input.hashPrefixes.some((prefix) => typeof prefix !== 'string' || !/^[a-f0-9]{8}$/.test(prefix))) {
    throw invalid('hashPrefixes must contain 8 lowercase hex characters each');
  }
  const selection = { machine, keySha256s, hashPrefixes: [...input.hashPrefixes] };
  if (Object.hasOwn(input, 'profileSlug')) selection.profileSlug = input.profileSlug === null ? null : slug(input.profileSlug);
  return selection;
}

export const POOL_CLIENT_KEYS_USAGE = `Usage:
  node scripts/pool-client-keys.mjs add --machine <label> --ssh <destination>
    [--profiles id,id] [--enable-key-checking]
  node scripts/pool-client-keys.mjs revoke --machine <label> [--profile <id>]
  node scripts/pool-client-keys.mjs list

Options:
  --proxy-base <url>          Host proxy (default http://127.0.0.1:8317)
  --daemon-base <url>         Host daemon (default http://127.0.0.1:3867)
  --management-key-file <path>  Override the host management-key file
  --client-daemon-port <port> Client daemon over SSH (default 3867)
  --enable-key-checking      Allow the first key in an empty proxy list
  --help                     Show this help

Run on the pool host. add is for Codex profiles only. Claude connects directly and
needs no key, so add refuses Claude profiles, t3-<instanceId> names and --per-machine.
list and revoke still cover the keys those had. Before revoking one, check that its
profile connects directly. In T3, remove ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN
from the Claude instance and sign in to it.
add requires a client Mac whose daemon is in remote role. By default it selects every
Codex profile routed to the local forwarder. --profiles accepts profile ids (max 32).
Installs change only experimental_bearer_token in config.toml's
[model_providers.cliproxyapi] table, preserving other bytes and file permissions.
They require top-level model_provider = "cliproxyapi" and the table's base_url
exactly "http://127.0.0.1:8317/v1". Symlinked paths are refused; no backup is made.
Failed checks skip a profile by id; explicit selections and SSH connection failures
stop the run. Profile labels must be at most 128 characters, without control or
Unicode format characters.
The first key turns key checking on; keyless clients will get 401s. It requires
--enable-key-checking. Revoke and rollback refuse to empty the list because an
empty list lets every request in.
Add rotates active keys for the same machine/profile after install. Restart open
Codex sessions and the T3 server after installing their keys.
An install failure keeps old and new keys live and reports:
"install unconfirmed: re-run add". It fails; only failures before install starts
roll back the new key.
Host mutation token: MODELDECK_MUTATION_TOKEN, otherwise the modeldeck Keychain item (macOS) or ~/.config/modeldeck/mutation-token (Linux).
Keys travel only in proxy request bodies and install stdin; list shows hash prefixes.
Revoke sends only matched hashes and initially listed prefixes absent from the proxy;
ambiguous prefixes are refused. No matching rows reports
"nothing to revoke for <machine>[/<profile>]" and succeeds.
Unexpected api-keys changes stop the run with vanished/appeared hash prefixes:
"another writer changed api-keys during this run; check them". Other writers' keys
are never restored. If deletion leaves an empty list, the script attempts to restore
only our key to keep key checking on, and the run still fails.`;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

function loopbackBase(value) {
  let url;
  try { url = new URL(value); } catch { throw invalid('base URL must be loopback HTTP'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw invalid('base URL must be loopback HTTP with no credentials, path, query or fragment');
  }
  return url.origin;
}

function slug(value) {
  if (typeof value === 'string' && /^t3-[A-Za-z0-9_-]{1,64}$/.test(value)) return value;
  try { return assertClientKeySlug(value); }
  catch { throw invalid('profile id must match [a-z0-9-] and be at most 128 characters'); }
}

function optionsFor(argv, effects) {
  // Before parsing, so an old per-machine command with its other options gets the reason.
  if (argv.includes('add') && argv.includes('--per-machine')) throw claudeDirectOnlyError();
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      machine: { type: 'string' }, ssh: { type: 'string' }, profiles: { type: 'string' }, profile: { type: 'string' },
      'proxy-base': { type: 'string', default: 'http://127.0.0.1:8317' },
      'daemon-base': { type: 'string', default: 'http://127.0.0.1:3867' },
      'management-key-file': { type: 'string' }, 'client-daemon-port': { type: 'string', default: '3867' },
      help: { type: 'boolean' }, 'enable-key-checking': { type: 'boolean' },
    } });
  } catch { throw invalid('invalid command line; use --help'); }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  const command = positionals[0];
  if (positionals.length !== 1 || !['add', 'revoke', 'list'].includes(command)) throw invalid('choose add, revoke or list; use --help');
  const machine = command === 'list' ? null : assertPoolMachine(values.machine);
  const profiles = values.profiles === undefined ? null : values.profiles.split(',').map(slug);
  const profile = values.profile === undefined ? null : slug(values.profile);
  if (command === 'add' && profiles?.some((id) => id.startsWith('t3-'))) throw claudeDirectOnlyError();
  if (profiles && new Set(profiles).size !== profiles.length) throw invalid('--profiles repeats an id');
  if (profiles?.length > 32) throw invalid('select at most 32 profiles');
  if (command === 'add' && (typeof values.ssh !== 'string' || values.ssh.startsWith('-')
    || !/^(?:[a-zA-Z0-9_.-]+@)?[a-zA-Z0-9_.-]+$/.test(values.ssh))) throw invalid('invalid SSH destination');
  if (!/^\d+$/.test(values['client-daemon-port']) || Number(values['client-daemon-port']) < 1
    || Number(values['client-daemon-port']) > 65535) throw invalid('invalid client daemon port');
  if ((command !== 'add' && (values.ssh || profiles || values['enable-key-checking']))
    || (command !== 'revoke' && profile)) throw invalid('option does not apply to this command');
  return { command, machine, profiles, profile, destination: values.ssh,
    enableKeyChecking: values['enable-key-checking'] === true,
    clientBase: `http://127.0.0.1:${Number(values['client-daemon-port'])}`,
    proxyBase: loopbackBase(values['proxy-base']), daemonBase: loopbackBase(values['daemon-base']),
    managementKeyFile: values['management-key-file'] ?? effects.managementKeyFile };
}

function daemonEntries(body) {
  if (!Array.isArray(body?.keys)) throw new PoolClientKeyError('invalid daemon key list');
  return body.keys.map((row) => {
    if (!row || typeof row.hashPrefix !== 'string' || !/^[a-f0-9]{8}$/.test(row.hashPrefix)
      || typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt))
      || (row.revokedAt != null && (typeof row.revokedAt !== 'string' || !Number.isFinite(Date.parse(row.revokedAt))))) {
      throw new PoolClientKeyError('invalid daemon key list');
    }
    const entry = poolKeyRow({ ...row, keySha256: '0'.repeat(64) });
    return { machine: entry.machine, profileSlug: entry.profileSlug, profileLabel: entry.profileLabel,
      createdAt: new Date(row.createdAt).toISOString(), revokedAt: row.revokedAt ? new Date(row.revokedAt).toISOString() : null,
      hashPrefix: row.hashPrefix, provider: row.provider };
  });
}

// Each note is something to check: this list cannot see whether another machine
// still uses a key. Anything there can read a per-machine key, Codex too, and
// such a key has no profile id to revoke it by. The daemon names the provider
// of its own profiles, never of an id made elsewhere.
function listNote(row) {
  if (row.revokedAt || row.provider === 'codex') return '-';
  if (!row.profileSlug) return 'check that nothing on that machine reads it, Codex included, then revoke the whole machine';
  const note = 'revoke once it connects directly';
  return row.provider === 'claude' || row.profileSlug.startsWith('t3-') ? note : `if this is a Claude profile: ${note}`;
}

// Every effect is supplied by the caller. In particular, no default fetch,
// SSH runner, credential read, randomness or output is reachable in tests.
export async function runPoolClientKeys(argv, effects) {
  const options = optionsFor(argv, effects);
  if (options.help) { effects.output(POOL_CLIENT_KEYS_USAGE); return; }
  let step = 'preflight';
  try {
    const request = async (base, route, method = 'GET', body, headers = {}) => {
      const response = await effects.fetch(`${base}${route}`, { method, redirect: 'error', headers: {
        ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (!response.ok) throw new Error('request failed');
      return response.json();
    };
    const daemonRoute = '/api/pool-client-keys';
    const listed = daemonEntries(await request(options.daemonBase, daemonRoute));
    if (options.command === 'list') {
      effects.output('Machine\tProfile\tProfile id\tCreated\tRevoked\tHash\tNote');
      for (const row of listed) effects.output([row.machine, row.profileLabel ?? '-', row.profileSlug ?? '-',
        row.createdAt, row.revokedAt ?? '-', row.hashPrefix, listNote(row)].join('\t'));
      return listed;
    }

    const selected = options.command === 'revoke' ? listed.filter((row) => row.machine === options.machine
      && (!options.profile || row.profileSlug === options.profile)) : [];
    if (options.command === 'revoke' && !selected.length) {
      effects.output(`nothing to revoke for ${options.machine}${options.profile ? `/${options.profile}` : ''}`);
      return;
    }

    const managementKey = String(await effects.readFile(options.managementKeyFile, 'utf8')).trim();
    const token = String(await effects.readMutationToken()).trim();
    if (!managementKey || !token || /[\r\n]/.test(managementKey + token)) throw new Error('missing credential');
    const proxyRoute = '/v0/management/api-keys';
    const proxy = (method = 'GET', body, suffix = '') => request(options.proxyBase, proxyRoute + suffix, method, body,
      { Authorization: `Bearer ${managementKey}` });
    const daemon = async (body) => daemonEntries(await request(options.daemonBase, daemonRoute, 'POST', body, {
      'x-modeldeck-token': token, Cookie: `modeldeck_session=${encodeURIComponent(token)}`, Origin: options.daemonBase,
    }));
    const proxyKeys = async () => {
      const body = await proxy();
      if (!Array.isArray(body?.['api-keys']) || body['api-keys'].some((key) => typeof key !== 'string')) throw new Error('invalid proxy list');
      return body['api-keys'];
    };
    const append = async (key, existing) => {
      let sentinel = `modeldeck-unused-${sha256(key)}`;
      while (existing.includes(sentinel)) sentinel += '-';
      await proxy('PATCH', { old: sentinel, new: key });
    };
    const refuseEmpty = (keys, hashes) => {
      if (keys.length && keys.every((key) => hashes.includes(sha256(key)))) {
        throw new PoolClientKeyError('removal refused: an empty list lets every request in');
      }
    };
    const sameList = (left, right) => left.length === right.length && left.every((key, index) => key === right[index]);
    const remove = async (hash) => {
      // Index deletes can race other writers. Never restore their removals.
      // Any unexpected result, including our key reappearing, stops the run.
      const before = await proxyKeys();
      const index = before.findIndex((key) => sha256(key) === hash);
      if (index < 0) return;
      refuseEmpty(before, [hash]);
      const expected = before.toSpliced(index, 1);
      try { await proxy('DELETE', undefined, `?index=${index}`); } catch { /* Verify even a lost response. */ }
      const after = await proxyKeys();
      if (sameList(after, expected)) {
        // A duplicate copy of our own key (a hand-edited config) is ours to remove too.
        if (after.some((key) => sha256(key) === hash)) return remove(hash);
        return;
      }
      const remaining = [...after];
      const vanished = expected.filter((key) => {
        const found = remaining.indexOf(key);
        if (found < 0) return true;
        remaining.splice(found, 1);
        return false;
      });
      const prefixes = (keys) => keys.map((key) => sha256(key).slice(0, 8)).join(', ') || 'none';
      let safety = '';
      if (!after.length) {
        // Empty api-keys admits everyone. Restore only our own key, never
        // a bystander that another writer may have deliberately revoked.
        safety = `; empty list; restoration of our key ${hash.slice(0, 8)} unconfirmed`;
        try {
          try { await append(before[index], after); } catch { /* Verify even a lost PATCH response. */ }
          if ((await proxyKeys()).some((key) => sha256(key) === hash)) {
            safety = `; empty list; restored our key ${hash.slice(0, 8)} to keep key checking on`;
          }
        } catch { /* Report the unconfirmed safety restore without external error text. */ }
      }
      throw new PoolClientKeyError(`another writer changed api-keys during this run; check them; vanished: ${prefixes(vanished)}; appeared: ${prefixes(remaining)}${safety}`);
    };
    const display = (entry) => `${entry.machine} ${entry.profileSlug ?? '-'} ${(entry.keySha256 ?? entry.hashPrefix).slice(0, 8)}`;
    const removalPlan = (selected, keys) => {
      const hashes = [...new Set(keys.map(sha256))];
      const plan = selected.map((row) => {
        const matches = hashes.filter((hash) => hash.startsWith(row.hashPrefix));
        if (listed.filter((other) => other.hashPrefix === row.hashPrefix).length > 1 || matches.length > 1) {
          throw new PoolClientKeyError(`ambiguous hash prefix ${row.hashPrefix}; no keys removed`);
        }
        return { row, hash: matches[0] };
      });
      refuseEmpty(keys, plan.map(({ hash }) => hash));
      return plan;
    };
    const revokeSelection = async (where, plan) => {
      const result = await daemon({ revokeWhere: { ...where,
        keySha256s: plan.filter(({ hash }) => hash).map(({ hash }) => hash),
        hashPrefixes: plan.filter(({ hash }) => !hash).map(({ row }) => row.hashPrefix),
      } });
      if (plan.some(({ row }) => !result.some((entry) => entry.hashPrefix === row.hashPrefix
        && entry.machine === row.machine && entry.profileSlug === row.profileSlug && entry.revokedAt))) {
        throw new Error('revocation unconfirmed');
      }
    };

    if (options.command === 'revoke') {
      step = 'revoke matching';
      const plan = removalPlan(selected, await proxyKeys());
      for (const { hash } of plan) {
        if (hash) { step = 'proxy removal'; await remove(hash); }
      }
      step = 'daemon revoke';
      await revokeSelection({ machine: options.machine, ...(options.profile ? { profileSlug: options.profile } : {}) }, plan);
      for (const row of selected) effects.output(`${row.revokedAt ? 'already revoked' : 'Revoked'} ${display(row)}`);
      return;
    }

    const ssh = (command, stdin = '', captureStdout = false) => effects.ssh(
      ['-T', '-o', 'BatchMode=yes', '--', options.destination, command], { stdin, captureStdout },
    );
    const codexCommand = (config, mode = '') => `/usr/bin/python3 -I -c ${shellQuote(CODEX_POOL_KEY_SCRIPT)} ${shellQuote(config)}${mode ? ` ${mode}` : ''}`;
    const codexFailure = (error) => Object.hasOwn(CODEX_POOL_KEY_ERRORS, error?.exitCode)
      ? CODEX_POOL_KEY_ERRORS[error.exitCode] : 'Codex config command failed';
    step = 'client preflight';
    const state = JSON.parse(await ssh(`/usr/bin/curl -q -fsS --max-time 15 ${shellQuote(`${options.clientBase}/api/state`)}`, '', true));
    if (state?.proxy?.role !== 'remote') throw new PoolClientKeyError('flip the client to remote role first');
    if (!Array.isArray(state.accounts)) throw new Error('invalid accounts');
    if (state.accounts.some((account) => account?.provider === 'claude' && options.profiles?.includes(account.id))) throw claudeDirectOnlyError();
    const accounts = state.accounts.filter((account) => account?.provider === 'codex');
    const ids = new Set();
    for (const account of accounts) {
      assertClientKeySlug(account.id);
      if (ids.has(account.id)) throw new Error('duplicate account');
      ids.add(account.id);
    }
    if (options.profiles?.some((id) => !ids.has(id))) throw new PoolClientKeyError('profile not found');
    let homeDir;
    if (accounts.length) {
      // The SSH link itself failing is never a per-profile skip (#791 re-check).
      try { homeDir = (await ssh('/usr/bin/printenv HOME', '', true)).trim(); }
      catch (error) {
        if (error?.exitCode === 255 || !Number.isInteger(error?.exitCode)) {
          throw new PoolClientKeyError('ssh to the client failed reading its home; nothing was minted');
        }
        // An unknown home makes each path ineligible below.
      }
    }
    const profiles = [];
    for (const account of accounts.filter((account) => !options.profiles || options.profiles.includes(account.id))) {
      const skip = (reason) => {
        if (options.profiles) throw new PoolClientKeyError(`account ${account.id}: ${reason}`);
        effects.output(`Skipped Codex ${account.id}: ${reason}`);
      };
      let configPath;
      try { configPath = codexPoolConfigPath(account.profileRef, { homeDir, profilesDir: state.codexProfilesDir }); }
      catch { skip('invalid Codex profile path'); continue; }
      try { await ssh(codexCommand(configPath, 'check')); }
      catch (error) {
        // 255 is ssh's own failure and no exit code means the call was
        // killed: the link broke, so stop rather than skip a routed profile.
        if (error?.exitCode === 255 || !Number.isInteger(error?.exitCode)) {
          throw new PoolClientKeyError('ssh to the client failed during the Codex check; nothing was minted');
        }
        skip(codexFailure(error));
        continue;
      }
      try { poolKeyRow({ keySha256: '0'.repeat(64), machine: options.machine, profileSlug: account.id, profileLabel: account.label }); }
      catch { skip('invalid Codex profile label'); continue; }
      if (profiles.push({ ...account, configPath }) > 32) throw new PoolClientKeyError('select at most 32 profiles');
    }
    if (!profiles.length) throw new PoolClientKeyError('nothing to key: no Codex profile on the client can take a key');
    const checkAdmission = (keys) => {
      if (!keys.length && !options.enableKeyChecking) {
        throw new PoolClientKeyError('the first key turns key checking on and keyless clients will get 401s; use --enable-key-checking');
      }
    };
    checkAdmission(await proxyKeys());
    const completed = [];
    let restartPrinted = false;
    for (const profile of profiles) {
      step = 'mint';
      const bytes = await effects.randomBytes(32);
      if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new Error('invalid randomness');
      const key = Buffer.from(bytes).toString('base64url');
      const entry = poolKeyRow({ keySha256: sha256(key), machine: options.machine, profileSlug: profile.id, profileLabel: profile.label });
      let appendAttempted = false;
      let registerAttempted = false;
      let installStarted = false;
      let installed = false;
      try {
        step = 'admission preflight';
        const existing = await proxyKeys();
        checkAdmission(existing);
        if (existing.some((value) => sha256(value) === entry.keySha256)
          || listed.some((row) => row.hashPrefix === entry.keySha256.slice(0, 8))) throw new Error('generated key collision');
        const previous = listed.filter((row) => !row.revokedAt && row.machine === options.machine && row.profileSlug === profile.id);
        removalPlan(previous, [...existing, key]); // Refuse ambiguous rotation before touching the client.
        step = 'register';
        registerAttempted = true; // Registration may succeed even if its response is lost.
        const registeredRows = await daemon({ add: [{ ...entry, provider: 'codex' }] });
        if (!registeredRows.some((row) => row.hashPrefix === entry.keySha256.slice(0, 8) && row.machine === entry.machine
          && row.profileSlug === entry.profileSlug && row.profileLabel === entry.profileLabel && !row.revokedAt)) throw new Error('registration unconfirmed');
        step = 'proxy-add';
        const current = await proxyKeys();
        checkAdmission(current);
        appendAttempted = true;
        await append(key, current);
        step = 'verify';
        if (!(await proxyKeys()).some((value) => sha256(value) === entry.keySha256)) throw new Error('key absent');
        step = 'install';
        installStarted = true; // A failed SSH call cannot prove the remote write did not run.
        try { await ssh(codexCommand(profile.configPath), key); }
        catch (error) { throw new PoolClientKeyError(codexFailure(error)); }
        installed = true;
        if (!restartPrinted) {
          effects.output(`Restart open Codex sessions and the T3 server on ${options.machine} so they read the new key.`);
          restartPrinted = true;
        }
        step = 'rotation';
        if (previous.length) {
          const plan = removalPlan(previous, await proxyKeys());
          for (const { hash } of plan) if (hash) await remove(hash);
          await revokeSelection({ machine: options.machine, profileSlug: profile.id }, plan);
        }
        completed.push(entry);
        listed.push({ ...entry, hashPrefix: entry.keySha256.slice(0, 8) });
        effects.output(`Added Codex ${entry.profileLabel ?? entry.profileSlug} ${entry.keySha256.slice(0, 8)}`);
      } catch (error) {
        const failedAt = step;
        const reason = error instanceof PoolClientKeyError ? error.message : `${failedAt} failed`;
        if (installed) throw new PoolClientKeyError(`${display(entry)}: installed; rotation incomplete: ${reason}`);
        if (installStarted) throw new PoolClientKeyError(`${display(entry)}: install unconfirmed: re-run add; ${reason}`);
        const rollbackFailures = [];
        if (appendAttempted) {
          try { await remove(entry.keySha256); }
          catch (failure) { rollbackFailures.push(failure instanceof PoolClientKeyError ? failure.message : 'proxy removal unconfirmed'); }
        }
        if (registerAttempted && !rollbackFailures.length) {
          try {
            const revoked = await daemon({ revoke: [entry.keySha256] });
            if (revoked.some((row) => row.hashPrefix === entry.keySha256.slice(0, 8) && !row.revokedAt)) throw new Error('revocation unconfirmed');
          } catch { rollbackFailures.push('daemon revocation unconfirmed'); }
        }
        throw new PoolClientKeyError(`${display(entry)}: ${reason}; ${rollbackFailures.length
          ? `rollback incomplete: ${rollbackFailures.join(', ')}` : registerAttempted ? 'rollback complete' : 'no key added'}`);
      }
    }
    return completed;
  } catch (error) {
    // Fetch/SSH errors can embed complete request bodies, stdin and stderr.
    // Never propagate an external error, its cause, or its enumerable fields.
    if (error instanceof PoolClientKeyError || error?.code === CLAUDE_DIRECT_ONLY) throw error;
    throw new PoolClientKeyError(`${step} failed`);
  }
}
