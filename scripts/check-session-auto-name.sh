#!/usr/bin/env bash
# Check extensions/session-auto-name.ts in real Pi runs against a scripted
# model:
#
# 1. The first prompt names an unnamed session `<folder>: <first line>`, with
#    whitespace collapsed and a long line cut to 60 characters.
# 2. A later prompt does not rename it.
# 3. A session started with --name keeps that name.
#
#   scripts/check-session-auto-name.sh
#
# Uses a scratch Pi directory; your own configuration is not read or changed.
set -euo pipefail

die() { printf 'check-session-auto-name.sh: %s\n' "$*" >&2; exit 1; }
repo_root="$(git rev-parse --show-toplevel)"
work="$(mktemp -d)"
server_pid=""
cleanup() { [[ -n "${server_pid}" ]] && kill "${server_pid}" 2>/dev/null; rm -rf "${work}"; }
trap cleanup EXIT
export PI_CODING_AGENT_DIR="${work}/agent"

# A model that answers every request with "ok".
cat > "${work}/server.mjs" <<'EOF'
import http from "node:http";
import { writeFileSync } from "node:fs";
const chunk = (delta, finish = null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(chunk({ role: "assistant", content: "ok" }));
    res.write(chunk({}, "stop"));
    res.end("data: [DONE]\n\n");
  });
}).listen(0, "127.0.0.1", function () { writeFileSync(process.argv[2], String(this.address().port)); });
EOF
node "${work}/server.mjs" "${work}/port" &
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

project="${work}/my project"
mkdir -p "${project}"

# run <session dir> <prompt>... [-- pi args]: one RPC session that sends each
# prompt after the previous run ends; prints the session's last name.
run() {
  local dir="$1"; shift
  local prompts=() extra=()
  while [[ $# -gt 0 && "$1" != "--" ]]; do prompts+=("$1"); shift; done
  [[ "${1:-}" == "--" ]] && { shift; extra=("$@"); }
  {
    for p in "${prompts[@]}"; do
      node -e 'console.log(JSON.stringify({ type: "prompt", message: process.argv[1] }))' "$p"
      sleep 2
    done
  } | (cd "${project}" && pi --mode rpc -ne --session-dir "${dir}" \
        -e "${repo_root}/extensions/session-auto-name.ts" -e "${work}/provider.ts" \
        --tools read --model check/m "${extra[@]}") > "${work}/run.log" 2>&1 \
    || { tail -20 "${work}/run.log" >&2; die "pi exited with an error"; }
  local file; file=$(ls "${dir}"/*.jsonl 2>/dev/null | head -1)
  [[ -n "${file}" ]] || { tail -20 "${work}/run.log" >&2; die "no session file in ${dir}"; }
  node -e '
    const lines = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map(JSON.parse);
    const names = lines.filter((e) => e.type === "session_info").map((e) => e.name ?? "");
    console.log(names.length + "|" + (names.at(-1) ?? ""));' "${file}"
}

# 1 and 2.
long="Refactor   the camera capture pipeline so frames are decoded off the main thread"
got=$(run "${work}/s1" $'\n'"${long}"$'\nsecond line' "Now add tests")
want="1|my project: Refactor the camera capture pipeline so frames are decoded…"
[[ "${got}" == "${want}" ]] || die "first prompt: expected '${want}', got '${got}'"
echo "OK: the first prompt names the session '<folder>: <first line>', cut to 60 characters, and a later prompt does not rename it"

# 3.
got=$(run "${work}/s2" "Do something" -- --name "Chosen name")
[[ "${got}" == "1|Chosen name" ]] || die "--name: expected '1|Chosen name', got '${got}'"
echo "OK: a session started with --name keeps its name"
