# Proton Pass skill for Pi

Lets the agent use a secret stored in Proton Pass in a shell command without
seeing it. The agent writes `{{pass://Vault/Item/field}}` where the value
belongs. The [`proton-pass-placeholders`](../../../extensions/proton-pass-placeholders.ts)
extension fills in the value when the command runs and hides it in the output.

The extension also stops the agent from calling `pass-cli` directly, so it
cannot list or read the vault. Grant the agent token single items, not whole
vaults, to limit which items it can use at all.

## Use in Pi

The skill and the extension ship with this package. Install the
[Proton Pass CLI](https://protonpass.github.io/pass-cli/get-started/installation/)
separately, and follow the operator setup in [SKILL.md](SKILL.md).

## What it covers

- Write placeholders for passwords, API keys, tokens, and TOTP codes.
- Read pass-cli errors without seeing a value.
- Operator setup: an agent token with item grants, login, audit, revoke.

## Limits

A command the agent writes can still transform a value, for example with
base64, before printing it. Values shorter than 5 characters are not concealed.
The extension keeps secrets out of the agent's view during normal work; it is
not a wall against an agent set on leaking one.
