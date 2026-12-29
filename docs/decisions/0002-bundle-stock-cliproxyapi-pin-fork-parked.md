# 0002 — Bundle stock CLIProxyAPI, pinned and managed; fork stays parked

- Date: 2026-08-11
- Links: #378
- Replaced in part by 0047 (2026-12-29): Claude no longer goes through it, and the bundle goes in the next version

ModelDeck ships a pinned, stock (unforked) build of CLIProxyAPI managed by the daemon;
forking stays parked and reopens only if upstream won't merge needed reporting hooks.
This avoids fork-maintenance burden unless upstream collaboration genuinely fails.
