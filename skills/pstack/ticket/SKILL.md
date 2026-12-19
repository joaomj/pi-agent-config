---
name: ticket
description: Carry one or more tickets from contract to open PRs, with two operator gates for the whole batch. Each ticket builds unattended in its own worktree. A ticket is an id, a URL, a file, or pasted text from any tracker. Use for /skill:ticket <ticket> [<ticket>...].
disable-model-invocation: true
---

# Ticket

Carry the tickets named in the request from contract to open PRs. The
operator decides at two gates, each covering every ticket in the request.
Between them, each ticket builds in a headless Pi run in its own worktree,
which can neither ask the operator nor wait for an answer. CI, review, and
merge belong to the operator; the run ends when the PRs are open.

Adapted from pstack by Lauren Tan (`../LICENSE`).

## Rules for every ticket

- The done check in the contract is the whole bar. Add no check, review round,
  or sign-off beyond it and the one review in step 3. Without a done check,
  the change must be no worse than its base and pass its own tests.
- Make every choice that can be undone yourself, put its reason in the commit
  message, and list it at the next gate. Do not ask about it.
- The repository's own rules win over this skill: its `AGENTS.md`, PR
  template, branch names, and commit style.
- Keep client data inside the client's repository, its tracker, and this
  account. Never write it to the pi configuration repository or to any other
  public place.
- When you are stuck, stop and write up why. Never relax the done check to
  finish.

## Gates

At each gate, catch the operator up as `AGENTS.md` describes: what waits on
them, then per ticket what happened in under 100 words, with the choices made
since the last gate, then the numbered calls for all tickets together. Say
what changed for the operator, not how you did it, and leave out hashes,
paths, and commands they do not need to act.

When a gate ends in a command that the permission policy asks about, run that
command right after the catch-up. The permission prompt is the decision, and a
denial reason is the operator's answer.

## Steps

### 1. Contracts, then Gate A

A ticket whose branch or PR already exists is a resume: read its commits and
the PR state, continue from there, and redo nothing they show as done.

Read each ticket from where the request points: a file, pasted text, or a
tracker. For a tracker, use the read tools this session has for it (an MCP
server or a CLI such as `gh issue view`). When the request gives only an id
and no tool can read it, ask once for the ticket text. Read the repository's
guidance. Write one contract per ticket, then end the turn:

```text
Ticket: <KEY> <title> (<where it came from>)
Goal: <one sentence>
Done: <one shell command, run in the worktree, that exits 0 only when the acceptance criteria hold>
Scope: <in> / <out>
Work: worktree <path> off <base>, branch <name>
Open questions: <numbered, each with your pick>
```

`<KEY>` is the tracker's id for the ticket, or a short slug of its title when
it has no id. Number the open questions across all contracts, so one reply
answers every ticket.

Gate A: the operator approves or corrects the contracts.

### 2. Start the builds

For each approved ticket, create its worktree and branch, and write the
approved contract, with the operator's answers folded in, to the path
`git -C <worktree> rev-parse --path-format=absolute --git-path ticket-contract.md`
prints. Then start `scripts/build.sh <worktree>` as a background bash task with
a `timeout` of 2400 seconds, one per ticket, all at once. End the turn; each
build's completion message starts the next one.

### 3. Review each finished build

When a build reports its done check passing, review its diff as
`../review-ticket/SKILL.md` steps 2 and 3 describe, with the approved contract
as the criteria and `git diff origin/<base>...HEAD` as the diff, in the
worktree. Send the kept findings back with `scripts/build.sh <worktree>
"<findings>"`, to be fixed in a new commit. One review per ticket; a fix round does not get a
second review. Keep every dropped finding and its reason for Gate B.

A build that stops on its time budget, a repeated failure, or a blocker goes
to Gate B as it is, with its catch-up.

### 4. Open the PRs and update the tickets, Gate B

When every build has finished or stopped, write one catch-up for all tickets.
For each finished ticket, follow `playbooks/opening-a-pr.md`, and include,
when the ticket lives in a tracker this session can write, the change you
propose there: comment text with the PR link and target status. For a stopped
ticket, the calls are to continue it for another budget, with
`scripts/build.sh <worktree> "<instructions>"`, or to drop it.

Also propose repository rules. Look at the kept review findings and the
operator's corrections at Gate A. For each one that shows a convention of the
repository that a future agent would miss again, propose one line for the
repository's agent instruction file (`AGENTS.md`, or the file it already
uses). Skip one-off bugs and anything its guidance already says. Each
proposal is a numbered call with the exact line. When there are proposals,
end the turn after the catch-up. Commit each approved line in its ticket's
worktree as its own commit, then continue below.

Then, in each finished ticket's worktree, run
`scripts/open-pr.sh <base> <title> <body-file>`, which pushes and opens the PR
in one step, and apply the tracker change. Gate B: the operator answers the
permission prompts. A ticket from a file or pasted text gets no tracker
change. Remove each worktree once its PR is open, and end with the PR links.

## Build

This section is for the headless run that `scripts/build.sh` starts in the
ticket's worktree.

Call `ticket_contract` with the key, this worktree's path, the base, the Done
command, and the contract text from the file the prompt names. From then on,
the harness shows the minutes used against the time budget, runs the Done
command before you finish, and checks that tracked files are committed and
that no added line names the ticket key. When a check fails, you continue.
When the budget is spent, tool calls stop and you reply with a catch-up.

Run the done check on the real artifact. A verification skill for this
repository, when one exists, is the proof surface. For a bug, reproduce it on
the surface where users meet it before you change code. The `scout` subagent is
available when a large codebase, log, or thread would crowd your context.

A command the permission policy asks about is denied in this run. Work
without it, or report it as a blocker. Never push, open a PR, or write to a
tracker.

Finish with a reply for the operator's session: whether the done check
passes, the commits, the choices you made and why, and anything left or
blocked.
