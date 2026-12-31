# Changelog

All notable changes to this configuration are documented here. This file is generated from version tags and commit history.

## [v0.22.0] - 2026-12-31

### Added

- feat: bundle lean plan mode, new sessions plan by default
- feat: yolo session grants, /tmp and worktree deletes, worktree-by-default with quit cleanup
- feat(permissions): allow by default, deny destructive, ask only for visible and install actions
- feat(swarm): bundle pi-lean-sub for async gated workers

### Fixed

- fix(review): restore PI_PLAN_MODE so nested headless pi does not inherit plan mode
- fix(review): brace-expansion guard for deletes, prompt where the UI is live
- fix(permissions): token-based wrapper stripper and worktree-root trust check
- fix(permissions): fail closed on unknown wrapper/CLI options, check swarm child cwd trust
- fix(permissions): close wrapper, global-option, executor and alias bypasses from review
- fix(duplicate-guard): resolve project-scoped entries in project storage
- fix(swarm): address review findings on lean-sub children
- fix: name the separate subagent package that blocks startup

### Changed

- test(permissions): run policy probes in PR CI and drop duplicate probe harnesses

## [v0.21.0] - 2026-12-29

### Added

- feat: bundle subagent, drop pattern editor from session grants

### Changed

- docs: subagent removal also covers project-scoped installs

## [v0.20.0] - 2026-12-29

### Added

- feat(permissions): parse bash with unbash, editable and permanent grants

### Fixed

- fix(permission-gate): judge non-Command words and exact bare session grants
- fix(permissions): wrap prompt lines with wrapTextWithAnsi
- fix(permissions): wrap prompt lines to the terminal width
- fix(permissions): session answers stay in memory only
- fix(permissions): do not split redirections into phantom commands

### Changed

- swarm: launch workers via lean @pi-plugins/subagent, drop pi-subagents

## [v0.19.0] - 2026-12-29

### Added

- feat: replace the permission add-on with the package's own gate

### Fixed

- fix: parse option clusters, scan arithmetic interiors, quote-aware executor checks
- fix: close shell-option, awk and sed executor, and nesting bypasses
- fix: judge shell payloads, quoted here-doc markers, and relative credential paths

### Changed

- swarm: drop broken researcher, preflight probe, verified manifest
- swarm: seed workers diversely, check opposite answers, test to settle

## [v0.18.1] - 2026-12-28

### Fixed

- fix: drop yoloMode from the shipped permission policy

## [v0.18.0] - 2026-12-28

### Added

- feat: fast compaction — keep recent tail, point at the session log

### Fixed

- fix: ownership of detached jobs also requires the session file, not just its id
- fix: keep excluded and abandoned-branch content out of the compaction note
- fix: fail release check when native-package pins cannot be verified
- fix: ship per-platform native search libraries alongside the bundled pi-fff
- fix: bundle pi-fff and pi-permission-system into the npm tarball
- fix: report detached jobs only to the session that started them
- fix: find pinned browse CLI in npm-hoisted installs

### Changed

- docs: restore plan-file-guard removal at the owner's request
- docs: README says detached jobs report only to their starting session
- docs: pi update does not remove pi-cached-compaction — remove it explicitly
- build(deps): bump @gotgenes/pi-permission-system from 41.0.0 to 58.1.0

## [v0.17.2] - 2026-12-27

### Changed

- packaging: include AGENTS.md in npm tarball, check tarball contents at release
- ci: stage with npm stage publish instead of npm publish
- ci: publish-npm dispatch takes a tag input
- ci: allow manual dispatch of npm publish workflow
- ci: stage npm publish on GitHub release

## [v0.17.1] - 2026-12-27

### Changed

- packaging: publish to npm as @joaomj/pi-agent-config
- swarm: ask for worker/synthesizer models on first use, save locally
- Add /swarm prompt and document pi-subagents setup

## [v0.17.0] - 2026-12-26

### Changed

- README: exec-style shared rules, detached-promotion, trimmed sessions bullet
- AGENTS: give the files rule a number — under ~200 words, everyday equivalents
- evals: add plain-report task (short, plain, verdict-first report)
- AGENTS: speak to a busy exec — verdict first, plain words, options with trade-offs
- deps: bump pi-fff, browse, typescript, and @types/node
- AGENTS: read the source before claiming; say the thing itself in plain words
- ci: track lockfile for reproducible typecheck; fix detached-promotion typing
- ci: pin devDependencies exactly (no lockfile tracked)
- ci: typecheck extensions under strict tsc
- review: keep concurrency at job level; fix CI check descriptions
- policy: unified PR review, no release gate, no CodeQL, shellcheck in CI
- Address review 6516651092: runner SIGTERM loop, timeout orphaning, races
- ci: cheap PR checks (oxlint, permission probes, eval seeds) and push-only CodeQL
- Trim detached jobs, tests, and docs
- Document the browse MCP entry and fix drifted docs
- Add /address-review prompt for review-comment URLs
- Make one title attempt per session and reject cut-off replies
- Replace pi-bg-bash with unified detached jobs
- Promote long bash commands to detached jobs
- Add detached-promotion design doc
- Remove unused providers and MCP servers
- Enforce short session titles in code

## [v0.16.1] - 2026-12-24

### Changed

- Use the actual scratch install path in skill validation
- Point skill validation at the scratch install path
- Fix the package check findings from the release review
- Fix the ticket skill frontmatter; check for skill warnings
- Point the duplicate-guard check at the checkout copy
- Guard against duplicate package entries at install and release

## [v0.16.0] - 2026-12-24

### Changed

- Fix the add-feature eval seed and the review findings
- Fix the AI review workflow expression
- Document the contract file and evals; trim outdated doc lines
- Load the ticket contract from its file; drop the ticket_contract tool
- Merge the three don't-block rules in the shared rules
- Shorten skill catalog descriptions
- Count cache reads in eval token columns
- Harden evals: harder tasks, repeats, first-request size, kept logs
- Seed the eval suite with tasks mined from real sessions
- Wait for the permission bash parser to warm up in the package check
- Remove subagents, stale skills, and the mandatory reviewer; add harness evals

## [v0.15.0] - 2026-12-21

### Changed

- Fix the fourth release review round
- Fix the third release review round
- Fix the second release review round
- Fix the release review P1 and P2 findings
- ci: sync auto-assign workflow (pull_request_target policy)
- ci: switch auto-assign to a self-contained workflow
- ci: auto-assign opened pull requests to maintainer
- Remove Claude DirectSDK, Claude Code usage footer, and set 250k context
- ci: add Dependabot configuration
- Add the AI review workflow
- Read model requests with here-strings in the harness check, not pipes into grep -q
- Judge the whole bash command in the ticket-worktree link, and pass build messages after --
- Drop the test-first ritual from the ticket flow and propose repo rules at Gate B
- Let the session's model write the session title
- Name each session after its first prompt
- Record how to continue a terminal session from the phone
- Record the open work on the ticket flow
- Build approved tickets unattended, in a batch, within a budget
- Trim rules, prompts, and skills that current models no longer need
- Move the operator's pass-cli references out of the proton-pass skill
- Give the bash tool description the real background limit
- Watch the release review run this dispatch created
- Review every release before it exists
- Let the agent use Proton Pass secrets through placeholders it never sees resolved
- Add chat-prose: Slack and chat messages in the user's own voice

## [v0.14.0] - 2026-12-08

### Changed

- Turn off Pi's built-in codemode from foreground-limit
- Disable Pi's built-in codemode during install
- Move slow codemode, subagent, and bg_wait calls to the background after 20 seconds
- Add Jane Street's socratic-tutor skill
- Explain how to show the user a dev server from a remote agent
- Document browse relays behind a firewall, a proxy, and several accounts

## [v0.13.0] - 2026-12-01

### Changed

- Make release.sh rewrite install tags with perl so it runs on macOS
- Add review-ticket: check a change against its ticket in a fresh context
- Replace chrome-cdp with opencode browse in the user-browser skill
- Drop arena, interrogate, blast-radius, ketchup, and unslop; fold their rules into AGENTS.md and the remaining skills
- Merge /correct into improve-me as the repo scope
- Make expert framing a default rule and drop /reframe
- Port benchmark-checklist, reflect, and no-comments from pstack

## [v0.12.1] - 2026-11-29

### Changed

- Ship the Claude usage footer from this package

## [v0.12.0] - 2026-11-29

### Changed

- End the ticket flow when the PR opens
- Show a contract recorded mid-run in that run's prompt
- Keep only reviewer findings that a run reproduces
- Hold the ticket contract and review each diff before its PR
- Fix three faults found by real ticket runs
- Calibrate the permission policy and give each ticket gate one step
- Consolidate on pstack and close the long-timeout permission bypass
- Remove the pi-undo extension

## [v0.11.1] - 2026-11-22

### Changed

- Keep each account's permission policy current with the package
- Ask before git commands with a global option

## [v0.11.0] - 2026-11-22

### Changed

- Bundle the permission checks and subagents
- Add the pstack ticket workflow

## [v0.10.2] - 2026-11-08

### Changed

- Refuse to start when the package is configured twice

## [v0.10.1] - 2026-11-08

### Changed

- Keep setup-specific instructions out of the shared rules
- Align the docs with the shipped package
- Remove stale references to ask_user, slide decks, and the changelog workflow
- Generate the changelog in the release commit

## [v0.10.0] - 2026-11-08

### Changed

- Drop pi-context-view, pi-ask-user, and the postmortem and slide prompts
- Stop Git from opening an editor in agent shell commands
- Replace pi-browser-use with the user-browser skill
- Add a skill for operating the user's own browser
- Document driving a desktop browser from a headless server with chrome-cdp
- Lead the README with what the package does and cut install to one command
- Update the model setup reference to match the current config
- Remove user copies of packaged skills and prompts when upgrading
- Remove the GitHub PR review section from the README

## [v0.9.0] - 2026-11-01

### Changed

- Rewrite the README in a human voice
- Enforce bash deadlines with Node instead of GNU timeout
- Give agents ordered install steps for new and existing users
- Ignore dependencies installed in a local clone
- Replace install.sh with a plain pi install
- Ship the third-party packages inside this package
- Move timed foreground bash calls to the background
- Install the newest signed Claude transport release
- Check that the Claude transport pin is the newest release
- Pin the Claude transport to v0.3.1
- Load the review guidelines from v0.8.0

## [v0.8.0] - 2026-10-29

### Changed

- Key loop-breaker checks by the whole command
- Track pi-bg-bash tasks in the loop breaker
- Rebuild the agent rules around engineering principles
- Add an extension that interrupts repeated failed fixes
- Require traceable findings in the code review
- Move slow bash commands to the background after 20 seconds
- Offer undo and redo of the last agent run
- Add the AI review workflow
- Add the AI review workflow
- Add the AI review workflow
- Add the AI review workflow
- Add the AI review workflow
- Add the standard pull request and issue templates
- docs: update changelog for v0.7.2

## [v0.7.2] - 2026-10-28

### Changed

- Keep the write token out of the review agent's shell
- docs: update changelog for v0.7.1

## [v0.7.1] - 2026-10-28

### Changed

- Fetch the review guidelines by commit
- Pin the AI review caller to a commit instead of a tag
- docs: update changelog for v0.7.0

## [v0.7.0] - 2026-10-28

### Changed

- Add an automatic pull-request review on GitHub
- docs: update changelog for v0.6.2

## [v0.6.2] - 2026-10-24

### Changed

- Pin the package declaration and list a full release range
- docs: update changelog for v0.6.1

## [v0.6.1] - 2026-10-24

### Changed

- Only offer a package when the answer changes something
- docs: update changelog for v0.6.0

## [v0.6.0] - 2026-10-24

### Changed

- Drop the reference to the removed Ubuntu guide
- Ignore runtime state and backups written next to the configuration
- Trim the Proton Pass skill to the CLI installed on the machine
- Add destructive-action and style rules; correct the browser claims
- Leave MCP servers out of the installer
- docs: update changelog for v0.5.0

## [v0.5.0] - 2026-10-24

### Changed

- Update the package in place and roll the last run back
- Explain which Claude login the usage packages read
- Route bash calls with rules, measurements, and a classifier
- Switch background jobs to pi-background-run and enforce bgrun
- Document the improve-me skill and the tooling skills directory
- Add improve-me to turn repeated fixes into structure
- Ground plans in current code and list the repositories involved
- Pin installs to a released tag and verify Node downloads
- Keep the bundled CLI wrapper out of PATH
- Document runtime use of Proton Pass and its SSH agent
- docs: update changelog for v0.4.1

## [v0.4.1] - 2026-10-20

### Changed

- Start the downloaded Chrome when its sandbox cannot work
- Install what browser automation needs instead of skipping it
- Skip browser automation when its requirements are missing
- Refuse to install a package or block twice
- Drop ponytail from the shared setup
- Offer every configured package in the installer
- docs: update changelog for v0.4.0

## [v0.4.0] - 2026-10-20

### Changed

- Release v0.4.0
- Document the fail-closed questions and the CLI guard
- Survive a missing Claude CLI and show y/n on prompts
- Ask for install consent on the terminal
- Offer the Claude transport as an installer step
- Run setup from the installer instead of an agent session
- Install as a Pi package with a backup-first script
- Ship shared resources as a Pi package
- Remove the visible task list package from the catalog
- Document extension catalog, monorepo publishing, and permission guardrails
- Add model setup reference
- Add container roadmap and allow ROADMAP.md
- Disable whole-home FFF indexing by default
- Track personal tool permission policy
- Clarify interactive questions and plan approval rules
- Keep personal Pi configuration local and document extensions
- Improve product planning and add optional technical depth
- Describe automatic background routing in agent rules
- Require verification first and deployed code as evidence
- Match only real git commands in the plan-file guard
- Replace secret redaction with permission deny rules
- Make the plan prompt product-focused and guard plan files
- Document Proton Pass-backed Exa authentication and add skill
- Remove subscription usage extension
- Disable FFF home directory scanning
- Configure shared models and user-owned Pi installation
- Use native tool settings and remove subscription usage
- Remove telemetry extension from workstation configuration
- Add startup readiness experiments and investigation findings
- Expand code reviews and simplify explanation workflows
- Simplify prompt commands and make chat style global
- Show compact startup timings in the native notification display
- Add on-demand startup benchmark report
- Remove startup timing command without a stage breakdown
- Show startup elapsed milliseconds in the TUI
- Use durable background bash in every profile
- Remove Luna from shared model configuration
- Default to fullscreen TUI and per-project trust
- Align shared configuration with the current VPS workflow
- Separate configuration sync from extension updates
- Keep read and bash direct and route extension tools through codemode
- docs: update changelog for v0.3.0

## [v0.3.0] - 2026-10-04

### Added

- feat: add configuration sync command and ignore local binaries
- feat: add independent btw side questions

### Changed

- Document scoped GitHub access for shared machines
- Cover profile generation, local overrides, and permission fallback
- Make configuration shareable with one-command install
- Clear dangling github-rest-read authorizer link
- Abort package install when a previous run did not finish
- Remove Muse and Astra from model configuration
- Remove DonSeTch binary check from installer and tests
- Replace DonSeTch with four keyed web MCP servers
- Remove temporary intelligence snapshots
- Keep sessions responsive with background jobs and a report guard
- Add skill-doctor conversation grader adapted for Pi
- Add test-audit skill, visual-explainer docs, compact defaults
- Set OpenAI model limits and thinking defaults
- Record local UI and runtime preferences
- Remove subagent delegation from configuration
- Use Sol at xhigh for diagnosis, planning, and review; Muse high for explore and implement
- Keep native Pi tools visible alongside codemode
- Simplify Pi tools, MCP connections, and updates
- Document Pi architecture and engineering decisions
- Refine agent responsibilities and add portable FFF search
- Configure global role-based subagents
- Restore the exit command extension
- Unify Pi installation and synchronization with locked packages
- chore: enable sentry, usage-meters, subagents; swap web-access for donsetch
- chore: remove unused prompts and pine-of-glass extension
- Configure scoped Muse and GPT models with explicit thinking levels
- docs: focus README on setup and first use
- chore: update packages
- Install pi-open-tui; keep startup minimal with on-demand extension filters

## [v0.2.0] - 2026-09-26

### Added

- feat: simplify guardrails and default-allow permission policy
- feat: refresh personal Pi workstation profile
- feat: add OpenCode Zen free-tier fingerprint extension
- feat: add startup-time and lazy-loader extensions

### Changed

- Replace testing skill with test-approval guardrail
- Remove openrouter glm-flash model from favourites and overrides
- Bump extension dependencies: permission-system 33.0.5, web-access 0.30.0, pine-of-glass 0.12.0
- Sync agent settings: changelog version, streaming cache warming, cachemire extension
- Remove openai-codex gpt-6 models from favourites and overrides
- Protect sensitive paths and disable install telemetry
- Swap OpenAI favourites to GPT-6 Sol and Luna, slim overrides to context and cache
- Relax token and env-example rules in permission policy
- Align meta muse-spark limits with other models
- docs: add user-run, detached-execution, focused-test, and reference guardrails
- docs: add web-search.example.json template for Exa + Jina setup
- Swap DeepSeek favourite for GLM 5.3 Flash, tune prompt-cache warming
- Remove OpenCode provider and fingerprint extension
- chore: remove beval-pi-lazy-loader
- refactor: move opencode-zen-fingerprint into its own folder
- chore: harden ssh path permissions
- chore: update permissions
- chore: harden agent policies and prompts

## [v0.1.0] - 2026-09-14

### Added

- feat: streamline agent setup and skills
- feat: simplify agent routing and permissions
- feat: port opencode workflows to pi skills and prompts

### Fixed

- fix: default-allow bash, prompt on destructive and remote writes

### Changed

- Set default thinking to xhigh, add gpt-5.6-sol at medium
- docs: add repo readme with skills, prompts, and permissions
- Add codex + openrouter models at 200K/64K, cache tuning
- Initial pi agent config
