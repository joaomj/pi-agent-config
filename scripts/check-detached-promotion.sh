#!/usr/bin/env bash
# Check extensions/detached-promotion.ts in real Pi runs against a scripted
# model, with the foreground limit at 2 s and the job deadline at 6 s
# (PI_DETACHED_DEADLINE_SECONDS):
#
# 1. A slow bash command returns at the limit as a detached job, keeps
#    running, and its completion (exit code and log tail) reaches the model.
#    The tool description states the real limit, not a 120 s default.
# 2. The job survives Pi exiting: closed stdin ends Pi, and the job still
#    finishes afterwards, with its output in the log.
# 3. The runner enforces the hard deadline: a promoted `sleep 30` ends at
#    the deadline with state "failed" and reason "deadline", including a
#    command that ignores SIGTERM (the SIGKILL escalation must still fire).
# 4. job_kill stops a promoted job; its remaining output never appears.
# 5. A job finished over 24 h ago is pruned at session start. A job still
#    running from another session is neither surfaced nor reported in a
#    new session, but reopening the session that started it adopts it
#    and reports its end there. The record names the starting session by
#    id and session file, so a different project reusing the same explicit
#    `--session-id` does not inherit the job either (5c).
# 6. `background: true` starts a job at once and reports its completion.
# 7. `waitFor` returns when the text appears and the job keeps running; a
#    command that ends without the text says it never appeared.
# 8. `job_output` caps each read, and an invalid `filter` regex does not
#    advance the read offset.
# 9. A lean-sub child session (`<cwd>/.pi/subagents/sessions/<id>.jsonl`)
#    never promotes: a foreground command still running at the limit is
#    killed there and leaves no job behind, so nothing outlives the child.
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
# run_sid <session-id> <scenario json>: like run, but on the persistent
# session with this id (created on first use, reopened on later calls).
run_sid() {
  printf '%s' "$2" > "${work}/scenario.json"
  : > "${work}/requests.jsonl"
  { echo '{"type":"prompt","message":"go"}'; sleep 8; } \
    | (cd "${work}" && pi --mode rpc -ne --session-id "$1" "${extensions[@]}" --tools "${tools}" --model check/m) \
    > "${work}/run.log" 2>&1 || { tail -20 "${work}/run.log" >&2; die "pi exited with an error"; }
  requests=$(wc -l < "${work}/requests.jsonl")
}
# run_sid_at <dir> <session-id> <scenario json> [window seconds]: like
# run_sid, but in <dir> — a different project, hence a different session
# file even under the same explicit --session-id.
run_sid_at() {
  printf '%s' "$3" > "${work}/scenario.json"
  : > "${work}/requests.jsonl"
  { echo '{"type":"prompt","message":"go"}'; sleep "${4:-8}"; } \
    | (cd "$1" && pi --mode rpc -ne --session-id "$2" "${extensions[@]}" --tools "${tools}" --model check/m) \
    > "${work}/run.log" 2>&1 || { tail -20 "${work}/run.log" >&2; die "pi exited with an error"; }
  requests=$(wc -l < "${work}/requests.jsonl")
}
nth() { sed -n "${1}p" "${work}/requests.jsonl"; }
# The job id the extension handed back in request <n>: read it from the
# result text instead of recomputing how the extension derives it.
job_id_of() {
  nth "$1" | grep -oE 'detached job [0-9a-f]{24}' | head -n 1 | awk '{print $3}'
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
run '[{"tool":"bash","args":{"command":"sleep 3; echo SURVIVED"}},{"text":"Waiting."},{"text":"Done."}]'
[[ ${requests} -eq 3 ]] || { cat "${work}/run.log" >&2; die "promotion: expected 3 model requests, got ${requests}"; }
nth 1 | grep -q 'still running after 2 s moves to the background as a detached job' \
  || die "promotion: the tool description does not give the real limit"
nth 1 | grep -q 'after 120 s' && die "promotion: the tool description still gives a 120 s default"
id1="$(job_id_of 2)"
[[ -n "${id1}" ]] || { nth 2 | head -c 2000 >&2; die "promotion: the call did not return a detached job at the limit"; }
nth 3 | grep -q "Detached job ${id1} finished" || die "promotion: no completion message"
nth 3 | grep -q 'SURVIVED' || die "promotion: the completion message lacks the job output"
[[ "$(status_of "$id1")" == "done" ]] || die "promotion: status is $(status_of "$id1"), expected done"
echo "OK: a slow command returns as a detached job at the limit and reports its result"

# 2. Survival across Pi exit.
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
id2="$(job_id_of 2)"
[[ -n "${id2}" ]] || die "survival: the promotion named no job"
[[ "$(status_of "$id2")" == "running" ]] || die "survival: job is not running at promotion"
exec 3>&-
wait "${pi_pid}" 2>/dev/null || true
kill -0 "${pi_pid}" 2>/dev/null && die "survival: pi did not exit on stdin EOF"
wait_terminal "${id2}" 12 || die "survival: the job never finished after Pi exited"
[[ "$(status_of "$id2")" == "done" ]] || die "survival: status is $(status_of "$id2"), expected done"
grep -q 'OUTLIVED' "${state_root}/${id2}/log" || die "survival: the log lacks the job output"
echo "OK: a promoted job survives Pi exiting and finishes with its output in the log"

# 3. The hard deadline ends a promoted job.
run '[{"tool":"bash","args":{"command":"sleep 30; echo SHOULD_NOT_PRINT"}},{"text":"Waiting."},{"text":"Done."}]'
id3="$(job_id_of 2)"
[[ -n "${id3}" ]] || die "deadline: the call did not return a detached job"
wait_terminal "${id3}" 15 || die "deadline: the job never terminated"
[[ "$(status_of "$id3")" == "failed" ]] || die "deadline: status is $(status_of "$id3"), expected failed"
grep -q '"reason":"deadline"' "${state_root}/${id3}/status.json" \
  || { cat "${state_root}/${id3}/status.json" >&2; die "deadline: the reason is not the deadline"; }
grep -q 'SHOULD_NOT_PRINT' "${state_root}/${id3}/log" && die "deadline: the command ran past its deadline"
echo "OK: the runner enforces the hard deadline on a promoted job"

# 3b. A command that ignores SIGTERM still ends: deadline SIGTERM, then the
# runner's SIGKILL grace expires and the group is killed.
run '[{"tool":"bash","args":{"command":"trap \"\" TERM; echo STARTED; for i in $(seq 30); do sleep 1; done; echo SHOULD_NOT_PRINT"}},{"text":"Waiting."},{"text":"Done."}]'
id3b="$(job_id_of 2)"
[[ -n "${id3b}" ]] || die "deadline-trap: the call did not return a detached job"
wait_terminal "${id3b}" 20 || die "deadline-trap: a SIGTERM-ignoring job never terminated (SIGKILL escalation missing)"
[[ "$(status_of "$id3b")" == "failed" ]] || die "deadline-trap: status is $(status_of "$id3b"), expected failed"
grep -q 'SHOULD_NOT_PRINT' "${state_root}/${id3b}/log" && die "deadline-trap: the command ran past its deadline"
echo "OK: a SIGTERM-ignoring job still ends at the deadline"

# 4. job_kill stops a promoted job, including a command called with a long
# `timeout` that ignores SIGTERM: no process may survive as an orphan. The
# session stays open on a fifo; once the promotion hands back the job id,
# the scenario's next step is rewritten to kill that id (the server
# re-reads the scenario on every request).
printf '%s' '[{"tool":"bash","args":{"command":"trap \"\" TERM; echo $$ > orphan.pid; for i in $(seq 30); do sleep 1; done; echo NEVER_KILLED","timeout":60}},{"text":"Waiting."}]' \
  > "${work}/scenario.json"
: > "${work}/requests.jsonl"
mkfifo "${work}/in4"
(cd "${work}" && pi --mode rpc -ne --no-session "${extensions[@]}" --tools "${tools}" --model check/m) \
  < "${work}/in4" > "${work}/run4.log" 2>&1 &
pi_pid=$!
exec 3>"${work}/in4"
# Learn the id from the job directory the spawn creates right away (the one
# directory not there before this segment), and rewrite the scenario long
# before promotion returns the result at 2 s.
before4="$(ls "${state_root}" 2>/dev/null || true)"
printf '{"type":"prompt","message":"go"}\n' >&3
id4=""
for _ in $(seq 100); do
  if [[ -d "${state_root}" ]]; then
    id4="$(comm -13 <(printf '%s\n' "${before4}" | sort) <(ls "${state_root}" | sort) | head -n 1)"
  fi
  [[ -n "${id4}" ]] && break
  sleep 0.1
done
[[ -n "${id4}" ]] || die "job_kill: no job was spawned"
printf '%s' '[{"tool":"bash","args":{"command":"trap \"\" TERM; echo $$ > orphan.pid; for i in $(seq 30); do sleep 1; done; echo NEVER_KILLED","timeout":60}},{"tool":"job_kill","args":{"id":"__JOBID__"}},{"text":"Stopped."}]' \
  | sed "s/__JOBID__/${id4}/" > "${work}/scenario.json"
for _ in $(seq 150); do [[ $(wc -l < "${work}/requests.jsonl") -ge 3 ]] && break; sleep 0.1; done
[[ $(wc -l < "${work}/requests.jsonl") -ge 3 ]] || { cat "${work}/run4.log" >&2; die "job_kill: the kill call never reached the model"; }
nth 3 | grep -q "Stopped job ${id4}" || die "job_kill: the kill did not report"
exec 3>&-
wait "${pi_pid}" 2>/dev/null || true
wait_terminal "${id4}" 10 || die "job_kill: the job never terminated"
grep -q 'NEVER_KILLED' "${state_root}/${id4}/log" && die "job_kill: the command finished despite the kill"
orphan_pid="$(cat "${work}/orphan.pid")"
for _ in $(seq 30); do kill -0 "${orphan_pid}" 2>/dev/null || break; sleep 0.1; done
kill -0 "${orphan_pid}" 2>/dev/null && die "job_kill: the SIGTERM-ignoring command survived as an orphan"
echo "OK: job_kill stops a promoted job"

# 5. Session-start collection: prune a job finished over 24 h ago. A job
# still running from another session stays silent in a new session: no
# notice, and its completion starts no turn here. It still finishes,
# with its session recorded in the status file.
mkdir -p "${state_root}/oldfinished000000000"
printf '%s' "$(node -e 'console.log(JSON.stringify({state:"done",startedAt:Date.now()-26*3600e3,endedAt:Date.now()-25*3600e3,exitCode:0}))')" \
  > "${state_root}/oldfinished000000000/status.json"
: > "${state_root}/oldfinished000000000/log"
printf '%s' '[{"tool":"bash","args":{"command":"sleep 5; echo ADOPTED","background":true}},{"text":"Started."}]' \
  > "${work}/scenario.json"
: > "${work}/requests.jsonl"
mkfifo "${work}/in5"
(cd "${work}" && pi --mode rpc -ne --no-session "${extensions[@]}" --tools "${tools}" --model check/m) \
  < "${work}/in5" > "${work}/run5.log" 2>&1 &
pi_pid=$!
exec 3>"${work}/in5"
printf '{"type":"prompt","message":"go"}\n' >&3
for _ in $(seq 100); do [[ $(wc -l < "${work}/requests.jsonl") -ge 2 ]] && break; sleep 0.1; done
id5="$(job_id_of 2)"
[[ -n "${id5}" ]] || die "collect: the background call named no job"
exec 3>&-
wait "${pi_pid}" 2>/dev/null || true
run '[{"text":"ok"}]'
[[ ! -e "${state_root}/oldfinished000000000" ]] || die "collect: the job finished over 24 h ago was not pruned"
[[ ${requests} -eq 1 ]] || die "collect: another session's job completion started a turn in this session (${requests} requests)"
grep -q "${id5}" "${work}/run.log" && die "collect: a new session surfaced another session's job"
wait_terminal "${id5}" 10 || die "collect: the other session's job never finished"
grep -q '"sessionId":"[^"]' "${state_root}/${id5}/status.json" \
  || die "collect: the job status does not record its starting session"
grep -q 'ADOPTED' "${state_root}/${id5}/log" || die "collect: the job output is missing from its log"
echo "OK: session start prunes old jobs and keeps another session's job silent"

# 5b. Reopening the session that started a job adopts it: a notice at
# start, and the completion reported in that session when it ends.
printf '%s' '[{"tool":"bash","args":{"command":"sleep 4; echo RESUMED","background":true}},{"text":"Started."}]' \
  > "${work}/scenario.json"
: > "${work}/requests.jsonl"
mkfifo "${work}/in5b"
(cd "${work}" && pi --mode rpc -ne --session-id check-owner "${extensions[@]}" --tools "${tools}" --model check/m) \
  < "${work}/in5b" > "${work}/run5b.log" 2>&1 &
pi_pid=$!
exec 3>"${work}/in5b"
printf '{"type":"prompt","message":"go"}\n' >&3
for _ in $(seq 100); do [[ $(wc -l < "${work}/requests.jsonl") -ge 2 ]] && break; sleep 0.1; done
id5b="$(job_id_of 2)"
[[ -n "${id5b}" ]] || die "resume: the background call named no job"
[[ "$(status_of "$id5b")" == "running" ]] || die "resume: job is not running at exit"
exec 3>&-
wait "${pi_pid}" 2>/dev/null || true
run_sid check-owner '[{"text":"ok"},{"text":"Done."}]'
[[ ${requests} -eq 2 ]] || { cat "${work}/run.log" >&2; die "resume: expected 2 model requests, got ${requests}"; }
nth 2 | grep -q "Detached job ${id5b} finished" || die "resume: no completion message in the reopened session"
nth 2 | grep -q 'RESUMED' || die "resume: the completion message lacks the job output"
echo "OK: reopening the starting session adopts its job and reports its end"
grep -q '"sessionFile":"[^"]*\.jsonl"' "${state_root}/${id5b}/status.json" \
  || die "resume: the job status does not record its starting session file"

# 5c. The same explicit --session-id in a different project is a different
# session file: it neither adopts (no notice at start) nor reports (no
# turn started) the first project's still-running job when it ends.
mkdir -p "${work}/proj-a" "${work}/proj-b"
printf '%s' '[{"tool":"bash","args":{"command":"sleep 5; echo SHARED_A","background":true}},{"text":"Started."}]' \
  > "${work}/scenario.json"
: > "${work}/requests.jsonl"
mkfifo "${work}/in5c"
(cd "${work}/proj-a" && pi --mode rpc -ne --session-id shared-check "${extensions[@]}" --tools "${tools}" --model check/m) \
  < "${work}/in5c" > "${work}/run5c.log" 2>&1 &
pi_pid=$!
exec 3>"${work}/in5c"
printf '{"type":"prompt","message":"go"}\n' >&3
for _ in $(seq 100); do [[ $(wc -l < "${work}/requests.jsonl") -ge 2 ]] && break; sleep 0.1; done
id5c="$(job_id_of 2)"
[[ -n "${id5c}" ]] || die "shared-id: the background call named no job"
[[ "$(status_of "$id5c")" == "running" ]] || die "shared-id: job is not running at exit"
grep -q '"sessionFile":"[^"]*\.jsonl"' "${state_root}/${id5c}/status.json" \
  || die "shared-id: the job status does not record its session file"
exec 3>&-
wait "${pi_pid}" 2>/dev/null || true
run_sid_at "${work}/proj-b" shared-check '[{"text":"ok"}]' 10
[[ ${requests} -eq 1 ]] || die "shared-id: the other project's job completion started a turn here (${requests} requests)"
grep -q "${id5c}" "${work}/run.log" && die "shared-id: the other project surfaced this job at session start"
wait_terminal "${id5c}" 10 || die "shared-id: the job never finished"
grep -q 'SHARED_A' "${state_root}/${id5c}/log" || die "shared-id: the job output is missing from its log"
echo "OK: a different project under the same --session-id neither adopts nor reports the job"

# 6. background: true starts a job at once.
run '[{"tool":"bash","args":{"command":"sleep 2; echo BGSTART","background":true}},{"text":"Waiting."},{"text":"Done."}]'
[[ ${requests} -eq 3 ]] || { cat "${work}/run.log" >&2; die "background: expected 3 model requests, got ${requests}"; }
id6="$(job_id_of 2)"
[[ -n "${id6}" ]] || { nth 2 | head -c 2000 >&2; die "background: the call did not return a job id at once"; }
nth 3 | grep -q "Detached job ${id6} finished" || die "background: no completion message"
nth 3 | grep -q 'BGSTART' || die "background: the completion message lacks the job output"
echo "OK: background: true starts a detached job at once and reports its result"

# 7. waitFor: matched text promotes early (with a long timeout the call
# would otherwise wait out); a command that ends without the text says so.
run '[{"tool":"bash","args":{"command":"sleep 1; echo READY; sleep 3; echo AFTERWAIT","waitFor":"READY","timeout":60}},{"text":"Waiting."},{"text":"Done."}]'
id7="$(job_id_of 2)"
[[ -n "${id7}" ]] || { nth 2 | head -c 2000 >&2; die "waitFor: the call did not return when the text appeared"; }
nth 2 | grep -q 'READY' || die "waitFor: the result does not show the matched output"
nth 3 | grep -q "Detached job ${id7} finished" || die "waitFor: no completion message"
nth 3 | grep -q 'AFTERWAIT' || die "waitFor: the job did not keep running after the match"
run '[{"tool":"bash","args":{"command":"echo quick","waitFor":"never-there-zzz"}},{"text":"Done."}]'
[[ ${requests} -eq 2 ]] || die "waitFor-never: expected 2 model requests, got ${requests}"
nth 2 | grep -q 'never-there-zzz' && nth 2 | grep -qi 'never' \
  || { nth 2 | head -c 2000 >&2; die "waitFor-never: the result does not say the text never appeared"; }
echo "OK: waitFor returns when its text appears and says so when it never does"

# 8. job_output: an invalid filter throws without consuming output, and a
#    large log comes back in capped chunks.
run '[{"tool":"bash","args":{"command":"seq 1 20000","background":true}},{"text":"Started."}]'
id8="$(job_id_of 2)"
[[ -n "${id8}" ]] || die "job_output: the background call named no job"
run "[{\"tool\":\"job_output\",\"args\":{\"id\":\"${id8}\",\"filter\":\"[\"}},{\"tool\":\"job_output\",\"args\":{\"id\":\"${id8}\"}},{\"tool\":\"job_output\",\"args\":{\"id\":\"${id8}\"}},{\"text\":\"Done.\"}]"
[[ ${requests} -eq 4 ]] || die "job_output: expected 4 model requests, got ${requests}"
nth 2 | grep -qi 'invalid filter regex' || die "job_output: an invalid filter was not reported"
nth 3 | grep -qF '1\\n2\\n3\\n4\\n5\\n' || die "job_output: output after the bad filter does not start at the beginning"
nth 3 | grep -q '19999' && die "job_output: the first read returned more than one capped chunk"
nth 4 | grep -q '19999' || die "job_output: the second read did not reach the end of the log"
echo "OK: job_output caps reads and a bad filter consumes nothing"

# 9. Child session: no promotion, no job left behind.
mkdir -p "${work}/childproj/.pi/subagents/sessions"
before_jobs="$(find "${state_root}" -mindepth 1 -maxdepth 1 2>/dev/null | sort)"
printf '%s' '[{"tool":"bash","args":{"command":"sleep 30"}},{"text":"Done."}]' > "${work}/scenario.json"
: > "${work}/requests.jsonl"
{ echo '{"type":"prompt","message":"go"}'; sleep 8; } \
  | (cd "${work}/childproj" && pi --mode rpc -ne --session-dir "${work}/childproj/.pi/subagents/sessions" "${extensions[@]}" --tools "${tools}" --model check/m) \
  > "${work}/run.log" 2>&1 || { tail -20 "${work}/run.log" >&2; die "child: pi exited with an error"; }
requests=$(wc -l < "${work}/requests.jsonl")
[[ ${requests} -eq 2 ]] || { cat "${work}/run.log" >&2; die "child: expected 2 model requests, got ${requests}"; }
nth 2 | grep -qi 'timeout' || { nth 2 | head -c 2000 >&2; die "child: the over-limit command was not killed at the limit"; }
nth 2 | grep -qi 'moved to the background as detached job' && die "child: the over-limit command was promoted to a job in a child session"
after_jobs="$(find "${state_root}" -mindepth 1 -maxdepth 1 2>/dev/null | sort)"
[[ "${before_jobs}" == "${after_jobs}" ]] || die "child: a job directory was left behind in a child session"
echo "OK: a child session never promotes; an over-limit command is killed at the limit and leaves no job"
