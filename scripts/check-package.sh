#!/usr/bin/env bash
# Install a commit of this package into a scratch Pi directory and check that
# it loads: every extension path exists, every bundled tool registers, no
# extension fails, the shared rules reach the model request exactly once, and
# a bash call with a long `timeout` still passes the permission check.
#
# With --release it also checks the release-only items: the user-browser
# skill runs the pinned browse CLI, a second package entry and
# a project-scoped separate pi-subagents entry trip the duplicate guard, no
# shipped skill has unparseable frontmatter, the npm tarball contains the
# root files extensions read at runtime at startup (AGENTS.md for
# shared-rules; a git install would not catch a missing one),
# and a tarball installed the way Pi installs npm packages -- dependencies
# hoisted to the installer's root, not inside this package -- still has
# every extension path package.json points at (the bundled pi-fff and
# pi-fff entry; a git install would not catch them missing,
# because Pi installs a clone's dependencies inside the clone itself), the
# platform-specific native packages pi-fff needs at runtime are pinned to
# the versions of the bundled pi-fff and ffi-rs they serve, and the matching
# native packages were hoisted next to the installed copy (a tarball packed
# on one platform bundles only that platform's native search library, so on
# any other platform's machine the bundled code must find its library among
# the hoisted copies instead).
# release.sh passes --release.
#
#   scripts/check-package.sh            check HEAD (smoke)
#   scripts/check-package.sh <commit>   check another commit (smoke)
#   scripts/check-package.sh --release [commit]
#
# The install goes through `pi install git:...`, the same path a user takes,
# so it needs network access for npm. Your own Pi configuration is not read or
# changed. Uncommitted changes are not part of the check.
set -euo pipefail

die() { printf 'check-package.sh: %s\n' "$*" >&2; exit 1; }
note() { printf '==> %s\n' "$*"; }

command -v pi >/dev/null 2>&1 || die "pi is required"
repo_root="$(git rev-parse --show-toplevel)"
FULL=0
[[ "${1:-}" == "--release" ]] && { FULL=1; shift; }
commit="$(git -C "${repo_root}" rev-parse --verify "${1:-HEAD}^{commit}")"
[[ -z "$(git -C "${repo_root}" status --porcelain --untracked-files=no)" ]] \
  || note "Uncommitted changes are not checked; checking ${commit:0:7}"

work="$(mktemp -d)"
# The canary sits beside ${work}, reached through `..`: a plain /tmp path is
# now an allowed delete target, so it would not prove the gate stopped `rm`.
canary="${work}/../$(basename "${work}")-canary"
server_pid=""
cleanup() { [[ -n "${server_pid}" ]] && kill "${server_pid}" 2>/dev/null; rm -rf "${work}"; rm -f "${canary}"; }
trap cleanup EXIT

# Pi accepts only https and ssh git URLs, so a git rewrite points a fake host
# at a bare copy of this repository.
git clone --quiet --bare "${repo_root}" "${work}/src/pi-agent-config"
export PI_CODING_AGENT_DIR="${work}/agent"
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0="url.file://${work}/src/.insteadOf"
export GIT_CONFIG_VALUE_0="https://package.test/"

note "Installing ${commit:0:7} into a scratch Pi directory"
pi install "git:package.test/pi-agent-config@${commit}" > "${work}/install.log" 2>&1 \
  || { cat "${work}/install.log" >&2; die "pi install failed"; }
# The first start turns off Pi's built-in codemode, which foreground-limit
# replaces; later starts, including the run below, must not warn about it.
for _ in 1 2; do (cd "${work}" && pi --help) > "${work}/first-start.log" 2>&1 || true; done
entries="$(node -p '(require(process.argv[1]).extensions ?? []).filter((e) => e === "-builtin:codemode").length' \
  "${PI_CODING_AGENT_DIR}/settings.json")"
[[ "${entries}" == 1 ]] || { cat "${work}/first-start.log" >&2; die "settings.json has ${entries} '-builtin:codemode' entries after two starts, expected 1"; }

# A local server stands in for the model provider and records the first
# request. Its first reply asks for `rm <canary>` with a long timeout, which
# the permission policy must stop (an `ask` is denied without a UI). Later
# replies end the run.
cat > "${work}/server.mjs" <<'EOF'
import http from "node:http";
import { writeFileSync } from "node:fs";
const [out, portFile, canary] = process.argv.slice(2);
let count = 0;
const chunk = (delta, finish = null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (part) => (body += part));
  req.on("end", () => {
    if (count++ === 0) writeFileSync(out, body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (count === 1) {
      const args = JSON.stringify({ command: `rm ${canary}`, timeout: 600 });
      res.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function",
        function: { name: "bash", arguments: args } }] }));
      res.write(chunk({}, "tool_calls"));
    } else {
      res.write(chunk({ role: "assistant", content: "done" }));
      res.write(chunk({}, "stop"));
    }
    res.end("data: [DONE]\n\n");
  });
});
server.listen(0, "127.0.0.1", () => writeFileSync(portFile, String(server.address().port)));
EOF
touch "${canary}"
node "${work}/server.mjs" "${work}/request.json" "${work}/port" "${canary}" &
server_pid=$!
for _ in $(seq 50); do [[ -s "${work}/port" ]] && break; sleep 0.1; done
[[ -s "${work}/port" ]] || die "the recording server did not start"

cat > "${work}/provider.ts" <<EOF
export default function (pi: any) {
  pi.registerProvider("check", {
    name: "Check", baseUrl: "http://127.0.0.1:$(cat "${work}/port")/v1", apiKey: "unused", api: "openai-completions",
    models: [{ type: "chat", id: "m", name: "M", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1000 }],
  });
}
EOF

note "Starting Pi with the package"
(cd "${work}" && pi --no-session -e "${work}/provider.ts" --model check/m -p "hi") > "${work}/run.log" 2>&1 || true
[[ -s "${work}/request.json" ]] || { cat "${work}/run.log" >&2; die "Pi sent no model request"; }
[[ -e "${canary}" ]] || die "a bash call with timeout 600 ran 'rm' without a permission check; load pi-permission-system before foreground-limit in package.json"


installed="$(dirname "$(find "${PI_CODING_AGENT_DIR}" -path '*/pi-agent-config/package.json' -not -path '*/node_modules/*' | head -n 1)")"
node -e '
const [dir] = process.argv.slice(1);
const fs = require("node:fs"), path = require("node:path");
const missing = require(path.join(dir, "package.json")).pi.extensions.filter((p) => !fs.existsSync(path.join(dir, p)));
if (missing.length) { console.error(`check-package.sh: missing extension paths: ${missing.join(", ")}`); process.exit(1); }
' "${installed}"

if (( FULL )); then
browse_pinned="$(node -p 'require(process.argv[1]).dependencies["@opencode/browse"]' "${installed}/package.json")"
browse_version="$("${installed}/skills/tooling/user-browser/scripts/browse" version 2>&1)" \
  || die "scripts/browse failed: ${browse_version}"
[[ "${browse_version}" == *"${browse_pinned}"* ]] \
  || die "scripts/browse printed '${browse_version}', expected the pinned @opencode/browse ${browse_pinned}"
fi

policy="${PI_CODING_AGENT_DIR}/extensions/pi-permission-system/config.json"
git -C "${repo_root}" show "${commit}:permissions/pi-permission-system.json" | cmp -s "${policy}" - \
  || die "a new account did not get the shipped permission policy at ${policy}"

if (( FULL )); then
# A second entry for this package (here: the checkout added as a local path
# alongside the git install) trips the duplicate guard, and its error names
# the pi remove command for the extra entry.
dup_settings="${PI_CODING_AGENT_DIR}/settings.json"
cp "${dup_settings}" "${work}/settings.json.before-dup"
node - "${dup_settings}" "${repo_root}" <<'NODEEOF'
import { readFileSync, writeFileSync } from "node:fs";
const [settingsPath, extra] = process.argv.slice(2);
const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
settings.packages = [...(settings.packages ?? []), extra];
writeFileSync(settingsPath, `${JSON.stringify(settings)}\n`);
NODEEOF
dup_out="$(cd "${work}" && pi --no-session -p "hi" 2>&1 || true)"
cp "${work}/settings.json.before-dup" "${dup_settings}"
grep -qiF "configured more than once" <<<"${dup_out}" || die "duplicate-guard did not fire on a second entry"
grep -qiF "pi remove '${repo_root}'" <<<"${dup_out}" \
  || die "duplicate-guard error does not name the pi remove command for the extra entry"

# A separate pi-subagents entry (a stub local package with that name, so Pi
# loads nothing from it) also registers "subagent", which this package now
# bundles; the guard must name it and its removal command, not Pi's
# tool-conflict error. The stub stays out of the restored settings.
mkdir -p "${work}/stub-pi-subagents"
printf '{\n  "name": "pi-subagents",\n  "version": "0.0.0",\n  "type": "module",\n  "pi": {"extensions": ["./index.ts"]}\n}\n' > "${work}/stub-pi-subagents/package.json"
printf 'export default function () {}\n' > "${work}/stub-pi-subagents/index.ts"
node - "${dup_settings}" "${work}/stub-pi-subagents" <<'NODEEOF'
import { readFileSync, writeFileSync } from "node:fs";
const [settingsPath, extra] = process.argv.slice(2);
const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
settings.packages = [...(settings.packages ?? []), extra];
writeFileSync(settingsPath, `${JSON.stringify(settings)}\n`);
NODEEOF
sub_out="$(cd "${work}" && pi --no-session -p "hi" 2>&1 || true)"
cp "${work}/settings.json.before-dup" "${dup_settings}"
grep -qiF 'also registers the "subagent" tool' <<<"${sub_out}" || die "duplicate-guard did not fire on a separate pi-subagents entry"
grep -qiF "pi remove '${work}/stub-pi-subagents'" <<<"${sub_out}" \
  || die "duplicate-guard error does not name the pi remove command for the pi-subagents entry"

# The same separate entry installed at project scope: Pi stores project npm
# packages under <cwd>/.pi/npm/node_modules and the entry in
# <cwd>/.pi/settings.json, so the guard must look there (with the -l removal
# form), not only in the user agent dir.
mkdir -p "${work}/proj/.pi/npm/node_modules/pi-subagents"
printf '{\n  "name": "pi-subagents",\n  "version": "0.0.0"\n}\n' > "${work}/proj/.pi/npm/node_modules/pi-subagents/package.json"
printf '{"packages":["npm:pi-subagents"]}\n' > "${work}/proj/.pi/settings.json"
proj_out="$(cd "${work}/proj" && pi --no-session -p "hi" 2>&1 || true)"
rm -rf "${work}/proj/.pi"
grep -qiF 'also registers the "subagent" tool' <<<"${proj_out}" || die "duplicate-guard did not fire on a project-scoped pi-subagents entry"
grep -qiF "pi remove -l 'npm:pi-subagents'" <<<"${proj_out}" \
  || die "duplicate-guard error does not name the pi remove -l command for the project pi-subagents entry"

# A separate @gotgenes/pi-permission-system entry alongside the bundled
# copy gates every tool call twice instead of failing to start; the guard
# must name it and its removal command (stub local package, as above).
mkdir -p "${work}/stub-gotgenes"
printf '{\n  "name": "@gotgenes/pi-permission-system",\n  "version": "0.0.0",\n  "type": "module",\n  "pi": {"extensions": ["./index.ts"]}\n}\n' > "${work}/stub-gotgenes/package.json"
printf 'export default function () {}\n' > "${work}/stub-gotgenes/index.ts"
node - "${dup_settings}" "${work}/stub-gotgenes" <<'NODEEOF'
import { readFileSync, writeFileSync } from "node:fs";
const [settingsPath, extra] = process.argv.slice(2);
const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
settings.packages = [...(settings.packages ?? []), extra];
writeFileSync(settingsPath, `${JSON.stringify(settings)}\n`);
NODEEOF
perm_out="$(cd "${work}" && pi --no-session -p "hi" 2>&1 || true)"
cp "${work}/settings.json.before-dup" "${dup_settings}"
grep -qiF 'also runs the permission gate' <<<"${perm_out}" || die "duplicate-guard did not fire on a separate @gotgenes/pi-permission-system entry"
grep -qiF "pi remove '${work}/stub-gotgenes'" <<<"${perm_out}" \
  || die "duplicate-guard error does not name the pi remove command for the separate permission-system entry"

# No skill may ship with frontmatter Pi cannot parse; Pi warns at startup and
# drops the skill instead of failing the run. Validate the installed skills
# with Pi's own loader, since neither --help nor print mode reports skill
# diagnostics on every supported Pi version.
node - "${PI_CODING_AGENT_DIR}/git/github.com/package.test/pi-agent-config" <<'NODEEOF' || die "a shipped skill has unparseable frontmatter (see above)"
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const installed = process.argv[2];
const roots = [];
try {
  roots.push(join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent"));
} catch { /* try the managed-install layout below */ }
const releases = join(homedir(), ".pi/agent/install/releases");
try {
  for (const v of readdirSync(releases)) roots.push(join(releases, v, "node_modules/@earendil-works/pi-coding-agent"));
} catch { /* no managed installs */ }
const root = roots.find((r) => existsSync(join(r, "dist/core/skills.js")));
if (!root) {
  console.error("cannot locate Pi's skills loader (dist/core/skills.js) to validate skill frontmatter");
  process.exit(1);
}
const { loadSkillsFromDir } = await import(pathToFileURL(join(root, "dist/core/skills.js")).href);
const dirs = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).pi?.skills ?? [];
const problems = [];
for (const d of dirs) {
  const result = loadSkillsFromDir({ dir: join(installed, d), source: "check" });
  for (const diag of result.diagnostics) problems.push(`${diag.path ?? d}: ${diag.message}`);
  if (result.skills.length === 0) problems.push(`${d}: no skills loaded`);
}
if (problems.length > 0) {
  console.error(`skill frontmatter problems:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
NODEEOF

fi

node - "${work}/request.json" "${work}/run.log" "${repo_root}/AGENTS.md" <<'EOF'
import { readFileSync } from "node:fs";
const [requestPath, logPath, rulesPath] = process.argv.slice(2);
const request = JSON.parse(readFileSync(requestPath, "utf8"));
const log = readFileSync(logPath, "utf8");
const system = request.messages.filter((m) => m.role === "system" || m.role === "developer")
  .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
const tools = (request.tools ?? []).map((t) => t.function?.name ?? t.name);
const rule = readFileSync(rulesPath, "utf8").split("\n").find((line) => line.startsWith("1. **"));
const failures = [];
for (const tool of ["bash", "job_output", "job_tasks", "job_kill", "fffind", "ffgrep", "codemode_kill", "subagent", "subagent_manage"]) {
  if (!tools.includes(tool)) failures.push(`tool ${tool} is missing`);
}
for (const line of log.split("\n")) {
  if (/Failed to load extension|conflicts with|was not loaded/.test(line)) failures.push(line.trim());
}
const copies = system.split(rule).length - 1;
if (copies !== 1) failures.push(`the shared rules appear ${copies} times in the system prompt, expected 1`);
console.log(`tools: ${tools.sort().join(", ")}`);
if (failures.length > 0) {
  console.error(`FAILED\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log("OK: extension paths exist, bundled tools registered, no extension errors, shared rules present once, shipped policy in place, long-timeout bash still checked");
EOF

if (( FULL )); then
  tarball_files="$(npm pack --dry-run --json --prefix "${repo_root}" 2>/dev/null | python3 -c "
import json,sys
d=json.load(sys.stdin)
entry=d[0] if isinstance(d,list) else next(iter(d.values()))
print('\\n'.join(f['path'] for f in entry['files']))
")"
  for required in AGENTS.md permissions/pi-permission-system.json package.json \
      node_modules/@gotgenes/pi-permission-system/src/index.ts \
      node_modules/@ff-labs/pi-fff/src/index.ts; do
    grep -qx "${required}" <<<"${tarball_files}" || die "npm tarball is missing ${required}; extensions read it at runtime (see files and bundledDependencies in package.json)"
  done
  # The bundled pi-fff loads its native library (and ffi-rs its native
  # binding) by package name, resolving from the bundled copy upward. On a
  # machine of a different platform than the one that packed the tarball,
  # the bundled copy has no matching native package, so the hoisted copies
  # installed from our optionalDependencies are the ones that must match
  # the bundled pi-fff / ffi-rs versions. Fail the release if a dependency
  # bump moved one without the other.
  node - "${repo_root}" <<'EOF' || die "optionalDependencies native-package pins do not match the bundled pi-fff / ffi-rs versions (see above)"
const { readFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const root = process.argv[2];
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const problems = [];
const optional = pkg.optionalDependencies ?? {};
if (!pkg.dependencies?.["@ff-labs/pi-fff"]) problems.push("dependencies has no @ff-labs/pi-fff pin to match");
// The bundled copies are the source of truth for which native packages
// exist and at what version: fff-node declares its fff-bin packages, ffi-rs
// declares its @yuuang/ffi-rs-*. Resolve their manifests the way the
// bundled code resolves them (from the bundled copy upward), not by
// assuming a hoisted root node_modules/ffi-rs, and fail when either cannot
// be found -- a check that cannot name the version it expects must not pass.
function resolveManifest(name, fromDir) {
  try {
    const manifestPath = require.resolve(`${name}/package.json`, { paths: [fromDir, root] });
    return { manifest: JSON.parse(readFileSync(manifestPath, "utf8")), dir: dirname(manifestPath) };
  } catch {
    return null;
  }
}
function checkPins(resolved, name, prefix) {
  if (!resolved) {
    problems.push(`cannot determine bundled ${name} version: no ${name}/package.json resolves under ${root}; install dependencies before the release check`);
    return null;
  }
  const { manifest } = resolved;
  const expected = manifest.optionalDependencies ?? {};
  if (Object.keys(expected).length === 0) {
    problems.push(`bundled ${name} ${manifest.version} declares no optionalDependencies to match ${prefix}* pins against`);
    return resolved;
  }
  for (const [pkgName, version] of Object.entries(expected)) {
    if (!(pkgName in optional)) {
      problems.push(`${pkgName} is missing from optionalDependencies, bundled ${name} ${manifest.version} needs it pinned at ${version}`);
    } else if (optional[pkgName] !== version) {
      problems.push(`${pkgName} is ${optional[pkgName]}, bundled ${name} is ${manifest.version}`);
    }
  }
  for (const pkgName of Object.keys(optional)) {
    if (pkgName.startsWith(prefix) && !(pkgName in expected)) {
      problems.push(`${pkgName} is pinned in optionalDependencies but bundled ${name} ${manifest.version} declares no such native package`);
    }
  }
  return resolved;
}
const fffNode = checkPins(
  resolveManifest("@ff-labs/fff-node", join(root, "node_modules/@ff-labs/pi-fff")),
  "@ff-labs/fff-node",
  "@ff-labs/fff-bin-",
);
checkPins(resolveManifest("ffi-rs", fffNode ? fffNode.dir : root), "ffi-rs", "@yuuang/ffi-rs-");
if (problems.length > 0) {
  console.error(`check-package.sh: native-package pin problems:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log("OK (release): native search-library pins match the bundled pi-fff and ffi-rs versions");
EOF
  npm pack --quiet --pack-destination "${work}" --prefix "${repo_root}" >/dev/null
  tarball_file="$(find "${work}" -maxdepth 1 -name '*.tgz' | head -n 1)"
  [[ -n "${tarball_file}" ]] || die "npm pack produced no tarball to install"
  mkdir -p "${work}/npm-root"
  printf '{"name":"pi-extensions","private":true}' > "${work}/npm-root/package.json"
  npm install --prefix "${work}/npm-root" --legacy-peer-deps --no-audit --no-fund "${tarball_file}" >/dev/null 2>&1 \
    || die "installing the packed tarball into a scratch npm root failed"
  node - "${work}/npm-root/node_modules/@joaomj/pi-agent-config" <<'EOF' || die "the npm-installed copy is missing extension paths its package.json points at; Pi silently skips missing paths, so bundled extensions would not load (see bundledDependencies in package.json)"
const [dir] = process.argv.slice(2);
const fs = require("node:fs"), path = require("node:path");
const missing = require(path.join(dir, "package.json")).pi.extensions.filter((p) => !fs.existsSync(path.join(dir, p)));
if (missing.length) { console.error(`check-package.sh: npm-installed copy missing extension paths: ${missing.join(", ")}`); process.exit(1); }
console.log("OK (release): npm-installed copy has every extension path, including the bundled pi-fff entry");
EOF
  # Simulate this tarball packed on another platform: the bundled native
  # packages are that platform's, so this machine's are absent from the
  # installed copy. Install this machine's native packages next to the copy
  # (what npm does from our optionalDependencies on a real install there --
  # same-platform installs skip them because the bundled copies satisfy the
  # dependency), delete the bundled native packages, and prove the bundled
  # search code still loads its native library and binding by creating a
  # finder, which resolves both by package name from the bundled copy upward.
  installed_pkg="${work}/npm-root/node_modules/@joaomj/pi-agent-config"
  # Ask before deleting anything: importing the bundled fff-node loads
  # ffi-rs, whose native binding is about to be deleted from the copy.
  fff_bin="$(node --input-type=module -e 'import(process.argv[1]).then((m) => console.log(m.getNpmPackageName()))' "file://${installed_pkg}/node_modules/@ff-labs/fff-node/dist/index.js")" \
    || die "cannot ask the bundled fff-node which native search library this machine needs"
  native_pkgs=()
  while IFS= read -r native_pkg; do native_pkgs+=("${native_pkg}"); done < <(node -e '
const pkg = require(process.argv[1]);
const names = Object.keys(pkg.optionalDependencies ?? {}).filter((n) => n.startsWith("@yuuang/ffi-rs-"));
console.log([`${process.argv[2]}@${pkg.optionalDependencies[process.argv[2]]}`, ...names.map((n) => `${n}@${pkg.optionalDependencies[n]}`)].join("\n"));
' "${installed_pkg}/package.json" "${fff_bin}")
  npm install --prefix "${work}/npm-root" --ignore-scripts --no-audit --no-fund --force "${native_pkgs[@]}" >/dev/null 2>&1 \
    || die "installing this machine's native search packages next to the npm-installed copy failed"
  rm -rf "${installed_pkg}"/node_modules/@ff-labs/fff-bin-* "${installed_pkg}"/node_modules/@yuuang/ffi-rs-*
  mkdir -p "${work}/scan"
  touch "${work}/scan/needle.txt"
  node - "${installed_pkg}/node_modules/@ff-labs/fff-node/dist/index.js" "${work}/scan" <<'EOF' || die "the bundled search code could not load its native library / binding from the copies installed next to it; file search would fail on a machine unlike the packing one"
const [entry, dir] = process.argv.slice(2);
const { FileFinder } = await import(`file://${entry}`);
const created = FileFinder.create({ basePath: dir });
if (!created.ok) { console.error(`check-package.sh: FileFinder.create failed: ${created.error}`); process.exit(1); }
const finder = created.value;
await finder.waitForScan(5000);
const search = finder.fileSearch("needle");
finder.destroy();
if (!search.ok) { console.error(`check-package.sh: fileSearch failed: ${search.error}`); process.exit(1); }
if (!search.value.items.some((item) => item.relativePath.endsWith("needle.txt"))) {
  console.error(`check-package.sh: fileSearch did not find needle.txt (got ${JSON.stringify(search.value.items.map((i) => i.relativePath))})`);
  process.exit(1);
}
console.log("OK (release): bundled search code loads its native library from the copies installed next to the npm-installed copy (foreign-packed tarball simulation)");
EOF
  echo "OK (release): pinned browse CLI runs, duplicate-guard names the entries to remove, skill frontmatter parses, npm tarball contains runtime-read files"
fi
