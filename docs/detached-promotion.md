# Detached promotion (design and implementation)

Status: design agreed 2026-12-24; implemented 2026-12-26 as
`extensions/detached-promotion.ts` with `extensions/detached-runner.mjs`.
Decisions taken at implementation: the hard cap is a fixed 30 minutes for
every job, finished job logs are retained for 24 hours, and pi-bg-bash was
removed entirely — `background: true` and `waitFor` start or promote into
the same detached jobs, servers included. A server that must outlive the
cap runs outside this machinery, for example under tmux at the operator's
explicit request. Codemode keeps foreground-limit's session-bound
treatment.

## Problem

Foreground-limit moves a command to a session-bound background task after
20 s. Those tasks die with the Pi session: close or crash Pi and the job is
killed mid-flight, output lost, nothing left on disk to inspect. Long jobs
(deploys, remote operations, multi-minute builds) need to survive the
session the way `nohup` jobs do — without giving up the free fast path for
commands that finish in seconds.

## Design: promote, don't start detached

Commands start in the foreground exactly as today. Only a command still
running at the foreground limit (20 s default) is *promoted* to a detached
job. Fast commands never touch the machinery: no files, no polling, output
inline.

### The promoted job

A small wrapper script runs the command detached (`setsid`/`nohup`, own
process group) with:

- **Log file** in the state directory (never `/tmp`): `~/.local/state/<ext>/<key>.log`, mode `0600`.
- **Status file**, written atomically (write temp, then rename): state
  (`running`/`done`/`failed`/`killed`), exit code, start time, deadline.
- **Hard deadline** enforced by the wrapper itself (`timeout` around the
  command), defaulting to a per-promotion cap (proposal: 30 min). The job
  self-terminates even if no Pi session ever runs again.
- **Idempotency key**: hash of (cwd, command, caller-supplied salt). Submitting
  the same job while its key is live returns the existing job instead of
  running it twice. Keys expire at deadline + margin, so a crash mid-write
  cannot wedge a key forever.
- **PID guard data**: pid, process-group id, and process start time, so a
  later kill can verify the PID still belongs to this job (PIDs are reused).

### Reporting back

The session learns about completion without fixed-interval polling:

- Preferred: an extension watcher notices the status file change and sends
  the completion message, as pi-bg-bash does today.
- Fallback polling, if needed, backs off: 2 s → 5 s → 15 s → 60 s, capped.
  Fixed 60 s polling was explicitly rejected: it makes every job report up
  to a minute late.

Fast output stays available on request by tailing the log file; the
completion message carries the tail and the exit code.

### Garbage collector

A sweep in the extension, run at session start, on every promotion, and on
a timer in long-lived sessions:

1. **Finished jobs:** prune log/status files older than a retention window
   (proposal: 24 h).
2. **Past deadline:** kill the process group (after the PID guard check).
   Nothing outlives its deadline; this is what makes orphans impossible.
3. **Owner session dead, job running within deadline:** leave it. Survival
   is the point. Register it so the next session can adopt, watch, or kill
   it, and surface it in the session-start notice.
4. **Owner dead and past deadline:** kill (case 2).

The wrapper-enforced deadline is the backstop: GC is the second line of
defense, not the only one, so orphans stay bounded even if Pi never runs
again.

## Relationship to the current stack

- Supersedes the pi-bg-bash promotion path and the `deadline.mjs` timeout
  rewriting in `foreground-limit` (the wrapper applies `timeout` directly).
- Codemode keeps its current treatment (background at the same limit,
  `codemode_kill`), or adopts the same registry if the extension replaces
  pi-bg-bash wholesale. Decide during implementation; do not run two
  registries for the same job.
- Permission checks still happen before promotion, on the original command,
  exactly as today.

## Failure modes to handle

- Pi crashes during promotion (between foreground start and wrapper spawn):
  the job is either still foreground (dies with Pi — acceptable, it was
  under the limit) or fully registered. No half-registered state: write the
  registry entry before spawning, status file only via atomic rename.
- Same command promoted twice concurrently: the idempotency key serializes
  via an atomic `mkdir` lock per key; the loser returns the winner's job.
- Log growth: cap by redirecting through `timeout` + `head -c` is wrong
  (changes semantics); instead note the risk and rotate at promotion time
  only. Revisit if a real log floods a disk.
- PID reuse between death and GC sweep: mitigated by the PID guard data.
- A promoted job that itself spawns daemons (dev servers): the deadline
  kill targets the process group; daemons that setsid themselves escape —
  document, and let the registry entry name the known main pid.

## Implementation plan

1. New extension (or foreground-limit module) with the registry, wrapper,
   status watcher, and GC sweep; keep the foreground fast path untouched.
2. `scripts/check-*.sh` in the style of `check-foreground-limit.sh`:
   slow job promotes and survives a killed Pi (real subprocess test);
   duplicate submission returns the same job; past-deadline job is reaped
   by GC with the wrapper gone; finished jobs prune after retention;
   PID-reuse guard refuses to kill a mismatched process.
3. Docs: replace the promotion rows in `docs/background-commands.md`.
4. Decide pi-bg-bash's fate (keep for in-session tasks, or full replace)
   based on whether one registry can serve both.

## Decisions (2026-12-26)

- Hard cap: fixed 30 minutes, enforced by the runner
  (`PI_DETACHED_DEADLINE_SECONDS` overrides it, for tests).
- Every long-running shape is a detached job: promotion after the limit,
  `background: true` at once, and `waitFor` when its text appears — dev
  servers included, with the same 30-minute cap. (Revised from the
  terminating-only leaning: long servers are started outside, e.g. tmux.)
- Finished job logs and status files are pruned after 24 hours.
- pi-bg-bash is removed: detached-promotion owns the `bash` tool and the
  single job registry. Codemode stays session-bound under
  foreground-limit; it is a different kind of task, not a second registry
  for the same job.
