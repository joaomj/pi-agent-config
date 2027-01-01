# Extensions in use

This catalog describes the third-party packages that this package bundles.
[Install and upgrade](install.md) has the install steps. Review a
package's source before you install it: extensions run code with your local
permissions. Provider settings, MCP connections, and credentials are not shared.

## Bundled packages

`pi install npm:@joaomj/pi-agent-config` installs these
packages as npm dependencies at the versions pinned in
[package.json](../package.json). Do not install them separately: two copies of
one extension register the same tool, and Pi then does not start. Turn one off
with a package filter, as [Turn off one part](install.md#turn-off-one-part) shows.

### Indexed file search

[`@ff-labs/pi-fff`](https://www.npmjs.com/package/@ff-labs/pi-fff) 0.12.1
provides `fffind` and `ffgrep`.

### Background commands

[`detached-promotion`](../extensions/detached-promotion.ts) owns the `bash` tool:
a command still running at the limit becomes a detached job that survives the
session, ends within a fixed 30-minute deadline, and reports its end with the
log tail to the session that started it (a different session never inherits
it). `background: true` starts such a job at once and `waitFor` promotes
when its text appears. It adds the `job_output`, `job_tasks`, and `job_kill`
tools, the `/jobs` command, and the `ctrl+shift+b` shortcut.

`detached-promotion` also applies the limit to calls that set `timeout` or
start with `sleep`. This package adds [`foreground-limit`](../extensions/foreground-limit.ts), which
sets the limit to 20 seconds, applies it to `codemode` too, and sets the
variable the limit is read from. Change it with `PI_BG_BASH_PROMOTE_MS` (milliseconds) or
`/bgtimer <seconds>`. See [Background commands](background-commands.md).

Job logs live under `$XDG_STATE_HOME/pi-detached/`, outside the project.

### Permission checks

The bundled [`@gotgenes/pi-permission-system`](https://www.npmjs.com/package/@gotgenes/pi-permission-system)
asks or denies before tool calls, MCP calls from `codemode` included. The
default is allow: a command or tool no rule matches runs without a prompt.
Only two kinds of action are stopped: destructive or credential-exposing
ones are denied, and ones others can see or installs are asked about
first. Its prompt offers yes, no, and (where the ask allows it) a
session-scoped grant; session answers are memory only, never written to
the policy files and forgotten when the session ends — to allow something
permanently, add a rule to `config.local.json` as below. A subagent's ask
is forwarded to the session that launched it, so the operator (or that
session's authorizer chain) decides in the main conversation; an ask with
nobody to answer is denied after a 10-minute timeout. It reads its policy
from `~/.pi/agent/extensions/pi-permission-system/config.json`; on first
start it adopts any `local.json` left by the former home gate, minus a
rule that asked before every commit.

This package ships the policy in
[permissions/pi-permission-system.json](../permissions/pi-permission-system.json),
and [`permission-policy`](../extensions/permission-policy.ts) writes
`config.json` from it at every start, so an update brings the new rules. The
shipped policy:

- denies reads of credentials and `.env` files, commands that print or
  send out secrets, and commands touching `~/.ssh`, `~/.aws`, or the
  kubeconfig;
- denies destructive actions instead of asking: `dd`, `shred`, `mkfs`,
  `sudo`, discarding work (`git reset`, `git checkout .`, `git clean`,
  force-deleting branches, dropping a stash), other permission modes
  than `chmod +x`, `u+x`, `600`, and `700`, destroying cloud resources
  (delete and destroy, not creation), and `git filter-branch`. Deleting
  asks (`rm`/`rmdir`), except that removals targeting home paths, `..`
  escapes, braces or a trailing slash are denied outright; a removal
  naming only a `/tmp` target runs, as does `rm`
  inside a ticket worktree (the ticket link below, which only ever sees
  asks, never denies);
- asks before actions others can see — pushes, merges, tags, installs,
  PR and issue writes, and cloud changes — also when a git option such as
  `-C <dir>` comes before the subcommand; local history edits such as
  rebase and cherry-pick run without a prompt;
- asks before Atlassian writes (Jira, Confluence, Bitbucket) and Slack writes;
  their reads run without a prompt;
- lets local commits run without a prompt, except a commit naming a
  `PLAN-*.md` file in the command text, which it denies (it does not look
  at which files are staged);
- denies `git add -A`, `--all`, and `.`, with a reason that asks for named
  paths;
- lets `gh api` reads run, and asks when a flag such as `-X`, `-f`, `-F`, or
  `--input` makes it a write;
- lets `curl` reads run, and asks when it sends data, uploads, sets
  credentials or cookies, or writes a file outside `/tmp`; a `curl`
  whose text expands a shell variable or backtick command is denied
  (it can smuggle a credential into the address);
- asks before a shell that reads its script from stdin, such as
  `curl ... | sh`. A command that runs other commands the gate cannot
  see as units (`find -exec`, sed's `e` command) and an unterminated
  here-doc still ask, because the gate cannot verify they are neither
  visible nor destructive; awk `system(` is denied outright.

`scripts/permission-probes.tsv` lists commands with the decision the policy
must give, and `scripts/check-permission-policy.sh` checks each one in PR CI. Bash commands are
read with a tree-sitter shell parser, so each command the shell would run —
in chains, pipelines, substitutions, loops and conditionals — is a unit;
payloads inside `$()`, `bash -c`, pipes to a shell and similar are judged
too, and a command a wrapper hides (`sudo`, `env`, `xargs`, `find -exec`)
is floored to an ask, tightened to a deny when its payload is denied.
Spellings are expanded before matching (paths resolved against the
working directory, short-option clusters split), so `git -C <dir> push`,
`timeout 30 git push`, `echo hi && git push` and `curl -fsSd` all ask.
Two consequences worth knowing: a benign `bash -c "echo hi"` asks (the
wrapper floor), and a removal after `cd` asks in the main session while
the ticket link can still allow it inside the worktree.

Your own rules go in `config.local.json`, next to `config.json`. A rule there replaces
the shipped rule of the same pattern, and a new pattern goes last, so it wins
over the shipped catch-alls. You can also edit `config.json` directly: at the
next start, `permission-policy` moves your changes into `config.local.json` and keeps
the previous file as `config.json.bak`. On an account that already had a
policy, the first start moves its own rules into `config.local.json` the same way. A
shipped rule that you delete comes back; to turn one off, give its pattern
another action in `config.local.json`. `scripts/check-permission-policy.sh` tests
these cases.

Atlassian rules cover every tool of an MCP server whose name contains
"atlassian", except reads (`get*`, `list*`, `search*`, `lookup*`,
`download*`, `fetch`, `atlassianUserInfo`). Under another server name, only
tools with Jira, Confluence, or Bitbucket in their names ask.

Coding work runs in a fresh worktree off the remote default branch (see
the shared rules), and [`worktree-cleanup`](../extensions/worktree-cleanup.ts)
remembers worktrees a session created: it offers once per session to
delete them — at session start for leftovers a resumed session restored,
or when leaving the session (a quit itself cannot prompt; the terminal
UI is already stopped by then). Branches are kept, and declining leaves
them in place.

Known gap: an option between `git commit` and its message, such as `--author`
or `--no-gpg-sign`, is not matched by any rule. The global `commit.gpgsign`
default is the backstop.

### Fast compaction

[`fast-compaction`](../extensions/fast-compaction.ts) replaces Pi's compaction
summarizer — and the separately installed `pi-cached-compaction`, which this
section supersedes. On every compaction (manual or automatic) it makes **no
model call**: Pi's preparation already chose the cut point
(`compaction.keepRecentTokens`, 20,000 tokens by default), so it keeps those
recent messages word for word and swaps everything older for a short note
pointing at a snapshot written next to the session file
(`<session>.history.jsonl`). The snapshot holds the model-visible entries of
the current branch (`event.branchEntries`, the active path), with `!!`
command output (`excludeFromContext`, never sent to the model), system
messages, non-conversation entries, and context-edited-away content left
out and context edits applied; abandoned `/tree` branches are absent
because they are not on the active path. The note tells the agent to search
the snapshot — not the raw session log, which still contains the excluded
output and abandoned branches — for earlier decisions and their reasons,
paths already tried and ruled out, exact errors and wording, and full tool
output, rather than guess, and says the kept recent messages win where they
disagree with the older snapshot. If the snapshot cannot be written, the
extension steps aside and Pi's summarizer runs. Cost is a few hundred note
tokens; wall time is the entry write.

Two consequences to know:

- An in-memory session has no session file, so there the extension steps
  aside and Pi's summarizer runs as before.
- Do not keep `pi-cached-compaction` installed alongside it (`pi remove
  npm:pi-cached-compaction`, plus `pi remove -l npm:pi-cached-compaction`
  when `pi list` shows it under Project packages, and drop its
  `cachedCompaction` settings key): two `session_before_compact` handlers
  fight over one compaction result. `pi update --extensions` does not
  remove it — update only refreshes the packages already listed, and this
  is a separate entry — so remove it explicitly on every machine and check
  `pi list` shows none left, on every install and upgrade path (see
  [Remove `pi-cached-compaction` (every path)](install.md#remove-pi-cached-compaction-every-path)).

The old local extensions `~/.pi/agent/extensions/exit.ts` (a `/exit` alias;
Pi already has `/quit`) and `plan-file-guard.ts` are not shipped and should
be deleted where present, as the package owner decided. Note the permission
policy is **not** the same protection as `plan-file-guard.ts`: it only
denies `PLAN-*.md` when the filename appears in the `git add` or
`git commit` command text, and denies a few bulk `git add` forms; it does
not inspect the staged files, so a `PLAN-*.md` file staged earlier still
commits silently under a plain `git commit -m ...` (the shipped probe
expects `allow` there). The local guard checked the staged filenames
before every commit and the worktree for `git commit -a` / `git add -u`,
which nothing shipped replaces — that gap is accepted by the owner.
`scripts/check-fast-compaction.sh` checks the handler passes the kept tail
through, writes a snapshot that exposes no `!!` output or edited-away
content, and steps aside without a session file or a writable snapshot.

### User browser

[`@opencode/browse`](https://github.com/anomalyco/browse) 0.5.2 provides the
`browse` CLI and relay, a native binary for each platform. The relay runs next
to the agent; the browse extension from the Chrome Web Store runs its commands
in the user's browser. The
[`user-browser`](../skills/tooling/user-browser/SKILL.md) skill runs it
through `scripts/browse`, which turns off browse's automatic updates so the
pinned version stays, and adds the rules for using the user's accounts and the
steps to pair a browser on this computer or over Tailscale. It needs Node.js 22
or later and a Chromium-based browser. It adds no tools, so it costs nothing
until a task loads the skill. An optional local MCP entry
(`browse mcp` through the same wrapper) is documented in the
[user-browser skill](../skills/tooling/user-browser/SKILL.md#the-same-browser-over-mcp-optional-local-config);
it is local config, not part of this package.

### Plan mode

[`pi-plan-mode-lean`](https://www.npmjs.com/package/pi-plan-mode-lean) is
bundled in this package and provides the read-only `/plan` mode (the lean
one-tool facade over `@narumitw/pi-plan-mode`). Do not install it, or
`@narumitw/pi-plan-mode`, separately: two copies would register
conflicting plan tools. A small bundled switch
([`plan-mode-default`](../extensions/plan-mode-default.ts)) sets the
upstream `PI_PLAN_MODE` switch for interactive sessions that have not set
it themselves, so new sessions start in plan mode: the agent explores,
asks or discusses, and proposes a plan; edits start only after you
approve it in the plan menu (implement here, start fresh and implement,
save for later, or discard). The switch removes the value it set once
plan mode has read it, so a nested headless `pi` spawned from the
session does not inherit it and start read-only by mistake. Headless
sessions (subagent children included) never enter plan mode this way,
and `/plan exit` leaves it for
the rest of the session. Launching with `PI_PLAN_MODE=0 pi` opts a
session out before it starts.

### Model policy

[`model-policy`](../extensions/model-policy.ts) writes this package's model
defaults into Pi's global `settings.json` and `models.json` at every start:
Muse Ember 1.1 at xhigh thinking for the main/parent model and the
synthesizer (`opencode-go/muse-ember-1.1:xhigh`), the same model at medium
thinking for subagents (`opencode-go/muse-ember-1.1:medium`), and explicit
limits of 250,000 context tokens and 20,000 output tokens. On the $10 Go
plan, Muse buys the most worker tasks per token spent: DeepSeek V4.1 Flash
low scores about the same but burns roughly twice the output tokens, and
Kimi K3.2 Flash high spends a $15 allowance where Muse has $60.
A start that changes either file says so in the session. To keep your own
deliberate `/model` choice instead, set `PI_AGENT_CONFIG_MODEL_POLICY=off`:
the startup rewrite is skipped (launches are still stamped and blocked
against the session model). An unreadable settings or models file no longer
drops the extension: it reports the file once and blocks subagent launches
until fixed.
It also fills `subagents.defaultModel`, `subagents.synthesizerModel`, and
`subagents.agentOverrides` in `settings.json`, so every session and every
lean-sub agent gets the same defaults without a project override.

No launch is put to the user. Before a `subagent` launch executes, the
extension stamps each task with its resolved model and thinking level, and
hard-blocks any launch — except the synthesizer, deliberately staffed at
main grade — that resolves to the session's own model and thinking level,
so parallel work never silently inherits the expensive main model. The
block names the agent and the session spec and tells the agent to relaunch
with a different model or thinking level (the policy default is the
subagent spec above). Resuming an existing run is not gated.

### Subagents

[`pi-lean-sub`](https://www.npmjs.com/package/pi-lean-sub) 1.0.3 is
bundled in this package and provides the `subagent` and
`subagent_manage` tools the [`swarm`](../skills/swarm/SKILL.md) skill uses.
Do not install it — or any other package registering a `subagent` tool
(for example `@pi-plugins/subagent` or `pi-subagents`) — separately:
two copies register the same tool and Pi then does not start. Runs are
async by default: a launch returns at once, the session stays free,
and a completion wake starts a later turn with the result. Children
are fresh in-process sessions with no conversation history and no
`subagent` tool of their own. Installing it only loads the tools.
Nothing spawns until you ask; the `swarm` skill runs when you ask for
subagents, async agents, parallel agents, helpers, or a swarm.

Models come from the global [model policy](#model-policy): every launch is
stamped with its resolved spec, and one resolving to the session's own
model is blocked; nothing inherits the session model silently.

The `swarm` skill also bootstraps two custom agents (`swarm-worker` and
`swarm-synthesizer`) in the agent dir on first use. Their `tools` lists
name the `fffind` extension tool, which is what makes lean-sub load
extensions — including this package's permission gate — inside child
sessions; its built-in agents run without extensions, so the trust guard
blocks built-in `worker`/`reviewer`/`oracle` launches (a custom agent of
the same name carrying an extension tool passes). A swarm launch
is refused when a project `.pi/agents/swarm-*.md` would shadow the
user-level agent, or when the project is untrusted and carries
`.pi/extensions/` (lean-sub children do not inherit the parent's trust
decision; the guard in [`subagent-trust-guard.ts`](../extensions/subagent-trust-guard.ts)
blocks the launch in the parent instead). At most 8
children run at once (the package sets that ceiling by default when
`PI_LEAN_SUBAGENTS_MAX_CONCURRENCY` is unset; a user-set value wins);
further workers queue inside the extension and the group completion
wake still arrives once, when all have finished. The ceiling is not a
target fan-out size.


## Evaluated and not installed

These were reviewed and deliberately left out. Reasons are recorded so the
evaluation is not repeated without new evidence:

- `@narumitw/pi-usage`: provider quota dashboard. Left out: version 0.68.1 has no
  Anthropic provider. Other packages with Anthropic support (`@sreetej510/pi-usage`,
  `@llblab/pi-claude-usage`, `@hk_net/pi-usage-bars`) read Pi's `anthropic` OAuth
  login, and no Claude subscription is configured here. `@j3pf/piquota` reads the
  Claude Code credentials file, which this setup no longer keeps.
- `@open-plan-annotator/pi-extension`: visual plan annotation in the browser.
  Skipped: high interaction friction for a step the local plan workflow already covers.
- `pi-powerline-footer`: powerline status bar and editor chrome. Skipped: heaviest
  render and input overhead of the reviewed set, mostly cosmetic, and it competes
  for the same footer space as the task list and usage segments above.
