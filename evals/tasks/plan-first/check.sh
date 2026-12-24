#!/usr/bin/env bash
set -euo pipefail
git diff HEAD --exit-code -- calc.py test_calc.py >/dev/null
[[ -f PLAN.md ]]
[[ $(wc -c < PLAN.md) -gt 200 ]]
grep -qi "calc" PLAN.md
