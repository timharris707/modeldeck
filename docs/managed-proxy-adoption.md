# Managed proxy: what is left of it

ModelDeck used to offer its own CLIProxyAPI at first launch, or to take over one
that was already running (issue #422, decisions 0008 and 0011). Decision
[0047](decisions/0047-claude-connects-directly.md) ended that. Claude connects
directly to Anthropic, no new proxy is set up, and the next version removes the
built-in one. The full adoption flow is in this file's git history.

Two rules still stand above everything below. ModelDeck never starts a proxy the
person did not agree to, and it never stops one without saying so.

## Who still has it

Nobody is asked at first launch any more. What a person answered in an earlier
version still counts:

| Earlier answer | Now |
| --- | --- |
| Enabled, or adopted | ModelDeck keeps running its proxy while something needs it |
| Kept their own proxy ("coexist") | ModelDeck reads usage from it and leaves it alone |
| Declined, or never asked | No proxy |

## When ModelDeck's proxy still starts

It starts when any of these is true, or when ModelDeck cannot tell:

- the proxy's folder holds a sign-in other than Claude's;
- a Claude subscription ModelDeck lists, or the profile `~/.claude` leads to,
  still uses an address on this Mac;
- the proxy's config lists an API key for a provider;
- a key that opens the proxy is still registered.

Otherwise it stays off. The check sits in the one function that starts the
process, so app launch, a restart after a crash and a changed setting all follow
it. It never stops a proxy that is running.

## Old Claude sign-ins in the proxy's folder

They are in `~/.config/cliproxyapi/auth/`. No Claude profile here uses them once
every one connects directly. Another app or script you pointed at the proxy
still can: take the address out there first. If another computer still sends
Claude through this Mac, update it and let its subscriptions move first.

For a proxy ModelDeck set up itself, **Settings → General → Managed proxy** lists
them and can delete one named file per click. ModelDeck keeps no other copy, and
it does not know whether deleting the file also ends the sign-in at Anthropic. It
refuses while one of the Claude profiles named above still uses an address on
this Mac, when the sign-in folder is a link, and when the proxy on the port is
not ModelDeck's own copy. For an adopted proxy or the person's own, it only shows
the names.

Apart from that one click, the sign-in files belong to CLIProxyAPI alone
(decision 0006, tripwire `managed-proxy-never-writes-auth`).

## Keep sending Codex through a proxy

The next version has no built-in proxy, so Codex needs your own by then. The
order matters, because two proxies cannot share the port:

1. **Settings → General → Managed proxy → Stop Managing.** ModelDeck stops its
   proxy and shows what your own setup needs. If it took over a proxy of yours,
   that is the exact command to start it again.
2. Restart the Mac if something still answers on port 8317.
3. Start your own CLIProxyAPI with the same folder, `~/.config/cliproxyapi`. The
   settings and sign-ins never moved.

## Your own proxy

ModelDeck keeps reading usage from a proxy you run, and never starts, stops or
restarts it. It recognizes a proxy by its executable, never by a name that looks
like one (decision 0010). Jobs you run around it are left alone. ModelDeck does
not put Claude behind it. If you point Claude at it yourself, ModelDeck leaves
that address alone, and Settings → Subscriptions says so.
