# 0048: ModelDeck has no proxy

- Date: 2026-12-29
- Links: decision 0047 (Claude connects directly), [After the proxy](../after-the-proxy.md)
- Status: Tim approved it on 2026-12-29. In the version after 1.1.31

## Why

- **Anthropic does not allow it.** No other app may send requests through a
  Claude subscription or hold its sign-in. 0047 quotes the page. 1.1.31 took
  Claude off the proxy and left it for Codex only.
- **For ChatGPT it was a risk too.** A pool can send traffic through a
  subscription that its plan does not allow, and OpenAI can close the account.
- **It was a large part of the code.** The app, daemon, tools and scripts went
  from about 89,100 lines to 71,200 without it, tests not counted.

## Decision

ModelDeck does not include, download, start, stop, sign in to, manage or read a
proxy. Every subscription connects directly, with its own sign-in. A person can
still run a CLIProxyAPI of their own; ModelDeck does not touch or watch it.

Gone: the bundled program and its build, the Managed proxy settings, taking over
a proxy, pool sign-in and sign-in repair, routing weights, keys for other
computers, the forwarder, the weight job, reading the usage queue, the settings
checks MD-L13, MD-L14 and MD-L17, and costs in the usage dashboard.

## The Claude move now

0047's move stays for people who skip 1.1.31. There is no working proxy left to
wait on, so the rule is shorter:

- A **clearly different email** holds a profile back: not the subscription's own,
  or, if none is saved, another subscription's. Its card says who is signed in.
  A profile that names an email in its own files gets that one saved first, so
  it moves, and the deck's duplicate-login warning shows the shared sign-in.
- **No answer** from `claude auth status` holds it back until the next refresh.
- **Everything else moves**, also when nobody is signed in or the sign-in has
  expired, or `claude` may not or cannot be asked. The card asks for a sign-in
  when one is needed.
- A subscription that is **turned off or removed** moves without asking. Nothing
  in the app could ask for its sign-in later, so it would wait for good.

The move reads no usage and opens no stored sign-in. The record it keeps is the
one 1.1.31 keeps. The shell file and `modeldeck launch` hand out no proxy key;
they only clear an old one.

## What stays, and why

| What | Why |
|---|---|
| The reader of another computer's usage page, with its settings `proxyRole` and `poolHubUrl` | It has nothing to do with a proxy, only old names. Renaming them would break saved settings |
| The Claude move, and the 409 `claude-direct-only` on the two old requests | People skip versions, and older apps can still ask |
| `CLIPROXY_BASE_URL` and the old key strings | Only to recognise old settings. Nothing connects to that address |
| Every table and row, and the import of old usage files | History. Request rows are no longer deleted after 400 days, because no new ones arrive. `GET /api/usage/summary` still reads them; the dashboard does not |
| The last stored fit of the usage estimate | It says how much each kind of token counts, and the dashboard uses it for each project's share. Only the proxy's records could renew it, so it stays as it is, and `npm run usage:estimate:refit` is gone. Where there is no good enough fit, every token counts the same |
| `usageQueueConsumerEnabled` as a setting nothing uses | After a rollback, 1.1.31 must still be able to save its settings |
| `install-systemd-unit.sh --uninstall` for the forwarder and the weight job | Someone on Linux may still have them |

ModelDeck deletes nothing of the proxy's: not its folder, its sign-ins or its
keys. [After the proxy](../after-the-proxy.md) says whose each one is, how to
delete it and what is lost.

## What was accepted

- **No more costs.** Only the proxy's records gave the dashboard its costs and
  the daily chart's split by model. Both are gone for everyone, at once: the
  dashboard goes back 30 days, so a view of past costs would be empty a month
  after the update, and wrong around the day the records stop. Failed requests
  and rate limits are no longer recorded either. Burn receipts already stored
  about them still show while they are in range. The rows stay in the database.
  One other source exists that the dashboard does not read: the receiver for
  Claude Code's own telemetry (`otelReceiverEnabled`, off by default) stores
  tokens and cost per Claude request.
- **Codex needs the person.** ModelDeck does not edit Codex's settings. Codex
  stops working through the proxy once the old copy stops, and cannot continue
  conversations started through it after its settings table is deleted.
- **The old copy runs until the computer restarts,** with the sign-ins in its
  folder. The new app does not stop a program it did not start.
- **A rollback to 1.1.31 can start its proxy again,** on the same folder. So can
  a 1.1.31 app that runs with a newer daemon.

## What this replaces

| Record | What no longer holds |
|---|---|
| 0002, 0007 to 0013, 0039 (proxy and CLIs), 0040, 0045 | All of it |
| 0005 | The third tier, measured by a proxy |
| 0006 | Managing a proxy, and the one delete 0047 allowed. ModelDeck still never writes a proxy's sign-in files, and now never deletes one |
| 0019 | API prices next to the percentages. The dashboard shows no dollars |
| 0024 | Weights on cards. No card has one |
| 0033 | The two steps that needed a proxy: wire grade and pool features |
| 0034 | Proxy data as a source. The rule against reading live sessions stands |
| 0035 | Grok through the proxy. Grok's card stays |
| 0036 | New keys. ModelDeck still never deletes the old shared key (D6), and past rows keep their labels (D4) |
| 0044 | Item 3, routing weights, and the check in `rebalance-weights.py` |
| 0046 | The proxy key as a Linux secret. The mutation token stays |
| 0047 | Decision 3, "Proof of sign-in", the narrow exception to 0006, and two of its tripwires |

## Tripwires

- `test/no-built-in-proxy.test.mjs`: `no-proxy-code` (no source file can start,
  manage or reach a proxy), `no-proxy-routes`, `custom-proxy-address` (an old
  proxy on another port is still recognised) and
  `proxy-folder-and-history-untouched`.
- `app-starts-no-proxy` and `no-proxy-pool` in the Mac app's tests, and
  `no-bundled-proxy` for the release scripts.
- `test/claude-move-off-proxy.test.mjs` and
  `test/claude-never-through-proxy.test.mjs`: the move, and no way back.
- `no-pool-on-the-page`, `old-pool-block-ignored` and `page-tags-never-change`:
  the usage page works with 1.1.31 on either side.
- `no-costs-on-the-page`: stored request rows bring no cost back to the
  dashboard, and stay stored. `request-usage-is-kept`: nothing deletes them.
- `tests-stay-off-live-ports`: a test that reaches for port 3867, 3871 or 8317
  fails. This holds in the `npm test` process itself, not in programs a test
  starts, nor in the Swift tests.
- `test/after-the-proxy.test.mjs`: every delete on that page says first what is
  lost.
