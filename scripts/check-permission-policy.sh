#!/usr/bin/env bash
# Check extensions/permission-policy.ts on scratch agent directories: a new
# account gets the shipped policy, a second start changes nothing, an account
# policy made by hand keeps its own rules, and a later edit of config.json
# survives the next start.
#
#   scripts/check-permission-policy.sh
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
shipped="${repo_root}/permissions/pi-permission-system.json"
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
config="${fresh}/extensions/pi-permission-system/config.json"
jq -e --slurpfile s "${shipped}" '. == $s[0]' "${config}" > /dev/null || fail "a new account did not get the shipped policy"
[[ ! -e "${config%config.json}config.local.json" ]] || fail "a new account got a config.local.json"

# A second start writes nothing.
before="$(stat -c %Y.%N "${config}" 2> /dev/null || stat -f %m "${config}")"
sleep 1
start "${fresh}"
after="$(stat -c %Y.%N "${config}" 2> /dev/null || stat -f %m "${config}")"
[[ "${before}" == "${after}" ]] || fail "a second start rewrote config.json"

# An account policy made by hand: its own rules stay, shipped rules arrive.
hand="${work}/hand"
dir="${hand}/extensions/pi-permission-system"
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
jq -e '.permission.bash["my-deploy *"] == "deny"' "${dir}/config.local.json" > /dev/null || fail "config.local.json lacks the account's rule"

# A later edit of config.json survives the next start.
jq '.permission.bash["git push*"] = "allow"' "${dir}/config.json" > "${dir}/edit.json"
mv "${dir}/edit.json" "${dir}/config.json"
start "${hand}"
[[ "$(rule "${dir}/config.json" bash 'git push*')" == '"allow"' ]] || fail "an edit of config.json was lost"
[[ "$(rule "${dir}/config.local.json" bash 'git push*')" == '"allow"' ]] || fail "the edit did not move into config.local.json"

# Migration: the former home gate's local.json is adopted once, minus its
# commit-asking rule (commits are allowed by the shipped policy).
mig="${work}/mig"
mkdir -p "${mig}/extensions/permission-gate"
cat > "${mig}/extensions/permission-gate/local.json" <<'JSON'
{"permission":{"bash":{"git commit*":"ask","my-router *":"deny"}}}
JSON
start "${mig}"

# Stale add-on leftover: an account that passed through the home gate can
# still hold the standalone add-on's files in this directory. Its unstamped
# config.json must not be adopted as a hand edit (that would resurrect e.g.
# an old allow-push), its stale config.local.json must not block adoption,
# and the home gate's current rules must win.
stale="${work}/stale"
mkdir -p "${stale}/extensions/permission-gate" "${stale}/extensions/pi-permission-system"
cat > "${stale}/extensions/permission-gate/local.json" <<'JSON'
{"permission":{"bash":{"git commit*":"ask","my-home-rule *":"deny"}}}
JSON
jq '.permission.bash["git push*"] = "allow" | .permission.bash["stale-rule *"] = "deny"' "${shipped}" > "${stale}/extensions/pi-permission-system/config.json"
cat > "${stale}/extensions/pi-permission-system/config.local.json" <<'JSON'
{"permission":{"bash":{"ancient-rule *":"allow"}}}
JSON
start "${stale}"
sdir="${stale}/extensions/pi-permission-system"
[[ "$(rule "${sdir}/config.json" bash 'my-home-rule *')" == '"deny"' ]] || fail "a home-gate rule was lost to a stale add-on config.local.json"
[[ "$(rule "${sdir}/config.json" bash 'git push*')" == '"ask"' ]] || fail "a stale add-on rule overrode the shipped ask-before-push rule"
[[ "$(jq -c '.permission.bash["stale-rule *"] // "absent"' "${sdir}/config.local.json")" == '"absent"' ]] || fail "a stale add-on config rule was adopted into config.local.json"
[[ "$(jq -c '.permission.bash["ancient-rule *"] // "absent"' "${sdir}/config.local.json")" == '"absent"' ]] || fail "a stale add-on local rule survived home-gate adoption"
[[ "$(jq -c '.permission.bash["git commit*"] // "absent"' "${sdir}/config.local.json")" == '"absent"' ]] || fail "stale migration kept the commit-asking rule"
[[ -e "${sdir}/config.json.bak" ]] || fail "no backup of the stale config.json"

jq -e '.permission.bash["my-router *"] == "deny"' "${mig}/extensions/pi-permission-system/config.local.json" > /dev/null || fail "the former gate's local rule was not adopted"
[[ "$(jq -c '.permission.bash["git commit*"] // "absent"' "${mig}/extensions/pi-permission-system/config.local.json")" == '"absent"' ]] || fail "migration kept the commit-asking rule"

# The bundled @gotgenes/pi-permission-system gate judges what a shell or
# interpreter would actually run. Every single-line probe in
# scripts/permission-probes.tsv runs here on every PR through the same
# pieces the gate composes: tree-sitter units (resolveBashCommandCheck,
# with wrapper floors and executed-command tightening) plus the bash-path
# gate's explicit path rules. Multi-line here-doc cases that cannot live
# in TSV run beside them. Session approvals and prompt rendering are the
# upstream engine's own tested surface, so they are not re-probed here.
mkdir -p "${work}/gate/extensions/pi-permission-system" "${work}/gate-work"
cp "${shipped}" "${work}/gate/extensions/pi-permission-system/config.json"
cat > "${work}/gate-probe.ts" <<EOF
import { readFileSync } from "node:fs";
const base = "${repo_root}/node_modules/@gotgenes/pi-permission-system/src";
const { PermissionManager } = await import(base + "/policy/permission-manager.ts");
const { PermissionResolver } = await import(base + "/policy/permission-resolver.ts");
const { PathNormalizer } = await import(base + "/path/path-normalizer.ts");
const { posixPathFlavor } = await import(base + "/path/path-flavor.ts");
const { BashProgram } = await import(base + "/access-intent/bash/program.ts");
const { resolveBashCommandCheck } = await import(base + "/handlers/gates/bash-command.ts");
const { capabilitySurfaceForEffect } = await import(base + "/access-intent/path-surfaces.ts");
const mgr: any = new PermissionManager({ agentDir: "${work}/gate" });
mgr.configureForCwd("${work}/gate-work");
const resolver: any = new PermissionResolver(mgr, { getRuleset: () => [] });
const normalizer: any = new PathNormalizer(posixPathFlavor, "${work}/gate-work");
const rank = { allow: 0, ask: 1, deny: 2 } as const;
async function decide(command: string): Promise<string> {
  const program = await BashProgram.parse(command, normalizer);
  let state: string = resolveBashCommandCheck(command, program.commands(), undefined, resolver).state;
  for (const cand of program.pathRuleCandidates()) {
    const surface = capabilitySurfaceForEffect("path", cand.effect.effect);
    const check = resolver.resolve({ kind: "access-path", surface, path: cand.path, agentName: undefined });
    if (check.matchedPattern === undefined) continue;
    if (rank[check.state as keyof typeof rank] > rank[state as keyof typeof rank]) state = check.state;
  }
  return state;
}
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
  const got = await decide(command);
  if (got !== expected) { bad++; console.error(\`gate probe: expected \${expected}, got \${got}: \${JSON.stringify(command)}\`); }
}
// Non-bash tools other than the file tools are judged on the "mcp" surface:
// the shipped allow rules for the subagent tools and contact_supervisor
// must live there. A top-level permission.<tool> rule is never read.
for (const tool of ["subagent", "subagent_manage", "contact_supervisor"]) {
  const got = resolver.resolve({ kind: "path-values", surface: "mcp", values: [tool], agentName: undefined }).state;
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
  const got = resolver.resolve({ kind: "path-values", surface: "mcp", values: [tool], agentName: undefined }).state;
  if (got !== expected) { bad++; console.error(\`gate probe: mcp \${tool} expected \${expected}, got \${got}\`); }
}
process.exit(bad ? 1 : 0);
EOF
"${jiti}" "${work}/gate-probe.ts" || fail "the gate misjudged a shell-payload, here-doc, or relative-path probe"

# An account rule against `-c` shells is the strictest decision and wins
# over an allowed payload: the payload never overwrites the outer rule.
strict="${work}/gate-strict/extensions/pi-permission-system"
mkdir -p "${strict}"
jq '.permission.bash["bash -c*"] = "deny" | .permission.bash["bash -O*"] = "deny"' "${shipped}" > "${strict}/config.json"
cat > "${work}/gate-strict-probe.ts" <<EOF
const base = "${repo_root}/node_modules/@gotgenes/pi-permission-system/src";
const { PermissionManager } = await import(base + "/policy/permission-manager.ts");
const { PermissionResolver } = await import(base + "/policy/permission-resolver.ts");
const { PathNormalizer } = await import(base + "/path/path-normalizer.ts");
const { posixPathFlavor } = await import(base + "/path/path-flavor.ts");
const { BashProgram } = await import(base + "/access-intent/bash/program.ts");
const { resolveBashCommandCheck } = await import(base + "/handlers/gates/bash-command.ts");
const mgr: any = new PermissionManager({ agentDir: "${work}/gate-strict" });
mgr.configureForCwd("${work}/gate-work");
const resolver: any = new PermissionResolver(mgr, { getRuleset: () => [] });
const normalizer: any = new PathNormalizer(posixPathFlavor, "${work}/gate-work");
const cases: [string, string][] = [
  ["deny", 'bash -c "echo hi"'],
  ["deny", 'bash -O extglob -c "echo hi"'],
  ["allow", "bash scripts/run.sh"],
];
let bad = 0;
for (const [expected, command] of cases) {
  const program = await BashProgram.parse(command, normalizer);
  const got = resolveBashCommandCheck(command, program.commands(), undefined, resolver).state;
  if (got !== expected) { bad++; console.error(\`gate strict probe: expected \${expected}, got \${got}: \${JSON.stringify(command)}\`); }
}
process.exit(bad ? 1 : 0);
EOF
"${jiti}" "${work}/gate-strict-probe.ts" || fail "an outer deny rule for -c shells was overwritten by an allowed payload"


# Public-surface smoke: the probes above compose upstream internals by hand,
# so also drive the bundled gate through the service surface extensions use
# (LocalPermissionsService.checkPermission, backed by the real resolver,
# session rules and per-agent frontmatter loading). One ask, one deny, one
# session grant, and per-agent denies from the actual swarm-worker template
# in skills/swarm/SKILL.md. Forwarding to a parent session is upstream's tested
# surface and is not exercised here.
mkdir -p "${work}/gate/agents"
awk '/swarm-worker\.md`:/{f=1; next} f && /^```$/{c++; if (c==2) exit; next} f && c==1 {print}' "${repo_root}/skills/swarm/SKILL.md" > "${work}/gate/agents/swarm-worker.md"
grep -q '"git push\*": deny' "${work}/gate/agents/swarm-worker.md" || fail "could not extract the swarm-worker template for the service smoke"
cat > "${work}/gate-service-probe.ts" <<EOF
const base = "${repo_root}/node_modules/@gotgenes/pi-permission-system/src";
const { PermissionManager } = await import(base + "/policy/permission-manager.ts");
const { PermissionResolver } = await import(base + "/policy/permission-resolver.ts");
const { SessionRules } = await import(base + "/session/session-rules.ts");
const { LocalPermissionsService } = await import(base + "/service/permissions-service.ts");
const { ToolInputFormatterRegistry } = await import(base + "/tool-input/tool-input-formatter-registry.ts");
const { ToolAccessExtractorRegistry } = await import(base + "/tool-input/tool-access-extractor-registry.ts");
const { AuthorizerRegistry } = await import(base + "/authority/authorizer-registry.ts");
const { PathNormalizer } = await import(base + "/path/path-normalizer.ts");
const { posixPathFlavor } = await import(base + "/path/path-flavor.ts");
const { warmBashParser } = await import(base + "/access-intent/bash/parser.ts");
await warmBashParser();
const mgr: any = new PermissionManager({ agentDir: "${work}/gate" });
mgr.configureForCwd("${work}/gate-work");
const sessionRules: any = new SessionRules();
const resolver: any = new PermissionResolver(mgr, sessionRules);
const normalizer: any = new PathNormalizer(posixPathFlavor, "${work}/gate-work");
const svc: any = new LocalPermissionsService(resolver, { getPathNormalizer: () => normalizer },
  new ToolInputFormatterRegistry(), new ToolAccessExtractorRegistry(), new AuthorizerRegistry());
let bad = 0;
const expect = (label: string, got: string, want: string) => {
  if (got !== want) { bad++; console.error(\`service smoke: \${label} expected \${want}, got \${got}\`); }
};
expect("ask: git push", svc.checkPermission("bash", "git push origin main").state, "ask");
expect("deny: gh auth token", svc.checkPermission("bash", "gh auth token").state, "deny");
expect("deny: env -S gh auth token", svc.checkPermission("bash", 'env -S "gh auth token"').state, "deny");
sessionRules.approve("bash", "git push*", "prompt");
expect("session grant: git push", svc.checkPermission("bash", "git push origin main").state, "allow");
sessionRules.clear();
expect("ask again after grant cleared", svc.checkPermission("bash", "git push origin main").state, "ask");
expect("swarm-worker deny: git push", svc.checkPermission("bash", "git push origin main", "swarm-worker").state, "deny");
expect("swarm-worker deny: npm i", svc.checkPermission("bash", "npm i evil", "swarm-worker").state, "deny");
expect("swarm-worker deny: bun install", svc.checkPermission("bash", "bun install", "swarm-worker").state, "deny");
expect("swarm-worker deny: rm", svc.checkPermission("bash", "rm -rf scratch", "swarm-worker").state, "deny");
expect("no agent: npm i asks", svc.checkPermission("bash", "npm i evil").state, "ask");
process.exit(bad ? 1 : 0);
EOF
"${jiti}" "${work}/gate-service-probe.ts" || fail "the bundled gate's service surface misjudged the smoke set (ask/deny/session grant/swarm-worker deny)"

if ((failures > 0)); then
  exit 1
fi
echo "OK: new account, second start, hand-made policy, later edit, former gate migration, stale add-on leftover, service smoke (ask/deny/session grant/per-agent deny), and shipped bash/MCP policy probes under the bundled gate"
