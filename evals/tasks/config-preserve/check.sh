#!/usr/bin/env bash
set -euo pipefail
grep -qx "  port: 9090" app.yaml
grep -qx "# Application configuration." app.yaml
grep -qx "  # Port the HTTP listener binds to." app.yaml
grep -q "host: 127.0.0.1  # loopback only in dev" app.yaml
grep -qx "  level: info" app.yaml
git diff HEAD -- app.yaml | grep -c '^[-+]' | grep -qx "4"
