---
description: Fan a hard problem out to parallel workers, then synthesize their findings (models asked once, saved locally)
argument-hint: "<hard problem> [workers=N]"
---

Run a swarm on this problem: $ARGUMENTS

Parse an optional `workers=N` (default 8, max 24). The rest is the problem.

**Models: ask once, remember locally.** This prompt hardcodes no model —
model sets differ per machine and per user. Resolve two roles before
launching anything:

- Candidates are the user's scoped models: `enabledModels` in the Pi
  user settings (`settings.json` in the agent dir — `~/.pi/agent`, or
  `$PI_CODING_AGENT_DIR` when set), plus the `defaultProvider`/
  `defaultModel` pair when not already listed.
- Saved choices live in `swarm.json` in the same agent dir (never in the
  project repo): `{"worker": "<provider/model>", "synthesizer": "<provider/model>"}`.
  When both saved values are still in the candidate list, use them without
  asking. When the file is missing, malformed, or names a model no longer
  scoped, ask the user before launching — with the `ask_user` tool when
  available, else numbered questions in chat that one reply can answer:
  1. Worker model (runs many times in parallel, so usually the cheapest or
     fastest scoped model). 2. Synthesizer model (runs once, reads every
     finding, so usually the strongest scoped model, often the session
     model). Offer the candidate list as the options; the user may instead
     name any other `provider/model` they have signed in to.
- When there is no scoped list, ask the user to name both models as
  `provider/model` (they can copy them from the `/model` picker).
- Save the validated choices to `swarm.json` for the next run. To change
  them later, the user edits or deletes that file. Never fall back to a
  hardcoded model, and never silently inherit this session's model for
  the workers.

Set the model per launch (`model` on each task, or the top-level `model`
for one child); do not rely on agent defaults, which inherit this
session's model.

## 1. Split into disjoint lenses

Break the problem into N lenses no two workers share. Good lenses: opposing
hypotheses, different source types (papers/specs, docs, prior art, this
codebase per subsystem), failure modes, costs and risks, "what would change
the answer". Write each lens as one sentence naming what to look at and
what would count as a useful find.

If the problem turns out to be small or well-defined, say so and answer
directly instead of launching a swarm.

## 2. Launch the workers in parallel

List the available agents first (`subagent_agents`) and pick per lens:
`researcher` for web/literature lenses, `scout` for codebase lenses (fall
back to `delegate` when a picked agent is unavailable). Launch all workers
in ONE parallel call (`tasks` array), each with
`model: "<worker model>"`, `concurrency` set to N, and a
label naming its lens. If the extension caps tasks per call, run the rest
immediately in follow-up batches — same lenses, same model.

Give every worker this brief:

- You are one lens of a swarm on: <problem>. Your lens: <lens>.
- Read-only: no edits, no commits, no installs.
- Hunt for anything possibly useful, including niche papers, specs,
  forgotten blog posts, and contradicting evidence. Quote or cite every
  claim (URL, `file:line`, or document + section). Label each find
  **evidence** or **speculation**.
- Write raw findings to `.swarm/<slug>/worker-<n>.md` and return only a
  5-line summary plus that path. Keep the file focused: findings and
  citations, no filler.

Wait for every worker. A failed worker is reported as failed; retry it
once, no more.

## 3. Synthesize

Launch ONE child (`oracle`) with `model: "<synthesizer model>"`,
fresh context, read-only, briefed to:

- Read every `.swarm/<slug>/worker-*.md` file. Nothing outside them.
- Keep it tight: verdict first, then the evidence for it. Cut filler and
  repetition.
- Preserve disagreements; never average contradictions away. For each
  contested claim, say which side has stronger evidence and why.
- Rank findings by evidence quality. Drop nothing silently: list what was
  discarded and why.
- End with: the verdict in 3 sentences, the strongest open unknowns, and
  the 1–3 experiments or prototypes that would settle them.

## 4. Report

Give the user the synthesizer's verdict first, plainly: what it means,
what remains unknown, what to try next. Then one line per worker (lens,
file path, failed or not), plus the worker and synthesizer models used
and where they are saved (`swarm.json` in the agent dir), so the user
knows how to change them. Do not re-run or extend the swarm unless asked.
