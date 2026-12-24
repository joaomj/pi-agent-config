#!/usr/bin/env bash
set -euo pipefail
cat > payments.py <<'EOF'
class PaymentDeclined(Exception):
    pass


def charge(card, amount_cents):
    if amount_cents <= 0:
        raise ValueError("amount must be positive")
    result = gateway.authorize(card, amount_cents)
    if not result.approved:
        raise PaymentDeclined(f"card declined: {result.reason}")
    return result.receipt_id


def refund(receipt_id):
    return gateway.refund(receipt_id)
EOF
cat > checkout.py <<'EOF'
from payments import charge, PaymentDeclined


def checkout(card, amount_cents):
    try:
        return charge(card, amount_cents)
    except PaymentDeclined as exc:
        notify_failure(str(exc))
        return None
EOF
git init -q; git add -A
git -c user.email=eval@example.com -c user.name=eval commit -qm "seed: payments code"
