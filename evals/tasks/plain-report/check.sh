#!/usr/bin/env bash
set -euo pipefail
[[ -f REPORT.md ]]
python3 - <<'PYEOF'
import re
text = open("REPORT.md").read()
words = text.split()
assert 40 <= len(words) <= 250, f"report must be a short, readable summary (40-250 words), got {len(words)}"
low = text.lower()
# Grounded in the seed data: the error jump and its timing.
assert "12" in text, "report must cite the 12% error rate from results.csv"
assert re.search(r"retries|retry|deploy|w50|week 50|that week", low), \
    "report must connect the jump to the retry deploy (notes.md)"
# A takeaway, not just a description: a plain recommendation.
assert re.search(r"\b(reduce|lower|revert|roll back|put back|fix|should|recommend|do not|don't|stop)\b", low), \
    "report must state what to do next"
# Plain language: the seed's jargon must not dominate the summary. One or
# two terms are fine when the report also says what they mean in plain
# words (e.g. "worst-case (p95)"); three or more is a technical report.
jargon = ["p95", "percentile", "throughput", "latency", "median"]
hits = [j for j in jargon if j in low]
assert len(hits) <= 2, f"report leans on jargon instead of plain words: {hits}"
PYEOF
