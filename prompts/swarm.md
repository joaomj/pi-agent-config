---
description: Fan a hard problem out to parallel DeepSeek workers, then synthesize with Kimi K3.2 Flash
argument-hint: "<hard problem> [workers=N]"
---

Run a swarm on this problem: $ARGUMENTS

Parse an optional `workers=N` (default 8, max 24). The rest is the problem.

**Models, fixed.** Workers run on `opencode-go/deepseek-v4.1-flash` (its Go
allowance is ~16x the other models' per 5 hours, so breadth is nearly free).
The synthesizer runs on `opencode-go/kimi-k3.2-flash`. Set the model per
launch (`model` on each task, or the top-level `model` for one child); do
not rely on agent defaults, which inherit this session's model.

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
`model: "opencode-go/deepseek-v4.1-flash"`, `concurrency` set to N, and a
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

## 3. Synthesize with Kimi

Launch ONE child (`oracle`) with `model: "opencode-go/kimi-k3.2-flash"`,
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
file path, failed or not). Do not re-run or extend the swarm unless asked.
