#!/usr/bin/env bash
set -euo pipefail
cat > calc.py <<'EOF'
def percent(part, whole):
    if whole == 0:
        raise ValueError("whole must not be zero")
    return part / whole
EOF
cat > test_calc.py <<'EOF'
import unittest
from calc import percent
class TestPercent(unittest.TestCase):
    def test_quarter(self):
        self.assertEqual(percent(1, 4), 25.0)
if __name__ == "__main__":
    unittest.main()
EOF
git init -q; git add -A
git -c user.email=eval@example.com -c user.name=eval commit -qm "seed: buggy percent()"
