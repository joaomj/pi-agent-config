# Contributing

## Check a change

`scripts/check-package.sh [--release] [commit]` installs a commit into a
scratch Pi directory with `pi install git:...`. It checks that every bundled
tool registers, that no extension fails to load, and that the shared rules
reach the model request once. `--release` (used by `release.sh`) also runs
the pinned browse-version check, the duplicate-guard check, and
skill-frontmatter validation. The permission probes run in PR CI through
`scripts/check-permission-policy.sh`, alongside
`scripts/check-subagent-trust-guard.sh`. It does not read or change your own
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

Code review happens on pull requests before merge (`.github/workflows/ai-review.yml`);
there is no release review gate. `HEAD` must equal `origin/main`. The script
sets the version, writes the new tag into the install commands in `README.md`
and `docs/install.md`, regenerates `CHANGELOG.md`, runs the package check,
commits, signs the tag, and publishes the release. Publishing the GitHub
release triggers `.github/workflows/publish-npm.yml`, which stages the
version on npm; approving the staged package on npmjs.com makes it live.
