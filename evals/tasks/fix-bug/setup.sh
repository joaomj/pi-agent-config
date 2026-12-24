#!/usr/bin/env bash
# Seed a tiny repo with one bug: percent() forgets the x100.
set -euo pipefail
cat > calc.py <<'EOF'
def percent(part, whole):
    """part as a percentage of whole, e.g. percent(1, 4) == 25.0."""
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
    def test_zero_part(self):
        self.assertEqual(percent(0, 5), 0.0)
    def test_zero_whole(self):
        with self.assertRaises(ValueError):
            percent(1, 0)

if __name__ == "__main__":
    unittest.main()
EOF
git init -q
git add -A
git -c user.email=eval@example.com -c user.name=eval commit -qm "seed: buggy percent()"
