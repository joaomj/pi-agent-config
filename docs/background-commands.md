# Background commands

No tool call holds the session longer than the foreground limit, 20 seconds by
default. Work that takes longer continues in the background, and a message
with its result starts the next turn.
[`foreground-limit`](../extensions/foreground-limit.ts) sets the limit and
applies it to each tool:

| Tool | After the limit |
| --- | --- |
| `bash` | [`detached-promotion`](../extensions/detached-promotion.ts) moves the command to a detached job that survives this session. |
| `bash` with `background: true` | A detached job starts at once and returns its id. |
| `bash` with `waitFor` | The call returns when the text appears; the command keeps running as a detached job. |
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
`~/.local/state/pi-detached/`), outside the project. Every submission
starts a new job, even an identical command in the same directory.

When the session that started the job sees it end, a message with the exit
code and the log tail starts the next turn. The extension polls the status
file with backoff (2 s, 5 s, 15 s, then 60 s). Each job records the session
that started it. If that session is closed and later reopened, it adopts
its still-running jobs, says so at start, and reports their ends. A
different session never inherits a job — including a different project
started with the same explicit `--session-id`, since the record names the
session file as well as the id: no notice at start and no completion
message in the middle of unrelated work. The job still runs to
completion, and its output remains available on request (below).

At session start and on every promotion, finished jobs are pruned after
24 hours. The runner's own deadline is the only deadline enforcement: a
job ends at its deadline even if no Pi session ever runs again.

Every long-running shape becomes the same kind of job, servers included:
a dev server started with `waitFor` survives closing Pi and is stopped at
the fixed 30-minute deadline. A server that must outlive that is started
outside this machinery, for example under tmux at the operator's explicit
request. A job that starts its own session with `setsid` escapes the
deadline kill; its status file names the main pid.

A `timeout` longer than the limit becomes the job's deadline (capped at
the fixed 30 minutes), so the command still ends at its timeout after
moving to a job; `detached-promotion` also puts `:;` before a leading
`sleep`, so those calls move at the limit too. This also covers `waitFor`
with a `timeout`.

## Reading and stopping detached jobs

- `job_output <id>` reads new output since the last call, at most 64 KiB
  per call (`latest: true` jumps to the newest chunk, `filter` keeps
  matching lines).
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

- The model can call `bash` with `background: true` to start a detached job at once.
- The model can call `bash` with `waitFor: "<text>"` to return when that text appears in the output, for example when a server is ready.
- `ctrl+shift+b` moves the running foreground command to the background.
- `/jobs` lists detached jobs.

The model reads job output with `job_output`, lists jobs with `job_tasks`,
and stops a job with `job_kill`.

## Check

`scripts/check-foreground-limit.sh` runs Pi against a scripted model with a
2-second limit and checks the codemode rows of the table above.
`scripts/check-detached-promotion.sh` checks promotion, survival across
Pi exit, the hard deadline, `job_kill`, and the session-start collection
(pruning, silence in a new session, adoption when the starting session
is reopened).

## Limits

- The 30-minute deadline is fixed for every job, background starts and
  servers included. A job that needs longer runs outside this machinery,
  for example under tmux.
- Detached job logs are not capped while a job runs; they are pruned
  24 hours after the job ends.
- `PI_BG_BASH_PROMOTE_MS` keeps its name for compatibility, although
  nothing external reads it any more: `foreground-limit` sets it and
  `detached-promotion` reads it.
- MCP tools declared directly to the model (`exposure: "direct"`) are not
  limited. Tools reached through `codemode` are.
