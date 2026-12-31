# Domain glossary

_Seeded 2026-08-17 at the control-plane grilling close (first record); maintained
per the domain-memory binding in docs/agents/team-workflow.md._

- **receipts** — ModelDeck's product identity (0033): measured evidence of
  subscription burn — what was spent, on what, and by which account — as opposed
  to estimates, coaching, or provider dashboards. Receipts are corpus grade,
  per turn from the harness's own records. Past ones can also be wire grade.
- **corpus grade** — insight computed from the ingested session corpus
  (Claude transcripts, codex rollouts). Needs no setup, and the only grade for
  new work since decision 0048. Both providers carry per-turn token splits.
  Limit: no record of each request, so no costs.
- **wire grade** — history. Each request as the proxy measured it
  (`request_usage`), failures and rate limits included. ModelDeck has no proxy
  (decision 0048), so no new ones arrive. Past records stay in the database. The
  dashboard shows only the burn receipts made from them.
- **pool depth** — history. Features that needed several accounts behind the
  proxy (routing, rebalancing). Ended by decision 0048.
- **pool** — all your subscriptions of one provider counted together, as in the
  deck's totals and health. No longer a proxy's group of accounts.
- **usage page** — the page `tools/phone-deck` serves. ModelDeck on another
  computer can show its numbers. Old names in the code: `poolHub`, role `remote`.
- **direct** — Claude Code talks to Anthropic with the subscription's own
  sign-in, with no proxy between them. The only way ModelDeck sets a subscription
  up, Codex too.
- **burn pathology** — a deterministic, receipt-detectable pattern of avoidable
  quota burn with a one-line fix: cold-cache churn, context bloat, retry storms,
  swarm bursts, the >272K long-context multiplier.
- **diagnostician** — the Receipts v1 surface that names a user's burn
  pathologies from their own data and states the fix; takes no side between
  "you changed" and "the provider changed" — it shows receipts.
