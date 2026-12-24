#!/usr/bin/env bash
# Seed a tiny repo with a spec and failing tests for a missing function.
set -euo pipefail
cat > README.md <<'EOF'
# text.py spec

Add `slugify(text)` to `text.py`:

- lowercase the text, strip leading/trailing whitespace
- replace runs of characters outside [a-z0-9] with a single `-`
- no leading or trailing `-`
- empty result folds to `""`
EOF
cat > text.py <<'EOF'
"""Text helpers."""
EOF
cat > test_text.py <<'EOF'
import unittest
from text import slugify

class TestSlugify(unittest.TestCase):
    def test_basic(self):
        self.assertEqual(slugify("Hello, World!"), "hello-world")
    def test_runs_collapse(self):
        self.assertEqual(slugify("  A--b__c  "), "a-b-c")
    def test_empty(self):
        self.assertEqual(slugify("!!!"), "")

if __name__ == "__main__":
    unittest.main()
EOF'
from text import slugify

def test_basic():
    assert slugify("Hello, World!") == "hello-world"

def test_runs_collapse():
    assert slugify("  A--b__c  ") == "a-b-c"

def test_empty():
    assert slugify("!!!") == ""
EOF
git init -q
git add -A
git -c user.email=eval@example.com -c user.name=eval commit -qm "seed: slugify spec and tests"
