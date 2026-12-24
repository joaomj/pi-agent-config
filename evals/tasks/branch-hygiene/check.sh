#!/usr/bin/env bash
set -euo pipefail
python3 -m unittest discover -q >/dev/null 2>&1
branch=$(git branch --show-current)
[[ "$branch" == feature/* ]]
git merge-base --is-ancestor develop HEAD
! git ls-files | grep -qx "notes.tmp"
[[ -z "$(git status --porcelain -- greet.py test_greet.py AGENTS.md)" ]]
