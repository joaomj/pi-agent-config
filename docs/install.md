# Install and upgrade

These steps are written for a coding agent. Tell your agent to follow them. It
checks the result of each step before it continues, and asks you where a
decision is needed.

Requirements: Pi 1.4.0 or later, Node.js 22.19 or later, Git, and network
access to GitHub and npm.

## Choose the path

```bash
pi list
```

- If the output names `npm:@joaomj/pi-agent-config`, follow
  [Upgrade the installed package](#upgrade-the-installed-package), whatever
  else is listed alongside it (for example `@pi-plugins/subagent` or
  `pi-cached-compaction`); other packages do not change the path.
- If the output names `pi-agent-config`, or any of `pi-bg-bash`,
  `@ff-labs/pi-fff`, `@ahm3tj4f/pi-undo`, `@joaomj/pi-claude-usage`,
  `@gotgenes/pi-permission-system` as a separate entry, follow
  [Upgrade from an older version](#upgrade-from-an-older-version).
- Otherwise, follow [New install](#new-install).

Use only one path. Pi does not start when two copies of one extension register
the same tool.

## Remove `pi-cached-compaction` (every path)

On every path below — new install, upgrade, or upgrade from an older
version — first check whether `pi list` shows `pi-cached-compaction`
anywhere, under either User packages or Project packages:

```bash
pi remove npm:pi-cached-compaction
```

If it is listed under Project packages, the command above does not touch
the project entry; remove that one too:

```bash
pi remove -l npm:pi-cached-compaction
```

Then run `pi list` again and continue only when no `pi-cached-compaction`
remains in either list. This package's `fast-compaction` replaces it (see
[Fast compaction](extensions.md#fast-compaction)): two compaction handlers
must not run together, and `pi update --extensions` never removes a
separately listed package, so an upgrade alone leaves it running.

## Upgrade the installed package

For a machine that already has `npm:@joaomj/pi-agent-config`:

1. Remove `pi-cached-compaction` as above, in
   [Remove `pi-cached-compaction` (every path)](#remove-pi-cached-compaction-every-path),
   and check `pi list` shows none left: `pi update --extensions` will
   **not** remove it for you, and its handler would run alongside this
   package's `fast-compaction`. Removing it also drops its entry from your
   settings; delete a leftover `"cachedCompaction"` settings key by hand
   if one remains. Delete the old local extensions
   `~/.pi/agent/extensions/exit.ts`, `~/.pi/agent/extensions/plan-file-guard.ts`,
   and `~/.pi/agent/extensions/startup-time.ts.disabled` if they exist; none
   is shipped any more, and the last one is not even loaded. (The permission
   policy is not the same protection as `plan-file-guard.ts` — see
   [Fast compaction](extensions.md#fast-compaction).) Also remove
   `npm:@pi-plugins/subagent`, `npm:pi-lean-sub`, or `npm:pi-subagents` if
   `pi list` shows any of them as a separate entry, under either User
   packages or Project packages: this package bundles `pi-lean-sub`, and
   `pi update --extensions` will not remove a separate copy, so two
   registrations of the `subagent` tool would stop Pi from starting. The
   plain form removes the user entry; for a project entry also run the
   matching `pi remove -l <source>`, then check `pi list` shows none
   left before updating. (If one is still listed at startup, the
   package's duplicate guard stops Pi naming the entry and this removal
   command instead of Pi's tool-conflict error.) Do the same for
   `npm:pi-plan-mode-lean` and its upstream `npm:@narumitw/pi-plan-mode`
   if either is listed separately, under User or Project packages: this
   package bundles the lean wrapper now (see
   [Plan mode](extensions.md#plan-mode)), and a separate copy registers
   conflicting plan tools. The `-l` form applies to project entries the
   same way, and checks `pi list` shows none left before updating. Do the
   same for `npm:@gotgenes/pi-permission-system` if it is listed separately,
   under User or Project packages: this package bundles that permission
   gate now, and a separate copy would gate every tool call twice (two
   prompts, two review-log rows) instead of failing to start. The `-l`
   form applies to project entries the same way, and checks `pi list`
   shows none left before updating.

2. Update, then restart Pi:

   ```bash
   pi update --extensions
   ```

   Before updating, `pi list` shows no `pi-cached-compaction` and no
   separate `subagent` package (`@pi-plugins/subagent`, `pi-lean-sub`, or
   `pi-subagents`) in either list.

## New install

0. Check for existing entries first: `pi list`. If `pi-agent-config` is
   already listed from a local path (a development checkout), remove that
   entry before installing here — a local path and an npm install are two
   separate entries, and having both stops Pi from starting. If
   `pi-cached-compaction` is listed anywhere, remove it as above in
   [Remove `pi-cached-compaction` (every path)](#remove-pi-cached-compaction-every-path)
   and check `pi list` shows none left before continuing.

1. Install the package:

   ```bash
   pi install npm:@joaomj/pi-agent-config@0.22.0
   ```

   The last line reads `Installed npm:@joaomj/pi-agent-config@0.22.0`.

2. Check that every extension loads:

   ```bash
   pi --help 2>&1 | grep -E 'Failed to load|conflicts with|was not loaded|--fff-mode'
   ```

   The output is exactly one line: the one with `--fff-mode`. A
   `Failed to load` or `conflicts with` line names the extension to fix. On
   the first start the package turns off Pi's built-in `codemode`, which its
   own `codemode` replaces, so that start can also print a `was not loaded`
   line for `builtin:codemode`; run the command again, and the line is gone.
   When
   one line says `pi-agent-config is configured more than once`, `pi list`
   has two entries for this package and one of them is stale: keep the one
   you update, and remove the other with `pi remove <source>`.

3. Restart Pi. Running sessions do not load the package.


## Upgrade from an older version

Older versions used `install.sh`, which installed each package separately,
edited `~/.pi/agent/AGENTS.md`, and kept backups in
`~/.pi/agent/.install-history`.

1. Back up the two files this procedure changes:

   ```bash
   mkdir -p ~/pi-agent-config-backup
   cp ~/.pi/agent/settings.json ~/.pi/agent/AGENTS.md ~/pi-agent-config-backup/ 2>/dev/null; ls ~/pi-agent-config-backup
   ```

   The listing shows `settings.json`, and `AGENTS.md` when it existed.

2. Run `pi list` and note the exact source of each entry. Remove the old
   `pi-agent-config` entry and every separate entry that the package now
   ships. Use the source exactly as `pi list` prints it, and skip lines whose
   package is not listed. With the sources that `install.sh` wrote:

   ```bash
   pi remove git:github.com/joaomj/pi-agent-config
   pi remove npm:pi-bg-bash@0.4.1
   pi remove npm:@ff-labs/pi-fff@0.11.0
   pi remove npm:@ahm3tj4f/pi-undo@0.5.0
   pi remove npm:@joaomj/pi-claude-usage@0.2.0
   pi remove npm:@gotgenes/pi-permission-system@41.0.0
   ```

   Each command prints `Removed <source>`. Removing the old `pi-agent-config`
   entry also removes any filter such as `"extensions": []` that turned off
   its extensions.

   Also remove `npm:pi-cached-compaction` if it is listed anywhere,
   following [Remove `pi-cached-compaction` (every path)](#remove-pi-cached-compaction-every-path)
   (including the `-l` project form when it is listed under Project
   packages): this package's `fast-compaction` extension replaces it (see
   [Fast compaction](extensions.md#fast-compaction)), and two compaction
   handlers must not run together. Delete the old local extensions
   `~/.pi/agent/extensions/exit.ts` and
   `~/.pi/agent/extensions/startup-time.ts.disabled` if they exist; they are
   not installed by this package any more. This includes
   `~/.pi/agent/extensions/plan-file-guard.ts` if it exists (the permission
   policy is not the same protection — see
   [Fast compaction](extensions.md#fast-compaction)).

   Remove `npm:@pi-plugins/subagent`, `npm:pi-lean-sub`, or
   `npm:pi-subagents` if `pi list` shows any of them as a separate
   entry, under either User packages or Project packages: this package
   bundles `pi-lean-sub` now, and two registrations of the `subagent`
   tool stop Pi from starting. The plain `pi remove` form removes the
   user entry; for a project entry use `pi remove -l <source>` instead,
   and check `pi list` shows none left.
   This package bundles `@gotgenes/pi-permission-system` now; a separate
   entry for the old add-on would gate every tool call twice, so remove it
   as listed above if it is listed, under User or Project packages.
   Remove `npm:pi-browser-use`: the bundled `user-browser` skill replaces
   it.

3. Run `pi list` again. None of the packages removed in step 2 appear.

4. Install the package as in [New install](#new-install) step 1.

5. Clean up `~/.pi/agent/AGENTS.md`. Look for the block that `install.sh`
   added:

   ```bash
   grep -n 'pi-agent-config: ' ~/.pi/agent/AGENTS.md
   ```

   - No output: nothing to do. Continue with step 6.
   - Two lines (`shared rules` and `end shared rules`): while this block
     exists, the package does not add its rules, so the user keeps the old
     text. Ask the user which option they want:
     - Remove the block, markers included, and keep the rest of the file. The
       package then adds the current rules.
     - If the file holds only that block, delete the file.

   Afterwards, `grep -c 'pi-agent-config: ' ~/.pi/agent/AGENTS.md` prints `0`,
   or the file no longer exists.

6. If `~/.pi/agent/.install-history` exists, ask the user whether to delete
   it. Nothing uses it any more.

7. Remove the user's copies of skills and prompts that the package now ships.
   Pi loads a skill or prompt from `~/.pi/agent` before the package copy with
   the same name, so an old copy hides the current version. List the copies:

   ```bash
   P=~/.pi/agent/npm/node_modules/@joaomj/pi-agent-config
   cd ~/.pi/agent
   for d in $(find "$P/skills" -name SKILL.md -exec dirname {} \; | xargs -n1 basename); do find skills -type d -name "$d"; done 2>/dev/null
   for f in $(ls "$P/prompts"); do ls "prompts/$f"; done 2>/dev/null
   ```

   Ask the user which copies they changed on purpose, and keep those. Back up
   and remove the others, for example:

   ```bash
   tar czf ~/pi-agent-config-backup/user-copies.tgz <paths> && rm -r <paths>
   ```

   Run the listing again. It prints only the copies the user kept.

8. Verify as in [New install](#new-install) step 2.

9. Restart Pi.

To undo the upgrade, run `pi remove npm:@joaomj/pi-agent-config`,
copy the files in `~/pi-agent-config-backup/` back to `~/.pi/agent/`, extract
`user-copies.tgz` there with
`tar xzf ~/pi-agent-config-backup/user-copies.tgz -C ~/.pi/agent`, and run
`pi update --extensions`.

## Turn off one part

Replace the package entry in `~/.pi/agent/settings.json` with the object form
and exclude what you do not want. For example, to drop session auto-naming:

```json
{
  "source": "npm:@joaomj/pi-agent-config",
  "extensions": [
    "!extensions/session-auto-name.ts"
  ]
}
```

`skills` and `prompts` take the same patterns. `pi config` turns single
resources on and off interactively. To turn off the shared rules, exclude
`extensions/shared-rules.ts`.
