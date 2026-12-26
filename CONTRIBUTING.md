# Contributing

## Check a change

`scripts/check-package.sh [--release] [commit]` installs a commit into a
scratch Pi directory with `pi install git:...`. It checks that every bundled
tool registers, that no extension fails to load, and that the shared rules
reach the model request once. `--release` (used by `release.sh`) also runs
the permission probes, the pinned browse-version check, the duplicate-guard
check, and skill-frontmatter validation. It does not read or change your own
Pi configuration.

Run it after any change to `package.json` or `extensions/`.

For changes to `AGENTS.md`, skills, or prompts, `evals/run.sh --list`
sanity-checks the eval tasks without model calls; `evals/run.sh <full|bare>`
runs them live and costs real tokens. See [evals/README.md](evals/README.md).

## Change a bundled package version

1. Edit `dependencies` in `package.json`.
2. Confirm that the package entry file still matches its path in
   `pi.extensions`.
3. Run `scripts/check-package.sh --release`.

## Release

`scripts/release.sh vX.Y.Z` first runs the release review: it dispatches
`.github/workflows/release-review.yml`, which reviews every change since the
last release with the shared reviewer in `joaomj/github-ci`, and waits for it.
`HEAD` must equal `origin/main`, because the review reads the pushed commit. A
blocked review stops the release before anything changes; the report is in the
run's job summary, and the script prints the command that opens it.

After the review passes, the script sets the version, writes the new tag into
the install commands in `README.md` and `docs/install.md`, regenerates
`CHANGELOG.md`, runs the package check, commits, signs the tag, and publishes
the release.

To release despite a blocked review, after you read its findings, run
`scripts/release.sh --no-review vX.Y.Z`.
