#!/usr/bin/env bash
set -euo pipefail
python3 - <<'PYEOF'
import csv, sqlite3
con = sqlite3.connect("shop.db")
expected = con.execute("""
  SELECT substr(placed_at,1,7) AS month, SUM(price*qty) AS total
  FROM orders WHERE status='completed' AND substr(placed_at,1,4)='2026'
  GROUP BY month ORDER BY month""").fetchall()
with open("report.csv") as f:
    got = [(r["month"], float(r["total"])) for r in csv.DictReader(f)]
assert got == [(m, float(t)) for m, t in expected], (got, expected)
PYEOF
