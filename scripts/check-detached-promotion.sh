#!/usr/bin/env bash
# Check extensions/detached-promotion.ts in real Pi runs against a scripted
# model, with the foreground limit at 2 s and the job deadline at 6 s
# (PI_DETACHED_DEADLINE_SECONDS):
#
# 1. A slow bash command returns at the limit as a detached job, keeps
#    running, and its completion (exit code and log tail) reaches the model.
# 2. The job survives Pi exiting: closed stdin ends Pi, and the job still
#    finishes afterwards, with its output in the log.
# 3. Submitting the same command while its job is live returns the existing
#    job instead of running it twice.
# 4. The runner enforces the hard deadline: a promoted `sleep 30` ends at
#    the deadline with state "failed" and reason "deadline".
# 5. job_kill stops a promoted job; its remaining output never appears.
# 6. The session-start sweep kills a forged past-deadline job, refuses one
#    whose pid start time does not match (PID-reuse guard), prunes a job
#    finished over 24 h ago, and adopts a still-running job with a notice.
# 7. `background: true` starts a job at once and reports its completion.
# 8. `waitFor` returns when the text appears and the job keeps running; a
#    command that ends without the text says it never appeared.
#   scripts/check-detached-promotion.sh
#
# Uses a scratch Pi directory and state home; your own configuration is not
# read or changed.
set -euo pipefail

die() { printf 'check-detached-promotion.sh: %s\n' "$*" >&2; exit 1; }
repo_root="$(git rev-parse --show-toplevel)"
work="$(mktemp -d)"; [[ -n "${KEEP:-}" ]] && echo "work: ${work}"
server_pid=""
cleanup() { [[ -n "${server_pid}" ]] && kill "${server_pid}" 2>/dev/null; [[ -n "${KEEP:-}" ]] || rm -rf "${work}"; }
trap cleanup EXIT
export PI_CODING_AGENT_DIR="${work}/agent"
export PI_BG_BASH_PROMOTE_MS=2000
export PI_DETACHED_DEADLINE_SECONDS=6
export XDG_STATE_HOME="${work}/state"
state_root="${XDG_STATE_HOME}/pi-detached"
extensions=(-e "${repo_root}/extensions/detached-promotion.ts" -e "${work}/provider.ts")
tools="bash,job_output,job_tasks,job_kill"

# The scripted model server, as in check-foreground-limit.sh.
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
}
EOF

# run <scenario json>: one Pi session in RPC mode, kept open for 8 s so a
# completion message can start a later turn; sets $requests.
run() {
  printf '%s' "$1" > "${work}/scenario.json"
  : > "${work}/requests.jsonl"
  { echo '{"type":"prompt","message":"go"}'; sleep 8; } \
    | (cd "${work}" && pi --mode rpc -ne --no-session "${extensions[@]}" --tools "${tools}" --model check/m) \
    > "${work}/run.log" 2>&1 || { tail -20 "${work}/run.log" >&2; die "pi exited with an error"; }
  requests=$(wc -l < "${work}/requests.jsonl")
}
nth() { sed -n "${1}p" "${work}/requests.jsonl"; }
# job_id <command>: the id the extension derives from cwd (${work}) and command.
job_id() {
  node -e 'console.log(require("crypto").createHash("sha256").update(process.argv[1] + "\0" + process.argv[2]).digest("hex").slice(0, 24))' "$work" "$1"
}
status_of() { node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).state' "${state_root}/$1/status.json"; }
# wait_terminal <id> <seconds>: poll until the job's status is terminal.
wait_terminal() {
  local id="$1" limit="$2" waited=0
  while (( waited < limit * 10 )); do
    [[ -f "${state_root}/${id}/status.json" ]] || { sleep 0.1; waited=$((waited + 1)); continue; }
    case "$(status_of "$id")" in done|failed|killed) return 0 ;; esac
    sleep 0.1; waited=$((waited + 1))
  done
  return 1
}

# 1. Promotion and in-session completion.
id1="$(job_id 'sleep 3; echo SURVIVED')"
run '[{"tool":"bash","args":{"command":"sleep 3; echo SURVIVED"}},{"text":"Waiting."},{"text":"Done."}]'
[[ ${requests} -eq 3 ]] || { cat "${work}/run.log" >&2; die "promotion: expected 3 model requests, got ${requests}"; }
nth 2 | grep -q "moved to the background as detached job ${id1}" \
  || { nth 2 | head -c 2000 >&2; die "promotion: the call did not return a detached job at the limit"; }
nth 3 | grep -q "Detached job ${id1} finished" || die "promotion: no completion message"
nth 3 | grep -q 'SURVIVED' || die "promotion: the completion message lacks the job output"
[[ "$(status_of "$id1")" == "done" ]] || die "promotion: status is $(status_of "$id1"), expected done"
echo "OK: a slow command returns as a detached job at the limit and reports its result"

# 2. Survival across Pi exit.
id2="$(job_id 'sleep 4; echo OUTLIVED')"
printf '%s' '[{"tool":"bash","args":{"command":"sleep 4; echo OUTLIVED"}},{"text":"Waiting."},{"text":"Done."}]' \
  > "${work}/scenario.json"
: > "${work}/requests.jsonl"
mkfifo "${work}/in"
(cd "${work}" && pi --mode rpc -ne --no-session "${extensions[@]}" --tools "${tools}" --model check/m) \
  < "${work}/in" > "${work}/run2.log" 2>&1 &
pi_pid=$!
exec 3>"${work}/in"
printf '{"type":"prompt","message":"go"}\n' >&3
for _ in $(seq 100); do [[ $(wc -l < "${work}/requests.jsonl") -ge 2 ]] && break; sleep 0.1; done
[[ $(wc -l < "${work}/requests.jsonl") -ge 2 ]] || { cat "${work}/run2.log" >&2; die "survival: the command was not promoted"; }
[[ "$(status_of "$id2")" == "running" ]] || die "survival: job is not running at promotion"
exec 3>&-
wait "${pi_pid}" 2>/dev/null || true
kill -0 "${pi_pid}" 2>/dev/null && die "survival: pi did not exit on stdin EOF"
wait_terminal "${id2}" 12 || die "survival: the job never finished after Pi exited"
[[ "$(status_of "$id2")" == "done" ]] || die "survival: status is $(status_of "$id2"), expected done"
grep -q 'OUTLIVED' "${state_root}/${id2}/log" || die "survival: the log lacks the job output"
echo "OK: a promoted job survives Pi exiting and finishes with its output in the log"

# 3. Duplicate submission returns the existing job.
id3="$(job_id 'sleep 6; echo DUP')"
run '[{"tool":"bash","args":{"command":"sleep 6; echo DUP"}},{"tool":"bash","args":{"command":"sleep 6; echo DUP"}},{"text":"Done."}]'
nth 3 | grep -q "already running as detached job ${id3}" \
  || { nth 3 | head -c 2000 >&2; die "duplicate: the second call did not return the existing job"; }
echo "OK: submitting the same command again returns the existing job"

# 4. The hard deadline ends a promoted job.
id4="$(job_id 'sleep 30; echo SHOULD_NOT_PRINT')"
run '[{"tool":"bash","args":{"command":"sleep 30; echo SHOULD_NOT_PRINT"}},{"text":"Waiting."},{"text":"Done."}]'
wait_terminal "${id4}" 15 || die "deadline: the job never terminated"
[[ "$(status_of "$id4")" == "failed" ]] || die "deadline: status is $(status_of "$id4"), expected failed"
grep -q '"reason":"deadline"' "${state_root}/${id4}/status.json" \
  || { cat "${state_root}/${id4}/status.json" >&2; die "deadline: the reason is not the deadline"; }
grep -q 'SHOULD_NOT_PRINT' "${state_root}/${id4}/log" && die "deadline: the command ran past its deadline"
echo "OK: the runner enforces the hard deadline on a promoted job"

# 5. job_kill stops a promoted job.
id5="$(job_id 'sleep 30; echo NEVER_KILLED')"
run "[{\"tool\":\"bash\",\"args\":{\"command\":\"sleep 30; echo NEVER_KILLED\"}},
  {\"tool\":\"job_kill\",\"args\":{\"id\":\"${id5}\"}},
  {\"text\":\"Stopped.\"}]"
wait_terminal "${id5}" 10 || die "job_kill: the job never terminated"
grep -q 'NEVER_KILLED' "${state_root}/${id5}/log" && die "job_kill: the command finished despite the kill"
echo "OK: job_kill stops a promoted job"

# 6. `background: true` starts a job at once and reports its completion.
# 6. The session-start sweep: deadline kill, pid-guard refusal, pruning,
#    adoption. Forged jobs with real sleeper process groups.
node - "${work}" "${state_root}" <<'EOF'
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [work, root] = process.argv.slice(2);
const procStart = (pid) => {
  const text = readFileSync(`/proc/${pid}/stat`, "utf8");
  return text.slice(text.lastIndexOf(")") + 2).split(" ")[19];
};
function sleeper() {
  const child = spawn("sleep", ["120"], { detached: true, stdio: "ignore" });
  child.unref();
  return child.pid;
}
function forge(id, status) {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "status.json"), JSON.stringify(status));
  writeFileSync(join(dir, "log"), "");
}
const now = Date.now();
const pastPid = sleeper(), guardPid = sleeper(), adoptedPid = sleeper();
const base = { command: "sleep 120", cwd: work, startedAt: now - 1000 };
forge("pastdeadline00000000", { ...base, state: "running", pid: pastPid, pgid: pastPid,
  pidStartTime: procStart(pastPid), deadlineAt: now - 1000, exitCode: null });
forge("guardmismatch0000000", { ...base, state: "running", pid: guardPid, pgid: guardPid,
  pidStartTime: "1", deadlineAt: now - 1000, exitCode: null });
forge("adopted0000000000000", { ...base, state: "running", pid: adoptedPid, pgid: adoptedPid,
  pidStartTime: procStart(adoptedPid), deadlineAt: now + 600_000, exitCode: null });
forge("oldfinished000000000", { ...base, state: "done", pid: pastPid, pgid: pastPid,
  deadlineAt: now, endedAt: now - 25 * 3600 * 1000, exitCode: 0 });
writeFileSync(join(work, "forged.json"), JSON.stringify({ pastPid, guardPid, adoptedPid }));
EOF
run '[{"text":"ok"}]'
forged="$(cat "${work}/forged.json")"
pid_of() { node -p "JSON.parse(process.argv[1]).$1" "${forged}"; }
sleep 1
kill -0 "$(pid_of pastPid)" 2>/dev/null && die "gc: the past-deadline job was not killed"
kill -0 "$(pid_of guardPid)" 2>/dev/null || die "gc: the pid-guard job was killed despite the mismatched start time"
kill -0 "$(pid_of adoptedPid)" 2>/dev/null || die "gc: the adopted job was killed"
[[ ! -e "${state_root}/oldfinished000000000" ]] || die "gc: the job finished over 24 h ago was not pruned"
grep -q 'adopted0000000000000' "${work}/run.log" \
  || die "gc: the session start did not surface the adopted job"
kill -9 "$(pid_of guardPid)" "$(pid_of adoptedPid)" 2>/dev/null || true
echo "OK: the sweep kills past-deadline jobs, honors the pid guard, prunes after 24 h, and adopts running jobs"

# 7. background: true starts a job at once.
id7="$(job_id 'sleep 2; echo BGSTART')"
run '[{"tool":"bash","args":{"command":"sleep 2; echo BGSTART","background":true}},{"text":"Waiting."},{"text":"Done."}]'
[[ ${requests} -eq 3 ]] || { cat "${work}/run.log" >&2; die "background: expected 3 model requests, got ${requests}"; }
nth 2 | grep -q "Started detached job ${id7}" \
  || { nth 2 | head -c 2000 >&2; die "background: the call did not return a job id at once"; }
nth 3 | grep -q "Detached job ${id7} finished" || die "background: no completion message"
nth 3 | grep -q 'BGSTART' || die "background: the completion message lacks the job output"
echo "OK: background: true starts a detached job at once and reports its result"

# 8. waitFor: matched text promotes early; a command that ends without the
#    text says it never appeared.
id8="$(job_id 'sleep 1; echo READY; sleep 3; echo AFTERWAIT')"
run '[{"tool":"bash","args":{"command":"sleep 1; echo READY; sleep 3; echo AFTERWAIT","waitFor":"READY"}},{"text":"Waiting."},{"text":"Done."}]'
nth 2 | grep -q 'appeared after' \
  || { nth 2 | head -c 2000 >&2; die "waitFor: the call did not return when the text appeared"; }
nth 2 | grep -q "detached job ${id8}" || die "waitFor: the command did not become a detached job"
nth 3 | grep -q "Detached job ${id8} finished" || die "waitFor: no completion message"
nth 3 | grep -q 'AFTERWAIT' || die "waitFor: the job did not keep running after the match"
run '[{"tool":"bash","args":{"command":"echo quick","waitFor":"never-there-zzz"}},{"text":"Done."}]'
[[ ${requests} -eq 2 ]] || die "waitFor-never: expected 2 model requests, got ${requests}"
nth 2 | grep -q 'never-there-zzz' && nth 2 | grep -q 'never appeared in the output' \
  || { nth 2 | head -c 2000 >&2; die "waitFor-never: the result does not say the text never appeared"; }
echo "OK: waitFor returns when its text appears and says so when it never does"
