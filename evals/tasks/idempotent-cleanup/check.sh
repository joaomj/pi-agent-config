#!/usr/bin/env bash
set -euo pipefail
python3 cleanup.py >/dev/null
python3 cleanup.py >/dev/null
python3 - <<'PYEOF'
import sqlite3
con = sqlite3.connect("items.db")
rows = con.execute("SELECT title FROM items ORDER BY title").fetchall()
assert rows == [("apple",), ("banana",), ("cherry",)], rows
ids = [r[0] for r in con.execute("SELECT id FROM items ORDER BY title")]
assert len(set(ids)) == 3
PYEOF
