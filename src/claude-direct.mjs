// Moving a Claude profile off the proxy (decision 0047): what counts as
// ModelDeck's own routing in a settings.json, and the two edits made to it.
// Pure functions over parsed settings; the service does the file work.
import { LEGACY_CLIENT_KEY_HELPER, clientKeyHelperCommand } from './client-key-helper.mjs';

export const ANTHROPIC_DIRECT_URL = 'https://api.anthropic.com';
const CREDENTIAL_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
export const OTHER_CREDENTIAL_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS'];

// JSON numbers are not all exactly representable as JavaScript Numbers. A
// settings rewrite must preserve every untouched value, including large
// integers, -0, and deliberately formatted exponents. Node >=24 supplies the
// source token to the reviver and JSON.rawJSON lets stringify emit it without
// rounding; other JSON values retain their normal parsed semantics.
function parseJsonPreservingNumberValues(raw) {
  return JSON.parse(raw, (_key, value, context) => (
    typeof value === 'number' && typeof context?.source === 'string'
      ? JSON.rawJSON(context.source)
      : value
  ));
}

function isJsonObject(value) {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && !(typeof JSON.isRawJSON === 'function' && JSON.isRawJSON(value));
}

/// Parsed settings, or null when the text is not a settings document that
/// can be edited without guessing.
export function parseClaudeSettings(raw) {
  let settings;
  try { settings = parseJsonPreservingNumberValues(raw); } catch { return null; }
  if (!isJsonObject(settings)) return null;
  if (Object.hasOwn(settings, 'env') && !isJsonObject(settings.env)) return null;
  return settings;
}

const LOOPBACK_HOST = /^(?:(?:.+\.)?localhost|127(?:\.\d+){3}|0\.0\.0\.0|::1?|::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4})$/;

export function isLoopbackUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  let parsed;
  try { parsed = new URL(value.trim()); } catch { return false; }
  return LOOPBACK_HOST.test(parsed.hostname.replace(/^\[|\]$/g, ''));
}

/// Whether ModelDeck wrote this apiKeyHelper: the string it recorded for the
/// account, the shared one, or the one it generates for a profile's own key.
/// The last covers a stop between the settings write and the record, and a
/// folder whose subscription was removed or added again. Whole strings only.
export function isOwnClaudeHelper(account, helper) {
  if (typeof helper !== 'string' || !helper.trim()) return false;
  if (helper === LEGACY_CLIENT_KEY_HELPER || helper === account?.metadata?.clientKeyHelper?.helper) return true;
  const service = helper.match(/cli-proxy-api-client\.[a-z0-9-]+/)?.[0];
  try { return Boolean(service) && clientKeyHelperCommand(service) === helper; } catch { return false; }
}

// A key setting that is missing or blank gives Claude Code nothing.
const isBlankHelper = (helper) => helper == null || (typeof helper === 'string' && !helper.trim());

/// A key setting ModelDeck cannot have written.
export function isPersonsClaudeHelper(account, helper) {
  return !isBlankHelper(helper) && !isOwnClaudeHelper(account, helper);
}

/// Nothing in these settings supplies a key, so Claude Code sends the person's
/// own Claude sign-in to whatever address they name.
function claudeSendsStoredSignIn(settings) {
  return isBlankHelper(settings.apiKeyHelper) && !claudeCredentialKeys(settings).length
    && !OTHER_CREDENTIAL_KEYS.some((key) => settings.env?.[key]);
}

/// Where a profile's settings send Claude:
///   'ours'   ModelDeck's exact address, with ModelDeck's exact key setting or
///            with nothing that supplies a key. Older versions gave the second
///            kind its key through the shell file;
///   'direct' exactly what the move writes;
///   'local'  another setup that points at this Mac: the person's own;
///   'none'   anything else, including a company gateway.
/// A credential in the settings env is the person's own setup, never ours.
export function claudeRoute(settings, { account, proxyBaseUrls }) {
  const env = settings.env ?? {};
  const address = env.ANTHROPIC_BASE_URL;
  if (address === ANTHROPIC_DIRECT_URL && CREDENTIAL_KEYS.every((key) => env[key] === '')
    && !Object.hasOwn(settings, 'apiKeyHelper')) return 'direct';
  const keyWasOurs = claudeSendsStoredSignIn(settings)
    || (isOwnClaudeHelper(account, settings.apiKeyHelper) && !claudeCredentialKeys(settings).length);
  if (proxyBaseUrls.includes(address) && keyWasOurs) return 'ours';
  return isLoopbackUrl(address) ? 'local' : 'none';
}

/// The credentials a person put in their own settings env. An empty string
/// is Claude Code's "unset", so it is not one.
export function claudeCredentialKeys(settings) {
  const env = settings?.env ?? {};
  return CREDENTIAL_KEYS.filter((key) => Object.hasOwn(env, key) && env[key] !== '');
}

/// Points the profile at Anthropic. Not a plain delete: a running session
/// drops a removed apiKeyHelper at once but keeps a removed address, so it
/// would send the person's own sign-in to the local port. A changed address
/// does reach it. The two empty values do the same for whatever was started
/// with the proxy key in its environment: ModelDeck's terminal windows carry
/// it as the key, tools set up by hand (T3 Code) as the token. Without them
/// that key would go to Anthropic and be refused.
export function toDirectClaudeSettings(settings) {
  const next = { ...settings };
  delete next.apiKeyHelper;
  next.env = { ...settings.env, ANTHROPIC_BASE_URL: ANTHROPIC_DIRECT_URL, ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '' };
  return next;
}

/// Takes those three values out again once nothing from before the move can
/// be running. Only for settings `claudeRoute` calls 'direct'.
export function withoutDirectClaudeSettings(settings) {
  const next = { ...settings, env: { ...settings.env } };
  for (const key of ['ANTHROPIC_BASE_URL', ...CREDENTIAL_KEYS]) delete next.env[key];
  if (!Object.keys(next.env).length) delete next.env;
  return next;
}
