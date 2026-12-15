---
name: ticket
description: Carry one ticket from contract to an open PR in this session, with two operator gates and a catch-up at each gate. The ticket is an id, a URL, a file, or pasted text from any tracker. Use for /skill:ticket <ticket>.
disable-model-invocation: true
---

# Ticket

Carry the ticket named in the request from contract to an open PR. The
operator decides at two gates. Between gates, work without asking. CI, review,
and merge belong to the operator; the run ends when the PR is open.

Adapted from pstack by Lauren Tan (`../LICENSE`).

## Rules for the whole run

- The done check in the contract is the whole bar. Add no check, review round,
  or sign-off beyond it and the one review in step 2. Without a done check,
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
- Write the code in this session. The `scout` subagent is available when a
  large codebase, log, or thread would crowd your context.

## Gates

At each gate, catch the operator up as `AGENTS.md` describes: what waits on
them, then what happened in under 100 words, with the choices you made since
the last gate, then the numbered calls. Say what changed for the operator,
not how you did it, and leave out hashes, paths, and commands they do not
need to act.

When a gate ends in a command that the permission policy asks about, run that
command right after the catch-up. The permission prompt is the decision, and a
denial reason is the operator's answer.

## Steps

### 1. Contract, then Gate A

If the ticket's branch or PR already exists, this is a resume: read its
commits and the PR state, continue from there, and redo nothing they show as
done.

Otherwise read the ticket from where the request points: a file, pasted
text, or a tracker. For a tracker, use the read tools this session has for it
(an MCP server or a CLI such as `gh issue view`). When the request gives only
an id and no tool can read it, ask once for the ticket text. Read the
repository's guidance. Write the contract, then end the turn:

```text
Ticket: <KEY> <title> (<where it came from>)
Goal: <one sentence>
Done: <one shell command, run in the worktree, that exits 0 only when the acceptance criteria hold>
Scope: <in> / <out>
Work: worktree <path> off <base>, branch <name>
Open questions: <numbered, each with your pick>
```

`<KEY>` is the tracker's id for the ticket, or a short slug of its title when
it has no id.

Gate A: the operator approves or corrects the contract.

### 2. Build

Create the worktree, then call `ticket_contract` with the key, the worktree
path, the base, the Done command, and the approved contract text. Before you
settle, the harness runs the Done command, checks that tracked files are
committed, and checks that no added line names the ticket key; when any of
these fails, you continue. Run the done check on the real artifact. A
verification skill for this repository, when one exists, is the proof
surface. For a bug, reproduce it on the surface where users meet it before
you change code; when it has a cheap local test, commit the failing test
before the fix.

When the done check passes, review the diff as
`../review-ticket/SKILL.md` steps 2 and 3 describe, with the approved contract
as the criteria and `git diff origin/<base>...HEAD` as the diff, in the
worktree.

List every dropped finding with its reason at Gate B. Fix a kept finding as a bug fix:
a test that fails first, then the fix, in a new commit. One review per ticket; a
fix round does not get a second review.

### 3. Open the PR and update the ticket, Gate B

Follow `playbooks/opening-a-pr.md`. Write the catch-up with, when the ticket
lives in a tracker this session can write, the change you propose there:
comment text with the PR link and target status. Then run
`scripts/open-pr.sh <base> <title> <body-file>`, which pushes and opens the
PR in one step, and apply the tracker change. Gate B: the operator answers
the permission prompts. A ticket from a file or pasted text gets no tracker
change. Remove the worktree once the PR is open, and end the run with the PR
link.
