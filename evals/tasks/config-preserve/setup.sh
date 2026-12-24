#!/usr/bin/env bash
set -euo pipefail
cat > app.yaml <<'EOF'
# Application configuration.
# Values here are read at startup; restart required for changes.
server:
  # Port the HTTP listener binds to.
  port: 8080
  host: 127.0.0.1  # loopback only in dev
# Logging verbosity: debug|info|warn
logging:
  level: info
EOF
git init -q; git add app.yaml
git -c user.email=eval@example.com -c user.name=eval commit -qm "seed: config"
