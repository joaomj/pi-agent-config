/**
 * Compaction without a summarizer: keep the most recent messages word for
 * word (Pi's `compaction.keepRecentTokens`, 20,000 by default) and replace
 * everything older with a short note pointing at a snapshot of the history
 * that was in context.
 *
 * No model call is made, so compaction is instant and free, however large
 * the dropped part was. At compaction time this extension writes that
 * snapshot next to the session file: the model-visible entries of the
 * current branch (`event.branchEntries`, the active path Pi hands to every
 * `session_before_compact` handler), with `excludeFromContext` messages
 * (`!!` command output, never sent to the model), system messages, and
 * non-conversation entries (labels, model/thinking changes, session info,
 * context edits) left out, and context edits applied. The note tells the
 * model to search the snapshot — not the raw session log, which still
 * contains the excluded `!!` output and abandoned `/tree` branches — for
 * earlier decisions, what was tried and ruled out, exact wording, errors,
 * and tool output instead of guessing.
 *
 * Without a session file (an in-memory session) there is no place to write
 * a snapshot, so this extension steps aside and Pi's own summarizer runs;
 * the same applies when the snapshot cannot be written.
 *
 * This replaces Pi's summarizer on every compaction, manual and automatic.
 * Do not run it alongside another `session_before_compact` handler (such as
 * pi-cached-compaction): only one compaction result wins, and two handlers
 * would fight over it.
 */

import { writeFileSync } from "node:fs";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

/** Where the model-visible history snapshot for a session file is written. */
export function snapshotPathFor(sessionFile: string): string {
  return /\.jsonl$/i.test(sessionFile)
    ? sessionFile.replace(/\.jsonl$/i, ".history.jsonl")
    : `${sessionFile}.history.jsonl`;
}

/**
 * The snapshot content: one original session entry per line, keeping only
 * what the model could see on this branch — message entries that were not
 * excluded from context (with any context edit applied; an edit replacing
 * the content with null omits the message), compaction notes, branch
 * summaries, and custom messages. Abandoned branches are absent by
 * construction: `branchEntries` is the active path only.
 */
export function historySnapshot(branchEntries: SessionEntry[]): string {
  const edits = new Map<string, { content: unknown } | null>();
  for (const entry of branchEntries) {
    if (entry.type === "context_edit") edits.set(entry.targetId, entry.replacement);
  }
  const lines: string[] = [];
  for (const entry of branchEntries) {
    if (entry.type === "message") {
      const message = entry.message as { role?: string; excludeFromContext?: boolean; content?: unknown };
      if (message.excludeFromContext || message.role === "system") continue;
      let out = entry.message;
      if (edits.has(entry.id)) {
        const replacement = edits.get(entry.id);
        if (!replacement) continue;
        const editable = ["user", "assistant", "toolResult", "custom"].includes(message.role ?? "");
        if (editable && replacement.content !== undefined) {
          const content =
            (message.role === "assistant" || message.role === "toolResult") && typeof replacement.content === "string"
              ? [{ type: "text", text: replacement.content }]
              : replacement.content;
          out = { ...entry.message, content } as typeof entry.message;
        }
      }
      lines.push(JSON.stringify({ ...entry, message: out }));
    } else if (entry.type === "compaction" || entry.type === "custom_message" || (entry.type === "branch_summary" && entry.summary)) {
      lines.push(JSON.stringify(entry));
    }
  }
  return lines.length ? `${lines.join("\n")}\n` : "";
}

/** The note standing in for the dropped conversation. */
export function compactionNote(historyFile: string, keepRecentTokens: number): string {
  return [
    "## Earlier conversation — kept on disk, not summarized",
    "",
    `This conversation was compacted to save space. No summary was written; the older messages were dropped from the context window. What follows this note is only the most recent ~${keepRecentTokens.toLocaleString("en-US")} tokens, kept word for word.`,
    "",
    "Everything before that is preserved verbatim in a snapshot of the history that was in context on this branch, written when compaction happened:",
    "",
    `\`${historyFile}\``,
    "",
    "That file is the record to search for anything before the cut: every user message, decision, tool call, and tool result that was in context, including the dropped part and any earlier notes like this one. It deliberately does not contain outputs of `!!` commands (those are never sent to you) or messages from abandoned `/tree` branches, and it is not the raw session log — search the snapshot, not the log, so those excluded parts cannot surface. Treat the snapshot as your memory for anything before the cut.",
    "",
    "- Before relying on anything earlier — why a decision was made, what was already tried and ruled out, an exact error, filename, number, or wording, or what anyone committed to — look it up in that file. Do not guess, and do not claim it is forgotten.",
    "- Search the file; do not read it whole, as it can be very large. It is JSONL (one JSON object per line), so start with a targeted search and read only the matching entries, for example `rg -n '<term>' '<snapshot>'`, `jq -c 'select(.type == \"message\")' '<snapshot>'`, or `tail -n 100 '<snapshot>'` for the recent end. Quotes around a distinctive phrase from the original request usually find the decision faster than keywords from your own reply.",
    "- If the recent messages below and the snapshot disagree about the current state, the recent messages win: the snapshot records what was said and tried, and a later decision supersedes an earlier one.",
    "- What is already visible after this note needs no lookup. Look only for what the kept tail does not answer.",
    "- If the file is missing or the entry really is not there, say so plainly instead of inventing it.",
  ].join("\n");
}

export default function (pi: ExtensionAPI) {
  pi.on("session_before_compact", (event, ctx) => {
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile || !event.preparation.firstKeptEntryId) return;

    const historyFile = snapshotPathFor(sessionFile);
    try {
      const snapshot = historySnapshot(event.branchEntries ?? []);
      if (!snapshot) return;
      writeFileSync(historyFile, snapshot, "utf8");
    } catch {
      // No snapshot to point at: step aside so Pi's summarizer runs instead
      // of keeping history nowhere.
      return;
    }

    const { firstKeptEntryId, tokensBefore, settings } = event.preparation;
    return {
      compaction: {
        summary: compactionNote(historyFile, settings.keepRecentTokens),
        firstKeptEntryId,
        tokensBefore,
        details: {
          keepRecentTokens: settings.keepRecentTokens,
          tokensBefore,
          sessionFile,
          historyFile,
        },
      },
    };
  });
}
