#!/usr/bin/env bash
# Check extensions/subagent-trust-guard.ts: a swarm launch is blocked when a
# project `<cwd>/.pi/agents/swarm-*.md` would shadow the user agent, or when
# the project is untrusted and carries `.pi/extensions/` (which lean-sub
# children would load without the parent's trust decision). Trusted
# projects, untrusted projects without those files, and non-swarm agents
# pass untouched.
#
#   scripts/check-subagent-trust-guard.sh
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
jiti="${repo_root}/node_modules/.bin/jiti"
work="$(mktemp -d)"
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
// A non-swarm agent in the untrusted extensions project: untouched.
expect("non-swarm agent", call(join(root, "ext"), false, { agent: "reviewer", task: "t" }), false);
process.exit(process.exitCode ?? 0);
EOF
"${jiti}" "${work}/probe.ts" || { echo "FAIL: subagent-trust-guard misjudged a launch (see above)" >&2; exit 1; }
echo "OK: swarm launches are blocked on project agent overrides and on untrusted project extensions; trusted and non-swarm launches pass"
