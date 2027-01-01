/**
 * Keeps the package's model policy in Pi's global settings. Launches are
 * never put to the user: the gate stamps each subagent launch with its
 * resolved policy model and hard-blocks any (except the synthesizer,
 * deliberately staffed at main grade) that resolves to the session's own
 * model and thinking level, so parallel work never silently inherits the
 * expensive main model.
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
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const MODEL_POLICY = {
  provider: "opencode-go",
  // Ceiling on simultaneous subagent children (lean-sub reads the env var
  // per launch). A ceiling, not a target: fan-out size still follows the
  // task. A user-set env var always wins.
  maxConcurrency: 8,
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
  // A rename replaces the inode, so carry the target's mode across (or a
  // restrictive 0600 for a new file): these files can hold credentials, and
  // a deliberate 0600 must not widen to the umask default on rewrite.
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode });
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

/** Opt out of the startup rewrite with PI_AGENT_CONFIG_MODEL_POLICY=off. */
export function modelPolicyOptedOut(): boolean {
  const raw = (process.env.PI_AGENT_CONFIG_MODEL_POLICY ?? "").trim().toLowerCase();
  return raw === "off" || raw === "0" || raw === "false" || raw === "no";
}

/** Write the package's model defaults into the global Pi settings and models files. */
export function applyModelPolicy(dir = agentDir()): boolean {
  if (modelPolicyOptedOut()) return false;
  const settingsPath = join(dir, "settings.json");
  const modelsPath = join(dir, "models.json");
  const settingsBefore = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : "";
  const modelsBefore = existsSync(modelsPath) ? readFileSync(modelsPath, "utf8") : "";
  const settings = readObject(settingsPath);
  const models = readObject(modelsPath);

  // The main-session defaults are only filled in when unset. A value the
  // user picked themselves (for example with /thinking or /model, which Pi
  // persists here) is theirs and survives restarts; the policy-owned keys
  // below (subagent defaults, limits) are still rewritten every start.
  const filled = (key: string, value: string) => {
    const current = settings[key];
    if (typeof current !== "string" || !current.trim()) settings[key] = value;
  };
  filled("defaultProvider", MODEL_POLICY.provider);
  filled("defaultModel", MODEL_POLICY.main.model);
  filled("defaultThinkingLevel", MODEL_POLICY.main.thinking);

  const thinkingLevels = ensureObject(settings, "modelThinkingLevels");
  // Pi prefers this per-model map over defaultThinkingLevel at startup, and
  // /thinking's "set as default" writes only the default. So a map entry
  // this policy itself wrote earlier (the main thinking level) would keep
  // overriding a default the user has since chosen differently: drop that
  // stale entry and let the user's default win. Any other existing entry
  // is the user's per-model choice and stays. Subagent launches carry
  // their thinking explicitly in the spec, so the map needs no policy
  // entry for a model that is only ever a subagent either.
  const mainKey = modelKey(MODEL_POLICY.main.model);
  const existingLevel = thinkingLevels[mainKey];
  if (typeof existingLevel !== "string") {
    thinkingLevels[mainKey] = settings.defaultThinkingLevel as string;
  } else if (existingLevel === MODEL_POLICY.main.thinking && settings.defaultThinkingLevel !== existingLevel) {
    delete thinkingLevels[mainKey];
  }
  if (MODEL_POLICY.subagent.model !== MODEL_POLICY.main.model) {
    thinkingLevels[modelKey(MODEL_POLICY.subagent.model)] = MODEL_POLICY.subagent.thinking;
  }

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

/** The session's own model spec, e.g. `opencode-go/muse-ember-1.1:xhigh`. */
function sessionSpec(ctx: ExtensionContext): string {
  const model = ctx.model;
  if (model?.provider && model?.id) return `${model.provider}/${model.id}:${ctx.thinkingLevel ?? MODEL_POLICY.main.thinking}`;
  return modelSpec(MODEL_POLICY.main.model, MODEL_POLICY.main.thinking);
}

/** True when both specs name the same model at the same thinking level. */
function sameSpec(a: string, b: string): boolean {
  const pa = parseModelSpec(a);
  const pb = parseModelSpec(b);
  const bare = (model: string) => model.slice(model.lastIndexOf("/") + 1);
  return bare(pa.model) === bare(pb.model) && (pa.thinking ?? "") === (pb.thinking ?? "");
}

export default function (pi: ExtensionAPI) {
  process.env.PI_LEAN_SUBAGENTS_MAX_CONCURRENCY ??= String(MODEL_POLICY.maxConcurrency);
  // A corrupt or unreadable settings/models file must not throw out of the
  // factory: Pi discards a throwing extension wholesale, which would drop
  // this gate (stamping, blocking, ceiling) with no in-session signal.
  // Surface one notice instead, keep the handler registered, and fail
  // subagent launches closed until the file is fixed.
  let startupError: string | undefined;
  let startupNotice: string | undefined;
  if (!modelPolicyOptedOut()) {
    try {
      if (applyModelPolicy()) {
        startupNotice =
          "model-policy updated your global model defaults in settings.json/models.json. " +
          "Set PI_AGENT_CONFIG_MODEL_POLICY=off to opt out of this rewrite.";
      }
    } catch (error) {
      startupError = error instanceof Error ? error.message : String(error);
    }
  }
  pi.on("session_start", (_event, ctx) => {
    if (startupError) ctx.ui.notify(`model-policy: ${startupError} Subagent launches are blocked until it is fixed.`, "error");
    else if (startupNotice) ctx.ui.notify(startupNotice, "info");
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "subagent") return;
    const input = isObject(event.input) ? event.input : {};
    const resuming = typeof input.resume === "string" && input.resume.trim() !== "";
    if (startupError && !resuming) {
      return {
        block: true,
        reason: `Subagent launch blocked: model-policy could not read your model settings (${startupError}). Fix that file, then relaunch.`,
      };
    }
    let collected: ReturnType<typeof collectLaunches>;
    try {
      collected = collectLaunches(input, ctx.cwd || process.cwd());
    } catch (error) {
      return {
        block: true,
        reason: `Subagent launch blocked: model-policy could not resolve the launch model (${error instanceof Error ? error.message : String(error)}). Fix that file, then relaunch.`,
      };
    }
    if (!collected) return;
    const { launches } = collected;

    // Stamp every launch with its resolved spec so it can never inherit
    // the session model by omission.
    for (const launch of launches) launch.task.model = launch.spec;

    const session = sessionSpec(ctx);
    const offenders = launches.filter(
      (launch) => !isSynthesizer(launch.agent) && sameSpec(launch.spec, session),
    );
    if (offenders.length > 0) {
      const listed = offenders.map((launch) => `"${launch.agent}" on ${launch.spec}`).join(", ");
      const policySpec = modelSpec(MODEL_POLICY.subagent.model, MODEL_POLICY.subagent.thinking);
      // When the session itself runs at the policy default, naming that
      // default as the fix would re-block identically; suggest a level (or
      // model) that actually differs from this session instead.
      const suggestion = sameSpec(session, policySpec)
        ? "relaunch with the same model at a different thinking level than this session's (for example low), or with a different model."
        : `relaunch with a different model or thinking level (policy default: ${policySpec}).`;
      return {
        block: true,
        reason:
          `Subagent launch blocked: ${listed} resolves to the session's own model (${session}). ` +
          `Subagents must not run on the main session's model; ${suggestion}`,
      };
    }
    return;
  });
}
