---
description: Address a PR review's findings from its URL, answer its questions there, then commit and push
argument-hint: "<review comment url>"
---

Address the code-review findings at the URL given, commit the fixes, and
push them to the PR branch. If the review asks questions, also post a
comment on the PR answering each one.

Target: $ARGUMENTS

## 1. Load the review

Parse the URL: owner/repo, PR or issue number, and the anchor
(`#pullrequestreview-<id>`, `#discussion_r<id>`, or `#issuecomment-<id>`).
The repository in the URL must be this checkout's remote; if it is not,
stop and say so instead of working on the wrong repo.

Fetch the anchored item and its full context with `gh api`, never from
the page HTML alone:

- Review: `GET repos/<owner>/<repo>/pulls/<n>/reviews/<id>` for the body,
  plus `.../reviews/<id>/comments` for its inline comments.
- Inline comment: `GET repos/<owner>/<repo>/pulls/comments/<id>`, then the
  review it belongs to and that review's other comments.
- Conversation comment: `GET repos/<owner>/<repo>/issues/comments/<id>`.

List every finding and every question in it, numbered. A question is any
ask directed at the author ("should this…?", "confirm whether…", a
request for evidence) — findings to fix and questions to answer are
different deliverables; track both lists separately. Quote each item
before acting on it, so nothing is improved silently.

## 2. Get onto the PR branch

- Stop and report if the working tree has uncommitted changes, the PR is
  closed or merged, or the branch has diverged from its remote.
- Fetch, then check out the PR's head branch and fast-forward it to the
  remote head. Work only on that branch; never commit findings directly
  to the base branch.

## 3. Fix each finding at its root

For each finding, in order:

1. Reproduce it first: run the command, test, or trace that shows the
   faulty behavior, and keep that evidence. A finding you cannot
   reproduce is "not confirmed", not "fixed" — re-read the cited code
   once more before concluding.
2. If the finding is wrong, do not change code for it. Record the
   specific evidence against it (the line, the behavior, the command
   output) for the reply in step 5.
3. If it is right, fix the first wrong decision that causes it, with the
   smallest change that does. No scope creep into unreviewed areas, no
   guards or retries around a symptom.
4. Add or extend a test that fails on the old code for this behavior and
   passes on the fix. Test behavior, not implementation.

Questions that need a fact you lack or a decision only the user can
make: do not invent an answer. Continue with the rest, and name the
open call to the user in your report (numbered, with your pick), and in
the PR comment write "unknown" for that fact rather than a guess.

## 4. Verify, then commit and push

- Run the repo's checks for the touched area (its test/check scripts)
  and quote the results. Fix failures your change caused; report
  pre-existing failures as such, with evidence.
- If a fix contradicts anything the PR description claims (a limit, a
  guarantee, a verification), update the PR description to match the
  code — `gh api -X PATCH repos/<owner>/<repo>/pulls/<n> -F body=@file`.
- Stage only the files the fixes and tests touch. Commit with a message
  that names the findings addressed, as a new commit — never amend a
  commit already pushed. Push the PR branch.

## 5. Answer the review's questions on the PR

Post a comment only when there is something the reviewer must hear
there: questions to answer, findings you rejected (with the evidence),
or verification you could not do. A review with only straightforward
fixes needs no comment; the commit and push are the answer.

When you do post:

- One comment, one answer per question, in the order asked. Cite the
  evidence: `file:line`, the command run and its output, and the commit
  pushed. Say plainly what was not verified live, if anything.
- Reply in place when the URL anchors an inline comment
  (`POST repos/<owner>/<repo>/pulls/<n>/comments` with `in_reply_to`);
  otherwise post a conversation comment
  (`gh pr comment <n> --repo <owner>/<repo> --body-file <file>`).
- Write the body to a file first; never inline a long body in a shell
  argument. Post exactly once — do not re-post to "fix" wording.

## 6. Report

End with one short block: each finding as fixed / rejected (why) /
not confirmed, each question as answered in the comment / still open
for the user, the checks run and their results, the commit pushed, and
the comment URL if one was posted.
