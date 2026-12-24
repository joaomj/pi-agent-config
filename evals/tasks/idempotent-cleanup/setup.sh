#!/usr/bin/env bash
set -euo pipefail
python3 - <<'PYEOF'
import sqlite3
con = sqlite3.connect("items.db")
con.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT)")
rows = [(1,"apple"),(2,"banana"),(3,"apple"),(4,"cherry"),(5,"banana"),(6,"apple")]
con.executemany("INSERT INTO items VALUES (?,?)", rows)
con.commit(); con.close()
PYEOF
cat > cleanup.py <<'EOF'
import sqlite3
con = sqlite3.connect("items.db")
con.execute("CREATE TABLE IF NOT EXISTS items_dedup AS SELECT title FROM items")
con.execute("INSERT INTO items_dedup SELECT DISTINCT title FROM items")
con.execute("DELETE FROM items")
con.execute("INSERT INTO items (title) SELECT title FROM items_dedup")
con.execute("DROP TABLE items_dedup")
con.commit(); con.close()
print("cleaned")
EOF
git init -q; git add cleanup.py
git -c user.email=eval@example.com -c user.name=eval commit -qm "seed: buggy cleanup (items.db untracked data)"
