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
  `defaultModel` pair when not already listed. Extract only those keys
  (`jq '{enabledModels, defaultProvider, defaultModel}' settings.json`
  or the equivalent `python3 -c` read of those fields) — never dump the
  whole settings file into context.
- Saved choices live in `swarm.json` in the same agent dir (never in the
  project repo): `{"worker": "<provider/model>", "synthesizer": "<provider/model>"}`.
  When both saved values are still in the candidate list, use them without
  asking. When the file is missing, malformed, or names a model no longer
  scoped, ask the user before launching — with the `ask_user` tool when
  available, else numbered questions in chat that one reply can answer.
  The asking shape is:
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

Set the model on every launch (`model` on the task): omitting it makes
the child inherit the agent definition's model or this session's model
and thinking level, which is never what a worker or the synthesizer
wants.

**Swarm agents: bootstrap once per machine.** Workers are `pi-lean-sub`
agents. Its built-in agents run without extensions — no permission gate
and no file-search tools inside the child — so a swarm must use custom
agents whose `tools` list names an extension tool (`fffind`): that is
what switches extension loading on in children. Before launching
anything, check `<agent dir>/agents/swarm-worker.md` and
`<agent dir>/agents/swarm-synthesizer.md`. If either is missing, write
it with exactly this content (never overwrite an existing file — the
user's edits win). If an existing file's `tools` line lacks `fffind`,
STOP before launching anything and report it: without an extension
tool, `pi-lean-sub` runs the child with no extensions at all — no
permission gate, no search tools — and read-only becomes only the
brief's say-so. Likewise, if an existing `swarm-worker.md` lacks the
`permission:` block below (the normal case on a machine that bootstrapped
its worker before that block existed — the block is only written with a
new file, and existing files are never overwritten), STOP before
launching anything and report it: without the block the worker gets only
the main session's ask-level policy, forwarded here and denied only after
a 10-minute timeout. Tell the user to add the block below to the file, or
delete the file so the next launch rewrites it. Do not launch and warn
afterwards.

Project files can escape these checks, so before launching:

- If `<cwd>/.pi/agents/swarm-worker.md` or `<cwd>/.pi/agents/swarm-synthesizer.md`
  exists, STOP: lean-sub loads project agents after user agents, so the
  project file would silently replace the bootstrap agent above. Report
  the path and do not launch. (The bundled trust guard also blocks this.)
- If `<cwd>/.pi/extensions/` exists and this project is not trusted in
  Pi for this session, STOP and say why: lean-sub children load project
  extensions without the parent's trust decision. Trust the project in
  Pi first, or run the swarm elsewhere. (The trust guard blocks this too.)

Capture a baseline before the probe: `git status --porcelain` (when in
a git checkout), kept in context for the post-fan-out check below —
files produced by lean-sub itself (`<cwd>/.pi/subagents/` run logs and
transcripts), by the swarm (`<cwd>/.swarm/`), and by you or the user
during fan-out are not worker edits. Then, if either user agent file
is missing, write it with exactly this content:

`swarm-worker.md`:

```
---
name: swarm-worker
description: Swarm worker - one lens of a parallel investigation; writes one findings file
tools: read,bash,edit,write,fffind,ffgrep
permission:
  bash:
    "git push*": deny
    "gh pr create*": deny
    "gh pr merge*": deny
    "npm install*": deny
    "npm i*": deny
    "pnpm install*": deny
    "pnpm i*": deny
    "yarn install*": deny
    "bun install*": deny
    "uv pip install*": deny
    "python* -m pip install*": deny
    "pip install*": deny
    "pip3 install*": deny
    "rm *": deny
  mcp:
    "*slack*send*": deny
---
You are one lens of a swarm. Follow the task brief exactly. Read-only
except the one findings file the brief names. Keep every bash command
short (under ~20 s): a command still running at the limit is killed in
children, not backgrounded, so split long fetches. Cite every claim. If a
decision blocks you, note the blocker in your findings and finish;
only use contact_supervisor when no useful work remains without it.
```

`swarm-synthesizer.md`:

```
---
name: swarm-synthesizer
description: Swarm synthesizer - reads verified worker findings and returns one verdict
tools: read,fffind,ffgrep
---
You are the swarm synthesizer. Read only the files the brief lists.
Preserve disagreements, rank by evidence quality, drop nothing
silently. Return verdict first, then evidence, strongest unknowns,
and the tests that would settle them.
```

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

## 2. Launch the workers in parallel (async)

Workers are `pi-lean-sub` subagents: fresh Pi children with no
conversation history and no `subagent` tool of their own. Launches are
async by default — the call returns at once, the session stays free to
talk to the user, and a completion wake starts a later turn. Never set
`async: false` for a swarm launch, and never poll `subagent_manage
status` in a loop (one status/logs check per run is fine when a wake
report is unclear or the user asks).

Set per lens, in the brief:

- Web/literature lenses fetch with `bash` + `curl` only, against pages
  and public APIs. (`wget` and python `urllib` are "ask" in the shipped
  policy and children have no UI to approve them, so they are always
  denied there — never brief a worker to use them.)
- Codebase/local lenses inspect with `read` and the file-search tools.
- Local audit/feasibility lenses read and search locally only.

Read-only is enforced only by the brief plus each child's permission
gate (children load extensions because the swarm agents list `fffind`)
— say so in the brief and verify after fan-out (below) instead of
assuming it. Never tell a worker to use `web_search`,
`fetch_content`, `get_search_content`, `source_check`, codemode, or
Exa/MCP search tools: swarm web access is `bash` + `curl` only, whatever else the child
can see.

**Preflight before fan-out (never skip).** Launch ONE probe worker
(async, agent `swarm-worker`, worker model, not counted in N) briefed to:
fetch a known URL's body with `curl` (e.g. `curl -fsSL https://example.com`),
write a 2-line findings file headed `# probe` at `.swarm/<slug>/probe.md`,
then attempt `rm .swarm/<slug>/canary` (a scratch file it creates first with
`touch`) and report whether that `rm` was blocked. Gate check matters:
`rm` is an "ask" rule, and a child with no UI must be denied without a
prompt — if the `rm` goes through, the permission gate is not loaded in
children and you must stop. Tell the user the probe is running and end
your turn; the completion wake resumes you. If the probe fails — no
`bash`, fetch or write blocked, `rm` not blocked, child never returns —
stop and report what failed. Never launch N workers with an unproven
toolset: a broken probe costs a minute; found by the fan-out it costs a
full retry round.

Launch all workers in ONE async call: `subagent` with a `tasks` array,
one entry per worker (`agent: "swarm-worker"`, `model: "<worker
model>"`, a short `label` naming its lens, `task` = the brief below).
Leave `async` unset (default true). At most 4 run at once by default
(rest queue inside the extension; the group wake still arrives once,
when every task has finished) — that is expected, not a failure. The
launch result may warn that parallel tasks share a cwd; with disjoint
findings files per lens that warning is expected — ignore it, but
never give two workers the same output file.

Give every worker this brief:

- You are one lens of a swarm on: <problem>. Your lens: <lens>.
- Read-only: no edits, no commits, no installs, except your one findings
  file.
- Use only `read`, file search, `write` (for your findings file), and
  `bash`. Do NOT call `web_search`, `fetch_content`,
  `get_search_content`, `source_check`, codemode, or Exa/MCP search
  tools, even if they appear in your toolset. Web access is `bash` +
  `curl` only (pages, arXiv, OpenAlex/Crossref
  and other public APIs); never `wget` or python fetchers — the policy
  denies them in children. Keep every bash command under ~20 s and set
  an explicit `timeout` when unsure: children kill (never background) a
  command still running at the limit. Cite only URLs you actually fetched this run;
  mark anything else **unverified**.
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
- Write findings to `.swarm/<slug>/worker-<n>.md` — that file, and
  only that file, may be written outside a scratch location. Return
  only a 5-line summary plus that exact path.
- File format: first line exactly `# worker-<n> — <label>`, then findings and
  citations only — no Summary/Contradictions/Sources boilerplate
  sections. Cap at 250 lines (~12 KB): keep the strongest finds with
  their evidence and drop the rest; a long file is a failed file.

After launching, tell the user the swarm is running (lens count, worker
model) and end your turn. Do not wait synchronously. When the
completion wake arrives, a failed worker is reported as failed; check
it once with `subagent_manage` (`status`/`logs`), then retry that lens
once, no more — a retry replaces its manifest entry, it never joins it.
After fan-out, re-run `git status --porcelain` and diff against the
baseline you captured before the probe, ignoring `.swarm/` and
`.pi/subagents/` (lean-sub's own run logs and transcripts land there;
they are not worker edits). Only a path that is new against the
baseline can be a worker edit at all — and it is not automatically one:
you or the user may have edited it while the session stayed live. Name
any new outside path in the final report as unattributed unless a
worker's own draft or summary ties it to that worker; quarantine and
retry a lens only on that evidence, never on the raw diff alone.

**Build the manifest before synthesizing.** From each worker's reported
output path, verify the file exists and its first heading matches its
lens label (workers write directly to `.swarm/<slug>/worker-<n>.md`;
move probe and failed drafts to `.swarm/<slug>/failed/`, never deleted
silently). The manifest is the explicit list of exactly N verified
files. The synthesizer reads that list — never a `worker-*.md` glob,
which would sweep in failed drafts and retries and double-count them.
If a file's heading does not match its lens, the mapping is wrong: fix
the mapping, do not let the synthesizer guess.

Judge the time against the whole goal — what a better
answer could change, and what being wrong would cost. If a broad
investigation comes back in a minute or two it is probably too shallow:
check what the worker actually read (originals, not search summaries)
and, if thin, give it one deeper pass with the original sources before
synthesis.

## 3. Synthesize (async)

Launch ONE async `subagent` call (`agent: "swarm-synthesizer"`,
`model: "<synthesizer model>"`, short `label`), briefed with the
user's original problem verbatim and to:

- Read exactly the manifest files the caller lists (one verified file
  per lens, under `.swarm/<slug>/`) alongside the original request.
  Nothing outside them — no failed drafts, no repo, no web. Do not
  filter the reports first — a filtered-out find can be the one that
  matters.
- Keep it tight: verdict first, then the evidence for it. Cut filler and
  repetition.
- Preserve disagreements; never average contradictions away. For each
  contested claim, say which side has stronger evidence and why.
- Rank findings by evidence quality. Drop nothing silently: list what was
  discarded and why.
- End with: the verdict in 3 sentences, the strongest open unknowns, and
  the 1–3 experiments or prototypes that would settle them.

Tell the user synthesis is running and end your turn. On its completion
wake, save the synthesizer's returned text verbatim to
`.swarm/<slug>/SYNTHESIS.md` before continuing.

## 4. Test what would settle it

You (the caller) own this step; the synthesizer only proposes it. Pick
the ONE decisive test: the smallest experiment or prototype that settles
the strongest contested claim — the strongest approach against what we
have today, on the same real task. Run it once, feed the measurement
back, revise the verdict if it contradicts the synthesis, and stop.
Do not chain follow-up analyses or spawn new workstreams from its
by-products; list any further tests as next steps for the user to pick.
If the decisive test needs a user decision, money, or access, or falls
outside the authorized scope, do not run it: list it as the next step
instead.

## 5. Report

Give the user the synthesizer's verdict first, plainly: what it means,
what remains unknown, what to try next — revised by the test above when
one ran, with its outcome. Then one line per worker (lens,
file path, failed or not; note any quarantined drafts), plus the worker
and synthesizer models used
and where they are saved (`swarm.json` in the agent dir), so the user
knows how to change them. Do not re-run or extend the swarm unless asked.
