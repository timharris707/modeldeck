# 0047 — Claude connects directly, never through a proxy

- Date: 2026-12-29
- Links: Anthropic's [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance), decisions 0002, 0005, 0006, 0008, 0011, 0024, 0036, 0039 (proxy and CLIs), 0040, 0044, 0045, 0046
- Status: Tim approved the plan on 2026-12-29. Version 1.1.31 moves Claude; the next version removes the built-in proxy
- Carried on by [0048](0048-no-built-in-proxy.md) (2026-12-29): the built-in proxy is gone. Decision 3, "Proof of sign-in", the exception to 0006 and the tripwires `claude-no-pool-key` and `claude-has-no-weight` are history

## Why

Anthropic's page, read on 2026-12-29:

> Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete through Anthropic's own flow.

The same page allows "an end user … signing in to the unmodified Claude Code
binary with their own Claude subscription". It also says Anthropic may enforce
the rule without notice, so the risk was on our users' own subscriptions.

ModelDeck's proxy did what the first sentence forbids. It held Claude sign-ins
and sent Claude Code's requests through them.

## Decision

1. ModelDeck puts no Claude subscription behind a proxy, on this machine or
   another. Every request that used to answers HTTP 409, code
   `claude-direct-only`: "ModelDeck no longer adds Claude to a proxy. Claude
   connects directly."
2. Subscriptions that an earlier version routed are moved by themselves, once
   each, after their own sign-in is shown to work. There is no waiting period.
3. Codex behind the proxy keeps working for now. The built-in proxy goes in the
   next version.

People lose three things: spreading Claude work over several subscriptions as
if they were one, exact per-request counts for new Claude work, and the routing
weights on Claude cards. They keep separate subscriptions, one-click switching,
the usage cards and all past history.

## Which settings are ours

A profile is moved only when all of this is true. Anything else is left alone.

- `ANTHROPIC_BASE_URL` is exactly the proxy address this install uses, or
  exactly `http://127.0.0.1:8317`.
- `apiKeyHelper` is exactly the string we recorded for this subscription, the
  one shared string older versions wrote, or the string ModelDeck builds for a
  profile's own key. The last can name another id: a subscription that was
  removed and added again has a new one.
- The person has no `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` of their own
  in the same settings.

These are whole-string matches, never patterns. A pattern would also take out a
company gateway or a proxy the person set up by hand. For another address on
this Mac, the daemon names the settings that only the person can take out, such
as a key of their own. The app offers "Connect directly" when there are none.

A subscription is moved once. If the old values are back after the move, the
person put them there, unless an older ModelDeck wrote them again later. For a
folder that was removed from the list, also when it is added again, the finished
copy (below) is the record of the move.

## The direct form, and why it is not a plain delete

The move writes `ANTHROPIC_BASE_URL` = `https://api.anthropic.com`,
`ANTHROPIC_API_KEY` = `""` and `ANTHROPIC_AUTH_TOKEN` = `""`, and removes
`apiKeyHelper`. Nothing else in the file changes.

Deleting our two values looks simpler, and it breaks sessions that are open at
that moment. Measured with Claude Code 2.1.356 against local stand-ins, with
made-up keys and no internet:

| Settings change under an open session | It used our key setting | Its shell exports our key as `ANTHROPIC_API_KEY` | A tool gave it our address, and our key as `ANTHROPIC_AUTH_TOKEN` (T3 set up by hand) |
|---|---|---|---|
| Delete both values | Breaks, and sends the person's own token to port 8317 | Keeps using the proxy | Keeps using the proxy |
| Address set to Anthropic, key setting removed | Moves over, works | Breaks: the proxy key goes to Anthropic, 401 | Breaks the same way |
| The same, and `ANTHROPIC_API_KEY` set to `""` | Moves over, works | Moves over, works | Breaks the same way |
| The same, and `ANTHROPIC_AUTH_TOKEN` set to `""` | Moves over, works | Moves over, works | Moves over, works |

A new `claude` started from such a window or tool after the move also works with
the last form. Anthropic's environment variable page gives the empty string as
"not set" and `api.anthropic.com` as the normal host.

Once the Mac has restarted after the last move on it, no session from before
that is running. The next pass then takes the three values out again, once per
move and only if they are still exactly ours. It waits while any other
subscription on the Mac still points at a local address, and while the shell
file still hands out the proxy key: new terminals then carry the key, and the
empty values keep it out of the moved ones.

One kind of window does come back after a restart: VS Code and Cursor reopen
their terminals with the environment they had, our key included. The shell file
therefore takes a key ModelDeck set out of a window whose profile has no key
setting any more. It leaves the shells of a running session alone.

Before the first change, ModelDeck saves the settings file as it was in
`claude-settings-before-direct/` in its data folder, readable by the owner only.
The copy gets its final name when the change is done, so it also shows that the
folder was moved. It stays when the subscription is removed. A later move of the
same folder keeps the first copy under its date.

## Sessions that are not in a pinned terminal

Our key setting signed in every session, whichever sign-in it looked at. A
session started from the Dock, bash or fish has no `CLAUDE_CONFIG_DIR`, so after
the move it would look at the plain Keychain item: none, or another person's.
Switching has always told macOS (`launchctl setenv`) which profile such apps
should use, but macOS forgets that at a restart. ModelDeck now says it again
when the active profile is moved, and at every start on a Mac where it was. An
app that was open before has to be opened again once.

It says it with `CLAUDE_CONFIG_DIR` alone. Older versions also set
`CLAUDE_SECURESTORAGE_CONFIG_DIR`, there and in the shell file. Claude Code signs
in by that one when it is set and by the folder when it is not (measured on five
versions, 2.1.216 to 2.1.356; the table is in `docs/CLAUDE_IDENTITY.md`). An app
or command that names another profile's folder would then run on the active
subscription's sign-in. Our key setting used to hide that. ModelDeck clears the
old second value; `claude` processes it starts itself still get both.

A terminal app inherits the folder too, and the shell file leaves a window alone
when its profile is already set, so zsh windows would miss a later switch.
ModelDeck now also sets `MODELDECK_LAUNCHD_CLAUDE_PIN` to the same path. When it
matches, the profile came from macOS and was not chosen for that window, so a new
zsh window takes the active one. A session's own shells are left alone. bash and
fish do not read the shell file: after a switch, their terminal app has to be
opened again.

## Proof of sign-in

**Only 1.1.31 works this way.** Later versions have no proxy to wait on, so they
ask one thing before moving a subscription: is somebody else signed in there? A
clearly different email holds it back, and so does a `claude` that gives no
answer. Anything else moves, also when nobody is signed in or the sign-in has
expired. Of two subscriptions on one sign-in, the one it belongs to moves.
Removing a subscription moves its folder without asking, the active one too. So
does one that is turned off in ModelDeck: nobody can sign in to it, so it would
wait for good ([0048](0048-no-built-in-proxy.md)). The rest of this section is history.

`claude auth status` says "logged in" for a made-up token, so it proves nothing
about whether a sign-in works. The proof is that Anthropic just accepted the
subscription's own token for a usage read, even if the answer has no usage
windows. That costs no allowance. `claude auth status` is then used only to
compare emails.

- A clearly different email blocks the move, and the card says so. So does a
  `claude` that says nobody is signed in.
- A network problem, another unclear usage answer, or a `claude --version` or
  `claude auth status` that fails is no verdict. ModelDeck tries again at the
  next refresh. Without `claude` on the Mac, the usage read decides alone.
- A subscription that is signed out waits. Its card asks for a sign-in, and the
  move follows by itself. Until then it works as it did before.
- Two subscriptions on the same sign-in both wait. The deck already asks to put
  that right, and moving both would run one on the other's account.
- Some cases cannot be read that way: ModelDeck is told not to read stored
  sign-ins, the subscription is turned off in ModelDeck, or its folder is one
  ModelDeck made and no longer lists, or keeps in the older place. There a saved
  sign-in is enough. A credentials file alone is not one: it can hold nothing but
  tool connections, so `claude auth status`, or the Keychain item, has to agree.
  On Linux with stored sign-ins off limits neither can be asked, and there the
  file alone counts: it is all that setting leaves to look at.
- The folder `~/.claude` leads to is what `claude` runs on, so there a saved
  sign-in is not enough while stored sign-ins may be read. It has to read its own
  usage first, also when its subscription is turned off or was just removed. The
  reading is not kept. No account names a removed one, so there is no email to
  compare, and a sign-in that works is enough whoever it belongs to.
- Two answers are no verdict for the active folder when its subscription is turned
  off or removed, and the saved sign-in decides: macOS refuses the read, or, for a
  removed one, its token ran out. Claude Code renews such a token when it starts,
  and ModelDeck renews it only for a subscription in the list. A removed one whose
  sign-in Anthropic revoked therefore stays on the proxy only until that token
  runs out. Then nothing tells it from an idle one, so it moves, and `claude` asks
  for a sign-in. The alternative was a folder that waits for good, with nothing in
  the app to say so, on a proxy the next version removes.
- Removing a subscription moves its folder without a check, because nothing in
  the app would ask for its sign-in later. The active one is the exception:
  `claude` still runs on it, so it moves only when its own sign-in works.

## One narrow exception to 0006

0006 says ModelDeck never writes the proxy's sign-in files. ModelDeck may now
delete one: a Claude sign-in left in the folder of the proxy ModelDeck itself
runs. The person clicks one named file, reads that it will be gone for good and
that ModelDeck keeps no other copy, and confirms. It is refused while a Claude
subscription ModelDeck lists, or the profile `~/.claude` leads to, still uses an
address on this Mac. The same profiles keep ModelDeck's proxy starting. A
leftover folder of a subscription removed earlier counts for neither, because
nothing in the app can connect it. A delete is also refused when the sign-in
folder or the proxy's folder is a link, or when any program on the port is not
ModelDeck's own copy. For a proxy the person runs, ModelDeck only names the
files. It deletes nothing without that click, and it never creates or changes a
sign-in file.

## What the next version removes, and what it must keep

It removes the built-in proxy and its settings, the forwarder for a pool on
another computer and its key restore step, the rule that still gives the shell
file and `modeldeck launch` a proxy key for a profile that has not moved yet,
and the operator scripts and runbook for a pool host. Those still mention Claude
until then.

It keeps these, because people skip versions:

- the move itself (`src/claude-direct.mjs`), with the old key strings and the
  recorded one (`src/client-key-helper.mjs`) and the default proxy address;
- the lines that take the proxy key out of the shell file;
- the code that reads another machine's usage page. It shares names with the
  pool code and has nothing to do with a proxy;
- the README's steps for removing what older versions left in the Keychain.

## What this replaces

| Record | What no longer holds |
|---|---|
| 0002, 0005 | A bundled proxy as the default way to measure usage. The bundle goes in the next version |
| 0006 | "Never" writes sign-in files: one exception, above |
| 0008, 0011 | The offer to take over a proxy, and the question at first launch. Neither is asked any more |
| 0024 | Weights on Claude cards. Codex cards keep theirs |
| 0036 | "Claude first" (D5) and keys for Claude profiles. The old shared key is still never deleted by ModelDeck (D6) |
| 0039 (proxy and CLIs) | Claude Code and the proxy as a tested pair. The rule stays for Codex |
| 0040 | Pool sign-in for Claude. It stays for Codex |
| 0044 | Item 3, routing weights for Claude. The rest stands |
| 0045 | Keys for Claude on other machines, and one key per machine. Codex keys stay |
| 0046 | The proxy key as one of the Linux secrets. The mutation token stays |

Up to 1.1.32 the usage cards still opened the stored Claude sign-in to ask
Anthropic for the percentages. This record does not settle that.
[0049](0049-claude-code-answers-for-its-own-usage.md) does: ModelDeck asks Claude
Code instead.

## Tripwires

- `test/claude-never-through-proxy.test.mjs`: nothing we ship can start a Claude
  sign-in through the proxy, write a proxy address or key into a Claude profile,
  put the proxy key into the shell file for a moved one, or accept the old
  requests.
- `test/claude-move-off-proxy.test.mjs`: the exact match, the copy, one move per
  subscription, an update that stops halfway, what is tidied and when, and which
  profile apps outside a pinned terminal are pointed at.
- `claude-no-pool-key`: neither the key tool nor the daemon adds a key for
  Claude, T3 or a whole machine.
- `claude-has-no-weight`: the usage page sends no weight for a Claude card.
- `claude-direct-no-findings`: the settings checker says nothing about the
  direct form.
