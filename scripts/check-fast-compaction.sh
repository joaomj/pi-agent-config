#!/usr/bin/env bash
# Check extensions/fast-compaction.ts: compaction keeps Pi's recent tail
# (firstKeptEntryId from the preparation) and swaps the summary for a note
# pointing at a snapshot of the model-visible, current-branch history
# written next to the session file — with no model call. The snapshot
# omits `!!` (excludeFromContext) output, system messages, non-conversation
# entries, and anything context-edited away, and never contains abandoned
# `/tree` branches (the handler only receives the active path). Without a
# session file, without a kept tail, or when the snapshot cannot be
# written, it steps aside and Pi's own compaction runs.
#
#   scripts/check-fast-compaction.sh
set -euo pipefail

die() { printf 'check-fast-compaction.sh: %s\n' "$*" >&2; exit 1; }
repo_root="$(git rev-parse --show-toplevel)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

cat > "${work}/check.mjs" <<'EOF'
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [work, repoRoot] = process.argv.slice(2);
const { default: fastCompaction, compactionNote, historySnapshot, snapshotPathFor } =
  await import(`${repoRoot}/extensions/fast-compaction.ts`);

const handlers = {};
fastCompaction({ on: (name, fn) => { handlers[name] = fn; } });
assert.equal(typeof handlers.session_before_compact, "function", "registers session_before_compact");

const preparation = {
  firstKeptEntryId: "entry-42",
  tokensBefore: 123456,
  settings: { keepRecentTokens: 20000 },
};
// The active branch Pi hands the handler: a user message, `!!` output that
// was never sent to the model, the current reply, an earlier compaction
// note, and a non-conversation label entry. An abandoned `/tree` branch is
// not on this path, so it cannot be passed in at all.
const branchEntries = [
  { type: "session_info", id: "s0", parentId: null, name: "test" },
  { type: "message", id: "m1", parentId: "s0", timestamp: "2026-01-01T00:00:00Z",
    message: { role: "user", content: "current plan APPROACH_BETA", timestamp: 1 } },
  { type: "message", id: "m2", parentId: "m1", timestamp: "2026-01-01T00:00:01Z",
    message: { role: "bashExecution", command: "echo TOP_SECRET_VALUE", output: "TOP_SECRET_VALUE", excludeFromContext: true, timestamp: 2 } },
  { type: "message", id: "m3", parentId: "m2", timestamp: "2026-01-01T00:00:02Z",
    message: { role: "assistant", content: [{ type: "text", text: "agreed APPROACH_BETA" }], timestamp: 3 } },
  { type: "compaction", id: "c1", parentId: "m3", timestamp: "2026-01-01T00:00:03Z",
    summary: "earlier note", firstKeptEntryId: "m1", tokensBefore: 10 },
  { type: "label", id: "l1", parentId: "c1", targetId: "m1", label: "LABEL_SECRET" },
  // An edit that omits m4 from context and one that replaces m5's content:
  // the snapshot must show neither the omitted text nor the old wording.
  { type: "message", id: "m4", parentId: "c1", timestamp: "2026-01-01T00:00:04Z",
    message: { role: "user", content: "EDITED_AWAY_TEXT", timestamp: 4 } },
  { type: "context_edit", id: "e1", parentId: "m4", targetId: "m4", replacement: null },
  { type: "message", id: "m5", parentId: "m4", timestamp: "2026-01-01T00:00:05Z",
    message: { role: "user", content: "OLD_WORDING", timestamp: 5 } },
  { type: "context_edit", id: "e2", parentId: "m5", targetId: "m5", replacement: { content: "NEW_WORDING" } },
];
const ctxWith = (file) => ({ sessionManager: { getSessionFile: () => file } });
const event = { preparation, branchEntries };

// 0. The snapshot: model-visible current-branch history only. `!!` output,
//    edited-away/old content, system and non-conversation entries are out;
//    current-branch content, the earlier note, and edits are in. (No
//    abandoned-branch entry can appear: it is never on branchEntries.)
const snapshot = historySnapshot(branchEntries);
assert.ok(snapshot.includes("APPROACH_BETA"), "snapshot keeps current-branch messages");
assert.ok(snapshot.includes("earlier note"), "snapshot keeps earlier compaction notes");
assert.ok(snapshot.includes("NEW_WORDING"), "snapshot applies context edits");
for (const gone of ["TOP_SECRET_VALUE", "EDITED_AWAY_TEXT", "OLD_WORDING", "LABEL_SECRET"]) {
  assert.ok(!snapshot.includes(gone), "snapshot must not expose " + gone);
}
assert.ok(!snapshot.includes("session_info"), "snapshot omits non-conversation entries");
assert.equal(historySnapshot([]), "");
console.log("OK: snapshot keeps model-visible current-branch history and omits excluded, edited-away, and non-conversation entries");

// 1. The kept tail and token count pass through; the note names the
//    snapshot written next to the session file. (No model is reachable
//    from this handler by construction: it only reads the preparation,
//    the branch entries, and the session file path.)
const file = join(work, "session.jsonl");
const historyFile = join(work, "session.history.jsonl");
const result = await handlers.session_before_compact(event, ctxWith(file));
assert.equal(result.compaction.firstKeptEntryId, "entry-42");
assert.equal(result.compaction.tokensBefore, 123456);
assert.equal(result.compaction.details.sessionFile, file);
assert.equal(result.compaction.details.historyFile, historyFile);
assert.equal(snapshotPathFor(file), historyFile);
assert.ok(existsSync(historyFile), "handler writes the snapshot file");
assert.equal(readFileSync(historyFile, "utf8"), snapshot);
assert.ok(result.compaction.summary.includes(historyFile), "note names the snapshot, not the raw log");
assert.ok(!result.compaction.summary.includes("\`" + file + "\`"), "note does not point at the raw session log");
assert.match(result.compaction.summary, /20,000 tokens/);
assert.match(result.compaction.summary, /tried and ruled out/);
assert.match(result.compaction.summary, /Search the file/);
assert.match(result.compaction.summary, /JSONL/);
assert.match(result.compaction.summary, /not the raw session log/);
console.log("OK: compaction keeps the recent tail and points at the snapshot file");

// 2. A different keepRecentTokens is reflected, not hardcoded.
const note = compactionNote(historyFile, 5000);
assert.match(note, /5,000 tokens/);
assert.doesNotMatch(note, /20,000/);
console.log("OK: the note states the configured keep-recent size");

// 3. No session file: step aside so Pi summary compaction runs instead of
//    dropping history with no snapshot to point at.
assert.equal(await handlers.session_before_compact(event, ctxWith(undefined)), undefined);
console.log("OK: without a session file, Pi compaction runs instead");

// 4. No kept tail to preserve: step aside too.
assert.equal(
  await handlers.session_before_compact(
    { preparation: { ...preparation, firstKeptEntryId: null }, branchEntries },
    ctxWith(file),
  ),
  undefined,
);
console.log("OK: without a kept tail, Pi compaction runs instead");

// 5. Snapshot cannot be written: step aside rather than point at nothing.
assert.equal(
  await handlers.session_before_compact(event, ctxWith(join(work, "no-such-dir", "session.jsonl"))),
  undefined,
);
console.log("OK: when the snapshot cannot be written, Pi compaction runs instead");

// 6. No branch entries to snapshot: step aside too.
assert.equal(
  await handlers.session_before_compact({ preparation, branchEntries: [] }, ctxWith(file)),
  undefined,
);
console.log("OK: without branch entries to snapshot, Pi compaction runs instead");
EOF
node --experimental-strip-types "${work}/check.mjs" "${work}" "${repo_root}" \
  || die "fast-compaction check failed (a Node with type stripping is needed)"
