// The `apiKeyHelper` strings older ModelDeck versions wrote into a Claude
// profile's settings.json. Nothing writes or runs one any more (decision
// 0047); the move off the proxy needs them to tell ModelDeck's own key setting
// from a person's, so they must stay exactly as they were.
//
// Each names one macOS Keychain item: the shared `cli-proxy-api-client`, or a
// profile's own `cli-proxy-api-client.<account id>`. `assertClientKeySlug`
// restricts that id to `[a-z0-9-]`, so nothing else reaches a command string.
//
// Off macOS (#808) the shared one is a file, `pool-client-key` in the secrets
// directory, and there are no per-profile ones.
import path from 'node:path';
import { SECRETS_DIR } from './paths.mjs';

/// The shared item. The dot-prefixed per-profile names cannot collide with it.
export const LEGACY_CLIENT_KEY_SERVICE = 'cli-proxy-api-client';
export const CLIENT_KEY_SERVICE_PREFIX = `${LEGACY_CLIENT_KEY_SERVICE}.`;

const CLIENT_KEY_SLUG_PATTERN = /^[a-z0-9-]+$/;
const CLIENT_KEY_SLUG_MAX_LENGTH = 128;

function assertClientKeySlug(slug) {
  if (typeof slug !== 'string' || !slug || slug.length > CLIENT_KEY_SLUG_MAX_LENGTH
    || !CLIENT_KEY_SLUG_PATTERN.test(slug)) {
    throw new Error('client key profile slug must match [a-z0-9-] and be non-empty');
  }
  return slug;
}

export function clientKeyService(slug) {
  return `${CLIENT_KEY_SERVICE_PREFIX}${assertClientKeySlug(slug)}`;
}

/// Every service name that may reach a generated command string: the legacy
/// shared item, or one well-formed per-profile item. Anything else throws
/// rather than being quoted — the writers have no reason to emit a name
/// ModelDeck did not derive, and a throw is louder than an escape.
export function assertClientKeyService(service) {
  if (service === LEGACY_CLIENT_KEY_SERVICE) return service;
  if (typeof service === 'string' && service.startsWith(CLIENT_KEY_SERVICE_PREFIX)) {
    assertClientKeySlug(service.slice(CLIENT_KEY_SERVICE_PREFIX.length));
    return service;
  }
  throw new Error('client key Keychain service name is not a ModelDeck client-key service');
}

export const POOL_CLIENT_KEY_FILE = 'pool-client-key';

function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/// Off macOS: the key file a service maps to. Only the legacy service has one.
export function clientKeyFile(service, { secretsDir = SECRETS_DIR } = {}) {
  if (assertClientKeyService(service) !== LEGACY_CLIENT_KEY_SERVICE) {
    throw new Error('per-profile client keys are macOS-only; this machine uses its one pool-client-key file');
  }
  return path.join(secretsDir, POOL_CLIENT_KEY_FILE);
}

/// The shell command that prints a client key: the Keychain on macOS, the
/// key file elsewhere. Used as the Claude `apiKeyHelper`. Off macOS it prints
/// the file only if it and its folder are not symlinks, are ours and have no
/// group or other bits (special bits allowed, as readSecretFile), with
/// absolute tools, never a PATH lookup (#813 reviews).
export function clientKeyHelperCommand(service, { platform = process.platform, secretsDir } = {}) {
  if (platform !== 'darwin') {
    const keyFile = clientKeyFile(service, { secretsDir });
    const ownerOnly = (target) => `[ ! -L ${target} ] && case "$(/usr/bin/stat -c %u:%a -- ${target})" in "$(/usr/bin/id -u)":[1-7]00|"$(/usr/bin/id -u)":[1-7][1-7]00) true ;; *) false ;; esac`;
    const file = shellQuote(keyFile);
    return `${ownerOnly(shellQuote(path.dirname(keyFile)))} && ${ownerOnly(file)} && /bin/cat -- ${file}`;
  }
  return `security find-generic-password -s ${assertClientKeyService(service)} -w`;
}

/// The exact string every ModelDeck release before #522 wrote into
/// `settings.json` on macOS, or this machine's key-file helper elsewhere. It
/// is a CONSTANT, not a pattern — see `isOwnClaudeHelper` (claude-direct.mjs).
export const LEGACY_CLIENT_KEY_HELPER = clientKeyHelperCommand(LEGACY_CLIENT_KEY_SERVICE);
