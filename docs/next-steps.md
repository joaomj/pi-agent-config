# Next steps

Open work on the ticket flow (`/skill:ticket`), with the options already
weighed. Remove an item when it ships or is dropped.

## Run a real ticket end to end

The batch flow (one Gate A, headless builds with `scripts/build.sh`, one Gate
B) passes `scripts/check-ticket-harness.sh`, but no real ticket has gone
through it yet. Run one small ticket before you rely on it.

## Get told when a batch waits on you

A build runs unattended, so the operator needs a signal when Gate B is ready.
Today the signal is the operator's own session ending its turn.

The channel depends on where the operator is:

| Situation | Option | Gain | Cost |
|---|---|---|---|
| At the computer | Desktop notification from a small extension when a session settles (`osascript` on macOS, `notify-send` on Linux) | Nothing new to install | One more extension |
| At the computer | herdr, a terminal multiplexer that shows each agent pane as working or idle | Nothing to build; all sessions in one view | A new tool; not installed yet; unknown whether it detects Pi's idle state without a hook |
| Away, on machines that reach the operator's Matrix homeserver | A one-way message from a bot account through the Matrix client-server API (one HTTPS call per message) | Reaches the phone; no pi-courier needed for messages only | A bot account and a token per machine, kept outside Git |
| Away, on a managed machine that allows no tunnels | Slack | Allowed there | A second channel to keep |

Current pick: a desktop notification, or herdr if the operator adopts it for
other reasons. Messaging waits until batches run while the operator is away.

Talking back to an agent from the phone is a separate step. pi-courier runs
Pi from Matrix over RPC and could do it on the machines that reach the
homeserver; it is not needed for one-way messages.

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
