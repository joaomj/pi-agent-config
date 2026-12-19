#!/usr/bin/env bash
# Build one approved ticket in a headless Pi run in its worktree, and print
# the run's final reply. Run it as a background bash task; its completion
# message carries the reply.
#
#   build.sh <worktree>              start the build
#   build.sh <worktree> <message>    continue the build's session with <message>
#
# The approved contract must be in ticket-contract.md in the worktree's own Git
# directory (`git rev-parse --git-path ticket-contract.md`): never committed,
# and removed with the worktree. The run uses this session's model when Pi
# exported it (PI_PROVIDER, PI_MODEL, PI_REASONING_LEVEL). It cannot show a
# permission prompt, so a command the policy asks about is denied; the
# ticket-worktree link allows the routine ones.
set -euo pipefail

die() { printf 'build.sh: %s\n' "$*" >&2; exit 1; }
[[ $# -eq 1 || $# -eq 2 ]] || die "usage: build.sh <worktree> [message]"
worktree=$1
[[ -d $worktree ]] || die "worktree $worktree does not exist"
contract=$(git -C "$worktree" rev-parse --path-format=absolute --git-path ticket-contract.md) \
  || die "$worktree is not a Git worktree"
[[ -s $contract ]] || die "no approved contract at $contract; write the approved contract there first"
skill="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/SKILL.md"

model=()
if [[ -n ${PI_PROVIDER:-} && -n ${PI_MODEL:-} ]]; then
  model=(--model "${PI_PROVIDER}/${PI_MODEL}${PI_REASONING_LEVEL:+:${PI_REASONING_LEVEL}}")
fi

cd "$worktree"
if [[ $# -eq 2 ]]; then
  exec pi -p --continue ${model[@]+"${model[@]}"} -- "$2"
fi
exec pi -p ${model[@]+"${model[@]}"} "Build the approved ticket contract in ${contract}, in this worktree. Follow the Build section of ${skill}."
