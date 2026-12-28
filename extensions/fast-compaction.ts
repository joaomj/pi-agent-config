/**
 * Compaction without a summarizer: keep the most recent messages word for
 * word (Pi's `compaction.keepRecentTokens`, 20,000 by default) and replace
 * everything older with a short note pointing at this session's full log.
 *
 * No model call is made, so compaction is instant and free, however large
 * the dropped part was. The log is a JSONL file Pi already writes for every
 * persisted session, so nothing is lost: the note tells the model to search
 * it for earlier decisions, what was tried and ruled out, exact wording,
 * errors, and tool output instead of guessing.
 *
 * Without a session file (an in-memory session) there is no log to point
 * at, so this extension steps aside and Pi's own summarizer runs.
 *
 * This replaces Pi's summarizer on every compaction, manual and automatic.
 * Do not run it alongside another `session_before_compact` handler (such as
 * pi-cached-compaction): only one compaction result wins, and two handlers
 * would fight over it.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The note standing in for the dropped conversation. */
export function compactionNote(sessionFile: string, keepRecentTokens: number): string {
  return [
    "## Earlier conversation — kept on disk, not summarized",
    "",
    `This conversation was compacted to save space. No summary was written; the older messages were dropped from the context window. What follows this note is only the most recent ~${keepRecentTokens.toLocaleString("en-US")} tokens, kept word for word.`,
    "",
    "Everything before that is preserved verbatim in this session's full log:",
    "",
    `\`${sessionFile}\``,
    "",
    "That file is the complete record of this session: every user message, decision, tool call, and tool result, including the dropped part and any earlier notes like this one. Treat it as your memory for anything before the cut.",
    "",
    "- Before relying on anything earlier — why a decision was made, what was already tried and ruled out, an exact error, filename, number, or wording, or what anyone committed to — look it up in that file. Do not guess, and do not claim it is forgotten.",
    "- Search the file; do not read it whole, as it can be very large. It is JSONL (one JSON object per line), so start with a targeted search and read only the matching entries, for example `rg -n '<term>' '<log>'`, `jq -c 'select(.type == \"message\")' '<log>'`, or `tail -n 100 '<log>'` for the recent end. Quotes around a distinctive phrase from the original request usually find the decision faster than keywords from your own reply.",
    "- If the recent messages below and the log disagree about the current state, the recent messages win: the log records what was said and tried, and a later decision supersedes an earlier one.",
    "- What is already visible after this note needs no lookup. Look only for what the kept tail does not answer.",
    "- If the file is missing or the entry really is not there, say so plainly instead of inventing it.",
  ].join("\n");
}

export default function (pi: ExtensionAPI) {
  pi.on("session_before_compact", (event, ctx) => {
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile || !event.preparation.firstKeptEntryId) return;

    const { firstKeptEntryId, tokensBefore, settings } = event.preparation;
    return {
      compaction: {
        summary: compactionNote(sessionFile, settings.keepRecentTokens),
        firstKeptEntryId,
        tokensBefore,
        details: {
          keepRecentTokens: settings.keepRecentTokens,
          tokensBefore,
          sessionFile,
        },
      },
    };
  });
}
