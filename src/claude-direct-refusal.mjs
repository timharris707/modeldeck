// Claude never goes through ModelDeck's proxy again (decision 0047). Every
// request that used to put it there answers with this one refusal.
export const CLAUDE_DIRECT_ONLY = 'claude-direct-only';

export function claudeDirectOnlyError() {
  return Object.assign(new Error('ModelDeck no longer adds Claude to a proxy. Claude connects directly.'), {
    code: CLAUDE_DIRECT_ONLY,
    statusCode: 409,
  });
}
