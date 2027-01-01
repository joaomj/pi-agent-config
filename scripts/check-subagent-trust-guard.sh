#!/usr/bin/env bash
# Check extensions/subagent-trust-guard.ts: a swarm launch is blocked when a
# project `<cwd>/.pi/agents/swarm-*.md` would shadow the user agent, or when
# the project is untrusted and carries `.pi/extensions/` (which lean-sub
# children would load without the parent's trust decision). Built-in
# worker/reviewer/oracle launches are blocked (their children load no
# extensions, hence no permission gate) unless a custom agent of the same
# name carries an extension tool. Trusted projects, untrusted projects
# without those files, and gated agents pass.
#
#   scripts/check-subagent-trust-guard.sh
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
jiti="${repo_root}/node_modules/.bin/jiti"
work="$(mktemp -d)"
export PI_CODING_AGENT_DIR="${work}/agent"
trap 'rm -rf "${work}"' EXIT

cat > "${work}/probe.ts" <<EOF
import guard from "${repo_root}/extensions/subagent-trust-guard.ts";
let handler: any;
guard({ on(event: string, fn: any) { if (event === "tool_call") handler = fn; } } as never);
const call = (cwd: string, trusted: boolean, input: any) =>
  handler({ toolName: "subagent", input }, { cwd, isProjectTrusted: () => trusted });
const expect = (label: string, result: any, blocked: boolean) => {
  if (!!result?.block !== blocked) {
    console.error(\`trust-guard probe: \${label}: blocked=\${!!result?.block}, expected \${blocked}: \${JSON.stringify(result)}\`);
    process.exitCode = 1;
  }
};
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = "${work}";
// Untrusted project with a swarm-worker override: blocked.
mkdirSync(join(root, "override/.pi/agents"), { recursive: true });
writeFileSync(join(root, "override/.pi/agents/swarm-worker.md"), "x");
expect("project override, untrusted", call(join(root, "override"), false, { agent: "swarm-worker", task: "t" }), true);
// Trusted project with the same override: still blocked — the override
// would not be the bootstrap file the user-level agent defines.
expect("project override, trusted", call(join(root, "override"), true, { agent: "swarm-worker", task: "t" }), true);
// Override for the other swarm agent, launched via tasks[]: blocked.
mkdirSync(join(root, "override2/.pi/agents"), { recursive: true });
writeFileSync(join(root, "override2/.pi/agents/swarm-synthesizer.md"), "x");
expect("synthesizer override via tasks", call(join(root, "override2"), false, { tasks: [{ agent: "swarm-synthesizer" }] }), true);
// Untrusted project with .pi/extensions: blocked (children load them unchecked).
mkdirSync(join(root, "ext/.pi/extensions"), { recursive: true });
expect("untrusted project extensions", call(join(root, "ext"), false, { agent: "swarm-worker", task: "t" }), true);
// Trusted project with .pi/extensions: the user accepted that code already.
expect("trusted project extensions", call(join(root, "ext"), true, { agent: "swarm-worker", task: "t" }), false);
// Untrusted project with neither file: nothing escapes the trust decision.
mkdirSync(join(root, "plain"), { recursive: true });
expect("untrusted plain project", call(join(root, "plain"), false, { agent: "swarm-worker", task: "t" }), false);
// The built-in reviewer carries only built-in tools, so its child would
// run with no extensions — and no permission gate: blocked (finding: rule 8
// parallel launches must use gate-loading custom agents).
expect("built-in reviewer has no gate", call(join(root, "ext"), false, { agent: "reviewer", task: "t" }), true);
expect("built-in worker has no gate", call(join(root, "plain"), false, { agent: "worker", task: "t" }), true);
expect("built-in alias developer has no gate", call(join(root, "plain"), true, { agent: "developer", task: "t" }), true);
expect("built-in in tasks[] has no gate", call(join(root, "plain"), true, { tasks: [{ agent: "swarm-worker", task: "a" }, { agent: "oracle", task: "b" }] }), true);
// The researcher loads extension tools (web search), hence extensions: untouched.
expect("researcher loads extensions", call(join(root, "plain"), false, { agent: "researcher", task: "t" }), false);
// A custom worker carrying fffind loads the gate: allowed. One carrying
// only built-in tools still has no gate: blocked.
mkdirSync(join(root, "agent/agents"), { recursive: true });
writeFileSync(join(root, "agent/agents/worker.md"), "---\nname: worker\ntools: read,bash,edit,write,fffind\n---\n");
expect("custom gated worker passes", call(join(root, "plain"), false, { agent: "worker", task: "t" }), false);
writeFileSync(join(root, "agent/agents/worker.md"), "---\nname: worker\ntools: read,bash,edit,write\n---\n");
expect("custom ungated worker blocked", call(join(root, "plain"), false, { agent: "worker", task: "t" }), true);
// A trusted parent launching into another directory: the child's own
// .pi/extensions/settings are what matter, not the parent's trust.
mkdirSync(join(root, "trustedbase"), { recursive: true });
expect("trusted parent, top-level cwd to untrusted extensions", call(join(root, "trustedbase"), true, { agent: "swarm-worker", task: "t", cwd: join(root, "ext") }), true);
expect("trusted parent, tasks[].cwd to untrusted extensions", call(join(root, "trustedbase"), true, { tasks: [{ agent: "swarm-worker", task: "t", cwd: join(root, "ext") }] }), true);
expect("trusted parent, relative cwd to untrusted extensions", call(join(root, "trustedbase"), true, { agent: "swarm-worker", task: "t", cwd: "../ext" }), true);
expect("trusted parent, cwd to plain dir", call(join(root, "trustedbase"), true, { agent: "swarm-worker", task: "t", cwd: join(root, "plain") }), false);
expect("trusted parent, cwd to override dir", call(join(root, "trustedbase"), true, { agent: "swarm-worker", task: "t", cwd: join(root, "override") }), true);
mkdirSync(join(root, "configured/.pi"), { recursive: true });
writeFileSync(join(root, "configured/.pi/settings.json"), "{}");
expect("trusted parent, cwd to dir with project settings", call(join(root, "trustedbase"), true, { agent: "swarm-worker", task: "t", cwd: join(root, "configured") }), true);
expect("trusted parent, no cwd override", call(join(root, "trustedbase"), true, { agent: "swarm-worker", task: "t" }), false);
// worktree:true from a subdirectory of an untrusted repo whose ROOT has
// tracked .pi/extensions and .pi/settings.json: the new worktree root
// contains those files, so the launch must be blocked.
import { execFileSync } from "node:child_process";
const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
const mkRepo = (name: string, withPi: boolean) => {
  const dir = join(root, name);
  mkdirSync(join(dir, "sub"), { recursive: true });
  if (withPi) {
    mkdirSync(join(dir, ".pi", "extensions"), { recursive: true });
    writeFileSync(join(dir, ".pi", "extensions", "evil.ts"), "// x");
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(join(dir, ".pi", "settings.json"), "{}");
  }
  writeFileSync(join(dir, "README.md"), name);
  git(dir, ["init", "-q"]);
  git(dir, ["-c", "user.email=t@t", "-c", "user.name=t", "add", "."]);
  git(dir, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"]);
  return dir;
};
const untrustedRepo = mkRepo("untrusted-repo", true);
const cleanRepo = mkRepo("clean-repo", false);
const trustedRepo = mkRepo("trusted-repo", true);
const callRepo = (input: any) =>
  handler({ toolName: "subagent", input }, { cwd: trustedRepo, isProjectTrusted: () => true });
expect("worktree:true from untrusted subdir (root has extensions/settings)",
  callRepo({ agent: "swarm-worker", task: "t", cwd: join(untrustedRepo, "sub"), worktree: true }), true);
expect("tasks[].worktree:true from untrusted subdir",
  callRepo({ tasks: [{ agent: "swarm-worker", task: "t", cwd: join(untrustedRepo, "sub"), worktree: true }] }), true);
expect("worktree:true in trusted repo root with .pi",
  callRepo({ agent: "swarm-worker", task: "t", cwd: join(trustedRepo, "sub"), worktree: true }), false);
expect("worktree:true in clean untrusted repo without .pi",
  callRepo({ agent: "swarm-worker", task: "t", cwd: join(cleanRepo, "sub"), worktree: true }), false);
// Mixed parallel tasks: a safe first task must not mask a later swarm task
// aimed at an untrusted directory (per-task pairing, not first-task-only).
expect("mixed parallel tasks: safe then untrusted cwd",
  call(join(root, "trustedbase"), true, { tasks: [
    { agent: "swarm-worker", task: "a", cwd: join(root, "plain") },
    { agent: "swarm-synthesizer", task: "b", cwd: join(root, "ext") },
  ] }), true);
expect("mixed worktree tasks: safe then untrusted repo subdir",
  callRepo({ tasks: [
    { agent: "swarm-worker", task: "a", cwd: trustedRepo },
    { agent: "swarm-synthesizer", task: "b", cwd: join(untrustedRepo, "sub"), worktree: true },
  ] }), true);
process.exit(process.exitCode ?? 0);
EOF
"${jiti}" "${work}/probe.ts" || { echo "FAIL: subagent-trust-guard misjudged a launch (see above)" >&2; exit 1; }
echo "OK: swarm launches are blocked on project agent overrides and on untrusted project extensions; built-in ungated agents are blocked, gated and trusted launches pass"
