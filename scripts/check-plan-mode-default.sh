#!/usr/bin/env bash
# Check extensions/plan-mode-default.ts:
#
# 1. Probe (fake Pi lifecycle): an interactive session with no user value
#    gets PI_PLAN_MODE=1 at session_start (where upstream plan mode reads
#    it), the value this extension set is gone by before_agent_start, and
#    a child process spawned with the parent's post-start environment
#    inherits no PI_PLAN_MODE. A user-set value (1 or 0) is preserved, a
#    headless session gets nothing, session_shutdown restores too, and a
#    second interactive session in the same process plans again.
# 2. Real Pi run (RPC parent, scripted model): the parent session_start
#    sees PI_PLAN_MODE=1, and a nested headless `pi` spawned from the
#    parent's bash tool -- inheriting the parent's post-start environment
#    -- sees no PI_PLAN_MODE at its session_start, so upstream plan mode
#    would not block its edits.
#
#   scripts/check-plan-mode-default.sh
#
# Uses a scratch Pi directory; your own configuration is not read or changed.
set -euo pipefail

die() { printf 'check-plan-mode-default.sh: %s\n' "$*" >&2; exit 1; }
repo_root="$(git rev-parse --show-toplevel)"
jiti="${repo_root}/node_modules/.bin/jiti"
[[ -x "${jiti}" ]] || die "jiti not found; run npm ci first"
command -v pi >/dev/null 2>&1 || die "pi is required"
work="$(mktemp -d)"
server_pid=""
cleanup() { [[ -n "${server_pid}" ]] && kill "${server_pid}" 2>/dev/null; rm -rf "${work}"; }
trap cleanup EXIT
export PI_CODING_AGENT_DIR="${work}/agent"

# --- 1. Probe against a fake Pi lifecycle ---------------------------------
cat > "${work}/probe.ts" <<EOF
import { execFileSync } from "node:child_process";
import planModeDefault from "${repo_root}/extensions/plan-mode-default.ts";

let bad = 0;
const check = (cond: boolean, what: string) => { if (!cond) { bad++; console.error("plan-mode-default probe: " + what); } };

function makeInstance() {
  const handlers: Record<string, Function> = {};
  planModeDefault({ on(event: string, fn: Function) { handlers[event] = fn; } } as any);
  return handlers;
}
const childEnv = () => execFileSync(process.execPath,
  ["-e", "console.log(String(process.env.PI_PLAN_MODE))"], { encoding: "utf8" }).trim();

delete process.env.PI_PLAN_MODE;

// Interactive, no user value: set at session_start, gone before the agent runs.
let h = makeInstance();
await h.session_start({}, { mode: "tui" });
check(process.env.PI_PLAN_MODE === "1", "interactive session_start did not set PI_PLAN_MODE=1");
await h.before_agent_start?.({}, { mode: "tui" });
check(process.env.PI_PLAN_MODE === undefined, "PI_PLAN_MODE set by the extension survived before_agent_start");
check(childEnv() === "undefined", "a spawned child inherited PI_PLAN_MODE from the post-start environment");
await h.before_agent_start?.({}, { mode: "tui" });
check(process.env.PI_PLAN_MODE === undefined, "a second before_agent_start changed the environment");

// Shutdown without a run restores, and the next interactive session plans again.
h = makeInstance();
await h.session_start({}, { mode: "rpc" });
check(process.env.PI_PLAN_MODE === "1", "rpc session_start did not set PI_PLAN_MODE=1");
await h.session_shutdown?.({}, { mode: "rpc" });
check(process.env.PI_PLAN_MODE === undefined, "session_shutdown did not remove the value the extension set");
h = makeInstance();
await h.session_start({}, { mode: "tui" });
check(process.env.PI_PLAN_MODE === "1", "a second interactive session in the same process did not plan again");
await h.before_agent_start?.({}, { mode: "tui" });

// User-set values are the user's: never overwritten, never deleted.
for (const value of ["0", "1"]) {
  process.env.PI_PLAN_MODE = value;
  h = makeInstance();
  await h.session_start({}, { mode: "tui" });
  check(process.env.PI_PLAN_MODE === value, "user PI_PLAN_MODE=" + value + " was overwritten at session_start");
  await h.before_agent_start?.({}, { mode: "tui" });
  await h.session_shutdown?.({}, { mode: "tui" });
  check(process.env.PI_PLAN_MODE === value, "user PI_PLAN_MODE=" + value + " was deleted");
}

// Headless sessions are untouched.
delete process.env.PI_PLAN_MODE;
h = makeInstance();
await h.session_start({}, { mode: "json" });
check(process.env.PI_PLAN_MODE === undefined, "a headless session_start set PI_PLAN_MODE");

process.exit(bad ? 1 : 0);
EOF
"${jiti}" "${work}/probe.ts" || die "probe failed (see above)"
echo "OK: set only for interactive sessions without a user value, restored before the agent runs, user values preserved"

# --- 2. Real Pi run: nested headless pi inherits the cleaned environment --
cat > "${work}/server.mjs" <<'SERVER'
import http from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
const [portFile, commandFile] = process.argv.slice(2);
let count = 0;
const chunk = (delta, finish = null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    count += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (count === 1) {
      const args = JSON.stringify({ command: readFileSync(commandFile, "utf8").trim() });
      res.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function",
        function: { name: "bash", arguments: args } }] }));
      res.write(chunk({}, "tool_calls"));
    } else {
      res.write(chunk({ role: "assistant", content: "done" }));
      res.write(chunk({}, "stop"));
    }
    res.end("data: [DONE]\n\n");
  });
}).listen(0, "127.0.0.1", function () { writeFileSync(portFile, String(this.address().port)); });
SERVER
node "${work}/server.mjs" "${work}/port" "${work}/nested-command.txt" &
server_pid=$!
for _ in $(seq 50); do [[ -s "${work}/port" ]] && break; sleep 0.1; done
[[ -s "${work}/port" ]] || die "the scripted model server did not start"
export CHECK_BASE_URL="http://127.0.0.1:$(cat "${work}/port")/v1"

cat > "${work}/provider.ts" <<'PROVIDER'
export default function (pi: any) {
  pi.registerProvider("check", {
    name: "Check", baseUrl: process.env.CHECK_BASE_URL, apiKey: "unused", api: "openai-completions",
    models: [{ type: "chat", id: "m", name: "M", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1000 }],
  });
}
PROVIDER

# Stands in for upstream plan mode's session_start read of PI_PLAN_MODE.
export CHECK_RECORDER_OUT="${work}/recorder.log"
cat > "${work}/recorder.ts" <<'RECORDER'
import { appendFileSync } from "node:fs";
export default function (pi: any) {
  pi.on("session_start", (_event: any, ctx: any) => {
    appendFileSync(process.env.CHECK_RECORDER_OUT!,
      `mode=${ctx.mode} PI_PLAN_MODE=${process.env.PI_PLAN_MODE}\n`);
  });
}
RECORDER

printf 'pi --no-session -ne -e %s/extensions/plan-mode-default.ts -e %s/recorder.ts -e %s/provider.ts --model check/m -p hi\n' \
  "${repo_root}" "${work}" "${work}" > "${work}/nested-command.txt"

{ echo '{"type":"prompt","message":"go"}'; sleep 10; } \
  | (cd "${work}" && pi --mode rpc -ne --no-session \
      -e "${repo_root}/extensions/plan-mode-default.ts" \
      -e "${work}/recorder.ts" -e "${work}/provider.ts" \
      --tools bash --model check/m) \
  > "${work}/run.log" 2>&1 || { tail -20 "${work}/run.log" >&2; die "pi exited with an error"; }

[[ -s "${CHECK_RECORDER_OUT}" ]] || { cat "${work}/run.log" >&2; die "recorder saw no session_start"; }
grep -qx 'mode=rpc PI_PLAN_MODE=1' "${CHECK_RECORDER_OUT}" \
  || die "parent session_start did not see PI_PLAN_MODE=1: $(cat "${CHECK_RECORDER_OUT}")"
grep -qx 'mode=print PI_PLAN_MODE=undefined' "${CHECK_RECORDER_OUT}" \
  || die "nested headless pi inherited PI_PLAN_MODE: $(cat "${CHECK_RECORDER_OUT}")"
echo "OK: parent starts in plan mode, nested headless pi inherits no PI_PLAN_MODE"
