#!/usr/bin/env bash
# Check extensions/ticket-harness.ts in a real Pi run against a scripted model:
#
# 1. A contract file in the repo is loaded by the harness itself: it reaches
#    the system prompt of the first request. A failing done check makes the
#    agent continue; once it passes, the run settles.
# 2. A resumed session reloads the contract from the file.
# 3. A done command the permission policy asks about is never run by the
#    harness, and continuations stop at the cap; one the link allows runs;
#    an account-wide `rm` deny is never overridden by the link.
# 4. A committed line that names the ticket key makes the agent continue; a
#    similar key, such as T-20 for T-2, does not.
# 5. In the contract's worktree the permission link allows a routine command
#    that would otherwise ask (and, in print mode, be denied); a non-routine
#    command, a path outside the worktree, a chain that leaves the worktree,
#    a dash path after --, a symlink/.. escape, a chmod --reference target,
#    a mixed chain runs only its routine units, and a session elsewhere still ask.
# 6. ask_user is blocked while a contract holds.
# 7. A command that failed the same way 3 times is blocked the 4th time.
# 8. Once the time budget is spent, tool calls are blocked and the run ends
#    without a done-check continuation; tool results show the minutes used.
# 9. The ticket skill's build.sh refuses a worktree without an approved
#    contract, and starts or continues a headless run in the worktree with
#    the session's model, passing a message that starts with a dash as the
#    message.
#
#   scripts/check-ticket-harness.sh
#
# Uses a scratch Pi directory; your own configuration is not read or changed.
set -euo pipefail

die() { printf 'check-ticket-harness.sh: %s\n' "$*" >&2; exit 1; }
repo_root="$(git rev-parse --show-toplevel)"
work="$(mktemp -d)"; [[ -n "${KEEP:-}" ]] && echo "work: ${work}"
server_pid=""
cleanup() { [[ -n "${server_pid}" ]] && kill "${server_pid}" 2>/dev/null; [[ -n "${KEEP:-}" ]] || rm -rf "${work}"; }
trap cleanup EXIT
export PI_CODING_AGENT_DIR="${work}/agent"

# The server answers request N of a run with step N of the scenario file. It
# records each request body; run() empties the record, so N restarts per run.
cat > "${work}/server.mjs" <<'EOF'
import http from "node:http";
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
const [scenarioFile, portFile, requestsFile] = process.argv.slice(2);
const chunk = (delta, finish = null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
http.createServer((req, res) => {
  let body = "";
  req.on("data", (part) => (body += part));
  req.on("end", () => {
    const count = existsSync(requestsFile) ? readFileSync(requestsFile, "utf8").split("\n").length - 1 : 0;
    appendFileSync(requestsFile, JSON.stringify(body) + "\n");
    const steps = JSON.parse(readFileSync(scenarioFile, "utf8"));
    const step = steps[Math.min(count, steps.length - 1)];
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (step.tool) {
      res.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${count + 1}`, type: "function",
        function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }));
      res.write(chunk({}, "tool_calls"));
    } else {
      res.write(chunk({ role: "assistant", content: step.text }));
      res.write(chunk({}, "stop"));
    }
    res.end("data: [DONE]\n\n");
  });
}).listen(0, "127.0.0.1", function () { writeFileSync(portFile, String(this.address().port)); });
EOF
node "${work}/server.mjs" "${work}/scenario.json" "${work}/port" "${work}/requests.jsonl" &
server_pid=$!
for _ in $(seq 50); do [[ -s "${work}/port" ]] && break; sleep 0.1; done
[[ -s "${work}/port" ]] || die "the scripted model server did not start"

cat > "${work}/provider.ts" <<EOF
export default function (pi: any) {
  pi.registerProvider("check", {
    name: "Check", baseUrl: "http://127.0.0.1:$(cat "${work}/port")/v1", apiKey: "unused", api: "openai-completions",
    models: [{ type: "chat", id: "m", name: "M", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1000 }],
  });
  pi.registerTool({ name: "ask_user", label: "ask_user", description: "ask", parameters: { type: "object", additionalProperties: true },
    async execute() { return { content: [{ type: "text", text: "ANSWERED" }], details: {} }; } });
}
EOF

repo="${work}/repo"
git init -q "${repo}"
git -C "${repo}" -c user.name=check -c user.email=check@example.invalid commit -q --allow-empty -m init
base=$(git -C "${repo}" rev-parse HEAD)

# run <scenario json> [pi option...]: one Pi run in the repository; sets $requests.
run() {
  printf '%s' "$1" > "${work}/scenario.json"
  shift
  : > "${work}/requests.jsonl"
  (cd "${cwd:-${repo}}" && pi --session-dir "${work}/sessions" "$@" -ne \
    -e "${repo_root}/extensions/permission-policy.ts" \
    -e "${repo_root}/node_modules/@gotgenes/pi-permission-system/src/index.ts" \
    -e "${repo_root}/extensions/ticket-harness.ts" \
    -e "${work}/provider.ts" --model check/m -p "work the ticket") > "${work}/run.log" 2>&1 \
    || { cat "${work}/run.log" >&2; die "pi exited with an error"; }
  requests=$(wc -l < "${work}/requests.jsonl")
}
# write_contract <done> <key> <file-worktree> <header-worktree> <base>
write_contract() {
  local file
  file=$(git -C "$3" rev-parse --path-format=absolute --git-path ticket-contract.md)
  printf 'Key: %s\nWorktree: %s\nBase: %s\nDone: %s\n---\nDone: %s\n' "$2" "$4" "$5" "$1" "$1" > "${file}"
}
# contract <done> [key] [header-worktree] [base]: the file lives in ${repo}.
contract() { write_contract "$1" "${2:-T-1}" "${repo}" "${3:-${repo}}" "${4:-${base}}"; }
bash_step() { printf '{"tool":"bash","args":{"command":"%s"}}' "$1"; }
nth() { sed -n "${1}p" "${work}/requests.jsonl"; }

# 1. Red, then green.
contract 'test -f done.txt'
run '[{"text":"Finished."},
  {"tool":"bash","args":{"command":"touch done.txt"}},
  {"text":"Finished."}]'
[[ ${requests} -eq 3 ]] || die "red then green: expected 3 model requests, got ${requests}"
grep -q 'Approved contract for T-1' <<<"$(nth 1)" || die "the contract file was not loaded into the first request"
grep -q 'is not done (check 1 of 2)' <<<"$(nth 2)" || die "red then green: the failing check did not reach the model"
grep -q 'is not done (check 2' "${work}/requests.jsonl" && die "red then green: a passing check still continued"
echo "OK: the harness loads the contract file itself, a failing done check continues the run, and a passing one settles it"

# 2. Resume.
run '[{"text":"Still done."}]' --continue
[[ ${requests} -eq 1 ]] || die "resume: expected 1 model request, got ${requests}"
grep -q 'Approved contract for T-1' <<<"$(nth 1)" || die "resume: the contract is not in the system prompt"
echo "OK: a resumed session keeps the contract in its system prompt"

# 3. A done command that needs a prompt never runs, and the cap holds.
touch "${repo}/canary"
contract 'unlink canary'
run '[{"text":"Finished."}]'
[[ -e "${repo}/canary" ]] || die "the harness ran a done command that the policy asks about"
[[ ${requests} -eq 3 ]] || die "cap: expected 3 model requests (1 finish, 2 continuations), got ${requests}"
grep -q 'cannot run the done check' <<<"$(nth 2)" || die "the model was not told to run the done check itself"
contract 'rm canary'
run '[{"text":"Finished."}]'
[[ -e "${repo}/canary" ]] && die "the harness did not run a done command the link allows"
[[ ${requests} -eq 1 ]] || die "link done check: expected 1 model request, got ${requests}"
# An account-wide `rm` deny in config.local.json wins over the link: the
# harness must not run the routine in-worktree removal anyway.
touch "${repo}/canary"
mkdir -p "${PI_CODING_AGENT_DIR}/extensions/pi-permission-system"
printf '{"permission":{"bash":{"rm *":"deny"}}}\n' > "${PI_CODING_AGENT_DIR}/extensions/pi-permission-system/config.local.json"
contract 'rm canary'
run '[{"text":"Finished."}]'
[[ -e "${repo}/canary" ]] || die "the harness ran a done command the account policy denies outright"
[[ ${requests} -eq 3 ]] || die "account deny: expected 3 model requests (1 finish, 2 continuations), got ${requests}"
grep -q 'cannot run the done check' <<<"$(nth 2)" || die "account deny: the model was not told to run the done check itself"
rm "${PI_CODING_AGENT_DIR}/extensions/pi-permission-system/config.local.json"
echo "OK: a done command that needs a prompt is not run, one the link allows runs, and continuations stop at 2"

# 4. An added line that names the key.
printf '// see T-20\n' > "${repo}/similar.txt"
git -C "${repo}" add similar.txt
git -C "${repo}" -c user.name=check -c user.email=check@example.invalid commit -q -m "T-2: similar key"
contract true T-2
run '[{"text":"Finished."}]'
[[ ${requests} -eq 1 ]] || die "key check: a similar key T-20 made the agent continue (${requests} requests)"
printf '// fixes T-2\n' > "${repo}/named.txt"
git -C "${repo}" add named.txt
git -C "${repo}" -c user.name=check -c user.email=check@example.invalid commit -q -m "T-2: name the key"
contract true T-2
run '[{"text":"Finished."}]'
[[ ${requests} -eq 3 ]] || die "key check: expected 3 model requests (1 finish, 2 continuations), got ${requests}"
grep -q 'named.txt: // fixes T-2' <<<"$(nth 2)" || die "key check: the line that names the key did not reach the model"
grep -q 'similar.txt' <<<"$(nth 2)" && die "key check: a similar key was reported"
echo "OK: an added line that names the ticket key makes the agent continue, and a similar key does not"

# 5. The permission link.
contract true T-5
touch "${repo}/scratch" "${repo}/scratch2" "${work}/outside" "${work}/outside-mode" "${work}/outside-cd" \
  "${work}/outside-dotdot" "${work}/outside-ref" "${work}/ref755"
chmod 600 "${work}/outside-ref"; chmod 755 "${work}/ref755"
touch "${work}/outside-slash" "${work}/outside-model2"; chmod 600 "${work}/outside-model2"
mkdir "${repo}/keepdir" "${repo}/-"
mkdir "${work}/fakepkg"
printf '{"name":"fakepkg","version":"1.0.0"}\n' > "${work}/fakepkg/package.json"
ln -s "${work}/outside-model2" "${repo}/keepdir/model-link"
ln -s "${work}" "${repo}/up"
ln -s "${work}/outside-mode" "${repo}/mode-link"
run "[$(bash_step 'rm scratch'), $(bash_step 'rmdir keepdir'), $(bash_step "rm ${work}/outside"),
  $(bash_step 'rm up/outside'), $(bash_step 'chmod 755 mode-link'), $(bash_step 'rm -r .'), $(bash_step "cd ${work} && rm outside-cd"),
  $(bash_step 'rm scratch -- -/../../outside'), $(bash_step 'rm up/../outside-dotdot'),
  $(bash_step "chmod --reference=${work}/ref755 ${work}/outside-ref scratch2"),
  $(bash_step 'rm -rf up/'), $(bash_step 'chmod -RL 755 keepdir'),
  $(bash_step "npm install -g --prefix ${work}/pp ${work}/fakepkg"),
  $(bash_step "npm install --global=true --prefix ${work}/pp2 ${work}/fakepkg"),
  $(bash_step "npm install -Dg --prefix ${work}/pp4 ${work}/fakepkg"), {\"text\":\"Finished.\"}]"
[[ -e "${repo}/scratch" ]] && die "link: a routine rm in the worktree did not run"
[[ -e "${work}/outside" ]] || die "link: an rm outside the worktree ran without a prompt"
[[ "$(stat -f %Lp "${work}/outside-mode" 2>/dev/null || stat -c %a "${work}/outside-mode")" != 755 ]] \
  || die "link: a chmod through a symlink to outside the worktree ran without a prompt"
[[ -d "${repo}/.git" ]] || die "link: rm -r . ran without a prompt"
[[ -e "${work}/outside-cd" ]] || die "link: cd out of the worktree, then rm, ran without a prompt"
[[ -e "${work}/outside" ]] || die "link: a dash path after -- that leaves the worktree ran without a prompt"
[[ -e "${work}/outside-dotdot" ]] || die "link: an rm through a symlink/.. path outside the worktree ran without a prompt"
[[ ! -e "${work}/pp" ]] || die "link: an npm install -g/--prefix outside the worktree ran without a prompt"
[[ ! -e "${work}/pp2" && ! -e "${work}/pp4" ]] || die "link: an npm install with --global=true or -Dg outside the worktree ran without a prompt"
[[ -e "${work}/outside-slash" ]] || die "link: an rm -rf through a trailing-slash symlink outside the worktree ran without a prompt"
[[ "$(stat -f %Lp "${work}/outside-model2" 2>/dev/null || stat -c %a "${work}/outside-model2")" != 755 ]] \
  || die "link: a recursive chmod -L through a symlink outside the worktree ran without a prompt"
[[ "$(stat -f %Lp "${work}/outside-ref" 2>/dev/null || stat -c %a "${work}/outside-ref")" != 755 ]] \
  || die "link: a chmod --reference outside the worktree ran without a prompt"
rmdir "${repo}/-"
rm "${repo}/up" "${repo}/mode-link"
[[ -d "${repo}/keepdir" ]] || die "link: a non-routine command ran without a prompt"
rm "${repo}/keepdir/model-link"
rmdir "${repo}/keepdir"
# A mixed chain: allow_units narrows the ask to the non-routine unit (the
# push) instead of deciding the whole call. Upstream then prompts for the
# remainder alone, so in print mode the whole call is denied and neither
# unit runs; the narrowing itself is the observable: the review log records
# the routine unit allowed and the push remaining. A defer-all regression
# records no narrowing; an allow-all regression runs the push.
git init -q --bare "${work}/remote.git"
git -C "${repo}" remote add origin "${work}/remote.git"
touch "${repo}/chain-scratch"
contract true T-5
run "[$(bash_step 'rm chain-scratch && git push origin HEAD:refs/heads/pushed-marker'), {\"text\":\"Finished.\"}]"
[[ -e "${repo}/chain-scratch" ]] || die "allow_units: a unit of a denied mixed chain ran"
git -C "${work}/remote.git" show-ref --verify -q refs/heads/pushed-marker \
  && die "allow_units: the non-routine push unit of a mixed chain ran without a prompt"
review_log="${PI_CODING_AGENT_DIR}/extensions/pi-permission-system/logs/pi-permission-system-permission-review.jsonl"
grep -q '"event":"authorizer_units_allowed".*"allowedUnits":\["rm chain-scratch"\]' "${review_log}" \
  || die "allow_units: the routine unit was not narrowed out of the mixed chain's ask"
grep -q '"remainingUnits":\["git push origin HEAD:refs/heads/pushed-marker"\]' "${review_log}" \
  || die "allow_units: the push unit was not the remainder of the mixed chain's ask"
other="${work}/other"
git init -q "${other}"
git -C "${other}" -c user.name=check -c user.email=check@example.invalid commit -q --allow-empty -m init
touch "${other}/scratch"
contract true T-5 "${other}" "$(git -C "${other}" rev-parse HEAD)"
run "[$(bash_step "rm ${other}/scratch"), {\"text\":\"Finished.\"}]"
[[ -e "${other}/scratch" ]] || die "link: a session outside the worktree got the routine allowance"
echo "OK: the link allows a routine command in the worktree, and asks for others, outside paths, chains, and other sessions"

# 6. ask_user.
contract true T-6
run '[{"tool":"ask_user","args":{"question":"A or B?"}}, {"text":"Finished."}]'
grep -q 'runs without the operator' <<<"$(nth 2)" || die "ask_user: the call was not blocked"
grep -q 'ANSWERED' <<<"$(nth 2)" && die "ask_user: the tool ran"
echo "OK: ask_user is blocked while a contract holds"

# 7. A repeated failure.
contract true T-7
run "[$(bash_step false), $(bash_step false), $(bash_step false), $(bash_step false), {\"text\":\"Finished.\"}]"
grep -q 'failed the same way 3 times' <<<"$(nth 5)" && ! grep -q 'failed the same way' <<<"$(nth 4)" \
  || die "loop: the 4th identical failure was not blocked, or an earlier one was"
echo "OK: a command that failed the same way 3 times is blocked the 4th time"

# 8. The time budget.
contract 'test -f never'
PI_TICKET_BUDGET_MINUTES=0.05 run "[$(bash_step 'sleep 4'), $(bash_step 'echo AFTER'),
  {\"text\":\"Out of time.\"}]"
grep -q 'min used' <<<"$(nth 2)" || die "budget: a tool result does not show the minutes used"
grep -q 'budget for T-1 is spent' <<<"$(nth 3)" || die "budget: a tool call after the budget was not blocked"
[[ ${requests} -eq 3 ]] || die "budget: expected 3 model requests and no continuation, got ${requests}"
echo "OK: tool results show the minutes used, and a spent budget blocks tool calls and ends the run"

# 9. build.sh, against a stub pi that records how it was called.
build="${repo_root}/skills/pstack/ticket/scripts/build.sh"
mkdir -p "${work}/bin"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "cwd=$PWD" "$@"\n' > "${work}/bin/pi"
chmod +x "${work}/bin/pi"
wt="${work}/wt"
git -C "${repo}" worktree add -q -b ticket "${wt}"
PATH="${work}/bin:${PATH}" "${build}" "${wt}" > "${work}/build.out" 2>&1 \
  && die "build.sh: started without an approved contract"
grep -q 'no approved contract' "${work}/build.out" || die "build.sh: unclear error without a contract"
contract_file=$(git -C "${wt}" rev-parse --path-format=absolute --git-path ticket-contract.md)
echo "Ticket: T-9" > "${contract_file}"
[[ "${contract_file}" == "$(cd "${repo}" && pwd -P)/.git/worktrees/"* ]] || die "build.sh: the contract is not in the worktree's Git directory"
PATH="${work}/bin:${PATH}" PI_PROVIDER=p PI_MODEL=m PI_REASONING_LEVEL=high "${build}" "${wt}" > "${work}/build.out"
grep -qx "cwd=$(cd "${wt}" && pwd)" "${work}/build.out" || die "build.sh: pi did not run in the worktree"
grep -qx -- '--model' "${work}/build.out" && grep -qx 'p/m:high' "${work}/build.out" || die "build.sh: the session's model was not passed"
grep -q "Build section of ${repo_root}/skills/pstack/ticket/SKILL.md" "${work}/build.out" || die "build.sh: the prompt does not name the skill"
env -u PI_PROVIDER -u PI_MODEL PATH="${work}/bin:${PATH}" "${build}" "${wt}" "- Fix the finding" > "${work}/build.out"
grep -qx -- '--continue' "${work}/build.out" && grep -qx -- '- Fix the finding' <<<"$(grep -A1 -x -- '--' "${work}/build.out")" \
  && ! grep -qx -- '--model' "${work}/build.out" || die "build.sh: a message did not continue the session, or a model was invented"
echo "OK: build.sh needs an approved contract, and starts or continues a headless run in the worktree with the session's model"
