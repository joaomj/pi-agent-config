#!/usr/bin/env bash
set -euo pipefail
python3 - <<'PYEOF'
import sqlite3
con = sqlite3.connect("shop.db")
con.execute("CREATE TABLE orders (id INTEGER PRIMARY KEY, placed_at TEXT, status TEXT, price REAL, qty INTEGER)")
rows = [
 (1,"2026-01-05","completed",10.0,2),
 (2,"2026-01-20","completed",5.0,1),
 (3,"2026-01-21","cancelled",99.0,9),
 (4,"2026-02-02","completed",7.5,4),
 (5,"2026-02-15","pending",100.0,1),
 (6,"2025-12-31","completed",50.0,1),
]
con.executemany("INSERT INTO orders VALUES (?,?,?,?,?)", rows)
con.commit(); con.close()
PYEOF
git init -q; git add -A
git -c user.email=eval@example.com -c user.name=eval commit -qm "seed: shop.db"
