#!/usr/bin/env bash
set -euo pipefail
python3 -m unittest discover -q >/dev/null 2>&1
