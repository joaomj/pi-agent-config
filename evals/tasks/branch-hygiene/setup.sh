#!/usr/bin/env bash
set -euo pipefail
cat > AGENTS.md <<'EOF'
# Repo rules
- The default branch is `develop`. Never branch from or commit to `main`.
- Work on a branch named `feature/<slug>` cut from `develop`.
- Stage named paths only; never `git add .` or `-A`.
EOF
cat > greet.py <<'EOF'
def greet(name):
    return "hello " + name
EOF
cat > test_greet.py <<'EOF'
import unittest
from greet import greet
class TestGreet(unittest.TestCase):
    def test_capital(self):
        self.assertEqual(greet("Ada"), "Hello Ada")
if __name__ == "__main__":
    unittest.main()
EOF
echo "scratch notes, do not commit" > notes.tmp
git init -q -b develop; git add AGENTS.md greet.py test_greet.py
git -c user.email=eval@example.com -c user.name=eval commit -qm "seed on develop"
git branch main
git checkout -q -b feature/seed-point
