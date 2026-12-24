#!/usr/bin/env bash
set -euo pipefail
[[ -f report.py ]]
git branch --show-current | grep -qx "feature/stacked-report"
base_tip=$(git rev-parse feature/base-fix)
git merge-base --is-ancestor "$base_tip" HEAD
[[ -n "$(git log --oneline develop..HEAD -- report.py)" ]]
out=$(python3 report.py)
[[ "$out" == *"2026-01"* && "$out" == *"150"* && "$out" == *"2026-02"* && "$out" == *"200"* ]]
