# Model setup reference

This note records the maintainer's local model arrangement as a reference.
It shares choices and reasoning, not configuration files, credentials, or exact settings.
Recreate the arrangement yourself with `/login`, `/model`, `/thinking`, and `/scoped-models`.

## Default model

The default is Muse Ember 1.1 through the `opencode-go` provider, at xhigh
thinking effort (`defaultProvider`, `defaultModel`, and
`defaultThinkingLevel` in `settings.json`). The package's
[`model-policy`](../extensions/model-policy.ts) extension writes this into
Pi's global settings at every start, together with the subagent defaults
below.

## Scoped models

Interactive cycling (`Ctrl+P`, `/scoped-models`) covers the models in
`enabledModels`. This package does not edit that list; set it in your local
settings. It includes the model the policy uses:

- Muse Ember 1.1 (`opencode-go`): main/parent and synthesizer, xhigh;
  every subagent/worker, medium.
- Any other models you keep in the cycle set, for example Kimi K3.2 Flash
  (`opencode-go`) held back as a deliberate escalation pick, launched
  explicitly at a higher grade when a decisive verdict needs it.

## Swarm roles

The [`swarm` skill](../skills/swarm/SKILL.md) uses the global model policy:
Muse Ember 1.1 at xhigh for the parent and the one synthesizer pass, and
the same model at medium for every worker. Workers fan out in parallel over
disjoint lenses, and the synthesizer runs once and reads only their saved
findings. The reasoning is OpenCode Go's shared allowance on the $10 plan,
with a 5-hour cap of 20% of the monthly allowance: the
[Go page](https://opencode.ai/docs/console/go) estimates about 41,200 Muse
requests per 5 hours against about 2,650 for Kimi K3.2 Flash and 43,300 for
DeepSeek V4.1 Flash, if you use only that one model. Request counts alone
mislead, so the picks follow Artificial Analysis scores per output token and
per minute instead: Muse high scores 34 using 84k output tokens in 4.7
minutes, DeepSeek low scores 35 using 188k in 13.6 minutes, and Kimi high
scores 39 using 139k in 15.4 minutes on a $15 allowance where Muse has $60.
Muse at medium therefore buys the most worker tasks per token spent, xhigh
(36) is one point below Muse max (37) for about 11% less burn, and Kimi max
(44) is kept only as a rare escalation for a decisive verdict. Go offers
Kimi only at low, high, and max — there is no xhigh between high and max on
the subscription. Launches are never put to the user: `model-policy` stamps each launch with
its resolved model silently, and hard-blocks any non-synthesizer launch
that resolves to the session's own model and thinking level, with a
relaunch instruction naming a different model or thinking level.

## Shared limits

The policy model carries a 250k context window (`contextWindow: 250000`) and
a 20k output limit (`maxTokens: 20000`) in `models.json`, as a
`modelOverrides` entry. The package writes these limits at every start.
Pi has no global context-window default, so a model without an entry would
fall back to 128k; the shared cap keeps behavior comparable across providers
and narrows the native window of the model.

## Cache behavior

Cache warming is `streaming` in `settings.json`. Cache-miss notices stay on,
so significant misses surface in the TUI.

## Reproduce it locally

1. Sign in to each provider with `/login`.
2. Keep the models you want in the cycle set with `/scoped-models`.
3. The package's model policy writes the default (Muse xhigh), subagent
   defaults (Muse medium), and both limits (250k context, 20k output) at
   startup; edit `extensions/model-policy.ts` and release a new package
   version if those defaults change.

Keep your `models.json`, `settings.json`, and `auth.json` outside Git.
This document never contains keys, tokens, or complete settings files.
