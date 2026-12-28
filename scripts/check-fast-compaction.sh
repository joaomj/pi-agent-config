#!/usr/bin/env bash
# Check extensions/fast-compaction.ts: compaction keeps Pi's recent tail
# (firstKeptEntryId from the preparation) and swaps the summary for a note
# pointing at the session log — with no model call. Without a session file
# it steps aside and Pi's own compaction runs.
#
#   scripts/check-fast-compaction.sh
set -euo pipefail

die() { printf 'check-fast-compaction.sh: %s\n' "$*" >&2; exit 1; }
repo_root="$(git rev-parse --show-toplevel)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

cat > "${work}/check.mjs" <<EOF
import assert from "node:assert/strict";
import fastCompaction, { compactionNote } from "${repo_root}/extensions/fast-compaction.ts";

const handlers = {};
fastCompaction({ on: (name, fn) => { handlers[name] = fn; } });
assert.equal(typeof handlers.session_before_compact, "function", "registers session_before_compact");

const preparation = {
  firstKeptEntryId: "entry-42",
  tokensBefore: 123456,
  settings: { keepRecentTokens: 20000 },
};
const ctxWith = (file) => ({ sessionManager: { getSessionFile: () => file } });
const event = { preparation };

// 1. The kept tail and token count pass through; the note names the log.
//    (No model is reachable from this handler by construction: it only
//    reads the preparation and the session file path.)
const file = "/home/test/.pi/agent/sessions/proj/session.jsonl";
const result = await handlers.session_before_compact(event, ctxWith(file));
assert.equal(result.compaction.firstKeptEntryId, "entry-42");
assert.equal(result.compaction.tokensBefore, 123456);
assert.equal(result.compaction.details.sessionFile, file);
assert.ok(result.compaction.summary.includes(file), "note names the session log");
assert.match(result.compaction.summary, /20,000 tokens/);
assert.match(result.compaction.summary, /tried and ruled out/);
assert.match(result.compaction.summary, /Search the file/);
assert.match(result.compaction.summary, /JSONL/);
console.log("OK: compaction keeps the recent tail and points at the full session log");

// 2. A different keepRecentTokens is reflected, not hardcoded.
const note = compactionNote(file, 5000);
assert.match(note, /5,000 tokens/);
assert.doesNotMatch(note, /20,000/);
console.log("OK: the note states the configured keep-recent size");

// 3. No session file: step aside so Pi summary compaction runs instead of
//    dropping history with no log to point at.
assert.equal(await handlers.session_before_compact(event, ctxWith(undefined)), undefined);
console.log("OK: without a session file, Pi compaction runs instead");

// 4. No kept tail to preserve: step aside too.
assert.equal(
  await handlers.session_before_compact(
    { preparation: { ...preparation, firstKeptEntryId: null } },
    ctxWith(file),
  ),
  undefined,
);
console.log("OK: without a kept tail, Pi compaction runs instead");
EOF
node --experimental-strip-types "${work}/check.mjs" \
  || die "fast-compaction check failed (a Node with type stripping is needed)"
