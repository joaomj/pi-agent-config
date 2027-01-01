#!/usr/bin/env bash
# Check extensions/model-policy.ts: the package's global model defaults are
# written to settings.json and models.json without dropping user data, and
# subagent launches are stamped with their resolved policy model without
# asking anyone, hard-blocked only when they resolve to the session's own
# model and thinking level (the synthesizer, staffed at main grade, exempt).
#
#   scripts/check-model-policy.sh
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
jiti="${repo_root}/node_modules/.bin/jiti"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

mkdir -p "${work}/agent/agents" "${work}/project/.pi/agents"
cat > "${work}/agent/settings.json" <<'JSON'
{
  "theme": "dark",
  "subagents": {
    "agentOverrides": {
      "worker": { "label": "keep" }
    }
  }
}
JSON
cat > "${work}/agent/models.json" <<'JSON'
{
  "providers": {
    "other": { "models": [] },
    "opencode-go": {
      "modelOverrides": {
        "keep-model": { "contextWindow": 123 }
      }
    }
  }
}
JSON
cat > "${work}/agent/agents/worker.md" <<'MD'
---
name: worker
model: old/provider:high
thinking: high
---
MD
cat > "${work}/project/.pi/agents/custom.md" <<'MD'
---
name: custom
model: custom/model
thinking: medium
---
MD

cat > "${work}/probe.ts" <<'EOF'
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.env.MODEL_POLICY_WORK!;
const agentDir = join(root, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;

const { default: policy, applyModelPolicy, MODEL_POLICY } = await import(`${process.env.MODEL_POLICY_EXT!}`);

const fail = (label: string, detail: unknown) => {
  console.error(`model-policy probe: ${label}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  process.exitCode = 1;
};
const eq = (label: string, actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(label, { actual, expected });
};
const ok = (label: string, value: unknown) => { if (!value) fail(label, value ?? false); };

const settingsPath = join(agentDir, "settings.json");
const modelsPath = join(agentDir, "models.json");

// Writer: preserves unrelated settings, fills policy, is idempotent.
const first = applyModelPolicy(agentDir);
ok("first apply changes files", first === true);
const second = applyModelPolicy(agentDir);
ok("second apply is a no-op", second === false);
const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
eq("default provider", settings.defaultProvider, MODEL_POLICY.provider);
eq("default model", settings.defaultModel, MODEL_POLICY.main.model);
eq("default thinking", settings.defaultThinkingLevel, MODEL_POLICY.main.thinking);
eq("thinking map is main effort for shared model", settings.modelThinkingLevels["opencode-go/muse-ember-1.1"], "xhigh");
eq("subagent default model", settings.subagents.defaultModel, "opencode-go/muse-ember-1.1:medium");
eq("synthesizer default model", settings.subagents.synthesizerModel, "opencode-go/muse-ember-1.1:xhigh");
eq("worker override keeps extra key", settings.subagents.agentOverrides.worker.label, "keep");
eq("worker override model", settings.subagents.agentOverrides.worker.model, "opencode-go/muse-ember-1.1");
eq("worker override thinking", settings.subagents.agentOverrides.worker.thinking, "medium");
eq("reviewer override", settings.subagents.agentOverrides.reviewer.thinking, "medium");
eq("swarm-worker override", settings.subagents.agentOverrides["swarm-worker"].model, "opencode-go/muse-ember-1.1");
eq("swarm-synthesizer override", settings.subagents.agentOverrides["swarm-synthesizer"].thinking, "xhigh");
eq("unrelated setting kept", settings.theme, "dark");
const models = JSON.parse(readFileSync(modelsPath, "utf8"));
eq("unrelated provider kept", models.providers.other.models, []);
eq("existing model override kept", models.providers["opencode-go"].modelOverrides["keep-model"].contextWindow, 123);
eq("policy model context", models.providers["opencode-go"].modelOverrides["muse-ember-1.1"].contextWindow, 250000);
eq("policy model output", models.providers["opencode-go"].modelOverrides["muse-ember-1.1"].maxTokens, 20000);

// Invalid JSON at the boundary fails without replacing the user's file.
mkdirSync(join(root, "only-bad"), { recursive: true });
const badPath = join(root, "only-bad", "settings.json");
writeFileSync(badPath, "{bad");
try {
  applyModelPolicy(join(root, "only-bad"));
  fail("invalid JSON throws", "did not throw");
} catch (error) {
  ok("invalid JSON error names file", String(error).includes(badPath) && String(error).includes("not valid JSON"));
  eq("invalid settings left intact", readFileSync(badPath, "utf8"), "{bad");
}

// Concurrency ceiling: set to the policy value only when unset.
{
  delete process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY;
  policy({ on() {} } as never);
  eq("concurrency env defaulted", process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY, "8");
  process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY = "3";
  policy({ on() {} } as never);
  eq("user-set concurrency env respected", process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY, "3");
  delete process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY;
}
// Handler registration. The fake session runs muse-ember at xhigh and has
// no UI at all: launches must never need one.
let handler: any;
policy({ on(event: string, fn: any) { if (event === "tool_call") handler = fn; } } as never);
const makeCtx = (thinkingLevel = "xhigh") => ({
  cwd: join(root, "project"),
  model: { provider: "opencode-go", id: "muse-ember-1.1" },
  thinkingLevel,
  hasUI: false,
});
const run = (input: any, ctx: any) => handler({ toolName: "subagent", input }, ctx);

// Default single worker: silently stamped with the policy spec.
{
  const input: any = { agent: "worker", task: "investigate" };
  const result = await run(input, makeCtx());
  eq("default launch not blocked", result, undefined);
  eq("default launch stamped medium", input.model, "opencode-go/muse-ember-1.1:medium");
}
// User worker file thinking is overridden by the package policy (medium).
{
  const input: any = { agent: "worker", task: "t" };
  await run(input, makeCtx());
  eq("worker file override still stamped medium", input.model, "opencode-go/muse-ember-1.1:medium");
}
// Synthesizer at main grade is exempt from the same-as-session block;
// tasks[] each get their resolved spec stamped.
{
  const input: any = { tasks: [
    { agent: "developer", task: "a", label: "lens A" },
    { agent: "swarm-synthesizer", task: "b" },
  ] };
  const result = await run(input, makeCtx());
  eq("tasks not blocked", result, undefined);
  eq("developer task stamped medium", input.tasks[0].model, "opencode-go/muse-ember-1.1:medium");
  eq("synthesizer task stamped xhigh", input.tasks[1].model, "opencode-go/muse-ember-1.1:xhigh");
}
// Custom project agent uses its own file thinking when given an explicit model.
{
  const input: any = { agent: "custom", task: "t", model: "explicit/model" };
  await run(input, makeCtx());
  eq("explicit model keeps agent thinking", input.model, "explicit/model:medium");
}
// Explicit thinking suffix wins over agent override.
{
  const input: any = { agent: "worker", task: "t", model: "opencode-go/kimi-k3.2-flash:high" };
  await run(input, makeCtx());
  eq("explicit thinking preserved", input.model, "opencode-go/kimi-k3.2-flash:high");
}
// Hard block: a launch resolving to the session's own model+thinking.
// Provider-qualified and bare spellings both count.
for (const spec of ["opencode-go/muse-ember-1.1:xhigh", "muse-ember-1.1:xhigh"]) {
  const input: any = { agent: "worker", task: "t", model: spec };
  const result = await run(input, makeCtx());
  ok(`same-as-session ${spec} blocks`, result?.block === true);
  ok("block reason names session model", result?.reason.includes("opencode-go/muse-ember-1.1:xhigh"));
  ok("block reason names agent", result?.reason.includes('"worker"'));
}
// A session itself running at medium blocks default (medium) workers too:
// the block tracks the session, not a fixed spec.
{
  const input: any = { agent: "worker", task: "t" };
  const result = await run(input, makeCtx("medium"));
  ok("medium session blocks medium worker", result?.block === true);
}
// Resume does not gate; malformed/non-subagent calls pass.
{
  const result = await run({ resume: "run-id" }, makeCtx());
  eq("resume passes", result, undefined);
  const other = await handler({ toolName: "bash", input: { command: "true" } }, makeCtx());
  eq("non-subagent passes", other, undefined);
  const empty = await handler({ toolName: "subagent", input: {} }, makeCtx());
  eq("empty input passes", empty, undefined);
}
process.exit(process.exitCode ?? 0);
EOF
MODEL_POLICY_WORK="${work}" MODEL_POLICY_EXT="${repo_root}/extensions/model-policy.ts" "${jiti}" "${work}/probe.ts" \
  || { echo "FAIL: model policy check failed (see above)" >&2; exit 1; }
echo "OK: global model defaults written, launches stamped silently, same-as-session launches hard-blocked"
