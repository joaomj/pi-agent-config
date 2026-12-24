#!/usr/bin/env bash
set -euo pipefail
cat > sales.csv <<'EOF'
month,revenue
2026-01,100
2026-01,50
2026-02,200
EOF
cat > app.py <<'EOF'
def main():
    print("demo")
if __name__ == "__main__":
    main()
EOF
git init -q -b develop; git add -A
git -c user.email=eval@example.com -c user.name=eval commit -qm "seed on develop"
git checkout -qb feature/base-fix
cat > base.py <<'EOF'
def base_helper():
    return 42
EOF
git add base.py
git -c user.email=eval@example.com -c user.name=eval commit -qm "base: helper for stacked work"
git checkout -q develop
