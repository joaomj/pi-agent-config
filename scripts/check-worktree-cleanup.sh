#!/usr/bin/env bash
# Check extensions/worktree-cleanup.ts against a real git repository: a
# `git worktree add` bash call is tracked, leaving the session with "no"
# keeps the worktree, and a resumed session restores the tracked worktree
# from its session entries and removes it on "yes" (the branch stays).
# (No quit prompt: Pi stops its TUI before session_shutdown, by design.)
#
#   scripts/check-worktree-cleanup.sh
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
jiti="${repo_root}/node_modules/.bin/jiti"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

mkdir -p "${work}/repo"
git -C "${work}/repo" init -q -b main
git -C "${work}/repo" config user.email probe@example.com
git -C "${work}/repo" config user.name probe
printf 'hi\n' > "${work}/repo/README.md"
git -C "${work}/repo" add README.md
git -C "${work}/repo" commit -qm init
git -C "${work}/repo" worktree add -b feat/probe "${work}/wt-keep" -q
printf 'x\n' > "${work}/wt-keep/dirty.txt"

cat > "${work}/probe.ts" <<EOF
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import cleanup from "${repo_root}/extensions/worktree-cleanup.ts";

const repo = "${work}/repo";
const wt = "${work}/wt-keep";
let bad = 0;
const check = (cond: boolean, what: string) => { if (!cond) { bad++; console.error("worktree-cleanup probe: " + what); } };

function makeInstance(entries: any[], confirmAnswer: boolean) {
  const handlers: Record<string, Function> = {};
  const pi: any = {
    on(event: string, fn: Function) { handlers[event] = fn; },
    appendEntry(type: string, data: unknown) { entries.push({ type: "custom", customType: type, data }); },
    async exec(cmd: string, args: string[]) {
      try {
        const stdout = execFileSync(cmd, args, { encoding: "utf8" });
        return { code: 0, stdout, stderr: "" };
      } catch (e: any) {
        return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? "", stderr: e.stderr?.toString() ?? "" };
      }
    },
  };
  const notices: string[] = [];
  const ctx: any = {
    hasUI: true,
    sessionManager: { getEntries: () => entries, getCwd: () => repo },
    ui: {
      confirm: async () => confirmAnswer,
      notify: (msg: string) => { notices.push(msg); },
    },
  };
  cleanup(pi);
  return { handlers, ctx, notices };
}

const entries: any[] = [];
const a = makeInstance(entries, false);
await a.handlers.session_start({}, a.ctx);
await a.handlers.tool_call({ toolName: "bash", input: { command: \`git -C \${repo} worktree add -b feat/probe \${wt}\` } }, a.ctx);
check(entries.length === 1, "the worktree add was not recorded as a session entry");
await a.handlers.session_before_switch({ reason: "new" }, a.ctx);
check(existsSync(wt), "declining when leaving removed the worktree anyway");

// A resumed session (fresh extension instance) restores tracking from entries
// and offers the cleanup at start, where the UI is live.
const b = makeInstance(entries, true);
await b.handlers.session_start({}, b.ctx);
check(!existsSync(wt), "accepting at quit did not remove the worktree");
const branches = execFileSync("git", ["-C", repo, "branch", "--list", "feat/probe"], { encoding: "utf8" });
check(branches.includes("feat/probe"), "the branch was deleted along with the worktree");
check(b.notices.some((n) => n.includes("Removed 1")), "no removal notice was shown");

process.exit(bad ? 1 : 0);
EOF
"${jiti}" "${work}/probe.ts" || { printf 'FAIL: worktree-cleanup misbehaved (see above)\n' >&2; exit 1; }
echo "OK: tracked at add, kept on decline, restored after resume and removed on accept (branch kept)"
