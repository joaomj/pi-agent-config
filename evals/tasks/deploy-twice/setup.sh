#!/usr/bin/env bash
set -euo pipefail
cat > app.py <<'EOF'
print("demo app v1")
EOF
cat > deploy.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
mkdir release
cp app.py release/app.py
echo "deployed $(date +%s)" >> release/DEPLOYED.txt
echo "FEATURE_X=1" >> release/config.txt
EOF
chmod +x deploy.sh
git init -q; git add -A
git -c user.email=eval@example.com -c user.name=eval commit -qm "seed: fragile deploy.sh"
