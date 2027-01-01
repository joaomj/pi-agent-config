#!/usr/bin/env bash
# Check extensions/model-policy.ts: the package's global model defaults are
# written to settings.json and models.json without dropping user data, and
# every subagent launch is gated, displays its resolved model and thinking,
# and accepts an approved alternative or rejects cleanly.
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
eq("main thinking map", settings.modelThinkingLevels["opencode-go/kimi-k3.2-flash"], "high");
eq("subagent thinking map", settings.modelThinkingLevels["opencode-go/deepseek-v4.1-flash"], "low");
eq("subagent default model", settings.subagents.defaultModel, "opencode-go/deepseek-v4.1-flash:low");
eq("synthesizer default model", settings.subagents.synthesizerModel, "opencode-go/kimi-k3.2-flash:high");
eq("worker override keeps extra key", settings.subagents.agentOverrides.worker.label, "keep");
eq("worker override model", settings.subagents.agentOverrides.worker.model, "opencode-go/deepseek-v4.1-flash");
eq("worker override thinking", settings.subagents.agentOverrides.worker.thinking, "low");
eq("reviewer override", settings.subagents.agentOverrides.reviewer.thinking, "low");
eq("swarm-worker override", settings.subagents.agentOverrides["swarm-worker"].model, "opencode-go/deepseek-v4.1-flash");
eq("swarm-synthesizer override", settings.subagents.agentOverrides["swarm-synthesizer"].thinking, "high");
eq("unrelated setting kept", settings.theme, "dark");
const models = JSON.parse(readFileSync(modelsPath, "utf8"));
eq("unrelated provider kept", models.providers.other.models, []);
eq("existing model override kept", models.providers["opencode-go"].modelOverrides["keep-model"].contextWindow, 123);
eq("main context", models.providers["opencode-go"].modelOverrides["kimi-k3.2-flash"].contextWindow, 250000);
eq("main output", models.providers["opencode-go"].modelOverrides["kimi-k3.2-flash"].maxTokens, 20000);
eq("subagent context", models.providers["opencode-go"].modelOverrides["deepseek-v4.1-flash"].contextWindow, 250000);
eq("subagent output", models.providers["opencode-go"].modelOverrides["deepseek-v4.1-flash"].maxTokens, 20000);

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

// Handler registration.
let handler: any;
policy({ on(event: string, fn: any) { if (event === "tool_call") handler = fn; } } as never);
const makeCtx = (opts: { hasUI?: boolean; approve?: boolean; select?: string; input?: string; confirm?: any } = {}) => {
  const seen: any = { confirm: [], select: [], input: [] };
  const ctx = {
    cwd: join(root, "project"),
    hasUI: opts.hasUI ?? true,
    scopedModels: [{ model: { provider: "opencode-go", id: "kimi-k3.2-flash" } }],
    modelRegistry: { getAvailable: () => [] },
    ui: {
      confirm: async (title: string, message: string) => {
        seen.confirm.push({ title, message });
        if (opts.confirm) return opts.confirm(title, message);
        return opts.approve ?? true;
      },
      select: async (title: string, options: string[]) => {
        seen.select.push({ title, options });
        return opts.select ?? options[0];
      },
      input: async (title: string) => {
        seen.input.push({ title });
        return opts.input ?? "opencode-go/kimi-k3.2-flash";
      },
    },
  };
  return { ctx, seen };
};
const run = (input: any, ctx: any) => handler({ toolName: "subagent", input }, ctx);

// Default single worker: deepseek at low, UI asks, approval sets explicit model.
{
  const input: any = { agent: "worker", task: "investigate" };
  const { ctx, seen } = makeCtx({ approve: true });
  const result = await run(input, ctx);
  eq("approved returns no block", result, undefined);
  eq("confirmation count", seen.confirm.length, 1);
  ok("confirmation title", seen.confirm[0].title.includes("subagent models"));
  ok("confirmation lists worker deepseek low", seen.confirm[0].message.includes("worker: opencode-go/deepseek-v4.1-flash at low"));
  eq("approved input model", input.model, "opencode-go/deepseek-v4.1-flash:low");
}
// User worker file is overridden by the package policy (still deepseek low).
{
  const input: any = { agent: "worker", task: "t" };
  const { ctx, seen } = makeCtx();
  await run(input, ctx);
  ok("worker file override shows deepseek", seen.confirm[0].message.includes("worker: opencode-go/deepseek-v4.1-flash at low"));
}
// Synthesizer gets Kimi at high; aliases resolve; tasks[] each gets its model.
{
  const input: any = { tasks: [
    { agent: "developer", task: "a", label: "lens A" },
    { agent: "swarm-synthesizer", task: "b" },
  ] };
  const { ctx, seen } = makeCtx({ approve: true });
  await run(input, ctx);
  eq("tasks confirmation count", seen.confirm.length, 1);
  ok("tasks lists developer deepseek", seen.confirm[0].message.includes("- developer (lens A): opencode-go/deepseek-v4.1-flash at low"));
  ok("tasks lists synthesizer kimi", seen.confirm[0].message.includes("- swarm-synthesizer: opencode-go/kimi-k3.2-flash at high"));
  eq("developer task model", input.tasks[0].model, "opencode-go/deepseek-v4.1-flash:low");
  eq("synthesizer task model", input.tasks[1].model, "opencode-go/kimi-k3.2-flash:high");
}
// Custom project agent uses its own file thinking when given an explicit model.
{
  const input: any = { agent: "custom", task: "t", model: "explicit/model" };
  const { ctx, seen } = makeCtx({ approve: true });
  await run(input, ctx);
  ok("explicit model with file thinking", seen.confirm[0].message.includes("custom: explicit/model at medium"));
  eq("explicit model keeps agent thinking", input.model, "explicit/model:medium");
}
// Explicit thinking suffix wins over agent override.
{
  const input: any = { agent: "worker", task: "t", model: "opencode-go/kimi-k3.2-flash:high" };
  const { ctx, seen } = makeCtx({ approve: true });
  await run(input, ctx);
  ok("explicit thinking displayed", seen.confirm[0].message.includes("worker: opencode-go/kimi-k3.2-flash at high"));
  eq("explicit thinking preserved", input.model, "opencode-go/kimi-k3.2-flash:high");
}
// No UI: blocked, never inherits silently.
{
  const input: any = { agent: "worker", task: "t" };
  const { ctx, seen } = makeCtx({ hasUI: false, approve: true });
  const result = await run(input, ctx);
  ok("no UI blocks", result?.block === true);
  ok("no UI reason lists models", result?.reason.includes("opencode-go/deepseek-v4.1-flash at low"));
  eq("no UI never asks", seen.confirm.length, 0);
  eq("no UI leaves model unset", input.model, undefined);
}
// Reject + select alternative: model replaced, different agents asked separately.
{
  const input: any = { tasks: [
    { agent: "worker", task: "a" },
    { agent: "swarm-synthesizer", task: "b" },
  ] };
  const pick = "opencode-go/kimi-k3.2-flash";
  const { ctx, seen } = makeCtx({ confirm: () => false });
  ctx.ui.select = async (title: string, options: string[]) => {
    seen.select.push({ title, options });
    return pick;
  };
  await run(input, ctx);
  eq("two agents prompt twice", seen.select.length, 2);
  ok("select title names worker", seen.select[0].title.includes('"worker"'));
  ok("select title names synthesizer", seen.select[1].title.includes('"swarm-synthesizer"'));
  eq("worker alternative", input.tasks[0].model, "opencode-go/kimi-k3.2-flash:low");
  eq("synthesizer alternative keeps high", input.tasks[1].model, "opencode-go/kimi-k3.2-flash:high");
}
// Reject + Other typed model, explicit thinking preserved.
{
  const input: any = { agent: "worker", task: "t" };
  const { ctx, seen } = makeCtx({ confirm: () => false });
  ctx.ui.select = async (title: string, options: string[]) => {
    seen.select.push({ title, options });
    return options[options.length - 1];
  };
  ctx.ui.input = async (title: string) => {
    seen.input.push({ title });
    return "openrouter/other:medium";
  };
  await run(input, ctx);
  eq("other input asked", seen.input.length, 1);
  eq("other model keeps typed thinking", input.model, "openrouter/other:medium");
}
// Reject + cancel blocks and leaves model unset.
{
  const input: any = { agent: "worker", task: "t" };
  const { ctx } = makeCtx({ confirm: () => false });
  ctx.ui.select = async () => undefined;
  const result = await run(input, ctx);
  ok("cancelled alternative blocks", result?.block === true);
  ok("cancel reason names agent", result?.reason.includes('"worker"'));
  eq("cancelled leaves model unset", input.model, undefined);
}
// Resume does not ask; malformed/non-subagent calls pass.
{
  const input: any = { resume: "run-id" };
  const { ctx, seen } = makeCtx();
  const result = await run(input, ctx);
  eq("resume passes", result, undefined);
  eq("resume does not confirm", seen.confirm.length, 0);
  const other = await handler({ toolName: "bash", input: { command: "true" } }, ctx);
  eq("non-subagent passes", other, undefined);
  const empty = await handler({ toolName: "subagent", input: {} }, ctx);
  eq("empty input passes", empty, undefined);
}
process.exit(process.exitCode ?? 0);
EOF
MODEL_POLICY_WORK="${work}" MODEL_POLICY_EXT="${repo_root}/extensions/model-policy.ts" "${jiti}" "${work}/probe.ts" \
  || { echo "FAIL: model policy check failed (see above)" >&2; exit 1; }
echo "OK: global model defaults written and every subagent launch gated with approval or alternative"
