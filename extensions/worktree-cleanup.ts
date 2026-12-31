/**
 * Removes the temporary worktrees a session created when it quits.
 *
 * Coding work runs in a fresh worktree (see the shared rules in AGENTS.md),
 * so worktrees pile up unless something cleans them. This extension watches
 * bash calls for `git worktree add`, records each worktree path (and its
 * repository) in a session entry — so a resumed session restores the list —
 * and offers once per session to remove them with
 * `git worktree remove --force`: at session start for leftovers a resumed
 * session restored, and when leaving the session (`/new`, `/resume`).
 * Branches are kept; declining leaves everything in place. It cannot offer
 * on quit itself: Pi stops its TUI before `session_shutdown`, so a prompt
 * there would never appear — worktrees left by a quit are offered at the
 * next session start instead.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ENTRY_TYPE = "worktree-cleanup";

type Tracked = { path: string; repo: string };

/** Split a command into tokens, honouring single/double quotes and backslash escapes. */
function tokenize(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | undefined;
  let started = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) current += command[++i];
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue; }
    if (ch === "\\" && i + 1 < command.length) { current += command[++i]; started = true; continue; }
    if (/\s/.test(ch)) {
      if (started || current) { tokens.push(current); current = ""; started = false; }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started || current) tokens.push(current);
  return tokens;
}

/** Flags of `git worktree add` that take the following token as their value. */
const VALUE_FLAGS = new Set(["-b", "-B", "--branch", "--reason"]);

/**
 * The worktrees a command adds: each `git worktree add` pair, the `-C <dir>`
 * before it (the repository `git` runs against), and the first non-flag
 * operand after `add` (the path; a trailing branch operand is ignored).
 * Relative paths resolve against that directory, as git sees them.
 */
function addedWorktrees(command: string, cwd: string): Tracked[] {
  const tokens = tokenize(command);
  const out: Tracked[] = [];
  for (let i = 0; i + 1 < tokens.length; i++) {
    if (tokens[i] !== "worktree" || tokens[i + 1] !== "add") continue;
    let repo = cwd;
    let start = 0;
    for (let j = i - 1; j >= 0; j--) {
      if (tokens[j] === "git" || tokens[j].endsWith("/git")) { start = j; break; }
      if (/[;&|]/.test(tokens[j])) { start = j + 1; break; }
    }
    for (let j = start; j < i; j++) if (tokens[j] === "-C" && tokens[j + 1]) repo = resolve(cwd, tokens[j + 1]);
    for (let j = i + 2; j < tokens.length; j++) {
      const token = tokens[j];
      if (token === "--") continue;
      if (token.startsWith("-")) {
        if (VALUE_FLAGS.has(token)) j++;
        continue;
      }
      out.push({ path: resolve(repo, token), repo });
      break;
    }
  }
  return out;
}

export default function (pi: ExtensionAPI) {
  const tracked = new Map<string, Tracked>();
  let offered = false;

  /** Offer once to remove the tracked worktrees that still exist. */
  async function offerCleanup(ctx: ExtensionContext): Promise<void> {
    if (offered) return;
    const remaining = [...tracked.values()].filter((worktree) => existsSync(worktree.path));
    if (remaining.length === 0 || !ctx.hasUI) return;
    offered = true;
    const list = remaining.map((worktree) => worktree.path).join("\n");
    if (!(await ctx.ui.confirm("Remove tracked worktrees?", `${list}\nBranches are kept.`))) return;
    let removed = 0;
    const failed: string[] = [];
    for (const worktree of remaining) {
      const result = await pi.exec("git", ["-C", worktree.repo, "worktree", "remove", "--force", worktree.path]);
      if (result.code === 0) { removed++; tracked.delete(worktree.path); }
      else failed.push(worktree.path);
    }
    ctx.ui.notify(
      `Removed ${removed} tracked worktree(s).` +
        (failed.length ? ` Could not remove: ${failed.join(", ")} (see git worktree list).` : ""),
      failed.length ? "warning" : "info",
    );
  }

  pi.on("session_start", async (_event, ctx) => {
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
      const data = entry.data as Partial<Tracked> | undefined;
      if (data?.path && data?.repo) tracked.set(data.path, { path: data.path, repo: data.repo });
    }
    // Leftovers from earlier sessions (a quit cannot prompt: see the header).
    await offerCleanup(ctx);
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "bash") return;
    const input = event.input as { command?: unknown; cwd?: unknown };
    if (typeof input.command !== "string") return;
    const cwd = typeof input.cwd === "string" ? resolve(ctx.cwd, input.cwd) : ctx.cwd;
    for (const worktree of addedWorktrees(input.command, cwd)) {
      if (tracked.has(worktree.path)) continue;
      tracked.set(worktree.path, worktree);
      pi.appendEntry(ENTRY_TYPE, worktree);
    }
  });

  // Leaving for another session while the TUI is still up: offer now.
  // The answer never cancels the switch.
  pi.on("session_before_switch", async (_event, ctx) => {
    await offerCleanup(ctx);
  });
}
