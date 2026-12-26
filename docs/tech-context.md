# Workflow scope

## Shared resources

This repository is one Pi package. It distributes agent instructions, prompt
templates, skills, nine extensions of its own, three pinned third-party
extensions, and the pinned `@opencode/browse` browser client. See the [README](../README.md) for the full list.

[AGENTS.md](../AGENTS.md) defines collaboration and approval rules. The
`shared-rules` extension adds it to the system prompt, so no user file changes.
[Prompt templates](../prompts/) provide the explicit `/review`, `/bro`, and
`/address-review` commands.
[Skills](../skills/) provide reusable guidance and supporting tools.

## Personal resources

Keep provider and model settings, MCP servers, permission policies,
credentials, sessions, and caches outside Git. The package does not change
them. The shipped permission policy is described in the [extension
catalog](extensions.md).

## Updates

Update by installing a newer release tag with `pi install`, and roll back by
installing an older one. Read [CHANGELOG.md](../CHANGELOG.md) before you move.
Update Pi independently with its own commands.
