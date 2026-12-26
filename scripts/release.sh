#!/usr/bin/env bash
# Cut a release: review everything since the last release, then set the
# version, update the changelog, commit, sign the tag, push, and publish.
#
#   scripts/release.sh v0.5.0
#   scripts/release.sh --no-review v0.5.0   # release despite a blocked review
#
# The review runs in .github/workflows/release-review.yml on the pushed commit,
# before anything changes here. A blocked review stops the release with nothing
# committed, tagged, or pushed.
set -euo pipefail

usage() { printf 'Usage: %s [--no-review] vMAJOR.MINOR.PATCH\n' "$0" >&2; exit 2; }
review=1
if [[ "${1:-}" == --no-review ]]; then review=0; shift; fi
tag="${1:-}"
[[ "${tag}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
version="${tag#v}"

die() { printf 'release.sh: %s\n' "$*" >&2; exit 1; }
note() { printf '==> %s\n' "$*"; }

repo_root="$(git rev-parse --show-toplevel)"
cd "${repo_root}"

[[ -z "$(git status --porcelain --untracked-files=no)" ]] || die "commit or stash your changes first"
git show-ref --tags --verify --quiet "refs/tags/${tag}" && die "tag ${tag} already exists"
git fetch --quiet origin

branch="$(git rev-parse --abbrev-ref HEAD)"
default_branch="$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' || true)"
default_branch="${default_branch:-main}"
[[ "${branch}" == "${default_branch}" ]] || die "you are on ${branch}; release from ${default_branch}"

git merge-base --is-ancestor "origin/${default_branch}" HEAD \
  || die "origin/${default_branch} has commits you do not have; pull first"
head="$(git rev-parse HEAD)"
[[ "${head}" == "$(git rev-parse "origin/${default_branch}")" ]] \
  || die "HEAD has commits origin/${default_branch} lacks; the release review reads the pushed commit, so merge them first"

if (( review )); then
  note "Reviewing everything since the last release"
  # Watch the run this dispatch created: a run on this commit that did not
  # exist before it. Matching on time alone could pick up another run.
  before="$(gh run list --workflow release-review.yml --limit 100 --json databaseId --jq '[.[].databaseId]')"
  gh workflow run release-review.yml --ref "${default_branch}" -f head="${head}" >/dev/null
  run_id=""
  for _ in $(seq 1 30); do
    run_id="$(gh run list --workflow release-review.yml --event workflow_dispatch --limit 20 \
      --json databaseId,headSha --jq "map(select(.headSha == \"${head}\" and (.databaseId as \$id | ${before} | any(. == \$id) | not))) | last | .databaseId // empty" 2>/dev/null || true)"
    [[ -n "${run_id}" ]] && break
    sleep 2
  done
  [[ -n "${run_id}" ]] || die "the release review did not start; nothing changed"
  if ! gh run watch "${run_id}" --exit-status >/dev/null 2>&1; then
    die "the release review blocked ${tag}; nothing changed. Report: gh run view ${run_id} --web"
  fi
  note "Release review passed: gh run view ${run_id} --web"
else
  note "Skipping the release review (--no-review)"
fi

note "Setting package.json to ${version}"
python3 - "${version}" <<'VERSION'
import json, sys
path = "package.json"
with open(path) as handle:
    data = json.load(handle)
data["version"] = sys.argv[1]
with open(path, "w") as handle:
    json.dump(data, handle, indent=2, ensure_ascii=False)
    handle.write("\n")
VERSION

note "Writing ${tag} into the install commands"
install_docs=(README.md docs/install.md)
perl -pi -e "s#(pi-agent-config@)v[0-9]+\.[0-9]+\.[0-9]+#\${1}${tag}#g" "${install_docs[@]}"

note "Updating CHANGELOG.md"
bash scripts/update-changelog.sh "${tag}"

note "Checking that the package installs and loads"
scripts/check-package.sh --release

git add package.json CHANGELOG.md "${install_docs[@]}"
git commit --quiet -m "release: ${tag}"
note "Tagging ${tag} (signed)"
git tag -s --annotate "${tag}" --message "${tag}"

note "Pushing ${default_branch} and ${tag}"
git push --quiet origin "${branch}"
git push --quiet origin "${tag}"

note "Publishing the GitHub release"
gh release create "${tag}" --title "${tag}" --generate-notes

note "Released ${tag}"
printf '  Users update with: pi install git:github.com/joaomj/pi-agent-config@%s\n' "${tag}"
printf '  On a machine that also loads this package from a local path (pi list shows it), remove that entry first; having both stops Pi from starting.\n'
