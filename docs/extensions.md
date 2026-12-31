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

This package's own [`permission-gate`](../extensions/permission-gate.ts) asks
or denies before tool calls, MCP calls from `codemode` included. The default
is allow: a command or tool no rule matches runs without a prompt. Only
two kinds of action are stopped: destructive or credential-exposing ones
are denied, and ones others can see or installs are asked about first. A prompt offers five
choices — yes once (`y`), yes for the suggested patterns for this session
(`s`), yolo (`a`: allow every ask for this session, while destructive and
credential actions still deny), no (`n`), and no with a reason (`r`,
returned to the agent) — one press each. Session answers are memory only: they are never written to
the policy files and are forgotten when the session ends; to allow
something permanently, add a rule to `local.json` as below. Pressing `s`
applies the suggested patterns as shown for this session, with no editing
step. The prompt lists every unit of the call with its verdict
(`?` asks, `+` already allowed), and wraps every line to the terminal
width — Pi crashes outright on a rendered line wider than the terminal,
which a long "yes for this session" pattern list used to produce. It reads its policy from
`~/.pi/agent/extensions/permission-gate/config.json`; on first start it adopts
any `local.json` left by the former third-party add-on, minus a rule that
asked before every commit.

This package ships the policy in
[permissions/permission-gate.json](../permissions/permission-gate.json),
and [`permission-policy`](../extensions/permission-policy.ts) writes
`config.json` from it at every start, so an update brings the new rules. The
shipped policy:

- denies reads of credentials and `.env` files, commands that print or
  send out secrets, and commands touching `~/.ssh`, `~/.aws`, or the
  kubeconfig;
- denies destructive actions instead of asking: deleting files (`rm`,
  `dd`, `shred`, `mkfs`), `sudo`, discarding work (`git reset`,
  `git checkout .`, `git clean`, force-deleting branches, dropping a
  stash), other permission modes than `chmod +x`, `u+x`, `600`, and `700`,
  destroying cloud resources (delete and destroy, not creation), and
  `git filter-branch`. Deleting is allowed when every target is under
  `/tmp` or has a `worktree` segment, as is `rm` inside a ticket worktree
  (the ticket link below);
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
read with a shell parser (`unbash`), so each command the shell would run —
in chains, pipelines, substitutions, loops and conditionals — is a unit,
sliced from the source; commands inside substitutions and here-doc bodies
come from a scanner, and a command the parser rejects falls back to a hand
splitter. Units are normalized before matching (leading assignments and
wrappers and `git` global options are stripped), so `git -C <dir> push`, `timeout 30 git push`, and
`echo hi && git push` all ask. A short-option
cluster of three or more letters, such as `curl -fsSd`, is not matched by the
write rules.

Your own rules go in `local.json`, next to `config.json`. A rule there replaces
the shipped rule of the same pattern, and a new pattern goes last, so it wins
over the shipped catch-alls. You can also edit `config.json` directly: at the
next start, `permission-policy` moves your changes into `local.json` and keeps
the previous file as `config.json.bak`. On an account that already had a
policy, the first start moves its own rules into `local.json` the same way. A
shipped rule that you delete comes back; to turn one off, give its pattern
another action in `local.json`. `scripts/check-permission-policy.sh` tests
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

### Subagents

[`pi-lean-sub`](https://www.npmjs.com/package/pi-lean-sub) 1.0.3 is
bundled in this package and provides the `subagent` and
`subagent_manage` tools the [`/swarm`](../prompts/swarm.md) prompt uses.
Do not install it — or any other package registering a `subagent` tool
(for example `@pi-plugins/subagent` or `pi-subagents`) — separately:
two copies register the same tool and Pi then does not start. Runs are
async by default: a launch returns at once, the session stays free,
and a completion wake starts a later turn with the result. Children
are fresh in-process sessions with no conversation history and no
`subagent` tool of their own. Installing it only loads the tools.
Nothing spawns until you ask, and `/swarm` is the only prompt here
that asks.

The prompt decides no model itself: on first use it offers the user's
scoped models (the `enabledModels` of their Pi installation) as the
choices for workers and synthesizer, asks the user to pick, and saves
the picks in `swarm.json` in the agent dir. Each machine keeps its own
file, outside this package, so different model sets per computer need
no package change — edit or delete the file to change the picks.

`/swarm` also bootstraps two custom agents (`swarm-worker` and
`swarm-synthesizer`) in the agent dir on first use. Their `tools` lists
name the `fffind` extension tool, which is what makes lean-sub load
extensions — including this package's permission gate — inside child
sessions; its built-in agents run without extensions. A swarm launch
is refused when a project `.pi/agents/swarm-*.md` would shadow the
user-level agent, or when the project is untrusted and carries
`.pi/extensions/` (lean-sub children do not inherit the parent's trust
decision; the guard in [`subagent-trust-guard.ts`](../extensions/subagent-trust-guard.ts)
blocks the launch in the parent instead). At most 4
children run at once by default (`PI_LEAN_SUBAGENTS_MAX_CONCURRENCY`
raises it); further swarm workers queue inside the extension and the
group completion wake still arrives once, when all have finished.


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
