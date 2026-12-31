#!/usr/bin/env bash
# Check extensions/permission-policy.ts on scratch agent directories: a new
# account gets the shipped policy, a second start changes nothing, an account
# policy made by hand keeps its own rules, and a later edit of config.json
# survives the next start.
#
#   scripts/check-permission-policy.sh
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
shipped="${repo_root}/permissions/permission-gate.json"
jiti="${repo_root}/node_modules/.bin/jiti"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

failures=0
fail() { printf 'FAIL: %s\n' "$*" >&2; failures=$((failures + 1)); }
start() {
  printf 'export { default } from "%s/extensions/permission-policy.ts";\n' "${repo_root}" > "${work}/load.ts"
  printf 'import run from "./load.ts"; run();\n' > "${work}/run.ts"
  PI_CODING_AGENT_DIR="$1" "${jiti}" "${work}/run.ts"
}
rule() { jq -c --arg s "$2" --arg p "$3" '.permission[$s][$p]' "$1"; }

# A new account gets the shipped policy.
fresh="${work}/fresh"
start "${fresh}"
config="${fresh}/extensions/permission-gate/config.json"
jq -e --slurpfile s "${shipped}" '. == $s[0]' "${config}" > /dev/null || fail "a new account did not get the shipped policy"
[[ ! -e "${config%config.json}local.json" ]] || fail "a new account got a local.json"

# A second start writes nothing.
before="$(stat -c %Y.%N "${config}" 2> /dev/null || stat -f %m "${config}")"
sleep 1
start "${fresh}"
after="$(stat -c %Y.%N "${config}" 2> /dev/null || stat -f %m "${config}")"
[[ "${before}" == "${after}" ]] || fail "a second start rewrote config.json"

# An account policy made by hand: its own rules stay, shipped rules arrive.
hand="${work}/hand"
dir="${hand}/extensions/permission-gate"
mkdir -p "${dir}"
jq '.permission.bash["git commit*"] = "ask"
  | .permission.bash["my-deploy *"] = "deny"
  | .debugLog = true
  | del(.permission.mcp["*slack*send*"])' "${shipped}" > "${dir}/config.json"
start "${hand}"
[[ "$(rule "${dir}/config.json" bash 'git commit*')" == '"ask"' ]] || fail "the account's git commit rule was lost"
[[ "$(rule "${dir}/config.json" bash 'my-deploy *')" == '"deny"' ]] || fail "the account's own rule was lost"
[[ "$(jq -c .debugLog "${dir}/config.json")" == 'true' ]] || fail "the account's setting was lost"
[[ "$(rule "${dir}/config.json" mcp '*slack*send*')" == '"ask"' ]] || fail "a shipped rule did not arrive"
[[ "$(jq -r '.permission.bash | keys_unsorted | last' "${dir}/config.json")" == 'my-deploy *' ]] \
  || fail "the account's new rule is not last, so a shipped catch-all could win over it"
[[ -e "${dir}/config.json.bak" ]] || fail "no backup of the hand-made config.json"
jq -e '.permission.bash["my-deploy *"] == "deny"' "${dir}/local.json" > /dev/null || fail "local.json lacks the account's rule"

# A later edit of config.json survives the next start.
jq '.permission.bash["git push*"] = "allow"' "${dir}/config.json" > "${dir}/edit.json"
mv "${dir}/edit.json" "${dir}/config.json"
start "${hand}"
[[ "$(rule "${dir}/config.json" bash 'git push*')" == '"allow"' ]] || fail "an edit of config.json was lost"
[[ "$(rule "${dir}/local.json" bash 'git push*')" == '"allow"' ]] || fail "the edit did not move into local.json"

# Migration: the former add-on's local.json is adopted, minus its
# commit-asking rule (commits are allowed by the shipped policy).
mig="${work}/mig"
mkdir -p "${mig}/extensions/pi-permission-system"
cat > "${mig}/extensions/pi-permission-system/local.json" <<'JSON'
{"permission":{"bash":{"git commit*":"ask","my-router *":"deny"}}}
JSON
start "${mig}"
jq -e '.permission.bash["my-router *"] == "deny"' "${mig}/extensions/permission-gate/local.json" > /dev/null || fail "the former add-on's local rule was not adopted"
[[ "$(jq -c '.permission.bash["git commit*"] // "absent"' "${mig}/extensions/permission-gate/local.json")" == '"absent"' ]] || fail "migration kept the commit-asking rule"

# The gate judges what a shell or interpreter would actually run. Every
# single-line probe in scripts/permission-probes.tsv (including rows that
# force the fallback splitter) runs here through checkPermission on every
# PR; multi-line here-doc cases that cannot live in TSV run beside them.
cat > "${work}/gate-probe.ts" <<EOF
import { readFileSync } from "node:fs";
import gate from "${repo_root}/extensions/permission-gate.ts";
gate({ on() {} } as never);
const service = (globalThis as any)[Symbol.for("@joaomj/pi-agent-config:permission-gate")];
// Single-line policy probes live in permission-probes.tsv and run below.
// Only cases TSV cannot express (multi-line shell text) sit inline here.
const cases: [string, string][] = [
  ["deny", "echo \"cat <<EOF\"\ngh auth token"],
  ["deny", "echo 'x <<EOF'\nprintenv"],
  ["allow", "cat <<EOF\nhi there\nEOF"],
  ["ask", "cat <<EOF\nhi there"],
];
for (const row of readFileSync("${repo_root}/scripts/permission-probes.tsv", "utf8").split("\n")) {
  if (!row || row.startsWith("#")) continue;
  const tab = row.indexOf("\t");
  cases.push([row.slice(0, tab), row.slice(tab + 1)]);
}
let bad = 0;
for (const [expected, command] of cases) {
  const got = service.checkPermission("bash", command).state;
  if (got !== expected) { bad++; console.error(\`gate probe: expected \${expected}, got \${got}: \${JSON.stringify(command)}\`); }
}
// Non-bash tools other than the file tools are judged on the "mcp" surface
// (permission-gate.ts surfaceByTool): the shipped allow rules for the
// subagent tools and contact_supervisor must live there, where the gate
// looks. A top-level permission.<tool> rule is never read.
for (const tool of ["subagent", "subagent_manage", "contact_supervisor"]) {
  const got = service.checkPermission("mcp", tool).state;
  if (got !== "allow") { bad++; console.error(\`gate probe: expected allow on mcp surface for \${tool}, got \${got}\`); }
}
// The shipped policy allows by default, so an unknown MCP tool runs; the
// writes other people can see (GitHub PR/issue creation, lowercase
// Jira/Confluence servers) still ask, and their reads still allow.
for (const [tool, expected] of [
  ["some_unknown_tool", "allow"],
  ["mcp__github__create_pull_request", "ask"],
  ["mcp__github__create_issue", "ask"],
  ["mcp__jira__create_issue", "ask"],
  ["mcp__confluence__update_page", "ask"],
  ["mcp__github__get_issue", "allow"],
  ["mcp__jira__get_issue", "allow"],
] as [string, string][]) {
  const got = service.checkPermission("mcp", tool).state;
  if (got !== expected) { bad++; console.error(\`gate probe: mcp \${tool} expected \${expected}, got \${got}\`); }
}
process.exit(bad ? 1 : 0);
EOF
PI_CODING_AGENT_DIR="${work}/gate" "${jiti}" "${work}/gate-probe.ts" || fail "the gate misjudged a shell-payload, here-doc, or relative-path probe"

# An account rule against `-c` shells is the strictest decision and wins
# over an allowed payload: the payload never overwrites the outer rule.
strict="${work}/gate-strict/extensions/permission-gate"
mkdir -p "${strict}"
jq '.permission.bash["bash -c*"] = "deny" | .permission.bash["bash -O*"] = "deny"' "${shipped}" > "${strict}/config.json"
cat > "${work}/gate-strict-probe.ts" <<EOF
import gate from "${repo_root}/extensions/permission-gate.ts";
gate({ on() {} } as never);
const service = (globalThis as any)[Symbol.for("@joaomj/pi-agent-config:permission-gate")];
const cases: [string, string][] = [
  ["deny", 'bash -c "echo hi"'],
  ["deny", 'bash -O extglob -c "echo hi"'],
  ["allow", "bash scripts/run.sh"],
];
let bad = 0;
for (const [expected, command] of cases) {
  const got = service.checkPermission("bash", command).state;
  if (got !== expected) { bad++; console.error(\`gate strict probe: expected \${expected}, got \${got}: \${JSON.stringify(command)}\`); }
}
process.exit(bad ? 1 : 0);
EOF
PI_CODING_AGENT_DIR="${work}/gate-strict" "${jiti}" "${work}/gate-strict-probe.ts" || fail "an outer deny rule for -c shells was overwritten by an allowed payload"

# A "yes for this session" must cover the next matching command. Regression:
# `2>&1` was split at `&`, judging the fd `1` as its own command; no session
# pattern can cover that phantom unit, so every later command asked again.
# Bare units (`hostname`, `done 2>&1`) had the same never-covering flaw.
cat > "${work}/gate-session-probe.ts" <<EOF
// Visible width like pi-tui measures it: wide (CJK) characters count 2.
const visibleWidth = (line: string) => [...line].reduce((n, ch) => n + ((ch.codePointAt(0) ?? 0) >= 0x3000 ? 2 : 1), 0);
import gate from "${repo_root}/extensions/permission-gate.ts";
let handler: any;
gate({ on(event: string, fn: any) { if (event === "tool_call") handler = fn; } } as never);
let prompts = 0;
let answerKey = "s";
let lastComponent: any;
const ctx: any = {
  mode: "tui", hasUI: true,
  ui: {
    custom: (factory: any) => new Promise((resolve: any) => {
      prompts++;
      const component = factory({ requestRender() {} }, { fg: (_c: string, text: string) => text }, {}, resolve);
      lastComponent = component;
      component.handleInput(answerKey);
    }),
    input: async () => undefined,
    select: async () => undefined,
  },
};
const run = async (command: string) => {
  const before = prompts;
  const result = await handler({ toolName: "bash", input: { command }, toolCallId: \`t\${prompts}-\${command.length}\` }, ctx);
  return { prompted: prompts > before, blocked: !!result?.block };
};
let bad = 0;
const expect = async (command: string, prompted: boolean) => {
  const got = await run(command);
  if (got.prompted !== prompted || got.blocked) { bad++; console.error(\`session probe: \${JSON.stringify(command)} prompted=\${got.prompted} blocked=\${got.blocked}, expected prompted=\${prompted}\`); }
};
// The default is allow, so session probes drive commands the shipped
// policy still asks about (installs and pushes), each under a distinct
// prefix so an earlier grant cannot cover a later prompt.
await expect("npm install left-pad 2>&1", true);
await expect("npm install is-odd", false);
await expect("sh", true);
await expect("sh", false);
await expect("for a in x y; do wget \$a; done", true);
await expect("for b in p q; do wget \$b; done 2>&1", false);
await expect("pnpm install " + "x".repeat(200), true);
for (const line of lastComponent.render(40)) {
  if (visibleWidth(line) > 40) {
    bad++;
    console.error("session probe: prompt line exceeds render width (" + visibleWidth(line) + " > 40): " + line.slice(0, 60));
  }
}
// The subagent tools and contact_supervisor run without opening a prompt:
// parents would otherwise be asked on every launch, and a child (no UI)
// would have contact_supervisor auto-denied.
for (const tool of ["subagent", "subagent_manage", "contact_supervisor"]) {
  const before = prompts;
  const result = await handler({ toolName: tool, input: {} }, ctx);
  if (result?.block || prompts !== before) { bad++; console.error(\`session probe: \${tool} prompted=\${prompts !== before} blocked=\${!!result?.block}, expected a silent allow\`); }
}
await expect("yarn install " + "界".repeat(100), true);
for (const line of lastComponent.render(40)) {
  if (visibleWidth(line) > 40) {
    bad++;
    console.error("session probe: wide-char prompt line exceeds render width (" + visibleWidth(line) + " > 40): " + line.slice(0, 60));
  }
}
await expect("git push origin main", true);
await expect("git push upstream dev", false);
// Yolo: answering \`a\` once allows every later ask in the session, but a
// deny (deleting outside /tmp and worktrees) still blocks, unprompted.
answerKey = "a";
await expect("gh pr create --title x", true);
await expect("npm install never-asked", false);
const rmOutside = await run("rm -rf ~/projects/real-repo");
if (rmOutside.prompted || !rmOutside.blocked) { bad++; console.error("session probe: yolo let a destructive rm through (prompted=" + rmOutside.prompted + ", blocked=" + rmOutside.blocked + ")"); }
const secret = await run("echo \$MY_TOKEN");
if (secret.prompted || !secret.blocked) { bad++; console.error("session probe: yolo let a credential print through (prompted=" + secret.prompted + ", blocked=" + secret.blocked + ")"); }
process.exit(bad ? 1 : 0);
EOF
PI_CODING_AGENT_DIR="${work}/gate-session" "${jiti}" "${work}/gate-session-probe.ts" || fail "a session approval did not cover the next matching command (or a new command was not asked about)"

if ((failures > 0)); then
  exit 1
fi
echo "OK: new account, second start, hand-made policy, later edit, former add-on migration, shipped bash/MCP policy probes, and session-approval probes"
