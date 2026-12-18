# Next steps

Open work on the ticket flow (`/skill:ticket`), with the options already
weighed. Remove an item when it ships or is dropped.

## Run a real ticket end to end

The batch flow (one Gate A, headless builds with `scripts/build.sh`, one Gate
B) passes `scripts/check-ticket-harness.sh`, but no real ticket has gone
through it yet. Run one small ticket before you rely on it.

## Get told when a batch waits on you

A build runs unattended, so the operator needs a signal when Gate B is ready.

Away from the computer, stock pi-courier already gives both the signal and
control, with no setup per project. Start or continue the work from the
bot's management room or DM: its replies are Matrix messages, so Element
notifies the phone. To move a terminal session to the phone:

1. In the management room or DM, send `/sessions`. It lists the 10 newest
   sessions on the machine. Name a session with `/name` in the terminal to
   find it more easily.
2. Send `/switch <n>`. Pi reopens the session in its own folder, so tools,
   `!` commands, and the project's `AGENTS.md` apply there.
3. Back at the computer, run `pi -c` in that folder to continue.

Use one side at a time. A turn on one side is a branch that the other side
does not see. The footer under the bot's replies shows the bot's own folder,
not the session's; `!! pwd` shows the real one.

Project rooms (`/pmctl new`) are needed only for parallel conversations per
project. A room keeps its sessions in `<folder>/.pi-session` unless its
`sessionDir` in `pi-courier.json` is set to the terminal's folder,
`~/.pi/agent/sessions/--<path with / as ->--`.

Still open:

- A signal at the computer, when work started in the terminal reaches
  Gate B: a desktop notification from a small extension (`notify-send` on
  Linux, `osascript` on macOS), or herdr if the operator adopts it.
- Whether a permission prompt from the permission system reaches the room as
  a question with reactions. It asks through `ui.select`, so it should; not
  tested.
- The managed machine: whether its policy allows the Matrix homeserver is
  unknown. Slack is the fallback.

Account settings, such as the room or channel for a machine, live in each
account's local configuration. Never write a client's name, room, or channel
to this repository or its commit messages.

## Builds as subagents instead of headless runs

Subagents would give status, steering, resume, and managed worktrees. Two
costs, read from the permission system's source and not yet tested:

- A subagent's permission asks go to the operator's session and wait up to
  `forwardingTimeoutMs` (10 min), instead of being denied, so a build can
  wait on the operator again.
- A forwarded ask drops the child's working directory, so the
  `ticket-worktree` link cannot tell whether a path is inside the worktree.

To settle it, run a subagent in a scratch worktree that runs `rm scratch`,
and see where the ask goes. Switch only if the build can go on without the
operator.
