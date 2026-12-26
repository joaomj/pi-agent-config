#!/usr/bin/env bash
# Check extensions/session-auto-name.ts in real Pi runs against a scripted
# model:
#
# 1. An unnamed session gets no name from the first prompt (Pi's default
#    shows meanwhile); after the first reply the model's title names it
#    `<folder>: <title>`, cleaned of quotes and a trailing period. A later
#    prompt renames nothing.
# 2. When the title call fails, the session stays unnamed (no name is set)
#    and a later prompt makes no second attempt.
# 3. A name set while the title call runs is kept.
# 4. A session started with --name keeps that name, and no title is asked for.
# 5. A title longer than 5 words / 40 characters is cut to those limits at a
#    word boundary, whatever the model replies.
# 6. A second prompt while the title call is still running makes no second
#    call; the name comes from the first prompt's call.
# 7. A title reply cut off by the token limit (stopReason "length") names
#    nothing.
# 8. A title wrapped in quotes after a repeated `<folder>:` prefix is
#    cleaned of both, leaving no orphan quote.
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

# A model that answers chat requests with "ok". A title request (its system
# prompt asks for a short title) gets the behavior in ${work}/title: "ok" replies
# with a title, "fail" answers HTTP 500, "slow" replies after 3 s, "long"
# replies with a title over the word/character limits, "length" replies
# with a cut-off title and finish_reason "length", "quoted-folder" replies
# with the folder prefix repeated and the title in quotes. Each title
# request adds a line to ${work}/title-requests.
cat > "${work}/server.mjs" <<'EOF'
import http from "node:http";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const [portFile, modeFile, titleLog] = process.argv.slice(2);
const chunk = (delta, finish = null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const answer = (res, text, finish = "stop") => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(chunk({ role: "assistant", content: text }));
  res.write(chunk({}, finish));
  res.end("data: [DONE]\n\n");
};
http.createServer((req, res) => {
  let body = "";
  req.on("data", (part) => (body += part));
  req.on("end", () => {
    if (!body.includes("Write a short title")) return answer(res, "ok");
    appendFileSync(titleLog, "title\n");
    const mode = readFileSync(modeFile, "utf8").trim();
    if (mode === "fail") { res.writeHead(500, { "content-type": "application/json" }); return res.end('{"error":"down"}'); }
    if (mode === "length") return answer(res, '"Camera decoding off ma', "length");
    const text = mode === "long"
      ? '"Decoding camera frames off the main thread for smoother rendering."\n'
      : mode === "quoted-folder"
        ? 'my project: "Camera decoding off main thread"\n'
        : '"Camera decoding off main thread."\n';
    setTimeout(() => answer(res, text), mode === "slow" ? 3000 : 0);
  });
}).listen(0, "127.0.0.1", function () { writeFileSync(portFile, String(this.address().port)); });
EOF
: > "${work}/title-requests"
echo ok > "${work}/title"
node "${work}/server.mjs" "${work}/port" "${work}/title" "${work}/title-requests" &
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

# run <session dir> <title mode> <rpc command json>... [-- pi args]: one RPC
# session that sends each command 2 s after the previous one and stays open
# 5 s after the last; prints "<number of names set>|<last name>".
run() {
  local dir="$1"; echo "$2" > "${work}/title"; shift 2
  local commands=() extra=()
  while [[ $# -gt 0 && "$1" != "--" ]]; do commands+=("$1"); shift; done
  [[ "${1:-}" == "--" ]] && { shift; extra=("$@"); }
  : > "${work}/title-requests"
  { for c in "${commands[@]}"; do echo "$c"; sleep 2; done; sleep 3; } \
    | (cd "${project}" && pi --mode rpc -ne --session-dir "${dir}" \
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
prompt() { node -e 'console.log(JSON.stringify({ type: "prompt", message: process.argv[1] }))' "$1"; }
names() { node -e '
  const lines = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map(JSON.parse);
  console.log(lines.filter((e) => e.type === "session_info").map((e) => e.name).join(" / "));' "$(ls "$1"/*.jsonl)"; }

long="Refactor   the camera capture pipeline so frames are decoded off the main thread"
titled="my project: Camera decoding off main thread"

# 1.
got=$(run "${work}/s1" ok "$(prompt $'\n'"${long}"$'\nsecond line')" "$(prompt "Now add tests")")
[[ "${got}" == "1|${titled}" ]] || die "title: expected '1|${titled}', got '${got}' (names: $(names "${work}/s1"))"
[[ $(wc -l < "${work}/title-requests") -eq 1 ]] || die "title: expected 1 title request, got $(wc -l < "${work}/title-requests")"
echo "OK: the session stays unnamed until the model's title names it, and a later prompt renames nothing"

# 2.
got=$(run "${work}/s2" fail "$(prompt "${long}")" "$(prompt "Now add tests")")
[[ "${got}" == "0|" ]] || die "failed title: expected '0|', got '${got}'"
[[ $(wc -l < "${work}/title-requests") -eq 1 ]] || die "failed title: expected 1 title request, got $(wc -l < "${work}/title-requests")"
echo "OK: when the title call fails, the session stays unnamed, Pi's default shows instead, and a later prompt retries nothing"

# 3.
got=$(run "${work}/s3" slow "$(prompt "${long}")" '{"type":"set_session_name","name":"Mine"}')
[[ "${got}" == "1|Mine" ]] || die "name set meanwhile: expected '1|Mine', got '${got}' (names: $(names "${work}/s3"))"
echo "OK: a name set while the title call runs is kept"

# 4.
got=$(run "${work}/s4" ok "$(prompt "Do something")" -- --name "Chosen name")
[[ "${got}" == "1|Chosen name" ]] || die "--name: expected '1|Chosen name', got '${got}'"
[[ ! -s "${work}/title-requests" ]] || die "--name: a title was still asked for"
echo "OK: a session started with --name keeps its name, and no title is asked for"

# 5.
long_titled="my project: Decoding camera frames off the"
got=$(run "${work}/s5" long "$(prompt "${long}")")
[[ "${got}" == "1|${long_titled}" ]] || die "long title: expected '1|${long_titled}', got '${got}' (names: $(names "${work}/s5"))"
echo "OK: a title over 5 words / 40 characters is cut at a word boundary in code"

# 6.
got=$(run "${work}/s6" slow "$(prompt "${long}")" "$(prompt "Now add tests")")
[[ "${got}" == "1|${titled}" ]] || die "slow title with second prompt: expected '1|${titled}', got '${got}' (names: $(names "${work}/s6"))"
[[ $(wc -l < "${work}/title-requests") -eq 1 ]] || die "slow title with second prompt: expected 1 title request, got $(wc -l < "${work}/title-requests")"
echo "OK: a prompt sent while the title call runs makes no second call"

# 7.
got=$(run "${work}/s7" length "$(prompt "${long}")")
[[ "${got}" == "0|" ]] || die "length-truncated title: expected '0|', got '${got}'"
[[ $(wc -l < "${work}/title-requests") -eq 1 ]] || die "length-truncated title: expected 1 title request, got $(wc -l < "${work}/title-requests")"
echo "OK: a reply cut off by the token limit names nothing"

# 8.
got=$(run "${work}/s8" quoted-folder "$(prompt "${long}")")
[[ "${got}" == "1|${titled}" ]] || die "quoted folder title: expected '1|${titled}', got '${got}' (names: $(names "${work}/s8"))"
echo "OK: a quoted title after a repeated folder prefix leaves no orphan quote"
