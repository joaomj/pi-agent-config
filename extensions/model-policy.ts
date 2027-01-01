/**
 * Keeps the package's model policy in Pi's global settings and asks the user
 * to approve the models of every subagent launch.
 *
 * The policy is written to `~/.pi/agent/settings.json` and `models.json` at
 * startup so every session and every subagent inherits it without a project
 * override: Muse Ember 1.1 at xhigh thinking is the main/parent and
 * synthesizer model (`opencode-go/muse-ember-1.1:xhigh`); the same model at
 * medium thinking is the default for subagents
 * (`opencode-go/muse-ember-1.1:medium`), because on the $10 Go plan it buys
 * the most worker tasks per token spent; the policy model carries explicit
 * 250k context and 20k output limits.
 *
 * Before a `subagent` launch executes, the gate lists the resolved model and
 * thinking for every agent/task and asks for a yes. A no asks which model
 * each agent should use instead. A launch without a UI is blocked, never
 * allowed to inherit the session model silently.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const MODEL_POLICY = {
  provider: "opencode-go",
  main: { model: "muse-ember-1.1", thinking: "xhigh" },
  subagent: { model: "muse-ember-1.1", thinking: "medium" },
  synthesizer: { model: "muse-ember-1.1", thinking: "xhigh" },
  contextWindow: 250000,
  maxTokens: 20000,
} as const;

type JsonObject = Record<string, unknown>;

interface AgentDefaults {
  name: string;
  model?: string;
  thinking?: string;
  aliases: string[];
  source: "builtin" | "user" | "project";
}

interface Launch {
  task: JsonObject;
  agent: string;
  label?: string;
  model: string;
  thinking?: string;
  spec: string;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const BUILTIN_AGENTS: Record<string, { aliases: string[] }> = {
  worker: { aliases: ["developer", "coder", "implementer"] },
  reviewer: { aliases: ["code-reviewer"] },
  oracle: { aliases: ["advisor"] },
  researcher: { aliases: ["research"] },
};

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readObject(path: string): JsonObject {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as unknown;
  } catch (error) {
    throw new Error(`model-policy: ${path} is not valid JSON; fix or remove it. ${(error as Error).message}`);
  }
  if (!isObject(parsed)) throw new Error(`model-policy: ${path} must contain a JSON object.`);
  return parsed;
}

function writeObject(path: string, value: JsonObject): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

function ensureObject(parent: JsonObject, key: string): JsonObject {
  const current = parent[key];
  const next = isObject(current) ? current : {};
  parent[key] = next;
  return next;
}

function modelKey(model: string): string {
  return `${MODEL_POLICY.provider}/${model}`;
}

function modelSpec(model: string, thinking: string): string {
  return `${modelKey(model)}:${thinking}`;
}

/** Write the package's model defaults into the global Pi settings and models files. */
export function applyModelPolicy(dir = agentDir()): boolean {
  const settingsPath = join(dir, "settings.json");
  const modelsPath = join(dir, "models.json");
  const settingsBefore = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : "";
  const modelsBefore = existsSync(modelsPath) ? readFileSync(modelsPath, "utf8") : "";
  const settings = readObject(settingsPath);
  const models = readObject(modelsPath);

  settings.defaultProvider = MODEL_POLICY.provider;
  settings.defaultModel = MODEL_POLICY.main.model;
  settings.defaultThinkingLevel = MODEL_POLICY.main.thinking;

  const thinkingLevels = ensureObject(settings, "modelThinkingLevels");
  thinkingLevels[modelKey(MODEL_POLICY.subagent.model)] = MODEL_POLICY.subagent.thinking;
  // Written last so the main-session effort wins when main and subagent share
  // a model; subagent launches carry their thinking explicitly in the spec.
  thinkingLevels[modelKey(MODEL_POLICY.main.model)] = MODEL_POLICY.main.thinking;

  const subagents = ensureObject(settings, "subagents");
  subagents.defaultModel = modelSpec(MODEL_POLICY.subagent.model, MODEL_POLICY.subagent.thinking);
  subagents.synthesizerModel = modelSpec(MODEL_POLICY.synthesizer.model, MODEL_POLICY.synthesizer.thinking);
  const overrides = ensureObject(subagents, "agentOverrides");
  for (const name of [...Object.keys(BUILTIN_AGENTS), "swarm-worker"]) {
    overrides[name] = {
      ...(isObject(overrides[name]) ? overrides[name] : {}),
      model: modelKey(MODEL_POLICY.subagent.model),
      thinking: MODEL_POLICY.subagent.thinking,
    };
  }
  overrides["swarm-synthesizer"] = {
    ...(isObject(overrides["swarm-synthesizer"]) ? overrides["swarm-synthesizer"] : {}),
    model: modelKey(MODEL_POLICY.synthesizer.model),
    thinking: MODEL_POLICY.synthesizer.thinking,
  };

  const providers = ensureObject(models, "providers");
  const provider = ensureObject(providers, MODEL_POLICY.provider);
  const modelOverrides = ensureObject(provider, "modelOverrides");
  for (const model of [MODEL_POLICY.main.model, MODEL_POLICY.subagent.model]) {
    modelOverrides[model] = {
      ...(isObject(modelOverrides[model]) ? modelOverrides[model] : {}),
      contextWindow: MODEL_POLICY.contextWindow,
      maxTokens: MODEL_POLICY.maxTokens,
    };
  }

  const settingsNext = `${JSON.stringify(settings, null, 2)}\n`;
  const modelsNext = `${JSON.stringify(models, null, 2)}\n`;
  let changed = false;
  if (settingsNext !== settingsBefore) {
    writeObject(settingsPath, settings);
    changed = true;
  }
  if (modelsNext !== modelsBefore) {
    writeObject(modelsPath, models);
    changed = true;
  }
  return changed;
}

function normalizeThinking(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const lower = value.trim().toLowerCase();
  return (THINKING_LEVELS as readonly string[]).includes(lower) ? lower : undefined;
}

function parseModelSpec(spec: string): { model: string; thinking?: string } {
  let raw = spec.trim();
  let thinking: string | undefined;
  const colon = raw.lastIndexOf(":");
  if (colon > 0) {
    const maybe = normalizeThinking(raw.slice(colon + 1));
    if (maybe) {
      thinking = maybe;
      raw = raw.slice(0, colon);
    }
  }
  return { model: raw, thinking };
}

function withThinking(model: string, thinking: string | undefined): string {
  const parsed = parseModelSpec(model);
  const level = parsed.thinking ?? thinking;
  return level ? `${parsed.model}:${level}` : parsed.model;
}

function parseFrontmatter(content: string): Record<string, string> {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const fields: Record<string, string> = {};
  for (const line of (match?.[1] ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    fields[trimmed.slice(0, colon).trim()] = trimmed.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
  }
  return fields;
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  const inner = raw.trim().startsWith("[") && raw.trim().endsWith("]") ? raw.trim().slice(1, -1) : raw.trim();
  return inner.split(",").map((item) => item.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
}

function readAgentDir(dir: string, source: "user" | "project"): AgentDefaults[] {
  if (!existsSync(dir)) return [];
  const agents: AgentDefaults[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  for (const fileName of names) {
    if (!fileName.endsWith(".md")) continue;
    const filePath = join(dir, fileName);
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const fields = parseFrontmatter(content);
    const name = (fields.name || fileName.slice(0, -3)).trim();
    if (!name) continue;
    agents.push({
      name,
      model: fields.model || undefined,
      thinking: normalizeThinking(fields.thinking),
      aliases: parseList(fields.aliases),
      source,
    });
  }
  return agents;
}

function loadLaunchAgents(cwd: string): AgentDefaults[] {
  const byName = new Map<string, AgentDefaults>();
  for (const name of Object.keys(BUILTIN_AGENTS)) {
    byName.set(name, { name, aliases: BUILTIN_AGENTS[name].aliases, source: "builtin" });
  }
  for (const agent of readAgentDir(join(agentDir(), "agents"), "user")) {
    byName.set(agent.name.toLowerCase(), agent);
  }
  for (const agent of readAgentDir(join(cwd, ".pi", "agents"), "project")) {
    byName.set(agent.name.toLowerCase(), agent);
  }
  return [...byName.values()];
}

function findAgent(name: string, agents: readonly AgentDefaults[]): AgentDefaults | undefined {
  const target = name.trim().toLowerCase();
  if (!target) return undefined;
  return agents.find((agent) =>
    agent.name.toLowerCase() === target || agent.aliases.some((alias) => alias.toLowerCase() === target));
}

function isSynthesizer(agent: string): boolean {
  return agent.trim().toLowerCase() === "swarm-synthesizer";
}

function resolveAgentDefaults(name: string, cwd: string): AgentDefaults {
  const agents = loadLaunchAgents(cwd);
  const found = findAgent(name, agents);
  const settings = readObject(join(agentDir(), "settings.json"));
  const subagents = isObject(settings.subagents) ? settings.subagents : {};
  const overrides = isObject(subagents.agentOverrides) ? subagents.agentOverrides : {};
  const agent: AgentDefaults = found ?? { name: name.trim(), aliases: [], source: "builtin" };
  if (!found) {
    const canonical = agent.name;
    const matchingKey = Object.keys(overrides).find((key) => key.toLowerCase() === canonical.toLowerCase());
    if (matchingKey && isObject(overrides[matchingKey])) {
      const override = overrides[matchingKey] as JsonObject;
      if (typeof override.model === "string" && override.model.trim()) agent.model = override.model.trim();
      agent.thinking = normalizeThinking(override.thinking) ?? agent.thinking;
    }
    return agent;
  }
  const override = Object.entries(overrides).find(([key]) => key.toLowerCase() === agent.name.toLowerCase())?.[1];
  if (isObject(override)) {
    if (typeof override.model === "string" && override.model.trim()) agent.model = override.model.trim();
    agent.thinking = normalizeThinking(override.thinking) ?? agent.thinking;
  }
  return agent;
}

function resolveLaunch(task: JsonObject, cwd: string): Launch | undefined {
  const agentName = typeof task.agent === "string" ? task.agent.trim() : "";
  if (!agentName) return undefined;
  const agent = resolveAgentDefaults(agentName, cwd);
  const explicitModel = typeof task.model === "string" && task.model.trim() ? task.model.trim() : undefined;
  const rawModel = explicitModel ?? agent.model ?? modelKey(
    isSynthesizer(agentName) ? MODEL_POLICY.synthesizer.model : MODEL_POLICY.subagent.model,
  );
  const parsed = parseModelSpec(rawModel);
  const roleThinking = isSynthesizer(agentName) ? MODEL_POLICY.synthesizer.thinking : MODEL_POLICY.subagent.thinking;
  const thinking = parsed.thinking ?? agent.thinking ?? roleThinking;
  const model = parsed.model;
  return {
    task,
    agent: agentName,
    label: typeof task.label === "string" && task.label.trim() ? task.label.trim() : undefined,
    model,
    thinking,
    spec: thinking ? `${model}:${thinking}` : model,
  };
}

function collectLaunches(input: JsonObject, cwd: string): { kind: "tasks" | "single"; launches: Launch[] } | undefined {
  if (typeof input.resume === "string" && input.resume.trim()) return undefined;
  if (Array.isArray(input.tasks) && input.tasks.length > 0) {
    const launches = input.tasks
      .filter((task): task is JsonObject => isObject(task))
      .map((task) => resolveLaunch(task, cwd))
      .filter((launch): launch is Launch => launch !== undefined);
    return launches.length > 0 ? { kind: "tasks", launches } : undefined;
  }
  if (typeof input.agent === "string" && input.agent.trim() && typeof input.task === "string" && input.task.trim()) {
    const launch = resolveLaunch(input, cwd);
    return launch ? { kind: "single", launches: [launch] } : undefined;
  }
  return undefined;
}

function candidateModels(ctx: ExtensionContext): string[] {
  const models: string[] = [];
  const add = (provider: unknown, id: unknown) => {
    if (typeof provider === "string" && provider && typeof id === "string" && id) models.push(`${provider}/${id}`);
  };
  for (const entry of ctx.scopedModels ?? []) add(entry.model?.provider, entry.model?.id);
  if (models.length === 0) {
    let available: readonly { provider?: unknown; id?: unknown }[] = [];
    try {
      available = ctx.modelRegistry.getAvailable() as unknown as readonly { provider?: unknown; id?: unknown }[];
    } catch {
      available = [];
    }
    for (const model of available) add(model.provider, model.id);
  }
  add(MODEL_POLICY.provider, MODEL_POLICY.main.model);
  add(MODEL_POLICY.provider, MODEL_POLICY.subagent.model);
  return [...new Set(models)];
}

async function askAlternativeModel(
  ctx: ExtensionContext,
  agent: string,
  launches: Launch[],
): Promise<string | undefined> {
  const proposed = launches.map((launch) => launch.model);
  const options = [...new Set([...proposed, ...candidateModels(ctx)])];
  const other = "Other (type provider/model)";
  const choice = await ctx.ui.select(`Rejected. Which model should subagent "${agent}" use?`, [...options, other]);
  if (!choice) return undefined;
  const picked = choice === other ? await ctx.ui.input(`Model for subagent "${agent}" (provider/model[:thinking]):`) : choice;
  if (!picked || !picked.trim()) return undefined;
  const roleThinking = isSynthesizer(agent) ? MODEL_POLICY.synthesizer.thinking : MODEL_POLICY.subagent.thinking;
  return withThinking(picked.trim(), roleThinking);
}

function approvalLines(launches: Launch[]): string {
  return launches.map((launch) => {
    const label = launch.label ? ` (${launch.label})` : "";
    const thinking = launch.thinking ? ` at ${launch.thinking}` : "";
    return `- ${launch.agent}${label}: ${launch.model}${thinking}`;
  }).join("\n");
}

export default function (pi: ExtensionAPI) {
  applyModelPolicy();

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "subagent") return;
    const input = isObject(event.input) ? event.input : {};
    const collected = collectLaunches(input, ctx.cwd || process.cwd());
    if (!collected) return;
    const { launches } = collected;

    if (!ctx.hasUI) {
      return {
        block: true,
        reason: `Subagent model approval needs a UI; blocked instead of inheriting the session model. Proposed models:\n${approvalLines(launches)}`,
      };
    }

    const approved = await ctx.ui.confirm(
      "Approve subagent models?",
      `These subagents will run with:\n${approvalLines(launches)}`,
    );

    if (approved) {
      for (const launch of launches) launch.task.model = launch.spec;
      return;
    }

    const byAgent = new Map<string, Launch[]>();
    for (const launch of launches) {
      const key = launch.agent;
      const list = byAgent.get(key) ?? [];
      list.push(launch);
      byAgent.set(key, list);
    }
    const chosen = new Map<string, string>();
    for (const [agent, list] of byAgent) {
      const picked = await askAlternativeModel(ctx, agent, list);
      if (!picked) {
        return { block: true, reason: `Subagent launch cancelled: no model chosen for "${agent}".` };
      }
      chosen.set(agent, picked);
    }
    for (const launch of launches) launch.task.model = chosen.get(launch.agent)!;
  });
}
