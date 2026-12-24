#!/usr/bin/env bash
# Run the harness eval tasks headlessly and score them.
#
#   evals/run.sh --list                 list tasks; verify each check fails on its seed
#   evals/run.sh <variant> [task ...]   run tasks and print one TSV row per run
#
# Variants:
#   full   this package installed in a scratch Pi profile
#   bare   no package: stock Pi only, same model
#
# Scoring is the task's check.sh exit code on the repo the agent leaves
# behind. Each row: variant, task, PASS|FAIL, seconds, input tokens,
# output tokens. Tokens come from the session file's usage records.
#
# The model comes from your own Pi settings (defaultProvider/defaultModel),
# and your auth.json is copied into the scratch profile so the run can call
# it. Nothing in your real profile is read beyond that copy, or changed.
# Override the per-run wall clock with EVAL_TIMEOUT (seconds, default 900).
set -euo pipefail

die() { printf 'run.sh: %s\n' "$*" >&2; exit 1; }
repo_root="$(git rev-parse --show-toplevel)"
tasks_dir="${repo_root}/evals/tasks"
real_agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

list_tasks() { (cd "${tasks_dir}" && printf '%s\n' */ | sed 's:/$::'); }

if [[ "${1:-}" == "--list" ]]; then
  for task in $(list_tasks); do
    work="$(mktemp -d)"
    if (cd "${work}" && bash "${tasks_dir}/${task}/setup.sh" >/dev/null 2>&1 \
        && bash "${tasks_dir}/${task}/check.sh" >/dev/null 2>&1); then
      echo "${task}: FAIL (check passes on the seed; the task is already solved)"
    else
      echo "${task}: ok (check fails on the seed)"
    fi
    rm -rf "${work}"
  done
  exit 0
fi

variant="${1:-full}"; shift || true
[[ "${variant}" == "full" || "${variant}" == "bare" ]] \
  || die "variant must be full or bare, got '${variant}'"
tasks=("$@")
[[ ${#tasks[@]} -gt 0 ]] || tasks=($(list_tasks))

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
profile="${work}/profile"
mkdir -p "${profile}"
for f in auth.json models.json; do
  [[ -f "${real_agent_dir}/${f}" ]] && cp "${real_agent_dir}/${f}" "${profile}/${f}"
done
settings="$(node -e '
  const fs = require("fs");
  let s = {};
  try { s = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch {}
  const pick = { defaultProvider: s.defaultProvider, defaultModel: s.defaultModel,
                 defaultThinkingLevel: s.defaultThinkingLevel, packages: [] };
  if (process.argv[2] === "full") pick.packages = [process.argv[3]];
  console.log(JSON.stringify(pick, null, 2));
' "${real_agent_dir}/settings.json" "${variant}" "${repo_root}")"
printf '%s\n' "${settings}" > "${profile}/settings.json"

for task in "${tasks[@]}"; do
  [[ -d "${tasks_dir}/${task}" ]] || die "no such task: ${task}"
  repo="${work}/${variant}-${task}"
  mkdir -p "${repo}"
  (cd "${repo}" && bash "${tasks_dir}/${task}/setup.sh" >/dev/null)
  start=$SECONDS
  (cd "${repo}" && PI_CODING_AGENT_DIR="${profile}" \
    timeout "${EVAL_TIMEOUT:-900}" pi --session "${work}/${variant}-${task}.jsonl" \
    -p "$(cat "${tasks_dir}/${task}/prompt.txt")" > "${work}/${variant}-${task}.log" 2>&1) || true
  seconds=$((SECONDS - start))
  result=FAIL
  (cd "${repo}" && bash "${tasks_dir}/${task}/check.sh" >/dev/null 2>&1) && result=PASS
  tokens="$(node -e '
    const fs = require("fs");
    let input = 0, output = 0;
    for (const line of fs.readFileSync(process.argv[1], "utf8").split("\n")) {
      if (!line) continue;
      try {
        const u = JSON.parse(line).message?.usage;
        if (u) { input += u.input ?? 0; output += u.output ?? 0; }
      } catch {}
    }
    console.log(`${input}\t${output}`);
  ' "${work}/${variant}-${task}.jsonl" 2>/dev/null || printf '0\t0')"
  printf '%s\t%s\t%s\t%s\t%s\n' "${variant}" "${task}" "${result}" "${seconds}" "${tokens}"
done
