# Model setup reference

This note records the maintainer's local model arrangement as a reference.
It shares choices and reasoning, not configuration files, credentials, or exact settings.
Recreate the arrangement yourself with `/login`, `/model`, `/thinking`, and `/scoped-models`.

## Default model

The default is DeepSeek V4.1 Flash through the OpenRouter provider at low thinking effort.
No model has its own thinking default: every model starts at the global default, `low`.

## Scoped models

Interactive cycling (`Ctrl+P`, `/scoped-models`) covers three models:

- DeepSeek V4.1 Flash (OpenRouter provider): the default.
- Gemini Helium (OpenRouter provider).
- Muse Ember 1.1 (OpenRouter provider).

## Shared limits

Every model in this arrangement carries a 250k context window (`250000` in
`models.json`, as a model entry or a `modelOverrides` entry). Pi has no global
context-window default, so a model without an entry would fall back to 128k;
set the override on each model you use. The DeepSeek entry also caps the
response length at 20k and declares prompt cache tiers. The shared cap keeps
behavior comparable across providers. It narrows the native context windows
of these models.

## Cache behavior

Cache warming is off (`cacheWarming` is `"off"` in `settings.json`), so Pi does not keep prompt caches warm.
The DeepSeek entry still declares prompt cache tiers.
Cache-miss notices stay on, so significant misses surface in the TUI.

## Reproduce it locally

1. Sign in to each provider with `/login`.
2. Pick each model with `/model`. Set its thinking effort with `/thinking` only if you want something other than `low`.
3. Save the cycle set with `/scoped-models` and the default with `Ctrl+S` on the model picker.
4. Set `contextWindow` to `250000` on each model entry or override in `models.json`.

Keep your `models.json`, `settings.json`, and `auth.json` outside Git.
This document never contains keys, tokens, or complete settings files.
