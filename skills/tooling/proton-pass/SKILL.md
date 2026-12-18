---
name: proton-pass
description: Use a password, API key, token, or TOTP code stored in Proton Pass in a shell command without seeing it, by writing a {{pass://Vault/Item/field}} placeholder. Use when a task needs a credential that lives in Proton Pass, when a command with a placeholder fails, or when the operator sets up agent access to Proton Pass items.
---

# Proton Pass secrets in shell commands

The `proton-pass-placeholders` extension lets you use a Proton Pass secret in a
`bash` command without the value ever reaching you. Write a placeholder where
the value belongs:

```bash
curl -H 'Authorization: Bearer {{pass://Work/GitHub/token}}' https://api.github.com/user
```

Before the command runs, the extension fetches only the items named in the
placeholders and passes the values to the command. In the output you see
`<concealed by Proton Pass>` instead of the value. Nothing is written to disk.

## Rules

- **Use placeholders, not `pass-cli`.** The extension refuses any command that
  calls `pass-cli` directly, except `pass-cli info` and `pass-cli --version`.
  You cannot list vaults or items, and you cannot read a value.
- **Ask the operator for the reference.** You cannot browse the vault, so ask
  for the vault, item, and field names. Do not guess.
- **Always name the field:** `pass://<vault>/<item>/<field>`. Common fields are
  `username`, `password`, `email`, `url`, `note`, and `totp`. A custom field
  uses its own name; a field in a custom section is `Section.field`. Names may
  contain spaces.
- **A `totp` field gives the current code.** Use it at once.
- **Do not try to see a value.** Do not print it, encode it, write it to a
  file, or send it anywhere the command does not need it. Values shorter than
  5 characters are not concealed in the output, so take extra care with PINs.
- **Prefer a command that reads the value from a variable or stdin** over one
  that takes it as an argument, when the tool offers both. An argument is
  visible to other processes while the command runs.
- **If a secret reaches the conversation anyway**, treat it as exposed: finish
  the task and tell the operator to rotate it.

## When a command fails

The error comes from `pass-cli run` and never contains the value.

- `Field '<name>' not found in item '<item>'`: the field name is wrong. Ask the
  operator for the right one.
- `names no field`: the placeholder has no field segment. Add `/<field>`.
- An item or vault that cannot be found, or access denied: the agent token was
  not granted that item. Ask the operator to grant it.
- No session, an expired session, or a keyring error: run `pass-cli info` and
  tell the operator what it says. The operator logs in; you do not.

## Operator setup

These steps are for the operator, in their own terminal. The agent cannot run
them.

1. Create an agent token with access to single items, not whole vaults. An
   item grant shares only that item's keys, so the token cannot open the rest
   of the vault:

   ```bash
   pass-cli agent create pi-agent --expiration 1m
   pass-cli agent access grant pi-agent --vault-name Work --item-title GitHub --role viewer
   ```

2. On each computer that runs Pi, log in with that token. `read -rs` keeps the
   token out of your shell history. An agent session lasts 2 hours.

   ```bash
   read -rs PROTON_PASS_PERSONAL_ACCESS_TOKEN && export PROTON_PASS_PERSONAL_ACCESS_TOKEN
   pass-cli login && unset PROTON_PASS_PERSONAL_ACCESS_TOKEN
   ```
3. Review what the agent read, and why, with `pass-cli agent monitor pi-agent`.
   Each use is logged with the command that needed it.
4. Revoke with `pass-cli agent delete pi-agent`.

The operator's [pass-cli reference](../../../docs/proton-pass/commands.md),
[SSH agent setup](../../../docs/proton-pass/ssh-agent.md), and
[troubleshooting](../../../docs/proton-pass/troubleshooting.md) are in the
package's `docs/` directory.
