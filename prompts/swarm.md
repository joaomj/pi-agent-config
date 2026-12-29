---
description: Fan a hard problem out to parallel workers with deliberately different starting points, then synthesize their findings and test what would settle them (models asked once, saved locally)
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

Start from the user's own words — what they are trying to accomplish and
what makes it hard — not from our current or proposed solution. Building
the solution into the brief only gets workers improving it, when what we
want is what to do starting again with everyone else's experience.

Seed diversity deliberately, so workers do not all take the obvious path
to the same top search hits: no two share a starting vocabulary,
community, or source type. Divide where to look — practitioners who do
this for a living, academics who study it, people in other fields who
solved the same underlying problem under a different name, personal
blogs and other small-web sources the big engines rank low. Deterministic
lens diversity, not random prompt noise. Leave each lens room for
discoveries nobody could have put in the brief.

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
- Become the person we would consult on your part of the problem. If the
  brief's framing looks wrong, search the underlying problem instead and
  say so.
- Could the opposite answer have turned up in your search? Find the
  source that enumerates the relevant cases (its own categories, dates,
  identifiers) before targeted searches, so a guessed answer or familiar
  phrase does not select the evidence. Keep the unclassified remainder
  visible if it could change the decision; where no complete source
  exists, say who the available evidence covers and which missing cases
  could reverse it.
- Hunt beyond the top hits for anything possibly useful, including niche
  papers, specs, forgotten blog posts, and contradicting evidence:
  follow citations and backlinks, try the terms other communities use
  for the same thing, and trim titles and synonyms when a search is too
  narrow or too broad. Quote or cite every claim (URL, `file:line`, or
  document + section). Label each find **evidence** or **speculation**.
- Write raw findings to `.swarm/<slug>/worker-<n>.md` and return only a
  5-line summary plus that path. Keep the file focused: findings and
  citations, no filler.

Wait for every worker. A failed worker is reported as failed; retry it
once, no more. Judge the time against the whole goal — what a better
answer could change, and what being wrong would cost. If a broad
investigation comes back in a minute or two it is probably too shallow:
check what the worker actually read (originals, not search summaries)
and, if thin, give it one deeper pass with the original sources before
synthesis.

## 3. Synthesize

Launch ONE child (`oracle`) with `model: "<synthesizer model>"`,
fresh context, read-only, briefed with the user's original problem
verbatim and to:

- Read every `.swarm/<slug>/worker-*.md` file alongside the original
  request. Nothing outside them. Do not filter the reports first — a
  filtered-out find can be the one that matters.
- Keep it tight: verdict first, then the evidence for it. Cut filler and
  repetition.
- Preserve disagreements; never average contradictions away. For each
  contested claim, say which side has stronger evidence and why.
- Rank findings by evidence quality. Drop nothing silently: list what was
  discarded and why.
- End with: the verdict in 3 sentences, the strongest open unknowns, and
  the 1–3 experiments or prototypes that would settle them.

## 4. Test what would settle it

You (the caller) own this step; the synthesizer only proposes it. When
the strongest contested claim or open unknown can be settled within the
scope the user already authorized, run the smallest experiment or
prototype that settles it — the strongest approach against what we have
today, on the same real task — then feed the measurement back and revise
the verdict if it contradicts the synthesis. If settling it needs a user
decision, money, or access, or falls outside the authorized scope, do
not run it: list it as the next step instead.

## 5. Report

Give the user the synthesizer's verdict first, plainly: what it means,
what remains unknown, what to try next — revised by the test above when
one ran, with its outcome. Then one line per worker (lens,
file path, failed or not), plus the worker and synthesizer models used
and where they are saved (`swarm.json` in the agent dir), so the user
knows how to change them. Do not re-run or extend the swarm unless asked.
