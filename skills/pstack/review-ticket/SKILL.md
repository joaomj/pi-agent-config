---
name: review-ticket
description: Review a commit, branch, or diff against the ticket it claims to solve, through a reviewer subagent with fresh context, and report each acceptance criterion with file:line proof and every finding reproduced by a command. Use for /skill:review-ticket <commit|branch> <ticket>, or when the ticket skill reviews its diff.
disable-model-invocation: true
---

# Review ticket

Check that a change does what its ticket asks, with proof. The reviewer never
saw the change being written, so it does not inherit the author's reasoning.

## 1. Gather the evidence

- **Criteria.** Read the ticket with the tracker tools this session has, or
  from the file or text given; when none of those works, ask once for the
  text. Write its acceptance criteria as a numbered list, each one a
  behavior that a command can show. When the ticket skill calls this, the
  approved contract is the criteria.
- **Diff.** For a commit, `git show <commit>`. For a branch, `git diff
  <base>...<branch>`, base default `origin/main`. Review the code at that
  commit: use a worktree when it is not checked out.

## 2. Send one reviewer

Send one `reviewer` subagent with `cwd` set to a checkout of the change. It
cannot run commands, so paste the criteria and the diff text into the task,
with this brief:

> For each criterion, say met, not met, or unproven, and cite the `file:line`
> and the code path that decides it. Then find defects that break a
> criterion. For each, give the `file:line`, a command that shows it, the
> output the code gives, and the output the criterion requires. Leave out
> style, naming, structure, and risks that need a future change to matter.
> No findings is a valid result.

## 3. Check every claim

Run each finding's command yourself. Keep a finding only when the output
shows the failure and the failure breaks a criterion; drop every other one
and say why. Read the cited lines for each met verdict; a verdict whose
lines do not show it becomes unproven. Do not change the code in this step.

## 4. Report

1. A table with one row per criterion: verdict, `file:line`, the command
   that proves it, and its output.
2. The kept defects, each with its command and output.
3. The dropped findings, each with its reason.
4. What you could not check, and why.
