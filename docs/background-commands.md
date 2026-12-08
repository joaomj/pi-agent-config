# Background commands

No tool call holds the session longer than the foreground limit, 20 seconds by
default. Work that takes longer continues in the background, and a message
with its result starts the next turn.
[`foreground-limit`](../extensions/foreground-limit.ts) sets the limit and
applies it to each tool:

| Tool | After the limit |
| --- | --- |
| `bash` | [`pi-bg-bash`](https://pi.dev/packages/pi-bg-bash) moves the command to a background task. |
| `codemode` | The script keeps running as task `cm-N`. `codemode_kill` stops it. |
| `subagent` | Every run is async, so the call returns at once and pi-subagents reports the end. |
| `bg_wait` | The wait ends at the limit. |

Time spent on a permission dialog does not count: the call starts only after
you approve it.

## How bash is moved

`pi-bg-bash` replaces the `bash` tool. A command starts in the foreground. If
it is still running after the limit, it moves to the background as a task.

`pi-bg-bash` skips a command with an explicit `timeout` and a command that
starts with `sleep`. `foreground-limit` moves a `timeout` longer than the limit
into the command (`node extensions/deadline.mjs N ...`) and removes the
parameter, and it puts `:;` before a leading `sleep`. The command still ends at
its deadline, and it moves to the background after the limit like any other
command. This also covers `waitFor` with a `timeout`.

## How codemode is moved

`foreground-limit` registers the `codemode` tool through
`createCodemodeExtension()` and wraps its `execute`. Pi then skips its built-in
`codemode` extension and warns at every start while that extension is enabled,
so `foreground-limit` adds `-builtin:codemode` to `extensions` in the user's
`settings.json` once, through Pi's `SettingsManager`. The start that makes the
change still shows the warning; later starts do not. At the limit
the call returns a task id; the script keeps its own abort signal, so Esc no
longer stops it. Its result arrives as a message. Ending the session stops
every background script.

In a subagent child (`PI_SUBAGENT_CHILD=1`) `foreground-limit` registers
`codemode` unwrapped, so it stays in the foreground, because the child ends
with its run and a script still running would be lost.

## Change the limit

| Setting | Default | Effect |
| --- | --- | --- |
| `PI_BG_BASH_PROMOTE_MS` | `20000` | Limit at startup, in milliseconds. A value that is not a positive number shows a warning and uses 20 seconds. |
| `/bgtimer <seconds>` | 20 | Limit for the rest of this session. The next tool call uses it. |
| `/bgtimer` | | Shows the current limit. |

## Other ways to move a command

- The model can call `bash` with `background: true` to start a task at once.
- The model can call `bash` with `waitFor: "<text>"` to return when that text
  appears in the output, for example when a server is ready.
- `ctrl+shift+b` moves the running foreground command to the background.
- `/bg` lists the tasks of the session.

The model reads task output with `bash_output`, lists tasks with `bash_tasks`,
and stops a task with `bash_kill`.

## Check

`scripts/check-foreground-limit.sh` runs Pi against a scripted model with a
2-second limit and checks each row of the table above.

## Limits

- `pi-bg-bash` reads `PI_BG_BASH_PROMOTE_MS` for its own tests. A later release
  can rename or remove it. [package.json](../package.json) pins version `0.4.1` for this reason.
  Check the variable in `src/foreground.ts` before you change the pin.
- The `bash` tool description from `pi-bg-bash` always says 120 seconds.
  `foreground-limit` adds a prompt rule with the real limit, which tells the
  model to ignore that number.
- MCP tools declared directly to the model (`exposure: "direct"`) are not
  limited. Tools reached through `codemode` are.
