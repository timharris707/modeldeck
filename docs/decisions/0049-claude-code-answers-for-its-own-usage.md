# 0049: ModelDeck asks Claude Code for the usage numbers

- Date: 2026-12-31
- Links: decisions 0014, 0016, 0018, 0020, 0032, [0047](0047-claude-connects-directly.md) (its open question)
- Status: Tim approved it on 2026-12-31, after a test on two subscriptions. In version 1.1.33

## Why

- **ModelDeck opened the saved Claude sign-in.** Up to 1.1.32 it read the sign-in
  Claude Code had saved, sent it to an address Anthropic does not document, and
  named itself Claude Code there. Anthropic's page says developers may not
  "collect, store, or intermediate" these sign-ins (0047 quotes it). The risk was
  on our users' subscriptions, and 0047 left it open.
- **Automatic renewal existed only for that reading.** An idle sign-in runs out,
  and ModelDeck could then read nothing with it. So it ran `claude` with a
  one-word prompt, which used a little of the plan's allowance.

## Decision

ModelDeck starts the person's own Claude Code for one subscription, asks it for
the usage numbers and lets it end. Claude Code uses its own sign-in. ModelDeck
does not open, send or keep that sign-in.

1. **No prompt is sent.** The request is `get_usage`, the numbers behind Claude
   Code's own `/usage` screen.
2. **Claude Code 2.1.352 or newer.** Its changelog gives the reason: "Fixed being
   signed out when another program starts Claude Code and stops it right after its
   first answer, while your login is being renewed". ModelDeck does just that: it
   closes the input as soon as the answer is there. It reads the version before it
   asks and takes the first copy that is new enough, also from the other usual
   folders. If all are older, none is asked: the card keeps its last number and the
   message says to update. If no copy says its version, the first one is asked.
3. **Nothing of the person's own is started:** no settings, hooks, tools or MCP
   servers, the connectors of the claude.ai account included, and no conversation
   is saved. What an organization manages, settings and MCP servers, still applies.
4. **Folder:** the subscription's own profile folder. For a plain `~/.claude`
   ModelDeck sets neither `CLAUDE_CONFIG_DIR` nor
   `CLAUDE_SECURESTORAGE_CONFIG_DIR`. With either one set, Claude Code looks for
   another Keychain item and seems signed out.
5. **How often:** on the schedule at most once every 5 minutes for a
   subscription. After Refresh at most once a minute, or every 15 seconds while it
   fails. At most two subscriptions at a time, and one Claude Code per
   folder: the request and every `claude auth status` wait for each other.
   `modeldeck refresh` asks the running service, so the same holds there.
6. **What counts:** only an answer with Anthropic's own list of limits
   (`limits`). When Claude Code cannot reach Anthropic it answers from its own
   saved copy, up to an hour old, without that list and without saying so.
   Nothing is saved from such an answer, nor from one about a subscription that
   was removed, turned off or given another folder meanwhile.
7. **How it ends:** ModelDeck closes the input and waits. After 60 seconds it asks
   Claude Code to stop. A forced stop in the middle of a renewal could lose the
   sign-in, so that comes only five minutes later. No renewal takes that long, and
   a stuck program would keep its folder busy for good.
8. **Automatic renewal is gone,** with "Renew now" and its switch. Claude Code
   renews its own sign-in when it needs to, also while answering.
9. **`providerUsageReadsEnabled` off** now means that ModelDeck itself uses no
   stored sign-in, so no Codex and no Grok numbers. Claude Code is still asked, for
   the numbers and for who is signed in, but not by the automatic move off the
   proxy. As before, the daily settings check still compares the account ids in
   Codex's sign-in files (MD-L07 in [config-linter.md](../config-linter.md)).
10. **The usage page asks on its own computer.** It shows the accounts in
    `~/.claude-accounts`, which ModelDeck itself does not ask about. Claude Code
    keeps its last answer in the folder's `.claude.json`, with the time and the
    account, whoever asked. The page reads that. When it is older than 8 minutes or
    missing, the page makes the same request there, at most once every 8 minutes for
    a folder, one folder at a time and only while the page is being read. It asks
    nothing on other computers.

ModelDeck still asks macOS whether a saved Claude sign-in exists, without its
content (on Linux: whether the file is there). It still runs `claude auth status`
to check who is signed in. Bringing an existing Claude folder into ModelDeck still
copies that folder, which can include a sign-in file.

## What was measured

On 2026-12-31, with Claude Code 2.1.356 on one Mac, for one subscription in use
and one idle:

- Cost 0, tokens 0. The idle one had no 5-hour window before, and none after.
- Under a second each, about 0.3 seconds of processor time and 70 MB of memory.
- The weekly number, the Fable number and extra usage all come back.
- Claude Code changed files of its own in the profile folder: `.claude.json`, a
  backup of it and one plugin file. One older backup was gone.
- A signed-out folder (2.1.330, 2.1.346 and 2.1.356) answers "no limits
  available", with no error.
- The usage page's own request works from a background job, and Claude Code saves the
  answer in `.claude.json` with the time it was fetched.

## Considered and dropped

**The status line for everyone, plus T3's log lines.** This was the first plan.
Both hand over numbers without a sign-in, but:

- Numbers come only while a subscription is used in a terminal or in T3. The
  Claude app, VS Code's Claude panel and scripts send none, so many cards would
  be old or empty.
- No extra usage, and the Fable number only from T3, unconfirmed.
- An open but idle terminal sends its last number again, and it would be saved as
  new.
- It writes a status line into every Claude folder, also the plain `~/.claude`
  that ModelDeck promised to leave alone.
- T3's logs are T3's own files and can change at any time.

"Capture usage" stays as it is, for people who want a number right after a reply.

**T3's saved answers for the usage page.** T3 makes the same request while it is in
use. But it gives the answer the current time, also when Claude Code answered from
its own copy, so an old number could look new. Claude Code's own file has the real
time and names the account.

**Keeping the token reading as a switch that is off.** Fewer cards could go
without a number. But ModelDeck would still ship the thing this record is meant
to end, and someone would switch it on.

## Limits

- **Anthropic has not approved this.** Its pages do not name this case, and some
  sentences there can be read against it. The risk is smaller than before, not
  zero.
- **Anthropic calls the request experimental:** it "may change or be removed in
  any release without notice". Claude Code's own page also says that a mode that
  does not use the subscription's sign-in will become the default for `claude -p`.
  If either happens, cards keep their last number with its age until ModelDeck is
  updated.
- **The answer does not prove who answered.** Its email comes from
  `.claude.json`, not from the sign-in. Duplicate sign-ins are still found by
  their weekly reset time.
- **A Refresh pressed while a round is running can take two minutes** if a Claude
  Code hangs: it waits for that round and then for its own. The app stops waiting
  after 120 seconds and shows what is there.
- **The answer does not say "asked too often".** The waiting times above are the
  only brake.
- **Two programs can still renew one sign-in at the same moment,** for example
  ModelDeck's request and a terminal, or the usage page's and T3's. Claude Code has
  a lock for this. People have reported lost sign-ins all the same, so ModelDeck
  itself runs one at a time per folder.
- **The version rule covers the request only.** `claude auth status` runs with the
  first `claude` found, also an older one.
- **Older backups of `.claude.json` go sooner.** Claude Code keeps five and drops the
  oldest. Asked every 5 minutes, all five can be from the last half hour. That is
  worked out from its program text (2.1.330), not observed.
- **A stuck Claude Code can stay** if ModelDeck or the usage page stops before the
  five minutes are over. Nothing else ends it. After a restart or a crash ModelDeck
  no longer knows about it, nor when it last asked, so it can start a second one in
  the same folder about a second later.
- **The forced end covers the request only.** A `claude auth status` that does not
  end when told to keeps its folder busy, and the card says so, until it ends or
  ModelDeck restarts.
- **Anthropic does not document the answer saved in `.claude.json`.** If it goes, the
  usage page still has T3's log lines and the terminal's numbers.
- **A network proxy or certificate set only in Claude Code's own settings is not
  used,** because those settings are not loaded. Such a card may get no number.
- **A sign-in can still end.** Then the card asks for a new one, as before.
- **Not tested when this was written:** Team and Enterprise plans, Linux, a newly
  set up Mac, and a subscription Anthropic has cancelled.

## What this replaces

| Record | What no longer holds |
|---|---|
| 0014 | Nothing: ModelDeck renews no sign-in. The alternative it names, 0018, is gone |
| 0016 | Nothing. "ModelDeck never reads a token" had stopped being true for the usage cards, and is true again for Claude |
| 0018 | Automatic renewal. The rule against disguising traffic stands |
| 0020 | All of it: nothing is renewed, so there is nobody to pick |
| 0032 | Nothing. The renewal was the one thing that spent a little allowance |
| 0047 | Its last open question, about the usage cards |

`autoRenewEnabled` is still accepted for one release and does nothing, so 1.1.32
finds the person's choice again after a rollback.

## Tripwires

In `test/claude-usage-ask.test.mjs`, unless another file is named:

- **The sign-in:** `claude-sign-ins-stay-closed` (no source line reads a Claude
  sign-in or calls Anthropic with it), `plain-home-gets-neither-folder-variable`,
  `a-renewal-is-not-cut-off`, `one-claude-per-folder`,
  `a-stuck-claude-frees-its-folder`, `a-stopped-service-asks-nobody-new`.
- **The version:** `the-floor-holds-from-the-start` and
  `an-old-copy-does-not-hide-the-new-one`.
- **The numbers:** `no-limits-is-not-a-reading`, `no-limits-saves-nothing`,
  `an-answer-keeps-its-account`, `a-sign-in-during-a-round-stays`,
  `a-changed-account-is-not-asked-in-its-old-folder`.
- **How often:** `two-refreshes-in-5-minutes-ask-once`, `a-refresh-is-not-lost`,
  `codex-does-not-wait-for-claude`, and `refresh-asks-the-running-service` in
  `test/signin-cli.test.mjs`.
- **The setting off** (`test/provider-usage-reads-off.test.mjs`):
  `provider-usage-reads-off` (a refresh or Verify uses no Codex or Grok sign-in) and
  `claude-is-checked-with-reads-off`.
- **The usage page** (`tools/`): `saved-answer-keeps-its-account`,
  `saved-answer-history-keeps-the-jump`,
  `confirmed-fable-wins`, `idle-accounts-stay-current`, `one-ask-per-eight-minutes`,
  `only-this-computer-is-asked`.
- **The app** (`UsageAskTests.swift`): `claude-card-age` and `no-reading-says-why`.
