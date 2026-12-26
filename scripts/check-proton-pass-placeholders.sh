#!/usr/bin/env bash
# Check extensions/proton-pass-placeholders.ts in a real Pi run against a
# scripted model, with a stand-in pass-cli that resolves pass:// references to
# known fake values:
#
# 1. A placeholder reaches the command as the value, unquoted, in single quotes,
#    and in double quotes, while foreground-limit and detached-promotion also handle the
#    call; the model sees only the concealed form, never the value.
# 2. A direct `pass-cli item list` is refused; `pass-cli info` runs.
# 3. A placeholder in single quotes after an apostrophe in a `#` comment still
#    resolves in single quotes.
# 4. Wrapped (`env -u`, `timeout`), quoted, and look-alike (`info-leak`) direct
#    pass-cli calls are refused.
#
#   scripts/check-proton-pass-placeholders.sh
#
# Uses a scratch Pi directory; your own configuration and Proton Pass session
# are not read or changed.
set -euo pipefail

die() { printf 'check-proton-pass-placeholders.sh: %s\n' "$*" >&2; exit 1; }
repo_root="$(git rev-parse --show-toplevel)"
work="$(mktemp -d)"; [[ -n "${KEEP:-}" ]] && echo "work: ${work}"
server_pid=""
cleanup() { [[ -n "${server_pid}" ]] && kill "${server_pid}" 2>/dev/null; [[ -n "${KEEP:-}" ]] || rm -rf "${work}"; }
trap cleanup EXIT
export PI_CODING_AGENT_DIR="${work}/agent"

# The stand-in pass-cli logs each call. `run` resolves every pass:// variable
# to stub-secret-<field>, as the real one resolves it to the stored value, and
# conceals those values in the output.
mkdir -p "${work}/bin"
cat > "${work}/bin/pass-cli" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "${PASS_STUB_LOG}"
case "$1" in
  info) echo "stub session"; exit 0 ;;
  run)
    shift; [[ "$1" == "--" ]] && shift
    [[ -n "${PROTON_PASS_AGENT_REASON:-}" ]] || { echo "stub: no reason" >&2; exit 2; }
    for name in $(compgen -e); do
      value="${!name}"
      [[ "${value}" == pass://* ]] && export "${name}=stub-secret-${value##*/}"
    done
    out="$(mktemp)"; code=0
    "$@" > "${out}" 2>&1 || code=$?
    sed 's/stub-secret-[A-Za-z0-9_-]*/<concealed by Proton Pass>/g' "${out}"; rm -f "${out}"
    exit "${code}" ;;
  *) echo "stub: unexpected call: $*" >&2; exit 9 ;;
esac
EOF
chmod +x "${work}/bin/pass-cli"
export PATH="${work}/bin:${PATH}" PASS_STUB_LOG="${work}/pass-cli.log"
: > "${PASS_STUB_LOG}"

# The server answers request N with step N of the scenario and records each
# request body.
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

# The scenario: each bash command is a JSON string built by node.
json() { node -e 'console.log(JSON.stringify(process.argv[1]))' "$1"; }
ref='pass://Work/Some Item/password'
# The command compares against $EXPECTED, so the value never appears in what
# the model writes.
export EXPECTED=stub-secret-password
check_values="[ '{{${ref}}}' = \"\$EXPECTED\" ] && [ \"{{${ref}}}\" = \"\$EXPECTED\" ] && [ {{${ref}}} = \"\$EXPECTED\" ] && echo MATCH\"\"ED; echo shown={{${ref}}}"
comment_check=$(printf "# don't log the token\n[ '{{%s}}' = \"%s\" ] && echo MATCHEDCOMMENT" "${ref}" '$EXPECTED')
comment_direct=$(printf "# don't forget\npass-cli item list")
escaped_direct=$(printf 'echo "a\\"b"; pass-cli item list')
comment_mid=$(printf "echo hi # don't\npass-cli item list")
cat > "${work}/scenario.json" <<EOF
[{"tool":"bash","args":{"command":$(json "${check_values}"),"timeout":60}},
 {"tool":"bash","args":{"command":"pass-cli item list --vault-name Work"}},
 {"tool":"bash","args":{"command":"pass-cli info"}},
 {"tool":"bash","args":{"command":$(json "echo {{pass://Work/Some Item}}")}},
 {"tool":"bash","args":{"command":$(json "${comment_check}")}},
 {"tool":"bash","args":{"command":"env -u FOO pass-cli item list"}},
 {"tool":"bash","args":{"command":"timeout 5 pass-cli item list"}},
 {"tool":"bash","args":{"command":"pass-cli info-leak"}},
 {"tool":"bash","args":{"command":"'pass-cli' item list"}},
 {"tool":"bash","args":{"command":"/bin/bash -c 'pass-cli item list'"}},
 {"tool":"bash","args":{"command":"bash -lc 'pass-cli item list'"}},
 {"tool":"bash","args":{"command":"env -S 'pass-cli item list'"}},
 {"tool":"bash","args":{"command":"sudo -C 3 pass-cli item list"}},
 {"tool":"bash","args":{"command":"exec -a foo pass-cli item list"}},
 {"tool":"bash","args":{"command":"/usr/bin/env pass-cli item list"}},
 {"tool":"bash","args":{"command":$(json "${comment_direct}")}},
 {"tool":"bash","args":{"command":$(json "${escaped_direct}")}},
 {"tool":"bash","args":{"command":"env -S'pass-cli item list'"}},
 {"tool":"bash","args":{"command":"bash -c -- 'pass-cli item list'"}},
 {"tool":"bash","args":{"command":"bash -o pipefail -c 'pass-cli item list'"}},
 {"tool":"bash","args":{"command":$(json "${comment_mid}")}},
 {"tool":"bash","args":{"command":"{ pass-cli item list; }"}},
 {"tool":"bash","args":{"command":"if true; then pass-cli item list; fi"}},
 {"tool":"bash","args":{"command":"! pass-cli item list"}},
 {"tool":"bash","args":{"command":"eval pass-cli item list"}},
 {"tool":"bash","args":{"command":"bash <<< \"pass-cli item list\""}},
 {"text":"Done."}]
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

# The extensions load in the package's order.
(cd "${work}" && pi -p -ne --no-session \
  -e "${repo_root}/extensions/proton-pass-placeholders.ts" \
  -e "${repo_root}/extensions/foreground-limit.ts" \
  -e "${repo_root}/extensions/detached-promotion.ts" \
  -e "${work}/provider.ts" --tools bash --model check/m "go") > "${work}/run.log" 2>&1 \
  || { tail -20 "${work}/run.log" >&2; die "pi exited with an error"; }

requests="${work}/requests.jsonl"
nth() { sed -n "${1}p" "${requests}"; }
[[ $(wc -l < "${requests}") -eq 27 ]] || { cat "${work}/run.log" >&2; die "expected 27 model requests, got $(wc -l < "${requests}")"; }

nth 2 | grep -q 'MATCHED' || { nth 2 | tail -c 1500 >&2; die "the command did not receive the value in every quoting form"; }
nth 2 | grep -q 'shown=<concealed by Proton Pass>' || die "the value was not concealed in the output"
grep -q 'stub-secret-' "${requests}" && die "the model saw a value"
echo "OK: placeholders resolve in every quoting form, and the model sees only the concealed value"

nth 3 | grep -q 'Do not call pass-cli directly' || die "a direct pass-cli item list was not refused"
nth 4 | grep -q 'stub session' || die "pass-cli info did not run"
grep -q '^item' "${PASS_STUB_LOG}" && die "pass-cli item list ran"
echo "OK: a direct pass-cli item list is refused, and pass-cli info runs"

nth 5 | grep -q 'names no field' || die "a placeholder without a field was not refused"
[[ $(grep -c '^run' "${PASS_STUB_LOG}") -eq 2 ]] || die "expected two pass-cli runs, got $(grep -c '^run' "${PASS_STUB_LOG}")"
echo "OK: a placeholder without a field is refused"

nth 6 | grep -q 'MATCHEDCOMMENT' || die "a placeholder after an apostrophe in a comment did not resolve in single quotes"
echo "OK: a comment apostrophe does not corrupt the quoting of a later placeholder"
for n in 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27; do
  nth $n | grep -q 'Do not call pass-cli directly' || die "a wrapped, quoted, or look-alike direct pass-cli call was not refused (request ${n})"
done
grep -q '^item' "${PASS_STUB_LOG}" && die "a wrapped or quoted direct pass-cli call ran"
echo "OK: wrapped, quoted, and look-alike direct pass-cli calls are refused"
