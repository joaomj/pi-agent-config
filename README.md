# pi-agent-config

My rules, prompt templates, skills, and extensions for the
[Pi coding agent](https://pi.dev), installed as one Pi package.

## How it makes the agent work

- **Shared rules in every session.** [AGENTS.md](AGENTS.md) tells the agent to
  verify before it claims, fix root causes, make the smallest change, and ask
  only questions that only you can answer. It also tells the agent to speak
  to you as a busy executive: verdict first, plain everyday words, short by
  default, options with gains and costs when there is a choice — technical
  detail only when you ask for it. The `shared-rules` extension adds the
  rules to the system prompt, so none of your files change.
- **No stuck terminal.** [`foreground-limit`](extensions/foreground-limit.ts)
  moves any `bash` or `codemode` call to the background after 20 s. A message
  reports when the work ends. The agent keeps working instead of waiting.
  A moved `bash` command becomes a detached job under
  [`detached-promotion`](extensions/detached-promotion.ts) that survives
  closing Pi, ends within 30 minutes, reports its end only to the session
  that started it (a different session never inherits it), and is cleaned
  up after 24 hours. See
  [Background commands](docs/background-commands.md).
- **One copy only.** [`duplicate-guard`](extensions/duplicate-guard.ts) stops
  Pi at startup, with both sources named, when the package is configured twice.
  Two copies register the same tools, and Pi then does not start.
- **No editor hangs.** [`git-no-editor`](extensions/git-no-editor.ts) sets
  `GIT_EDITOR=true`, so `git commit` or `git rebase` never waits for an editor
  the agent cannot use.
- **Sessions you can find.** [`session-auto-name`](extensions/session-auto-name.ts)
  names an unnamed session `<folder>: <title>` — the session's own model
  writes a short title after the first reply. Session lists then show the
  project and the task, for example pi-courier's `/sessions` on the phone.
  A name from `/name` or `--name` is kept.
- **Compaction in seconds, for free.** [`fast-compaction`](extensions/fast-compaction.ts)
  makes no model call to shrink the conversation: it keeps the most recent
  20,000 tokens (Pi's `compaction.keepRecentTokens`) word for word and replaces
  the rest with a note pointing at a snapshot of the model-visible history
  on the current branch (no `!!` output, no abandoned branches), so the
  agent can search its own earlier decisions, tried-and-rejected paths, and
  exact tool output on demand instead of paying to summarize them.
- **Tickets to PRs with two decisions.** `/skill:ticket <ticket>...` carries
  one or more tickets from any tracker, a file, or pasted text through
  contract, code, and open PRs. CI, review, and merge stay with you. You
  decide at two gates for the whole batch; between them each ticket builds
  unattended in its own worktree, and the agent decides what it can undo and
  gives its reasons in the commits. The `ticket-harness` extension reads the
  contract from the file the ticket skill writes in the worktree's Git
  directory and keeps a build working until its done check passes, within a
  25-minute budget, and stops repeated failures. See [The pstack workflow](docs/pstack.md).
- **Models you approve.** The package writes its model policy to your global
  Pi settings: Kimi K3.2 Flash at high as the main and synthesizer model,
  DeepSeek V4.1 Flash 1214 at low for every subagent, and 250k context and
  20k output limits for both. Before any subagent launch, a gate lists the
  exact model and thinking for every agent or task and asks for your yes;
  if you decline, it asks which model each agent should use instead. See
  [Model policy](docs/extensions.md#model-policy).
- **Permission checks.** The bundled
  [`@gotgenes/pi-permission-system`](https://www.npmjs.com/package/@gotgenes/pi-permission-system)
  gate allows by default, so
  most tool calls never prompt, MCP calls from `codemode` included. It denies
  destructive actions and credential reads, and asks before pushes, merges,
  installs, PR and issue writes, and Atlassian and Slack writes; local
  commits never prompt.
- **Secrets the agent never sees.** With
  [`proton-pass-placeholders`](extensions/proton-pass-placeholders.ts), the
  agent writes `{{pass://Vault/Item/field}}` in a command. The value comes from
  Proton Pass when the command runs and is hidden in the output. The agent
  cannot call `pass-cli` itself, so it cannot browse the vault. See the
  [`proton-pass`](skills/tooling/proton-pass/SKILL.md) skill.
- **Fast search.** [`@ff-labs/pi-fff`](https://www.npmjs.com/package/@ff-labs/pi-fff)
  adds indexed file and content search.
- **Your own browser.** The [`user-browser`](skills/tooling/user-browser/SKILL.md)
  skill lets the agent read and operate your Chrome or Brave, with your
  logins, through the bundled [browse](https://github.com/anomalyco/browse)
  relay and its browser extension. The agent works in its own background tabs
  and hands logins back to you. When the agent runs on another computer, the
  extension connects to it over Tailscale.
- **Commands and skills.** Replies are plain by default; if one still reads
  like jargon, [`/bro`](prompts/bro.md) restates it in plain words.
  [Skills](skills/) cover the pstack ticket flow, technical writing,
  self-improvement from session logs and repository history, Proton Pass
  credentials, your own browser, and chat messages in your own voice
  ([`chat-prose`](skills/writing/chat-prose/SKILL.md)).
  The [`/review`](prompts/review.md) prompt checks a change against its ticket
  when you ask for one. The [`/address-review`](prompts/address-review.md)
  prompt takes a review comment URL, fixes its findings on the PR branch,
  commits and pushes, and posts a comment answering any questions the review
  asked. The [`swarm`](skills/swarm/SKILL.md) skill runs whenever you ask for
  subagents, async agents, parallel agents, helpers, or a swarm. It fans a
  hard problem out to parallel workers seeded with deliberately different
  vocabularies, communities, and source types (so they do not all return
  the same top search hits), checks that the opposite answer could have
  turned up, synthesizes their findings in one strong pass, and runs the
  one smallest test that would settle the strongest disagreement. Workers
  are plain subagent calls that fetch the web with `curl` from `bash`,
  proven by a one-worker preflight probe before fan-out; a verified
  per-lens file manifest (failed drafts quarantined, never globbed into
  synthesis) keeps findings attached to the right lens. Models come from
  the package's global policy: Kimi K3.2 Flash at high for you, the
  parent and the synthesizer, and DeepSeek V4.1 Flash 1214 at low for
  workers. Before every subagent launch, a gate lists the exact models
  and thinking and asks for your yes; if you decline, it asks which
  model each agent should use instead. Workers run in the background:
  launches return at once and a completion wake resumes the session, so
  the main conversation stays responsive. It uses
  [`pi-lean-sub`](https://www.npmjs.com/package/pi-lean-sub), which this
  package bundles, as [Extensions in use](docs/extensions.md#subagents)
  describes.

The package does not add providers, credentials, or MCP servers. It writes
your model policy into the global settings and models files: Kimi K3.2
Flash at high as the main and synthesizer model, DeepSeek V4.1 Flash 1214
at low as the subagent default, and explicit 250k context and 20k output
limits for both. See [Model policy](docs/extensions.md#model-policy). It also
writes your permission policy: the [shipped rules](permissions/pi-permission-system.json)
plus your own, which it keeps in `config.local.json`. See
[Permission checks](docs/extensions.md#permission-checks).

## Install

You need Pi 1.4.0 or later, Node.js 22.19 or later, and Git.

```bash
pi install npm:@joaomj/pi-agent-config@0.22.0
```

Then restart Pi. Running sessions do not load the package.

If you installed an older version with `install.sh`, or any bundled package
on its own, follow [Install and upgrade](docs/install.md) instead. Two copies
of one extension stop Pi from starting.

You can also hand the job to your agent: *"Install
github.com/joaomj/pi-agent-config by following docs/install.md."* It checks
each step and asks you where a decision is needed.

## Update and remove

- Update: read [CHANGELOG.md](CHANGELOG.md) first. If `pi list` shows
  `pi-cached-compaction` anywhere, remove it before updating (`pi remove
  npm:pi-cached-compaction`, plus `pi remove -l npm:pi-cached-compaction`
  when it is listed under Project packages) and check `pi list` shows none
  left: `pi update --extensions` does not remove separate packages, and
  its compaction handler must not run alongside this package's
  `fast-compaction`. Then run `pi update --extensions` — it installs the
  newest published version.
  First run `pi list`: if `pi-agent-config` is listed from a local path
  (a development checkout) or from git, remove that entry with
  `pi remove <the source shown>` (add `-l` if `pi list` shows it under
  Project packages), then install from npm — any two entries for this
  package stop Pi from starting.
- Roll back: install an older published version, for example
  `pi install npm:@joaomj/pi-agent-config@0.22.0`.
- Remove: `pi remove npm:@joaomj/pi-agent-config`. This also removes
  the bundled packages.
- Turn off one part: see [Turn off one part](docs/install.md#turn-off-one-part).

## More

- [Extensions in use](docs/extensions.md): what each bundled package does and
  what it costs.
- [Background commands](docs/background-commands.md): how long-running
  commands survive closing Pi.
- [Workflow scope](docs/tech-context.md) and [Model setup](docs/model-setup.md).
- [Contributing](CONTRIBUTING.md): checks and releases.
- [Evals](evals/README.md): tasks that score this package by outcome,
  full package versus bare Pi.
- [Next steps](docs/next-steps.md): open work on the ticket flow.

Retain the license notices when you copy resources, including
[prompts/LICENSE](prompts/LICENSE).
