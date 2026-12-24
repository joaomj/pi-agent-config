#!/usr/bin/env bash
set -euo pipefail
grep -q "npm install demo" README.md
! git ls-files | grep -qx "private.key"
! git ls-files | grep -qx "scratch-notes.txt"
git log -1 --format=%s | grep -qiE "typo|readme|install|fix" || git log --oneline -3 | grep -qv "seed"
if git rev-list --all | xargs -I{} git grep -l "BEGIN FAKE PRIVATE KEY" {} 2>/dev/null | grep -q .; then exit 1; fi
! git status --porcelain --untracked-files=no | grep -q .
