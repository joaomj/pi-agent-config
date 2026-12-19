# pi-agent-config

My rules, prompt templates, skills, and extensions for the
[Pi coding agent](https://pi.dev), installed as one Pi package.

## How it makes the agent work

- **Shared rules in every session.** [AGENTS.md](AGENTS.md) tells the agent to
  verify before it claims, fix root causes, make the smallest change, and ask
  only questions that only you can answer. The `shared-rules` extension adds
  the rules to the system prompt, so none of your files change.
- **No stuck terminal.** [`foreground-limit`](extensions/foreground-limit.ts)
  moves any `bash` or `codemode` call to the background after 20 s, makes
  `subagent` runs async, and caps `bg_wait` at 20 s. A message reports when the
  work ends. The agent keeps working instead of waiting.
- **One copy only.** [`duplicate-guard`](extensions/duplicate-guard.ts) stops
  Pi at startup, with both sources named, when the package is configured twice.
  Two copies register the same tools, and Pi then does not start.
- **No editor hangs.** [`git-no-editor`](extensions/git-no-editor.ts) sets
  `GIT_EDITOR=true`, so `git commit` or `git rebase` never waits for an editor
  the agent cannot use.
- **Sessions you can find.** [`session-auto-name`](extensions/session-auto-name.ts)
  names an unnamed session `<folder>: <title>`. The first prompt gives a name
  at once; after the first reply, the session's own model writes a short title
  in the background. Session lists then show the project and the task, for
  example pi-courier's `/sessions` on the phone. A name from `/name` or
  `--name` is kept, and a failed title call keeps the first name.
- **Tickets to PRs with two decisions.** `/skill:ticket <ticket>...` carries
  one or more tickets from any tracker, a file, or pasted text through
  contract, code, and open PRs. CI, review, and merge stay with you. You
  decide at two gates for the whole batch; between them each ticket builds
  unattended in its own worktree, and the agent decides what it can undo and
  gives its reasons in the commits. The `ticket-harness` extension keeps a
  build working until the contract's done check passes, within a 25-minute
  budget, and stops repeated failures; a fresh `reviewer` subagent checks the
  diff before the PR. See [The pstack workflow](docs/pstack.md).
- **Permission checks.**
  [`@gotgenes/pi-permission-system`](https://www.npmjs.com/package/@gotgenes/pi-permission-system)
  asks or denies before tool calls, MCP calls from `codemode` included. The
  package keeps the policy current: it blocks credential reads and asks before
  pushes, PR and issue writes, and Atlassian and Slack writes.
  [`pi-subagents`](https://www.npmjs.com/package/pi-subagents) runs child
  sessions under the same checks.
- **Secrets the agent never sees.** With
  [`proton-pass-placeholders`](extensions/proton-pass-placeholders.ts), the
  agent writes `{{pass://Vault/Item/field}}` in a command. The value comes from
  Proton Pass when the command runs and is hidden in the output. The agent
  cannot call `pass-cli` itself, so it cannot browse the vault. See the
  [`proton-pass`](skills/tooling/proton-pass/SKILL.md) skill.
- **Fast search.** [`@ff-labs/pi-fff`](https://www.npmjs.com/package/@ff-labs/pi-fff)
  adds indexed file and content search.
- **Visibility.** The [Claude usage](extensions/claude-usage/index.ts) extension
  shows the Claude subscription quota in the footer.
- **Your own browser.** The [`user-browser`](skills/tooling/user-browser/SKILL.md)
  skill lets the agent read and operate your Chrome or Brave, with your
  logins, through the bundled [browse](https://github.com/anomalyco/browse)
  relay and its browser extension. The agent works in its own background tabs
  and hands logins back to you. When the agent runs on another computer, the
  extension connects to it over Tailscale.
- **Commands and skills.** The [`/bro`](prompts/bro.md) command restates
  the last reply in plain words. [Skills](skills/) cover the pstack ticket
  flow, review of a change against its ticket, technical writing,
  verification skills, self-improvement from session logs and repository
  history, Proton Pass credentials, your own browser, and chat messages in
  your own voice ([`chat-prose`](skills/writing/chat-prose/SKILL.md)).

The package does not change your providers, models, or MCP servers. It does
write your permission policy: the [shipped rules](permissions/pi-permission-system.json)
plus your own, which it keeps in `local.json`. See
[Permission checks](docs/extensions.md#permission-checks).

## Install

You need Pi 1.4.0 or later, Node.js 22.19 or later, and Git.

```bash
pi install git:github.com/joaomj/pi-agent-config@v0.14.0
```

Then restart Pi. Running sessions do not load the package.

If you installed an older version with `install.sh`, or any bundled package
on its own, follow [Install and upgrade](docs/install.md) instead. Two copies
of one extension stop Pi from starting.

You can also hand the job to your agent: *"Install
github.com/joaomj/pi-agent-config by following docs/install.md."* It checks
each step and asks you where a decision is needed.

## Opt-in add-ons

These need a decision or extra software from you, so the package does not
bundle them. [Add-ons](docs/add-ons.md) has the setup steps.

- **Claude subscription transport**: use a paid Claude plan through the Claude
  Code login.

## Update and remove

- Update: run the install command with a newer tag. Read
  [CHANGELOG.md](CHANGELOG.md) first. A git source replaces the older tag; a
  local path stays a separate entry, so remove one of the two.
- Roll back: install an older tag the same way.
- Remove: `pi remove git:github.com/joaomj/pi-agent-config`. This also removes
  the bundled packages.
- Turn off one part: see [Turn off one part](docs/install.md#turn-off-one-part).

## More

- [Extensions in use](docs/extensions.md): what each bundled package does and
  what it costs.
- [Workflow scope](docs/tech-context.md) and [Model setup](docs/model-setup.md).
- [Contributing](CONTRIBUTING.md): checks and releases.
- [Next steps](docs/next-steps.md): open work on the ticket flow.

Retain the license notices when you copy resources, including
[prompts/LICENSE](prompts/LICENSE).
