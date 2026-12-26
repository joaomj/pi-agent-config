---
name: user-browser
description: Operate the user's Chromium browser with its real logins (this machine, or the user's desktop over Tailscale). Use for logged-in pages, lent tabs, or sites that block plain HTTP clients. Not for pages curl or an API can fetch.
---

# User browser

`scripts/browse` runs [browse](https://github.com/anomalyco/browse) 0.1.5,
bundled with this package, with automatic updates off. browse has two parts:
a relay that runs next to the agent and starts on the first command, and a
browser extension that runs the relay's commands in the user's browser. It
needs Node.js 22 or later. Paths below are relative to this skill's directory.

## Rules

- **Use the browser only when the task needs it.** Prefer `curl`, an API, or
  a CLI for public data. The browser acts with the user's real accounts.
- **Ask before any action that changes something for the user**: sending a
  message or email, posting, buying, deleting, accepting terms, changing
  account settings, or submitting a form. Reading is fine within the task.
- **Never type passwords, codes, or card numbers.** When a page asks for a
  login, a second factor, a captcha, or a payment, use `handoff` and wait.
- **Never read cookies, local storage, saved passwords, or tokens** with
  `eval` or `execute`, even if the page allows it.
- **Work in your own tabs.** Open them with `navigate` and a `--group` named
  after the task. Use a tab of the user's only when they lend it to you with
  the browse toolbar button.
- **Open read-only tabs for reading tasks**: `--readOnly` refuses clicks,
  typing, and navigation in that tab.
- **Clean up** when the task ends: close the group you opened. Tabs you
  forget close after 10 idle minutes.

## 1. Check the connection

```bash
scripts/browse status
```

| Result | Meaning | Do this |
|---|---|---|
| A connected browser | Ready | Continue |
| `Relay: not running` | No agent used browse since the relay stopped | Continue: the first tool command starts it |
| `No browser has connected to browse yet` | The extension is missing, off, or not paired | Do [Set up](#set-up) with the user |
| A paired browser that is offline | The browser is closed, or the desktop cannot reach the relay | Ask the user to open the browser; for a remote relay, check [the firewall](#browser-on-another-computer) |

## 2. Commands

`<tab>` is the id that `navigate` returns, or an id you choose with
`tabs --action=new --id=<name>`. `<ref>` is a ref such as `e12` from the
latest `snapshot`.

```bash
scripts/browse navigate <url> --group=<task>      # new background tab; prints its id
scripts/browse navigate <url> --tab <tab>         # go to url in that tab
scripts/browse snapshot --tab <tab>               # page outline with refs
scripts/browse snapshot --tab <tab> --diff        # only what changed
scripts/browse snapshot --tab <tab> --find=<text> # lines that match, with context
scripts/browse click --tab <tab> --ref=<ref>
scripts/browse fill  --tab <tab> --ref=<ref> --value=<text>
scripts/browse press --tab <tab> --key=Enter
scripts/browse wait_for --tab <tab> --text=<text>
scripts/browse eval  --tab <tab> --expression='<js>'
scripts/browse screenshot --tab <tab> --output <file.png>
scripts/browse upload --tab <tab> --ref=<ref> --files='["/path/file"]'
scripts/browse handoff --tab <tab> --message="<what the user should do>"
scripts/browse tabs                               # your tabs and lent tabs
scripts/browse tabs --action=close --group=<task>
scripts/browse execute --tab <tab> --file <script.js>
scripts/browse tools                              # every tool
scripts/browse <tool> --help                      # one tool's options
```

Write tool options as `--name=value`: browse 0.1.5 refuses `--name value`
with "needs a value". Only `--tab`, `--json`, `--output`, and `--file` also
take a space. Tool results are JSON. `--json '<object>'` passes all arguments
at once.

### The same browser over MCP (optional, local config)

The CLI above is the default path. The browse binary also runs as an MCP
server (`browse mcp`, stdio) against the same relay, pairing, and browser
extension. To offer it as `mcp__browse` tools in Pi, add this entry to
`~/.pi/agent/mcp.json` (local config, not shipped in this package) and restart
Pi:

```json
{
  "mcpServers": {
    "browse": {
      "command": "<installed package>/skills/tooling/user-browser/scripts/browse",
      "args": ["mcp"]
    }
  }
}
```

Use the installed package's `scripts/browse` wrapper as the command, not a
self-updating `browse` binary: the wrapper pins the version and turns
automatic updates off, so MCP and CLI always talk to the same relay version.
Check with `pi mcp list`, which should report `browse: connected`.

If the `mcp__browse` namespace is absent, the MCP server is not configured in
`mcp.json`. That is a missing local entry, not a broken relay: pairing and
the relay are shared with the CLI, so a working `scripts/browse status` with
no MCP namespace means "not configured", never "the MCP relay path is
broken". Say which it is, then either add the entry above (ask first; it
changes local config) or use the CLI.

## 3. Work with a page

**Read.** Start with `snapshot`: it lists headings, tables, and every control
with a ref. Refs stay valid until the page navigates. Use `--find` to search
a long page and `--diff` after an action; `--diff` needs the same options as
the snapshot before it. Use `eval` to extract data in one
call:

```bash
scripts/browse eval --tab <tab> --expression='[...document.querySelectorAll("table tr")].map(r => r.innerText)'
```

**Act.** Act on refs from the latest snapshot. `click` and `fill` fail when
something covers the target and name the element on top: dismiss it, take a
new snapshot, and retry. Check the result with `snapshot --diff`.

**See.** `screenshot --output <file.png>` saves the viewport; add
`--fullPage` for the whole page. Open the file with the `read` tool. Image
pixels are CSS pixels, so `click --x=<x> --y=<y>` takes them as they are.

**Hand off.** When a page needs the user (a login, 2FA, a captcha, a
payment), run `handoff` with one plain sentence. The tab shows the message
and a Continue button, and the command waits until the user clicks it. Then
take a new snapshot: the page has changed.

**Many steps.** `execute --file <script.js>` runs one script with a
Playwright-style `page`, `snapshot()`, and `handoff()`. Use it when a task
needs many steps on one page.

## Set up

Do the browser steps with the user. They need their screen.

### Browser on this machine

1. The user installs the browse extension from the
   [Chrome Web Store](https://chromewebstore.google.com/detail/mfnicocicmmlkpjnaffgihfjhdgjkdjg).
2. Run `scripts/browse pair`. It prints a one-time code, valid for 10
   minutes, and waits for the browser.
3. The user opens the extension's setup page, clicks **Pair with a code**,
   and enters the code.
4. `scripts/browse status` shows the browser as connected.

The relay listens on `127.0.0.1` only. Do not run `browse install`: it edits
the configuration files of other agents.

### Browser on another computer

When the agent runs on one computer and the browser on another, the relay
must accept the extension's connection from the network. Use Tailscale: browse
does not encrypt this connection.

1. On the agent's computer, open the relay to the network:

   ```bash
   scripts/browse set hostname 0.0.0.0
   ```

   browse accepts only `127.0.0.1` or `0.0.0.0`, so it listens on every
   network. Other computers reach only the extension link; the relay's HTTP
   API still answers on `127.0.0.1` only.

2. If the agent's computer runs a firewall that denies incoming connections,
   allow the relay port on the Tailscale interface. With `ufw`, the user
   runs:

   ```bash
   sudo ufw allow in on tailscale0 to any port 19988,19990:19997 proto tcp
   sudo ufw status verbose    # "Default: deny (incoming)" must be set
   ```

   The relay uses port 19988, or the first free port from 19990 to 19997.
   A tailnet policy that lists ports must allow the same port.

3. Run `scripts/browse pair`. Get the address with `tailscale ip -4`; the
   address that `pair` prints can be a LAN address.
4. In the browser on the other computer, the user opens the extension's setup
   page, chooses **Connect an agent on another computer**, and enters
   `<tailscale-ip>:<port>` and the code. Use the IP address: a browser with
   Secure DNS may not resolve MagicDNS names.
5. `scripts/browse status` shows the browser as connected.

The extension must reach the relay directly. A TCP or HTTP proxy in front of
it, such as `tailscale serve`, fails the relay's Host check with
`403 Invalid Host header`.

When agents run as several accounts on one computer, each account needs its
own relay port, and each browser profile pairs with one relay. Set
`OPENCODE_BROWSER_PORT` in every environment that starts the agent for that
account, for example the login shell profile and
`~/.config/environment.d/` for systemd user services.

To show the user a dev server you run, bind it to this computer's Tailscale
IP (`tailscale ip -4`), not `127.0.0.1`, and open `http://<tailscale-ip>:<port>`.
The browser runs on the other computer, so `localhost` there is not this
computer.

To stop sharing, run `scripts/browse set hostname 127.0.0.1`. To remove a
browser, run `scripts/browse pair --revoke <browser>`;
`scripts/browse pair --list` shows the paired browsers.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `browse: @opencode/browse is missing` | Package dependencies not installed | Reinstall pi-agent-config |
| A pairing code is refused | It was used, expired after 10 minutes, or was mistyped five times | Run `scripts/browse pair` again |
| The remote browser never connects | Firewall, tailnet policy, wrong address, or the relay still on `127.0.0.1` | Check `scripts/browse status`, the `ufw` rule, the tailnet policy, and the Tailscale address |
| `403 Invalid Host header` from the relay port | A proxy forwards to the relay | Remove the proxy; the extension must connect to the relay directly |
| `navigate` returns `challenge` | A bot check or block page | Run `handoff` for the user to pass it |
| A command waits a long time on a hidden tab | The page pauses while hidden | Open the tab with `--keepVisible` |
| The relay runs an old configuration | It started before a change | `scripts/browse restart` |
| No `mcp__browse` namespace, but the CLI works | No `browse` entry in `~/.pi/agent/mcp.json` | Add the MCP entry in [The same browser over MCP](#the-same-browser-over-mcp-optional-local-config) and restart Pi, or use the CLI |
