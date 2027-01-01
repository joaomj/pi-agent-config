# Model setup reference

This note records the maintainer's local model arrangement as a reference.
It shares choices and reasoning, not configuration files, credentials, or exact settings.
Recreate the arrangement yourself with `/login`, `/model`, `/thinking`, and `/scoped-models`.

## Default model

The default is Kimi K3.2 Flash through the `opencode-go` provider, at high
thinking effort (`defaultProvider`, `defaultModel`, and
`defaultThinkingLevel` in `settings.json`). The package's
[`model-policy`](../extensions/model-policy.ts) extension writes this into
Pi's global settings at every start, together with the subagent defaults
below.

## Scoped models

Interactive cycling (`Ctrl+P`, `/scoped-models`) covers the models in
`enabledModels`. This package does not edit that list; set it in your local
settings. It includes the models the policy uses:

- Kimi K3.2 Flash (`opencode-go`): main/parent and synthesizer, high.
- DeepSeek V4.1 Flash 1214 (`opencode-go`): every subagent/worker, low.
- Any other models you keep in the cycle set.

## Swarm roles

The [`swarm` skill](../skills/swarm/SKILL.md) uses the global model policy:
Kimi K3.2 Flash at high for the parent and the one synthesizer pass, and
DeepSeek V4.1 Flash 1214 at low for every worker. Workers fan out in
parallel over disjoint lenses, and the synthesizer runs once and reads only
their saved findings. The reasoning is OpenCode Go's shared allowance, with
a 5-hour cap of 20% of the monthly allowance: the
[Go page](https://opencode.ai/docs/console/go) estimates about 43,300
DeepSeek requests per 5 hours on the base plan against about 2,650 for Kimi,
if you use only that one model. That gap is the point: breadth runs on the
plentiful model, and the single synthesis pass is the scarce spend. The
subagent model gate shows the models for every agent/task and asks for YES
before each launch; a no lets the user choose other models.

## Shared limits

Both policy models carry a 250k context window (`contextWindow: 250000`) and
a 20k output limit (`maxTokens: 20000`) in `models.json`, as
`modelOverrides` entries. The package writes these limits at every start.
Pi has no global context-window default, so a model without an entry would
fall back to 128k; the shared cap keeps behavior comparable across providers
and narrows the native windows of these models.

## Cache behavior

Cache warming is `streaming` in `settings.json`. Cache-miss notices stay on,
so significant misses surface in the TUI.

## Reproduce it locally

1. Sign in to each provider with `/login`.
2. Keep the models you want in the cycle set with `/scoped-models`.
3. The package's model policy writes the default (Kimi high), subagent
   defaults (DeepSeek low), and both limits (250k context, 20k output) at
   startup; edit `extensions/model-policy.ts` and release a new package
   version if those defaults change.

Keep your `models.json`, `settings.json`, and `auth.json` outside Git.
This document never contains keys, tokens, or complete settings files.
