---
description: Delete comments the code does not need, then fix the code they covered for
argument-hint: "[files or diff scope]"
---

Remove the comments this code does not need: $ARGUMENTS

The scope is the files or diff named above. If none is named, use the current
diff against the base branch, default `main`, including the working tree.

1. Send one `comment-sicko` subagent with the scope. Do not restate its rules.
2. Check its report against its diff. Reject edits to application code,
   edits outside the scope, deletions a stated exception protects, `MUST KILL`
   reasons it got wrong, and flags on code that is kept on purpose. A
   `MUST KILL` on a surprise in our own code stays; do not restore that
   comment. A kept comment survives only with proof it is about something we
   cannot change. Look for lint and TypeScript suppressions in scope that it
   missed; one that protects correctness or safety is a `MUST KILL`. Before
   you accept a kill or keep of a thin `IMPORTANT` or `do not remove`, trace
   its symbol and read its history (`git log -L`, `git blame`). Restore a
   deletion only with the exact exception and proof. When a kill is
   ambiguous, do not restore it. When a keep is refuted or still ambiguous,
   delete it. If you reject the report, revert its edits and rerun the
   subagent once with the failure named. If you reject the second report,
   report the run as failed.
3. Fix each accepted flag at its root cause, inside the scope: delete the dead
   path, drop the parameter, or use the real API. If a fix needs a new shape,
   sketch two shapes and pick one, as `/architect` does, then implement the
   pick. Remove every workaround a deleted comment explained. Add no guard for
   a symptom. If the root cause is outside the scope, land the smallest fix
   inside it and report the rest as open.
4. A comment that says `do not remove`, `do not change wording`, or
   `talk to X before changing` states a constraint. Encode it with the
   cheapest in-scope test, type, or runtime check, then delete the comment.
   A constraint that needs a new lint rule or CI step: delete the comment,
   propose the check, and report the constraint as open.

Report the deletion count, restored comments, reruns, the shape you picked,
the fixes, the encoded constraints, the constraints left open, and other open
work.
