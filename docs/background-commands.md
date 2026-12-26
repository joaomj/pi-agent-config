# Background commands

No tool call holds the session longer than the foreground limit, 20 seconds by
default. Work that takes longer continues in the background, and a message
with its result starts the next turn.
[`foreground-limit`](../extensions/foreground-limit.ts) sets the limit and
applies it to each tool:

| Tool | After the limit |
| --- | --- |
| `bash` | [`detached-promotion`](../extensions/detached-promotion.ts) moves the command to a detached job that survives this session. |
| `bash` with `background: true` or `waitFor` | [`pi-bg-bash`](https://pi.dev/packages/pi-bg-bash) runs it as a session task, as before. |
| `codemode` | The script keeps running as task `cm-N`. `codemode_kill` stops it. |

Time spent on a permission dialog does not count: the call starts only after
you approve it.

## How bash is promoted

A foreground `bash` call runs from the start under
[`detached-runner.mjs`](../extensions/detached-runner.mjs), detached in its
own process group. Its output goes to the job's log file, and the runner
keeps a status file current: state, exit code, start time, and deadline.
Nothing is restarted at promotion — the live process simply becomes a job,
and the call returns the output so far.

A detached job survives this session, including closing Pi: no process
watches Pi to kill it, and the runner enforces a fixed hard deadline of
30 minutes, so the job ends even if no Pi session ever runs again. Its log
and status live under `$XDG_STATE_HOME/pi-detached/<id>/` (default
`~/.local/state/pi-detached/`), outside the project. Submitting the same
command in the same directory while its job is live returns the existing
job instead of running it twice.

When a live session sees the job end, a message with the exit code and the
log tail starts the next turn. The extension polls the status file with
backoff (2 s, 5 s, 15 s, then 60 s). With no live session, the next session
adopts still-running jobs, says so at start, and reports their ends.

A sweep at session start, on every promotion, and every 60 s in a
long-lived session bounds the leftovers: finished jobs are pruned after
24 hours, and jobs past their deadline are killed — after checking that
the recorded pid still belongs to the job, so a reused pid is never
signalled. The runner's deadline is the backstop; the sweep is the second
line of defense.

Only terminating jobs are promoted. A call with `background: true` or
`waitFor` — the usual shape of a dev server — stays a pi-bg-bash session
task and ends with the session. A promoted job that starts its own session
with `setsid` escapes the deadline kill; its status file names the main
pid.

`foreground-limit` still moves a `timeout` longer than the limit into the
command (`node extensions/deadline.mjs N ...`) and removes the parameter,
and it puts `:;` before a leading `sleep`, so pi-bg-bash's session tasks
also move at the limit. The command still ends at its deadline. This also
covers `waitFor` with a `timeout`.

## Reading and stopping detached jobs

- `job_output <id>` reads new output since the last call (`latest: true`
  jumps to the newest, `filter` keeps matching lines).
- `job_tasks` lists this and earlier sessions' detached jobs.
- `job_kill <id>` stops a job. No completion message follows; its log stays
  readable for 24 hours.

## How codemode is moved

`foreground-limit` registers the `codemode` tool through
`createCodemodeExtension()` and wraps its `execute`. Pi then skips its built-in
`codemode` extension and warns at every start while that extension is enabled,
so `foreground-limit` adds `-builtin:codemode` to `extensions` in the user's
`settings.json` once, through Pi's `SettingsManager`. The start that makes the
change still shows the warning; later starts do not. At the limit
the call returns a task id; the script keeps its own abort signal, so Esc no
longer stops it. Its result arrives as a message. Ending the session stops
every background script: codemode scripts do not survive it, unlike detached
bash jobs.

## Change the limit

| Setting | Default | Effect |
| --- | --- | --- |
| `PI_BG_BASH_PROMOTE_MS` | `20000` | Limit at startup, in milliseconds. A value that is not a positive number shows a warning and uses 20 seconds. |
| `/bgtimer <seconds>` | 20 | Limit for the rest of this session. The next tool call uses it. |
| `/bgtimer` | | Shows the current limit. |
| `PI_DETACHED_DEADLINE_SECONDS` | `1800` | Hard deadline of detached jobs, in seconds (fixed at 30 minutes). The check script sets it to shorten the wait. |

## Other ways to move a command

- The model can call `bash` with `background: true` to start a session task at once.
- The model can call `bash` with `waitFor: "<text>"` to return when that text appears in the output, for example when a server is ready.
- `ctrl+shift+b` moves the running foreground command to the background.
- `/bg` lists the session tasks of pi-bg-bash.

The model reads session task output with `bash_output`, lists tasks with
`bash_tasks`, and stops a task with `bash_kill`.

## Check

`scripts/check-foreground-limit.sh` runs Pi against a scripted model with a
2-second limit and checks each row of the table above.
`scripts/check-detached-promotion.sh` checks promotion, survival across
Pi exit, duplicate submission, the hard deadline, `job_kill`, and the
garbage-collection sweep.

## Limits

- The 30-minute deadline is fixed. A job that needs longer must be chained
  or run with `background: true` as a session task.
- Detached job logs are not capped while a job runs; they are pruned
  24 hours after the job ends.
- `pi-bg-bash` reads `PI_BG_BASH_PROMOTE_MS` for its own promotion of
  session tasks. A later release can rename or remove it.
  [package.json](../package.json) pins version `0.4.1` for this reason.
  Check the variable in `src/foreground.ts` before you change the pin.
- MCP tools declared directly to the model (`exposure: "direct"`) are not
  limited. Tools reached through `codemode` are.
