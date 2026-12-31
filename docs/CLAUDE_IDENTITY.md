# Claude identity switching

ModelDeck switches two separate pieces of Claude state. The `~/.claude`
symlink selects the profile home. On env-keyed Claude Code releases,
`CLAUDE_SECURESTORAGE_CONFIG_DIR` tells Claude Code to select the Keychain
entry scoped to that profile's real path. Claude Code itself creates and
manages those entries. ModelDeck never writes one and never renews a token
itself.

It does not open them either. It asks macOS whether an entry exists, without its
content (else whether `.credentials.json` is in the profile). For the usage
numbers it starts the person's own `claude` with that profile's folder and sends
the request `get_usage`, no prompt (decision 0049). Claude Code answers with its
own sign-in and may renew it while doing so. Two programs renewing one sign-in can
lose it, so the service takes turns in a folder: this request and every
`claude auth status` wait for each other. Bringing an existing Claude folder into
ModelDeck copies that folder on the same Mac, which can include a sign-in file.

A plain `~/.claude` that ModelDeck does not manage is asked with neither
`CLAUDE_CONFIG_DIR` nor `CLAUDE_SECURESTORAGE_CONFIG_DIR` set. With either one,
even set to `~/.claude`, Claude Code looks for another Keychain entry and seems
signed out.

ModelDeck sets Claude up with the profile's own sign-in and nothing else: no
proxy address and no proxy key (decision 0047). A profile an older version routed
is moved by itself. Only two things hold it back: a clearly different email in its
sign-in, or a `claude` that gives no answer about it (decision 0048). The card
says which.

## The historical 2.1.216 credential transition (issues #99 and #300)

Claude Code 2.1.216 changed credential scoping: `claude /login` writes the
credential to the Keychain service derived from the **resolved (realpath)
`~/.claude`** — `CLAUDE_CONFIG_DIR` and `CLAUDE_SECURESTORAGE_CONFIG_DIR`
no longer steer where the credential lands. Config writes (`.claude.json`)
still respect `CLAUDE_CONFIG_DIR`, so an env-scoped login on such a version
splits its own brain: the target profile's `.claude.json` claims the new
identity while the token actually overwrote the ACTIVE profile's credential
slot (the issue #65 blind spot, now a guaranteed outcome).

Claude Code later reverted that resolved-home behavior somewhere in the
2.1.217–2.1.224 range, so current releases accept env-keyed logins again.
There is no dependable version-only boundary for the revert. ModelDeck keeps
the historical 2.1.216 activation gate as a conservative compatibility
choice instead of guessing which intermediate builds are affected.

Consequences on affected builds, verified live on 2026-07-21:

- The old per-profile sign-in guidance (`CLAUDE_CONFIG_DIR=<profile> claude
  auth login`) is **broken** — it silently cross-wires
  accounts. Do not use it there.
- The conservative steering mechanism is the real `~/.claude` flip:
  **activate the target account in ModelDeck first** (the symlink then
  resolves to its profile), run a plain `claude /login`, and verify the
  identity **while the target is still active**. Only then optionally
  re-activate the previous account.
- A fake-HOME variant (`HOME=<scratch>` with `.claude` symlinked at the
  profile) does **not** work: claude treats it as a fresh unauthenticated
  install and resets the profile's `.claude.json`.

ModelDeck automates this: the daemon detects the installed CLI version and,
from the historical 2.1.216 boundary on, issues activation-driven login specs
(`GET /api/accounts/:id/login` returns `flow: "activation"` and
`requiresActivation: true` with a `claude /login` command). Since issue #596
that command also carries the profile-pinned env pair: activation steers the
credential on affected releases, but only `CLAUDE_CONFIG_DIR` steers the
`.claude.json` identity write — the file is a sibling of the `~/.claude`
symlink, so in a terminal that never got the `~/.zshenv` shell pins an
env-free login strands the identity in the default home and the profile
verifies as signed out. Within the app flow, activation and the pin always
name the same profile, so the env-only cross-wiring above cannot occur
there. One residual hazard is accepted (decision 0038): a stale copy of the
pinned command, replayed after a later account switch, disagrees with the
then-active home — on affected 2.1.216-era builds that splits identity
(env-steered) and credential (resolved-home-steered) across two profiles.
The verify identity-mismatch refusal remains the backstop for logins
replayed outside the flow. Both app
sign-in flows (add-account and the roster's "Sign in again") activate the
target, run the login, verify, and restore the previously active account
after verification passes. When the version cannot be detected, ModelDeck
also chooses the activation-driven flow. Issue #300 additionally resolves
the daemon's `claude` through its own PATH and realpath before probing, then
serves that exact canonical path to Terminal, so flow selection and execution
cannot silently use different installations.

Enforcement (the teeth for the #65 blind spot): after any sign-in ModelDeck
drives or instructs, `POST /api/accounts/:id/verify` compares the read-back
identity against the account's recorded identity. On disagreement it
**refuses** — nothing is recorded, the response carries
`identityMismatch: { expected, actual }`, and the app surfaces it as a
failure with the target left active so a corrective `/login` lands in the
right slot. An unauthenticated verify that finds the plain Keychain service
present while the profile-scoped service is absent carries a fixed,
non-secret `verifyHint`; the app surfaces it only in the sign-in and manual
verify flows, and it is never persisted or copied into `/api/state`. The same
channel carries a second fixed hint (issue #596): serving a login command
snapshots the default home's `.claude.json` identity (first snapshot per
attempt wins — a re-served command never overwrites a live baseline), and a
signed-out verify that finds that identity changed names the stray login
instead of reporting a generic "not signed in yet". The snapshot comparison —
not file mtime — is what keeps long-standing pre-adoption identities, whose
file unpinned sessions rewrite constantly, from flagging every ordinary
signed-out verify. An unreadable file (mid-rewrite, non-regular, oversized)
reads as "unknown" on either side and makes no claim. Known limit: a stray
login as the identity already sitting in the default home compares equal and
falls through to the Keychain-slot hint or the generic result.

For compatibility, `GET /api/tools` retains the historical classifier
(`credentialScoping: "config-dir" | "resolved-home"`). It now describes the
flow ModelDeck selects, not a claim about current Claude Code internals.
One edge: when version parsing fails, login conservatively selects the
activation flow while `credentialScoping` stays `null` — the classifier
does not always describe the selected flow.

## Session pinning (issue #66)

Claude Code resolves its config dir once at startup (`CLAUDE_CONFIG_DIR`,
else `~/.claude`) without `realpath()`, then re-resolves the transcript path
— through any symlink — on every append. A session launched through the
managed symlink therefore splits its transcript across profiles when the
symlink flips, and a later resume through the flipped symlink succeeds
silently with only the post-flip half (silent amnesia; verified on CLI
2.1.216).

The fix pins new sessions at the shell layer. At every account activation
the daemon atomically rewrites
`~/Library/Application Support/ModelDeck/claude-env.sh` exporting
`CLAUDE_CONFIG_DIR`: the active profile's resolved real path taken from
ModelDeck's records at activation time (never a launch-time readlink, which
would race a flip). It also runs `launchctl setenv` for it so GUI-launched
apps inherit the pin.

`CLAUDE_SECURESTORAGE_CONFIG_DIR` is not set in either place since 1.1.31. A
new pin clears an old value; a window pinned before the update keeps it until it
is closed. Up to 1.1.30 it carried the same string. Claude Code
takes the sign-in from that variable when it is set, else from
`CLAUDE_CONFIG_DIR`, so the pair behaves like the folder alone until something
names another folder: an app that gives each account its own
`CLAUDE_CONFIG_DIR`, or `CLAUDE_CONFIG_DIR=<other> claude` in a terminal, then
showed the other account and spent the active one. Measured 2026-12-29 on
2.1.216, 2.1.240, 2.1.280, 2.1.330 and 2.1.356 with made-up sign-ins, no network
and a stand-in for `security`; folders A and B:

| variables | saved sign-in it asks for |
|---|---|
| `CLAUDE_CONFIG_DIR`=B | B's |
| `CLAUDE_CONFIG_DIR`=B, `CLAUDE_SECURESTORAGE_CONFIG_DIR`=A | A's |
| `CLAUDE_CONFIG_DIR`=A | A's |
| both A | A's |
| `CLAUDE_CONFIG_DIR`=`~/.claude`, a link to A | one for the path `~/.claude`, not A's |

The last row is new for a window that used to have the pair. The Keychain item is
named after the text of the path, and a link is not followed. So leave the
variable out to run on the active subscription, or name the real folder.

A process ModelDeck starts itself for a managed profile (sign-in, the usage
request, `modeldeck launch`) still gets both, always the same string.

A terminal app hands every new window the environment it was opened with, so
an inherited launchd pin would keep all of them on the profile that was active
back then. A second launchd variable, `MODELDECK_LAUNCHD_CLAUDE_PIN`, repeats
the path to mark such a pin as inherited: `claude-env.sh` replaces it in a new
window, and leaves it alone in shells a running session starts. bash and fish
windows do not read that file and keep the pin of the app they run in. An
active profile that was moved off the proxy (decision 0047) gets both
again at every daemon start, because launchd forgets them on a restart. If you
set `CLAUDE_CONFIG_DIR` yourself for one app's or project's terminals, set
`MODELDECK_LAUNCHD_CLAUDE_PIN` to an empty string next to it, or a new window
can take your setting for an inherited one.

What is protected:

- Sessions launched after the env is in place (terminal via the `~/.zshenv`
  block, GUI apps via launchd) keep their config dir, transcript storage,
  and Keychain scope on the profile that was active at launch, across any
  number of later switches. Resume (`claude -r`) under the same pin finds
  the full transcript. Daemon-issued login/launch specs re-apply the pair.
- Subagents and background tasks: the CLI forwards `CLAUDE_CONFIG_DIR` into
  every spawned subprocess.
- Identity (**< 2.1.216 only**): with the pair set, the Keychain entry scope
  is the pinned path, so a pinned session cannot silently adopt another
  profile's credential. On ≥ 2.1.216 credential lookups follow the resolved
  `~/.claude` instead (issue #99), so a pinned session's TRANSCRIPTS stay
  insulated from a later flip but its credential scope does not — a
  limitation of the new CLI behavior, listed under "What is NOT protected".

What is NOT protected:

- Sessions that were already running before the pinned env existed (or
  launched from surfaces that bypass `~/.zshenv` and launchd) still resolve
  through the symlink and can split their transcript on a flip. The
  activation response carries a `warnings` entry when running `claude`
  processes are detected at flip time.
- On CLI ≥ 2.1.216, credential lookups follow the resolved `~/.claude` at
  use time (issue #99), so no environment pinning can keep a running
  session's credential scope on its launch profile across a flip. Native
  multi-account rearchitecture is tracked separately.

  **Measured qualification (2026-08-05, CLI 2.1.223, issue #263.)** The
  sentence above is about a session that did not set the variables itself. It
  does NOT mean a freshly spawned child cannot be scoped. Hand-run in a
  launchd-like empty environment, `claude auth status --json`:

  | invocation | result |
  |---|---|
  | no pin at all (`~/.claude` → an authenticated profile) | `loggedIn: false` |
  | `CLAUDE_SECURESTORAGE_CONFIG_DIR` → a NON-ACTIVE profile, empty `CLAUDE_CONFIG_DIR` | `loggedIn: true`, `authMethod: "claude.ai"`, `subscriptionType: "max"`, identity fields null |
  | both pinned to that profile | full identity for that profile |

  So for a NEW child process the credential READ follows
  `CLAUDE_SECURESTORAGE_CONFIG_DIR`, and the identity fields come from
  `.claude.json` in `CLAUDE_CONFIG_DIR` — the two are separable. The check of
  who is signed in depends on that for a profile that still has ModelDeck's old
  key setting. Whether the token WRITE (Claude Code renewing its sign-in) follows
  the same variable was not measured here. Up to 1.1.32 ModelDeck renewed idle
  profiles without switching to them, and checked each one afterwards by reading
  usage with that profile's own sign-in. It renews nothing any more (decision
  0049).

  This qualification exists because issue #252's stated premise leans on the
  unqualified sentence. Re-derive #252's hazard model against the table above
  rather than against the sentence alone.
- Pinned sessions read `<configDir>/.claude.json` instead of the shared
  `~/.claude.json`, so project trust, MCP approvals, and history no longer
  cross profiles — intended isolation, but expect one-time re-prompts.
- `claude service install` refuses a non-default config dir.

Run `scripts/install-shell-env.sh` once. It idempotently adds a marked block
to `~/.zshenv` that sources the daemon-written snippet (falling back to
deriving the secure-storage scope from the active symlink until the first
activation writes the snippet), and it upgrades any older readlink-only
block in place. Run `scripts/install-shell-env.sh --remove` to undo it.
The daemon also calls `launchctl setenv` during activation for apps launched
from the macOS GUI environment. A failure does not prevent the home switch,
but the deck reports identity as unverified.

Each profile needs a one-time migration ceremony:

1. Activate the profile in ModelDeck.
2. In a new terminal, run `claude` and then `/logout`. Observed on CLI
   2.1.215: the first run under a scoped-but-empty profile whose scope matches
   the active home silently adopts the legacy unscoped Keychain login into the
   scoped entry — you appear logged in as whoever the shared login was. The
   `/logout` flushes that adopted credential. (Side effect: the legacy shared
   entry may also be cleared; other not-yet-migrated surfaces such as the
   desktop app may ask to sign in again. Harmless.)
3. Run `claude` again and `/login` as the account named by the profile label.
4. Run one Claude session so Claude writes `oauthAccount` identity facts to
   the profile's credential-free `.claude.json`.
5. Reset the stored identity for that account. This clears any bad seed left
   over from the shared-Keychain era so ModelDeck can capture the identity
   written by the session you just ran. Obtain the standard mutation token
   from the Keychain entry named `modeldeck` / `mutation-token`; do not put its
   value in documentation or logs. Using the same token in the standard header
   and session cookie:

   ```sh
   curl -X POST \
     -H "X-ModelDeck-Token: $MODELDECK_TOKEN" \
     -H "Cookie: modeldeck_session=$MODELDECK_TOKEN" \
     http://127.0.0.1:3867/api/accounts/ACCOUNT_ID/reset-identity
   ```

6. Refresh ModelDeck. A solid check appears only after the active identity
   matches the recorded profile identity.

Usage-fingerprint verification is the strongest check because it exercises
each profile's actual scoped credential. After every approved Claude usage
refresh, the daemon compares the overall weekly reset instants (rounded to the
nearest second) across profiles. Profiles sharing an instant are marked
`duplicate-token`; the warning clears on a later refresh when the fingerprints
no longer match. Missing or stale weekly data is never treated as a match.
In the app, each flagged account shows a hollow warning marker (deck popover
and Settings → Accounts alike) with the tooltip "Two profiles appear to hold
the same login — redo /login for one", and the Accounts section carries one
consolidated banner naming the flagged accounts.

Automatic identity capture is deliberately conservative. An inactive profile
is recorded with `metadata.identitySource` set to `seed`. An active profile is
captured as `verified` only while secure-storage scoping is active for that
profile's real path. Otherwise ModelDeck leaves the identity empty and reports
`identity-unverified`, avoiding false confidence from a shared login.

Activation states are intentionally honest: `effective` means the home and
identity both match; `identity-mismatch` means the active runtime identity is
different; `identity-unverified` means either identity is unknown, the CLI is
older than the verified scoping floor, or environment setup degraded.
`mismatched`, `unlinked`, and `blocked` retain their physical-link meanings.

## Codex shell pinning (issue #161)

Codex has the same crossed-terminal hole Claude had before #66: `~/.codex`
is a symlink to the active profile under
`~/Library/Application Support/ModelDeck/codex-profiles/`, and `codex`
resolves it at invocation time. A `codex login` typed in any terminal
therefore lands in whichever profile is active at that instant — overwriting
that profile's `auth.json` and destroying that account's only refresh token
(the genesis of the #108 duplicate-credential incident).

`scripts/install-shell-env.sh` now also writes a marked Codex block into
`~/.zshenv` that resolves the `~/.codex` symlink **once, at terminal open**,
and exports the concrete profile path as `CODEX_HOME`. Every Codex
invocation in that terminal — login, status, sessions — is frozen to the
profile that was active when the terminal opened, no matter how many
activations happen later. `scripts/install-shell-env.sh --remove` strips
this block along with the Claude one.

Guards, in order:

- An already-exported `CODEX_HOME` is never overwritten. ModelDeck's
  per-profile login and launch commands (issue #106) set
  `CODEX_HOME=<profileRef>` explicitly on the command line, and that always
  wins — both because a command-line assignment overrides the shell's
  environment for that process, and because the block only exports when
  `CODEX_HOME` is empty.
- No symlink at `~/.codex` (nothing there, or a real unmanaged directory)
  → no export → stock Codex behavior. The block never invents a scope.

Ceremony gotchas (the Codex mirror of the Claude rules above):

- **A terminal's scope freezes at open.** Activating a different account in
  ModelDeck does not retarget terminals that are already open.
- **Open terminals AFTER activating.** To sign in or work as profile B:
  activate B first, then open the terminal, then run `codex login`.
- **A login in a stale terminal goes to the stale profile.** Not the one
  ModelDeck currently shows as active. If you must reuse an old terminal,
  either prefix explicitly (`CODEX_HOME="$HOME/Library/Application Support/ModelDeck/codex-profiles/<name>"
  codex login`, the #106 form) or check `printf '%s\n' "$CODEX_HOME"`
  first.
- Sessions and shells that were already open before the block was installed
  (or that bypass `~/.zshenv`) still resolve the symlink live and remain
  exposed to the pre-#161 behavior.

`CLAUDE_SECURESTORAGE_CONFIG_DIR` is an undocumented Claude Code interface,
and the pinning behaviors above (no-realpath config resolution, per-append
symlink re-resolution, subprocess env forwarding) are undocumented internals
still observed on 2.1.216. The Keychain-scope derivation changed underneath
them: env-derived on 2.1.215 (the known-good minimum for scoped
verification, older versions degrade), resolved-`~/.claude`-derived from
2.1.216 on (issue #99 — sign-ins become activation-driven there). Every one
of these behaviors is version-fragile: revalidate all of this on every
Claude Code upgrade. The same goes for `get_usage`, which Anthropic calls
experimental.
