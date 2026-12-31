# After the proxy

ModelDeck up to version 1.1.31 could run a proxy on your computer: a program
that other apps send their requests to, and that passes them on with the
sign-ins it holds. It is CLIProxyAPI, made by someone else. Newer versions of
ModelDeck don't include it, start it or read from it.

**If you never used it, there is nothing to do.** If you did, take the first row
that fits, and follow its steps in order:

| Your case | Go to |
| --- | --- |
| Other computers used the proxy on this one | [Other computers used this one](#other-computers-used-this-one), before you update ModelDeck. Then go on down this table. |
| This computer used the proxy on another computer | [This computer used another computer's proxy](#this-computer-used-another-computers-proxy) |
| Only Claude went through it | [Claude](#claude) |
| Codex went through it, and you want no proxy any more | [Codex without a proxy](#codex-without-a-proxy) |
| You keep a proxy: the one ModelDeck set up, one of yours that it took over, or one you always ran | [Codex with your own proxy](#codex-with-your-own-proxy) |

To have nothing of it left, then do
[What is left, and how to remove it](#what-is-left-and-how-to-remove-it).

ModelDeck deleted nothing: the proxy's folder, sign-ins and keys are still there. On
a Mac, a proxy that ModelDeck started can keep running, with those sign-ins, until
you restart the Mac. The steps say when.

Commands with `scripts/` or `tools/` run in the folder you got with `git clone`.
If you only installed the app, you don't have it.

## Other computers used this one

Skip this if they may go on using a proxy that you keep.

**1. Take back the keys you gave out,** while the proxy still runs.

*If ModelDeck here is still 1.1.31 or older,* it can tell which key belongs to
which computer. Newer versions can't, so don't update it yet. If your source
folder has no `scripts/pool-client-keys.mjs`, do step 1 of
[Keep the forwarder](#keep-the-forwarder), then `cd ../modeldeck-old`. This lists
them, without the keys themselves:

```sh
node scripts/pool-client-keys.mjs list
```

This takes back every key of one computer, its Claude keys too. Claude there still
needs them until its subscriptions have moved. So first update ModelDeck there to
1.1.32 or newer, also if it has 1.1.31: that version can wait without saying so on
the card. Let it refresh once, and then wait until no Claude card there asks for
anything.
*Lost for good:* those keys. Whatever still uses one, such as Codex on that
computer, stops working through this one at once.

```sh
node scripts/pool-client-keys.mjs revoke --machine "<name>"
```

`removal refused` means no other key would be left, and a proxy without keys lets
everyone in. If you won't keep the proxy, go on. If you will, add a key of your
own to [the proxy's list](#the-proxys-list-of-keys), and run it again.

*If you already updated,* and you won't keep the proxy, go on. If you will, look
at [the proxy's list](#the-proxys-list-of-keys). It does not say whose key is
whose. Leave every key that your own Codex sends: each file that
[this command](#1-find-codexs-folders) prints can have its own, in
`experimental_bearer_token`. Never empty the list while other computers can reach
the proxy: that lets everyone in. A key you delete is lost for good. If you can't
tell the others in this list apart, delete them all and give out new ones.

**2. Close the way in.** If you opened the proxy to them with Tailscale, that stays
open, and leads to whatever uses port 8317 next. See what is open:

```sh
tailscale serve status
```

If it lists `/v1` and `/healthz`, this deletes those two entries and no others. If
they are under another port than 443, use that number. A usage page on port 3871
is a separate entry and can stay.

```sh
tailscale serve --https=443 --set-path=/v1 off
tailscale serve --https=443 --set-path=/healthz off
```

**3. Update ModelDeck,** in your own source folder if you have one, not in
`../modeldeck-old`. Then go on down [the table](#after-the-proxy).

### The proxy's list of keys

It is in `~/.config/cliproxyapi/config.yaml`, under `api-keys:`, with one key to a
line, like `  - "<key>"`. If the file has a line `access:`, it is the `api-keys:`
under that line. **An `api-keys:` with names like `claude:` or `codex:` under it is
another list. It holds your own paid keys: leave it.** To add a key of your own,
copy a line and put any long random text between the quotes.

## This computer used another computer's proxy

This is you if you once ran `scripts/pool-target.sh remote` here. It switched off
this computer's proxy and put in a forwarder: a small program on port 8317 that
passes requests on to the other computer.

**The forwarder runs from the ModelDeck source folder, and updating that folder
with `git pull` deletes it.** From its next start it no longer works. The Mac
app's own updates don't touch it. These steps work before and after. Choose one:

- **No proxy at all:** do all of [Codex without a proxy](#codex-without-a-proxy).
  Then do steps 1 and 4 of [Stop using it](#stop-using-it).
- **This computer's own proxy again:** do [Claude](#claude), then all of
  [Stop using it](#stop-using-it).
- **Keep the forwarder:** do [Keep the forwarder](#keep-the-forwarder), then
  [Claude](#claude).

Don't skip Claude: the proxy's folder here can still hold its sign-ins from before
the switch.

### Stop using it

**1. Stop the forwarder and delete its job.** *Lost for good:* the job file, which
holds the other computer's address. Whatever still uses port 8317 here stops
working. On a Mac:

```sh
launchctl bootout "gui/$(id -u)/ai.modeldeck.pool-forwarder"
rm "$HOME/Library/LaunchAgents/ai.modeldeck.pool-forwarder.plist"
```

`No such process` or `Could not find specified service` only means it was not
running. On Linux:

```sh
scripts/install-systemd-unit.sh --role forwarder --uninstall
```

**2. Switch this computer's own proxy back on,** and the job that set its weights.
Leave out the lines for a job you don't have. On a Mac:

```sh
launchctl enable "gui/$(id -u)/com.cliproxyapi.server"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.cliproxyapi.server.plist"
launchctl enable "gui/$(id -u)/com.cliproxyapi.rebalance-weights"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.cliproxyapi.rebalance-weights.plist"
```

If `bootstrap` says `Input/output error`, the job is usually running already. On
Linux:

```sh
systemctl --user enable --now cliproxyapi.service
systemctl --user enable --now modeldeck-rebalance.timer
```

**3. Give it the keys that Codex sends.** They were made on the other computer. If
this proxy doesn't know them, Codex says `401`. Look at
[the proxy's list](#the-proxys-list-of-keys). If it is missing or empty, the proxy
asks for no key: leave it. Otherwise copy the value of `experimental_bearer_token`
into it from every file that [this command](#1-find-codexs-folders) prints.

**4. Choose what ModelDeck shows.** The deck still shows the other computer's
usage page. That works without a proxy, so it can stay. To stop, update the source
folder and run:

```sh
node tools/phone-deck/use-page.mjs off
```

### Keep the forwarder

**1. Make a second copy of the source folder,** which your updates won't change,
from 1.1.31, the last version with the forwarder (`651f11513b44`).

```sh
git fetch https://github.com/timharris707/modeldeck.git
git worktree add --detach ../modeldeck-old 651f11513b44
```

**2. Make the forwarder run from the copy.** On a Mac, this installs
the job again, with the address from the one you have:

```sh
POOL_HOST_URL="$(plutil -extract EnvironmentVariables.POOL_HOST_URL raw "$HOME/Library/LaunchAgents/ai.modeldeck.pool-forwarder.plist")" ../modeldeck-old/tools/pool-forwarder/launch-agent.sh install
```

If it stops with `Input/output error`, run it again. On Linux, the first command
shows the address. Put it in the second:

```sh
systemctl --user cat modeldeck-pool-forwarder.service | grep POOL_HOST_URL
../modeldeck-old/scripts/install-systemd-unit.sh --role forwarder --env "POOL_HOST_URL=https://<other computer>"
```

From then on the forwarder is yours to look after.

## Codex without a proxy

Finish open work in Codex first. Step 2 says why.

### 1. Find Codex's folders

Codex can have several, each with its own settings file (`config.toml`), sign-in
and key for the proxy. This prints every settings file that names the proxy, and
changes nothing.

```sh
find -L "$HOME/.codex" "$HOME/.codex-profiles" "$HOME/Library/Application Support/ModelDeck/codex-profiles" "$HOME/.local/share/modeldeck/codex-profiles" -maxdepth 2 -name config.toml -exec grep -l cliproxyapi {} + 2>/dev/null
```

`~/.codex` can be a link to one of the others, so a file can show up twice. No
output means there is nothing to fix in Codex: go to [Claude](#claude).

### 2. Take the proxy out of each file

*Lost for good, unless you first keep a copy of the table named below:*

- The key in `experimental_bearer_token`, if there is one. It opens only the
  proxy, not your ChatGPT account. Keep a copy where only you can read it.
- The way back into conversations you started through the proxy. Codex can't
  continue them without this table, and may not list them. Their files stay on
  disk. To continue one later, put the table back and run
  [your own proxy](#codex-with-your-own-proxy).

Open each file in a text editor and delete:

- the line `model_provider = "cliproxyapi"`;
- the whole table that starts with `[model_providers.cliproxyapi]`: that line and
  every line under it, up to the next line that starts with `[`. The same for a
  table whose name starts with `[model_providers.cliproxyapi.`.

### 3. Sign in to Codex

Do this for each file from step 1. Between the quotes goes its full path without
`/config.toml`. If the first command says Codex is signed in there already, skip
the second, which opens the sign-in page. On a computer with no browser, add
`--device-auth` to the second.

```sh
CODEX_HOME="<folder>" codex login status
CODEX_HOME="<folder>" codex login
```

### 4. Restart Codex, then do the steps under Claude

Close Codex and the apps that use it, and open them again. Then go to
[Claude](#claude), also if Claude never used the proxy: those steps stop ModelDeck's
copy, and take old Claude sign-ins out of its folder.

## Claude

Claude connects directly to Anthropic ([why](decisions/0047-claude-connects-directly.md)).
ModelDeck moves its own Claude subscriptions by itself, and the card says so
when one needs you. The proxy's folder keeps its old Claude sign-ins, and a proxy
that runs on it goes on using them.

**1. Take the proxy out of other apps.** ModelDeck can't see them. If you ever
pointed an app, a script or a T3 Claude instance at `127.0.0.1:8317`, take out
`ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` there, and `ANTHROPIC_API_KEY` if
it holds the proxy's key. Then sign in to Claude in it.

**2. If you run a proxy of your own, stop it,** the way you usually do. A running
one can write back the files you delete next. One that ModelDeck started stops in
step 4. If yours is a job, stop the job, or it starts again at once. By its usual
name, that is `systemctl --user stop cliproxyapi.service` on Linux. On a Mac it is
this, where `No such process` or `Could not find specified service` only means it
was not running:

```sh
launchctl bootout "gui/$(id -u)/com.cliproxyapi.server"
```

**3. Delete the proxy's Claude sign-ins.** This shows which folder holds the
proxy's sign-ins. `No such file or directory` means there is none in the usual
place. Without one elsewhere, you are done.

```sh
grep auth-dir ~/.config/cliproxyapi/config.yaml
```

This prints the names of the files that hold a Claude sign-in, and nothing from
inside them. If the folder above is another one, put that at the end, without the
quotes around it: `~/.cli-proxy-api`, not `"~/.cli-proxy-api"`. Here
`No such file or directory` does not mean you are done: check the folder's name.

```sh
grep -rlE --include='*.json' '"type"[[:space:]]*:[[:space:]]*"claude"' ~/.config/cliproxyapi/auth
```

*Lost for good:* the proxy's own Claude sign-in in each file. There is no other
copy. Your sign-in in Claude Code is another one and stays. One file at a time:

```sh
rm "<file>"
```

**4. Update ModelDeck, then restart the computer.** ModelDeck 1.1.31 or older
would start its proxy again. The restart stops a proxy that ModelDeck started. Your
own starts again if it is a job that starts when you log in, also if ModelDeck took
it over: it stopped yours but never switched it off. If yours is no job and you
still use it, start it.

**5. Look once more,** with the second command of step 3. If it still prints a
file, a proxy wrote it back: do steps 2 to 5 again. If you no longer use your own
proxy, [remove it](#what-is-left-and-how-to-remove-it).

## Codex with your own proxy

The old settings and sign-ins work with your own copy. ModelDeck won't start,
stop, update or watch it.

**1. Do the steps under [Claude](#claude),** also if Claude never used the proxy.
They also stop ModelDeck's old copy, which holds port 8317.

**2. Start your proxy,** if it doesn't run yet.

*If you ran one yourself,* use the same command as before. If ModelDeck took it
over, it saved how yours was started. This shows it and changes nothing:

```sh
defaults export app.modeldeck.mac - | plutil -extract managedProxyAdoptedSupervision raw -o - - | base64 --decode; echo
```

After `command` you see your own start command. After `plistPath` you see your
job's file (read `\/` as `/`). An error means ModelDeck never took one over.

*If ModelDeck set it up,* get your own copy of CLIProxyAPI and start it with the
old folder. With [Homebrew](https://brew.sh):

```sh
brew install cliproxyapi
cliproxyapi -config ~/.config/cliproxyapi/config.yaml
```

Without it, download the `darwin` file from
[its own page](https://github.com/router-for-me/CLIProxyAPI/releases) (`aarch64` for
an Apple chip, `amd64` for Intel) and unpack it. Then run the second line, but drag
the program `cli-proxy-api` into the Terminal window in place of the first word.
Apple has not checked it, so macOS refuses it. If you trust it, choose Open Anyway
in System Settings, Privacy & Security, and run it again.

Leave this window open. Closing it, or restarting the computer, stops the proxy,
and Codex with it. Then run the last command again.

**3. Check that it runs.** Codex's settings already point to it, so leave them as
they are. In another window, this should print `{"status":"ok"}`:

```sh
curl -s http://127.0.0.1:8317/healthz
```

**4. To see Codex's limits in ModelDeck,** which reads from no proxy now,
[find Codex's folders](#1-find-codexs-folders) and [sign in](#3-sign-in-to-codex)
for each one.

## What is left, and how to remove it

Remove these only when nothing uses the proxy any more: no Codex settings name it
([this command](#1-find-codexs-folders) prints nothing), every Claude card connects
directly, and no other app or computer sends anything to it. If this computer has
a forwarder, [remove that first](#this-computer-used-another-computers-proxy).

Go in this order. After step 3 the rest does nothing by itself, so you can also
leave it.

| What | Whose it is | What you lose for good |
| --- | --- | --- |
| The jobs `com.cliproxyapi.server` and `com.cliproxyapi.rebalance-weights` (Mac), `cliproxyapi.service` and `modeldeck-rebalance.timer` (Linux) | Yours, except the last, which is ModelDeck's | The files that say how the proxy, and the script that set its weights, are started |
| `~/.config/cliproxyapi`, the whole folder | CLIProxyAPI's. ModelDeck made it only if it set the proxy up for you. | Everything in the next three rows, old usage logs, the script that set the weights, and any script you kept there |
| `auth/` in it | CLIProxyAPI's | The proxy's sign-ins for every provider in it, not only Claude. You would sign in to the proxy again. The sign-ins in Claude Code and Codex are others and stay. |
| `config.yaml` in it | Yours, or ModelDeck's if it set the proxy up | The proxy's settings, any provider API keys you put in it, and the keys you gave to other computers |
| `.mgmt-key` in it, and `secret-key` in `config.yaml` | ModelDeck's if it set the proxy up, else yours | The password for managing the proxy. It opens nothing else. Keep both if you run your own copy. |
| Keychain items `cli-proxy-api-client.<name>` | ModelDeck's | Keys that open only the proxy |
| Keychain item `cli-proxy-api-client` | Not only ModelDeck's. CLIProxyAPI or other tools of yours can use it. | A key that opens the proxy. Leave it unless you are sure nothing reads it. |
| `~/.config/modeldeck/pool-client-key` (Linux) | ModelDeck's | A key that opens only the proxy. Leave `mutation-token` beside it: ModelDeck needs that one. |
| What a forwarder left: its log and the folder `pool-target-backups`. Also `../modeldeck-old`, if you made it. | ModelDeck's | The log, and the other computer's address. You can download the source again. |
| The program CLIProxyAPI, if you installed it yourself | Yours. ModelDeck's own copy was inside the app and went with the update. | The program. You can download it again. |

**1. Close the way in,** if you opened the proxy to other computers: step 2 of
[Other computers used this one](#other-computers-used-this-one).

**2. Stop the jobs and delete them.** They start the proxy again and again, also
after its folder is gone. See which ones you have. On a Mac:

```sh
ls ~/Library/LaunchAgents | grep -i cliproxy
```

*Lost for good:* the job files. Leave out the lines for a job you don't have. If
the list shows another job, do the same with its name.

```sh
launchctl bootout "gui/$(id -u)/com.cliproxyapi.server"
rm "$HOME/Library/LaunchAgents/com.cliproxyapi.server.plist"
launchctl bootout "gui/$(id -u)/com.cliproxyapi.rebalance-weights"
rm "$HOME/Library/LaunchAgents/com.cliproxyapi.rebalance-weights.plist"
```

`No such process` or `Could not find specified service` only means that job was
not running. On Linux:

```sh
ls ~/.config/systemd/user | grep -i -e cliproxy -e rebalance
```

*Lost for good:* the job files. Only for the ones you have:

```sh
systemctl --user disable --now cliproxyapi.service
rm ~/.config/systemd/user/cliproxyapi.service
scripts/install-systemd-unit.sh --role rebalance --uninstall
```

**3. Restart the computer, and check that no proxy runs.** A running one can
write its sign-ins back after you delete them. This should print nothing:

```sh
lsof -nP -iTCP:8317 -sTCP:LISTEN
```

If it names a program, something still starts one. Stop it the way it was started,
for example with `brew services stop cliproxyapi`, and look again before you go on.

**4. The folder.** Look inside first. If the last line names a folder elsewhere,
the sign-ins are there, and you delete those files yourself.

```sh
ls -A ~/.config/cliproxyapi ~/.config/cliproxyapi/auth
grep auth-dir ~/.config/cliproxyapi/config.yaml
```

This deletes all of it for good: the four rows from `~/.config/cliproxyapi` on.

```sh
rm -r ~/.config/cliproxyapi
```

**5. The Keychain items,** on a Mac. *Lost for good:* keys that open only the
proxy. In Keychain Access, find `cli-proxy-api-client`, and delete each one with a
dot and a name after it.

**6. ModelDeck's own files.** *Lost for good:* on Linux, a key that opens only the
proxy. After a forwarder, its log and copies of its job, with the other computer's
address. Run this in your own source folder, if you have one. Leave out the last
line while a forwarder still runs from there. An error for a line only means you
don't have that one.

```sh
rm ~/.config/modeldeck/pool-client-key
rm ~/Library/Logs/modeldeck-pool-forwarder.log
rm -r ~/Library/Application\ Support/ModelDeck/pool-target-backups
rm -r ~/.local/share/modeldeck/pool-target-backups
git worktree remove ../modeldeck-old
```
