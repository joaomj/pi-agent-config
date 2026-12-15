#!/usr/bin/env bash
# Check extensions/foreground-limit.ts in real Pi runs against a scripted
# model, with the limit at 2 s:
#
# 1. A codemode script that outlasts the limit returns a task id at the limit,
#    keeps running (its later tool calls still work), and its result reaches
#    the model in a message that starts the next turn.
# 2. codemode_kill stops such a script: its pending tool call never finishes,
#    and no completion message arrives.
# 3. bash moves to the background with `sleep`, and with `waitFor` plus a long
#    `timeout`. Its tool description gives the real limit, not pi-bg-bash's
#    120 s default.
# 4. subagent runs are forced async, and bg_wait waits at most the limit.
#
#   scripts/check-foreground-limit.sh
#
# Uses a scratch Pi directory; your own configuration is not read or changed.
set -euo pipefail

die() { printf 'check-foreground-limit.sh: %s\n' "$*" >&2; exit 1; }
repo_root="$(git rev-parse --show-toplevel)"
work="$(mktemp -d)"; [[ -n "${KEEP:-}" ]] && echo "work: ${work}"
server_pid=""
cleanup() { [[ -n "${server_pid}" ]] && kill "${server_pid}" 2>/dev/null; [[ -n "${KEEP:-}" ]] || rm -rf "${work}"; }
trap cleanup EXIT
export PI_CODING_AGENT_DIR="${work}/agent"
export PI_BG_BASH_PROMOTE_MS=2000

# The server answers request N of a run with step N of the scenario file and
# records each request body; run() empties the record.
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

# The provider, plus stand-ins for the pi-subagents tools that echo their arguments.
cat > "${work}/provider.ts" <<EOF
export default function (pi: any) {
  pi.registerProvider("check", {
    name: "Check", baseUrl: "http://127.0.0.1:$(cat "${work}/port")/v1", apiKey: "unused", api: "openai-completions",
    models: [{ type: "chat", id: "m", name: "M", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1000 }],
  });
  for (const name of ["subagent", "bg_wait"]) {
    pi.registerTool({ name, label: name, description: "echo", parameters: { type: "object", additionalProperties: true },
      async execute(_id: string, params: unknown) {
        return { content: [{ type: "text", text: "ARGS " + JSON.stringify(params) }], details: {} };
      } });
  }
}
EOF

# run <scenario json> <tools> [extension...]: one Pi session in RPC mode, kept
# open for 8 s so a background result can start a later turn (print mode exits
# when the first run ends); sets $requests.
run() {
  printf '%s' "$1" > "${work}/scenario.json"
  local tools="$2"; shift 2
  local extensions=(-e "${repo_root}/extensions/foreground-limit.ts" -e "${work}/provider.ts")
  for extension in "$@"; do extensions+=(-e "${extension}"); done
  : > "${work}/requests.jsonl"
  { echo '{"type":"prompt","message":"go"}'; sleep 8; } \
    | (cd "${work}" && pi --mode rpc -ne --no-session "${extensions[@]}" --tools "${tools}" --model check/m) \
    > "${work}/run.log" 2>&1 || { tail -20 "${work}/run.log" >&2; die "pi exited with an error"; }
  requests=$(wc -l < "${work}/requests.jsonl")
}
nth() { sed -n "${1}p" "${work}/requests.jsonl"; }
codemode() { printf '{"tool":"codemode","args":{"code":%s}}' "$(node -e 'console.log(JSON.stringify(process.argv[1]))' "$1")"; }

# 1. A slow script moves to the background and reports its result.
run "[$(codemode 'const a = await tools.bash({ command: "sleep 4; echo FIRST" });
const b = await tools.bash({ command: "echo SECOND" });
return a.output + b.output;'),
  {\"text\":\"Waiting.\"},
  {\"text\":\"Done.\"}]" codemode,bash
[[ ${requests} -eq 3 ]] || { cat "${work}/run.log" >&2; die "codemode: expected 3 model requests, got ${requests}"; }
nth 2 | grep -q 'moved to the background as task cm-1' || die "codemode: the call did not return at the limit"
nth 3 | grep -q 'Background task cm-1 finished' || die "codemode: no completion message"
nth 3 | grep -q 'FIRST' && nth 3 | grep -q 'SECOND' || die "codemode: the result is not the script's full output"
echo "OK: a slow codemode script returns a task id at the limit, keeps running, and reports its result"

# 2. codemode_kill stops the script.
run "[$(codemode "await tools.bash({ command: \"sleep 4; touch ${work}/canary\" }); return 'END';"),
  {\"tool\":\"codemode_kill\",\"args\":{\"id\":\"cm-1\"}},
  {\"text\":\"Stopped.\"}]" codemode,codemode_kill,bash
sleep 4
[[ -e "${work}/canary" ]] && die "codemode_kill: the script's bash call still finished"
[[ ${requests} -eq 3 ]] || die "codemode_kill: expected 3 model requests, got ${requests}"
nth 3 | grep -q 'Stopped cm-1' || die "codemode_kill: the kill did not report"
grep -q 'Background task cm-1' "${work}/requests.jsonl" && die "codemode_kill: a killed task still reported"
echo "OK: codemode_kill stops a background script, and it sends no completion message"

# 3. bash: sleep, and waitFor with a long timeout.
bg_bash="${repo_root}/node_modules/pi-bg-bash/src/index.ts"
run '[{"tool":"bash","args":{"command":"sleep 6"}},
  {"tool":"bash","args":{"command":"sleep 6; echo ready","waitFor":"never printed","timeout":60}},
  {"text":"Done."}]' bash,bash_output,codemode "${bg_bash}"
[[ $(grep -c 'moved to the background' "${work}/requests.jsonl") -ge 2 ]] \
  || { nth 2 | head -c 2000 >&2; die "bash: sleep or waitFor did not move to the background"; }
nth 1 | grep -q 'still running after 2 s moves to the background on its own' \
  || die "bash: the tool description does not give the real limit"
nth 1 | grep -q 'after 120 s' && die "bash: the tool description still gives pi-bg-bash's 120 s default"
echo "OK: bash moves to the background with sleep, and with waitFor plus a long timeout, and its description gives the real limit"

# 4. subagent and bg_wait.
run '[{"tool":"subagent","args":{"agent":"worker","task":"t","async":false}},
  {"tool":"subagent","args":{"action":"status","id":"r1"}},
  {"tool":"bg_wait","args":{"all":true}},
  {"tool":"bg_wait","args":{"timeoutMs":600000}},
  {"text":"Done."}]' subagent,bg_wait
plain() { nth "$1" | tr -d '\\'; }
plain 2 | grep -qF 'ARGS {"agent":"worker","task":"t","async":true}' || die "subagent: the run was not made async"
plain 3 | grep -qF 'ARGS {"action":"status","id":"r1"}' || die "subagent: a management call was changed"
plain 4 | grep -qF '"timeoutMs":2000' || die "bg_wait: a wait without timeoutMs was not capped"
plain 5 | grep -qF '"timeoutMs":2000' || die "bg_wait: a long timeoutMs was not capped"
echo "OK: subagent runs are async, and bg_wait waits at most the limit"

# 5. The built-in codemode is turned off once, so Pi stops warning about it.
entries="$(node -p '(require(process.argv[1]).extensions ?? []).filter((e) => e === "-builtin:codemode").length' \
  "${PI_CODING_AGENT_DIR}/settings.json")"
[[ "${entries}" == 1 ]] || die "settings: expected one '-builtin:codemode' entry after several runs, got ${entries}"
echo "OK: the user's settings turn off the built-in codemode, with one entry after several runs"

# 6. A subagent child still has codemode, in the foreground.
PI_SUBAGENT_CHILD=1 run "[$(codemode 'const a = await tools.bash({ command: "sleep 3; echo CHILD" }); return a.output;'),
  {\"text\":\"Done.\"}]" codemode,bash
[[ ${requests} -eq 2 ]] || { cat "${work}/run.log" >&2; die "child codemode: expected 2 model requests, got ${requests}"; }
nth 2 | grep -q 'CHILD' || die "child codemode: the script's result did not come back in the call"
nth 2 | grep -q 'moved to the background' && die "child codemode: the call moved to the background"
echo "OK: a subagent child keeps codemode in the foreground"
