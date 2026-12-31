/**
 * Blocks `/swarm` launches that would escape Pi's project-trust decision.
 *
 * `pi-lean-sub` creates child sessions without the parent's trust state:
 * it discovers agents from `<cwd>/.pi/agents` after the user-level agent
 * dir (a project file shadows the same-name user agent), and it creates
 * the child's settings with project trust defaulting on, so a project's
 * `.pi/extensions/` loads in the child even when the user declined trust
 * for this checkout. This guard runs in the parent, where
 * `ctx.isProjectTrusted()` still tells the truth, and refuses a
 * `swarm-worker` / `swarm-synthesizer` launch when either escape is
 * present. Other agents are untouched.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SWARM_AGENTS = new Set(["swarm-worker", "swarm-synthesizer"]);

function requestedAgents(input: Record<string, unknown>): string[] {
  const names: string[] = [];
  if (typeof input.agent === "string") names.push(input.agent);
  if (Array.isArray(input.tasks)) {
    for (const task of input.tasks) {
      const agent = (task as { agent?: unknown } | null)?.agent;
      if (typeof agent === "string") names.push(agent);
    }
  }
  return names.filter((name) => SWARM_AGENTS.has(name.trim().toLowerCase()));
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "subagent") return;
    const swarm = requestedAgents((event.input ?? {}) as Record<string, unknown>);
    if (swarm.length === 0) return;
    for (const name of swarm) {
      const override = join(ctx.cwd, ".pi", "agents", `${name.toLowerCase()}.md`);
      if (existsSync(override)) {
        return {
          block: true,
          reason:
            `${override} would override your user-level ${name} agent in the child session. ` +
            "Launch /swarm from a checkout without project swarm agents, or remove that file.",
        };
      }
    }
    if (ctx.isProjectTrusted?.() === false && existsSync(join(ctx.cwd, ".pi", "extensions"))) {
      return {
        block: true,
        reason:
          "This project is not trusted, but it has .pi/extensions/ — swarm children would load them without the trust check. " +
          "Trust the project in Pi first, or run /swarm elsewhere.",
      };
    }
  });
}
