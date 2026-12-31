// Issue #836: one-way tags that pair an account on this Mac with the same
// subscription on another computer's usage page, without sending the identity.
// The page and the daemon both import this, so they always agree. The words
// hashed in are fixed: a page or a daemon of another version uses them too.
import { createHash } from 'node:crypto';

export const POOL_MEMBER_TAG_LENGTH = 24;

function claudeTag(identity) {
  const value = typeof identity === 'string' ? identity.trim().toLowerCase() : '';
  if (!value) return null;
  return createHash('sha256')
    .update(`modeldeck-pool-member-v1\nclaude\n${value}`)
    .digest('hex')
    .slice(0, POOL_MEMBER_TAG_LENGTH);
}

/// Issue #836: the tags a Claude account's usage travels under from the usage
/// page to a remote Mac: its email and its Claude account id, each one-way.
/// A Mac that never learned one of them still matches on the other.
export function claudeUsageTags(identity, accountUuid, teamOrganizationUuid = null) {
  // #859: a Team seat shares the person's email and account id; its only tag
  // carries the organization, so no personal-plan account ever matches it.
  if (teamOrganizationUuid) {
    return typeof accountUuid === 'string' && accountUuid.trim()
      ? [claudeTag(`uuid:${accountUuid}|org:${teamOrganizationUuid}`)].filter(Boolean) : [];
  }
  const tags = [claudeTag(identity)];
  if (typeof accountUuid === 'string' && accountUuid.trim()) tags.push(claudeTag(`uuid:${accountUuid}`));
  return tags.filter(Boolean);
}

/// Issue #871: a stable id for a usage-page card that is no ModelDeck account
/// (a Codex home read from its session files), made from its display name.
export function planCardTag(provider, name) {
  return createHash('sha256').update(`modeldeck-plan-card-v1\n${provider}\n${name}`).digest('hex').slice(0, POOL_MEMBER_TAG_LENGTH);
}
