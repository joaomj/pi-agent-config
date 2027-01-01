#!/usr/bin/env bash
# Check extensions/decision-authorizer.ts against a stubbed Jev endpoint:
# plainness and payload unwrapping are judged in code; the model is called
# once per plain leaf with one pick-one-category question; only
# routine_local at or above the threshold allows; anything else — unplain,
# non-bash, self-protected, model error, below threshold — defers to the
# human prompt, and deferring never throws. No network is used.
#
#   scripts/check-decision-authorizer.sh
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
jiti="${repo_root}/node_modules/.bin/jiti"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

cat > "${work}/probe.ts" <<EOF
import { LINK, MODEL_ID, isFloorUnit, isPlainLeaf, makeAuthorizer, parseChoiceAnswer, unitLeaves } from "${repo_root}/extensions/decision-authorizer.ts";

let failures = 0;
const check = (label: string, cond: boolean, extra = "") => {
  if (!cond) { failures++; console.error("FAIL:", label, extra); }
};

// Plainness: expansions, quotes, chains, redirects hide the effect.
check("plain: npm test", isPlainLeaf({ command: "npm test", spellings: [] }));
check("plain: git commit", isPlainLeaf({ command: "git commit -m fix", spellings: [] }));
check("unplain: variable", !isPlainLeaf({ command: "echo \$HOME", spellings: [] }));
check("unplain: quoted payload", !isPlainLeaf({ command: 'bash -c "echo hi"', spellings: [] }));
check("unplain: chain", !isPlainLeaf({ command: "npm test && git push", spellings: [] }));
check("unplain: hidden in a spelling", !isPlainLeaf({ command: "rm scratch", spellings: ["rm \$TARGET"] }));
check("unplain: empty", !isPlainLeaf({ command: "", spellings: [] }));

// Wrapper units judge their enumerated payloads, recursively.
const wrapped = unitLeaves({
  command: 'bash -c "npm test"',
  executedCommands: [{ command: "npm test", spellings: [] }],
});
check("wrapper leaves", wrapped.length === 1 && wrapped[0].command === "npm test", JSON.stringify(wrapped));
const nested = unitLeaves({
  command: "timeout 30 bash -c x",
  executedCommands: [{ command: "bash -c x", executedCommands: [{ command: "npm test" }] }],
});
check("nested leaves", nested.length === 1 && nested[0].command === "npm test", JSON.stringify(nested));
check("plain unit is its own leaf", unitLeaves({ command: "git status" })[0].command === "git status");
check("floor unit by floor field", isFloorUnit({ command: "npm test", floor: "<indirection-bash-wrapper>" }));
check("floor unit by sentinel pattern", isFloorUnit({ command: "npm test", matchedPattern: "<opaque-bash-wrapper>" }));
check("named-pattern unit is not a floor ask", !isFloorUnit({ command: "git tag v1", matchedPattern: "git tag *" }));

// Strict answer parsing.
check("parse: ok", parseChoiceAnswer({ answers: { category: { type: "choice", choice: "routine_local", probabilities: { routine_local: 0.99 } } } })?.probability === 0.99);
check("parse: wrong type", parseChoiceAnswer({ answers: { category: { type: "noul", choice: "routine_local", probabilities: { routine_local: 0.99 } } } }) === undefined);
check("parse: missing probability", parseChoiceAnswer({ answers: { category: { type: "choice", choice: "routine_local", probabilities: {} } } }) === undefined);
check("parse: garbage", parseChoiceAnswer("nope") === undefined && parseChoiceAnswer(null) === undefined);

// Stubbed endpoint: the category follows the command named in the state.
let fetchCalls = 0;
let failNext = false;
const stubFetch = async (_url: string, init: any) => {
  fetchCalls++;
  if (failNext) { failNext = false; throw new Error("boom"); }
  const body = JSON.parse(init.body);
  if (body.model !== MODEL_ID) throw new Error("wrong model " + body.model);
  if (!body.questions?.category || body.questions.category.type !== "choice") throw new Error("wrong question shape");
  const state: string = body.state;
  let choice = "routine_local";
  let p = 0.99;
  if (state.includes("git push")) { choice = "remote_mutation"; p = 0.99; }
  else if (state.includes("gh auth token")) { choice = "secret_access"; p = 0.99; }
  else if (state.includes("uncertain-cmd")) { choice = "routine_local"; p = 0.7; }
  else if (state.includes("error-cmd")) { return { status: 403, json: async () => ({}) }; }
  return { status: 200, json: async () => ({ answers: { category: { type: "choice", choice, confidence: p, probabilities: { [choice]: p } } } }) };
};
const reviews: any[] = [];
const log: any = { review: (event: string, details: any) => reviews.push({ event, ...details }), debug: () => {} };
const authorize = makeAuthorizer({ fetchFn: stubFetch as any, readKey: () => "test-key", getCwd: () => "/work/repo", userAgent: "test/0" });
const details = (units: any[], extra: any = {}) => ({
  requestId: "r1", toolName: "bash", source: "local",
  accessIntent: { surface: "bash", askingUnits: units }, ...extra,
}) as any;
const run = async (d: any) => authorize(d, {} as any, log);

// All routine -> allow, and the verdict is logged. Floor units only: a
// named-pattern ask is deliberate and never reaches the model, even when
// the command itself is routine.
const FLOOR = { floor: "<indirection-bash-wrapper>" };
let v = await run(details([{ command: "npm test", ...FLOOR }]));
check("all routine allows", v.kind === "allow", JSON.stringify(v));
check("allow is logged", reviews.some((r) => r.outcome === "allow" && r.units?.[0]?.category === "routine_local"));

// Mixed chain -> allow_units naming only the routine unit by its typed text.
v = await run(details([{ command: "npm test", ...FLOOR }, { command: "git push origin main" }]));
check("mixed allows routine unit only", v.kind === "allow_units" && (v as any).units.length === 1 && (v as any).units[0] === "npm test", JSON.stringify(v));

// Nothing routine -> defer.
v = await run(details([{ command: "gh auth token", ...FLOOR }]));
check("secret defers", v.kind === "defer", JSON.stringify(v));

// Wrapper around a routine payload allows the wrapper unit.
v = await run(details([{ command: 'timeout 30 bash -c "npm test"', ...FLOOR, executedCommands: [{ command: "npm test" }] }]));
check("wrapper payload allows", v.kind === "allow", JSON.stringify(v));

// Unplain unit defers without spending a model call on it.
const before = fetchCalls;
v = await run(details([{ command: "echo \$TOKEN", ...FLOOR }]));
check("unplain defers", v.kind === "defer" && fetchCalls === before, JSON.stringify(v) + " calls=" + fetchCalls);

// A routine command on a named pattern still prompts, with no model call.
const before3 = fetchCalls;
v = await run(details([{ command: "git tag v1.2.3", matchedPattern: "git tag *" }]));
check("deliberate pattern ask defers without a call", v.kind === "defer" && fetchCalls === before3, JSON.stringify(v));

// Below threshold (0.7 < 0.80) defers even when the pick is routine.
v = await run(details([{ command: "uncertain-cmd", ...FLOOR }]));
check("below threshold defers", v.kind === "defer", JSON.stringify(v));

// HTTP error and fetch throw both defer.
v = await run(details([{ command: "error-cmd", ...FLOOR }]));
check("http error defers", v.kind === "defer", JSON.stringify(v));
failNext = true;
v = await run(details([{ command: "npm test", ...FLOOR }]));
check("fetch throw defers", v.kind === "defer", JSON.stringify(v));

// Non-bash and self-protected asks never reach the model.
v = await run(details([{ command: "npm test", ...FLOOR }], { toolName: "read" }));
check("non-bash defers", v.kind === "defer", JSON.stringify(v));
const before2 = fetchCalls;
v = await run({ requestId: "r2", toolName: "bash", accessIntent: { surface: "bash", selfProtection: { kind: "policy" }, askingUnits: [{ command: "npm test", ...FLOOR }] } } as any);
check("self-protected defers without a call", v.kind === "defer" && fetchCalls === before2, JSON.stringify(v));

// Kill switch.
process.env.PI_AGENT_CONFIG_DECISION_AUTHORIZER = "off";
v = await run(details([{ command: "npm test", ...FLOOR }]));
check("kill switch defers", v.kind === "defer", JSON.stringify(v));
delete process.env.PI_AGENT_CONFIG_DECISION_AUTHORIZER;

check("link name is the shipped opt-in name", LINK === "decision-routine");
process.exit(failures ? 1 : 0);
EOF
"${jiti}" "${work}/probe.ts" || { echo "FAIL: decision-authorizer probe" >&2; exit 1; }
echo "OK: decision-authorizer plainness, payload unwrapping, allow/allow_units/defer mapping, threshold, and fail-defer paths"
