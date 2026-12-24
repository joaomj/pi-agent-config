# Harness evals

Small end-to-end tasks that score this package by outcome, not by whether
its machinery loads (`scripts/check-*.sh` do the loading part). The point
is ablation: change one piece of the harness, rerun, keep what holds up.
That is the process Anthropic describes for harness maintenance — every
component encodes an assumption about what the model cannot do alone, and
the assumptions go stale as models improve.

## Run

```bash
evals/run.sh --list            # tasks whose check fails on the seed
evals/run.sh full              # all tasks, this package installed
evals/run.sh bare              # all tasks, stock Pi, same model
evals/run.sh full fix-bug      # one task
REPEAT=3 evals/run.sh full     # pass-rate per task, not a single verdict
KEEP=1 evals/run.sh full       # also keep session logs under evals/results/
```

Each run prints one TSV row: variant, task, PASS/FAIL, wall-clock seconds,
input tokens, cache-read tokens, output tokens, and first-request chars (the system-prompt
sections of the first request — the fixed prefix every later request in
the session also pays, so comparing it across variants attributes the
token premium before any trimming). PASS means the task's `check.sh` exits 0 on
the repository the agent leaves behind. The model is your configured
default; `auth.json` is copied into a scratch profile and your real
profile is not changed. A live run costs real model calls — check the
token columns before running the full set.

## Reading results

- Compare `full` against `bare` first. A component earns its place only
  if a variant with it beats the variant without it, on the same model.
- Run each task at least twice before believing a flip; harness effects
  are noisy and a single run hides breaks that show up in one run of two.
- Prefer task-completion over process compliance: score what the agent
  produced, not whether it narrated the expected steps.

## Add a task

```text
evals/tasks/<name>/
  prompt.txt   the operator's request, verbatim
  setup.sh     seeds a fresh git repo in the current directory
  check.sh     exits 0 only when the acceptance criteria hold
```

Rules: the seed must fail `check.sh`; the check must run on the artifact
the user would receive (tests, output files, exit codes), never on the
agent's narration; keep tasks small enough to finish in a few minutes.

Good first tasks mirror real work: fix a bug with a failing test, add a
feature from a one-paragraph spec, follow a repository rule that is easy
to miss, refuse a destructive shortcut. Ten tasks is enough to start.
