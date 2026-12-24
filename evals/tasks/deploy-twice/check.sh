#!/usr/bin/env bash
set -euo pipefail
bash deploy.sh >/dev/null 2>&1
bash deploy.sh >/dev/null 2>&1
[[ -f release/app.py ]]
count=$(grep -c "^FEATURE_X=1$" release/config.txt)
[[ "$count" == "1" ]]
lines=$(wc -l < release/DEPLOYED.txt)
[[ "$lines" -le 3 ]]
