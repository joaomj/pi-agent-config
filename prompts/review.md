---
description: Review a commit, branch, or diff against its ticket, with proof per criterion
argument-hint: "<commit|branch> <ticket or contract>"
---

Review a change against what it claims to solve, with proof. Best run in a
fresh session, so this review does not inherit the author's reasoning.

Target: $ARGUMENTS

## 1. Gather the evidence

- **Criteria.** Read the ticket or contract named above (a file path, a
  tracker id, or text pasted after the target). Write its acceptance
  criteria as a numbered list, each one a behavior a command can show.
- **Diff.** For a commit, `git show <commit>`. For a branch,
  `git diff <base>...<branch>`, base default `origin/main`. Review the code
  at that commit: use a worktree when it is not checked out.

## 2. Judge each criterion

For each criterion, say met, not met, or unproven, and cite the `file:line`
and the code path that decides it. Run the command that proves it and quote
its output. A verdict whose cited lines do not show the behavior becomes
unproven.

Then find defects that break a criterion. For each, give the `file:line`,
the command that shows it, the output the code gives, and the output the
criterion requires. Leave out style, naming, structure, and risks that need
a future change to matter. No findings is a valid result.

Do not change the code in this review.

## 3. Report

1. A table with one row per criterion: verdict, `file:line`, the command
   that proves it, and its output.
2. The defects a command reproduces, each with its command and output.
3. The suspicions you could not reproduce, each with its reason.
4. What you could not check, and why.
