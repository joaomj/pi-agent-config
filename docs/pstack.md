# The pstack workflow

This package carries a port of parts of
[pstack](https://github.com/cursor/plugins/tree/main/pstack), Lauren Tan's
skills and playbooks for coding agents (MIT license). The port fits one flow:
a ticket goes to an open PR, and you decide at two fixed points instead
of steering the agent all the time.

## Run a ticket

```text
/skill:ticket PROJ-123 PROJ-124
```

Name one ticket or several; the gates cover them all at once. The ticket can be a tracker id or URL, a file, or pasted text. The agent
reads a tracker with the tools your session has for it, such as an MCP server
or `gh issue view`. When it has none, it asks once for the ticket text. A
ticket from a file or pasted text gets no tracker update at Gate B.

| Gate | When | You do |
|---|---|---|
| A | The agent read the tickets and wrote one contract each: goal, done check, scope, branch, open questions with its picks | Approve or correct them in one reply |
| B | Every build finished or stopped | Read the catch-up; approve or reject the proposed repository rules, if any; answer one `open-pr.sh` prompt (push and PR) per finished ticket and the tracker prompts, if any; continue or drop a stopped ticket |

The run ends when the PR is open. CI, review, and the merge are yours.
`open-pr.sh` never force-pushes.

After Gate A, each ticket builds in a headless Pi run in its own worktree
(`scripts/build.sh`), all at once, while your session waits for them. A build
cannot ask you anything, so you do not need to watch it.

In each build, the `ticket-harness` extension holds the approved contract. It
keeps the contract in the system prompt, and before the agent stops it runs
the done command in the worktree, checks that tracked files are committed,
and checks that no line the branch adds names a tracker key such as
`PROJ-123`. When any of these fails, the agent continues, at most twice per
message from you. The harness runs the done command only when the permission policy
allows it without a prompt; otherwise it tells the agent to run it.
While a contract holds, the harness also:

- blocks `ask_user`; the agent picks and lists the pick at Gate B;
- gives the build a 25-minute budget (`PI_TICKET_BUDGET_MINUTES` changes it),
  shows the minutes used after every tool call, and once the budget is spent
  blocks further tool calls, so the build ends with a catch-up;
- blocks a bash command that failed with the same output 3 times in a row;
- allows `git commit`, `npm install`, `npx`, and `rm` or `chmod` on paths
  inside the worktree without a prompt, through the `ticket-worktree` link in
  the permission policy's `authorizerChain`. Push, PRs, `gh api`, and other
  commands the policy asks about are denied in the build.

`scripts/check-ticket-harness.sh` tests this.

Before Gate B, one `reviewer` subagent reads each diff with no memory of
writing it. The build fixes each kept finding before the PR opens.

At Gate B the agent also proposes lines for the repository's `AGENTS.md`, from
review findings and your Gate A corrections that show a repository convention
a future agent would miss again. Each line you approve lands as its own commit
in the ticket's PR.

Between gates the agent makes every choice it can undo, gives its reason in
the commit message, and lists it at the next gate. Answer several numbered questions in one line,
such as `1 yes, 2 B`.

To resume a ticket in a new session, run `/skill:ticket <KEY>` again; the
agent continues from the ticket's branch and PR.

## Other commands

| Command | Use |
|---|---|
| `/skill:review-ticket <commit\|branch> <ticket>` | Check a finished change against its ticket in a fresh session: one verdict per criterion with `file:line` proof, and only findings a command reproduces |
| `/skill:show-me-your-work` | Keep a decision log for other long work |
| `/skill:create-verification-skill` | Generate a skill that drives a repository's app and saves evidence |
| `/skill:maintain-verification-skill` | Check that such a skill still matches the app |
| `/skill:improve-me [reflect \| repo]` | Turn repeated mistakes into checks, scripts, or rule edits. With no argument, from the last 14 days of sessions; `reflect`, from this session; `repo`, from this repository's history, committing the fixes on a new branch |
| `/bro` | Restate the last reply in plain words |

## Where client data lives

Nothing client-specific goes into this repository. On the account that works
for a client:

| Data | Location |
|---|---|
| Decision logs | `~/.pi/agent/pstack/logs/` |
| Verification skills | `~/.pi/agent/skills/verify-<app>/` |

## Set up an account

1. Install the package, as in the [README](../README.md#install).
2. Optional: connect your tracker, as an MCP server or a CLI. Check that the
   permission policy asks before its writes. The shipped policy covers
   Atlassian servers and `gh` issue writes, as
   [Permission checks](extensions.md#permission-checks) describes. For another
   tracker, add ask rules for its write tools to `local.json`.

## Subagents

The package ships one agent. `scout` replaces the `pi-subagents` built-in of
that name. It can only read: its tools are `read`, `grep`, `find`, and `ls`.
It runs in the background and loads your extensions, so it can use the same
model providers as your session.

Writing subagents, such as the built-in `worker`, also load your permission
extension. A child forwards its permission prompts to your
interactive session; in print mode they are denied.

The package sets no subagent models. A subagent uses your session's model
unless you choose another in `~/.pi/agent/settings.json`, for example a
different model for `reviewer`, so it does not share the author's blind
spots:

```json
{ "subagents": { "agentOverrides": { "reviewer": { "model": "<provider>/<model>" } } } }
```

## Keep the port current

`skills/pstack/UPSTREAM` pins the upstream commit and lists each ported file.
`scripts/pstack-upstream.sh` prints what changed upstream in those files since
the pin. Port the changes you want by hand, then update the pinned commit.
