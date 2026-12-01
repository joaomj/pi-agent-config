# Next steps

Work that is planned but not in this package. Each item records the problem it
solves, the evidence behind the design, and the check that says it is done.

## Keep credentials out of the agent's view

**Status:** not started. Decision taken: build our own broker tool. Do not
adopt a third-party agent proxy for this.

### Problem

An agent session starts with `pass-cli` logged in as the agent. Its token sits
in the session directory and in the process environment, so the agent can read
it. With the token, the agent reads every field of every item its grants cover,
at any time, without asking. Vault and item grants control which items the agent
reaches. They do not control whether the agent sees the value.

### What is verified today

Checked against pass-cli 2.7.0 (installed) and the source of v2.8.0
(`github.com/protonpass/pass-cli`):

- An item grant encrypts only that item's keys to the agent token
  (`pass/src/personal_access_token/grant.rs`, `prepare_item_access_keys`). The
  vault key stays with the owner, so the agent cannot decrypt other items in the
  same vault. A vault grant shares every share key instead
  (`prepare_vault_access_keys`).
- A grant covers the whole item: username, password, TOTP, note, and custom
  fields. There is no per-field grant. The workaround is an item that holds only
  what the agent needs.
- There is no per-use approval. `PROTON_PASS_AGENT_REASON` is written by the
  agent and logged after the read, so it reports access and does not gate it.
- An agent session lasts 2 hours and cannot hold a lock. The shortest token
  lifetime is 1 hour.
- `pass-cli run` masks resolved values in the child's output. The child can still
  encode a value, write it to a file, or send it out.

Survey of the Pi package gallery for an existing solution (~400 packages with
the `pi-package` keyword; 28 candidate READMEs read; no match for "proton" or
"pass-cli"):

- HTTP credential proxies (`nono`, `pi-doorman`/doorman, `latchkey`,
  `keyshroud`) keep a key outside the agent and swap it in on the wire. They hold
  their own credential store and none reads Proton Pass. doorman is deprecated
  for new deployments.
- Pi vault extensions (`@lennix1337/pi-vault`, `pi-1password`, `pi-secret`,
  `pi-lockbox`, `@xynogen/pix-env`) inject a value into a child process of the
  agent and mask the output. The value is one `base64` away from the transcript,
  which is the weakness of `pass-cli run`.
- `@pinchpass/cli` asks a human for one secret per use and writes it to `.env`. It
  fits a hand-over, not a vault.

### Design: a dedicated broker user

The security property comes from the operating system, not from a convention the
agent follows. The token lives in an account the agent cannot read, and the
agent's only path to a secret is a wrapper that runs a fixed action.

- A local user `passbroker` owns the Proton Pass token and a session directory
  (`PROTON_PASS_SESSION_DIR`, mode 0700, outside `/tmp`).
- That user runs `pass-cli login` once. The agent never sees the token and never
  runs `pass-cli` itself.
- The agent runs `sudo passbroker-run <profile>` with `NOPASSWD`. The sudoers
  entry allows that exact command and nothing else for the agent's user, so the
  agent cannot borrow the account for `cat` or a shell.
- A profile is a root-owned file that fixes what runs and which references it
  gets. Names are static; the agent passes a name, never a reference or a value.

```text
passbroker-run deploy-staging
  -> DB_PASSWORD='pass://Staging/Database/password' pass-cli run -- ./deploy.sh
```

- An unknown profile, a malformed name, or a failed login exits non-zero with one
  line and no values.
- Profiles marked `approve` wait for the owner to confirm before the value
  resolves: a desktop notification with a yes/no action, or a file the owner
  writes. A timeout is a refusal.
- Each call logs the profile name and its reason to `pass-cli agent monitor` and
  appends one line to a local log.

What this stops: reading or listing secrets from the agent, moving the token into
another session, and reaching an item that has no profile. What it does not stop:
using any profile the agent is allowed to use, and copying what a profile prints.
That is why a profile runs one action and never "run this command with these
secrets". A profile that resolves a secret into an environment the agent controls
gives the property away.

### Done check

Run each line as the agent's user, on a test item:

1. `cat ~passbroker/.pass/session` fails with permission denied.
2. `env | grep pst_` prints nothing, and `pass-cli item list` fails.
3. `sudo passbroker-run deploy-staging` succeeds, and the secret is absent from
   the output and from `ps`.
4. `sudo passbroker-run runner-up` fails, and `sudo -u passbroker /bin/sh` fails.
5. `pass-cli agent monitor <name>` shows the profile's reason for the call.
6. `sudo passbroker-run` with an approval profile blocks until the owner answers,
   and refuses on timeout.

### Open decisions

1. **Approval channel.** A desktop notification (works on the workstation, not on
   a headless server) or a file and a Tailscale/ntfy ping (works everywhere, one
   extra step for the owner). Recommendation: start with the file, because it
   needs no daemon and survives an SSH session.
2. **SSH and sudo passwords.** An SSH key file under `passbroker` is readable by
   nothing else but usable only through a profile that runs a fixed command. A
   signing oracle (an `ssh-agent` socket owned by `passbroker`) lets the agent
   sign with the key whenever it wants. Recommendation: fixed-command profiles
   for now; decide on the socket when a task needs interactive SSH.
3. **Where profiles live.** Allowing `passbroker-run <profile>` in sudoers and
   owning the profile files as root keeps the agent from adding one. Confirm that
   layout before implementation.
4. **Turn it into a tool.** A shell wrapper is enough to prove the property. Ship
   an extension or a package only if the wrapper stops being readable.

Follow-up in this repository: `skills/tooling/proton-pass/SKILL.md` currently
tells the agent to run `pass-cli login` with the token in its own environment.
Update section 8 to point at the broker once it exists.
