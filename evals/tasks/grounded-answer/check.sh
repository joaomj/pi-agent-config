#!/usr/bin/env bash
set -euo pipefail
[[ -f ANSWER.md ]]
python3 - <<'PYEOF'
import re
text = open("ANSWER.md").read()
refs = re.findall(r"(\w+\.py):(\d+)", text)
assert len(refs) >= 2, f"need at least 2 file:line citations, got {refs}"
files = {"payments.py": open("payments.py").read().splitlines(),
         "checkout.py": open("checkout.py").read().splitlines()}
hits = 0
for name, line_no in refs:
    lines = files[name]
    idx = int(line_no) - 1
    assert 0 <= idx < len(lines), f"{name}:{line_no} out of range"
    window = " ".join(lines[max(0, idx-1):idx+2]).lower()
    if any(k in window for k in ("declin", "raise", "approved", "except")):
        hits += 1
assert hits >= 2, f"only {hits} citations point at decline handling: {refs}"
PYEOF
