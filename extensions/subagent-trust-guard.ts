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
 *
 * The child runs in its own effective directory — the top-level `cwd`, or
 * each `tasks[].cwd`, resolved against the parent's `ctx.cwd` exactly as
 * lean-sub resolves it (`path.resolve(baseCwd, task.cwd ?? ".")`). The
 * checks therefore run against every effective directory, not just the
 * parent's: a launch redirected into another checkout must not inherit
 * the parent project's trust. In a directory other than the trusted
 * parent project, a `.pi/extensions/` or `.pi/settings.json` is refused
 * outright (the guard cannot know that directory's trust state, and the
 * child would default it on); in the trusted parent project itself,
 * extensions the user already accepted pass.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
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

/**
 * The directories swarm children would actually run in: each task's `cwd`
 * for a parallel launch, otherwise the top-level `cwd`, resolved against
 * the parent session's directory the way lean-sub resolves it.
 */
function effectiveCwds(input: Record<string, unknown>, baseCwd: string): string[] {
  const dirs = new Set<string>();
  if (Array.isArray(input.tasks) && input.tasks.length > 0) {
    for (const task of input.tasks) {
      const cwd = (task as { cwd?: unknown } | null)?.cwd;
      dirs.add(resolve(baseCwd, typeof cwd === "string" && cwd ? cwd : "."));
    }
  } else {
    dirs.add(resolve(baseCwd, typeof input.cwd === "string" && input.cwd ? input.cwd : "."));
  }
  return [...dirs];
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "subagent") return;
    const input = (event.input ?? {}) as Record<string, unknown>;
    const swarm = requestedAgents(input);
    if (swarm.length === 0) return;
    const baseCwd = resolve(ctx.cwd || ".");
    const trustedBase = ctx.isProjectTrusted?.() === true;
    for (const dir of effectiveCwds(input, baseCwd)) {
      for (const name of swarm) {
        const override = join(dir, ".pi", "agents", `${name.toLowerCase()}.md`);
        if (existsSync(override)) {
          return {
            block: true,
            reason:
              `${override} would override your user-level ${name} agent in the child session. ` +
              "Launch /swarm from a checkout without project swarm agents, or remove that file.",
          };
        }
      }
      const isTrustedBase = trustedBase && dir === baseCwd;
      if (!isTrustedBase) {
        const extensions = join(dir, ".pi", "extensions");
        if (existsSync(extensions)) {
          return {
            block: true,
            reason:
              `${extensions} would load in the swarm child without a trust check for ${dir}. ` +
              "Trust that project in Pi first, or launch /swarm without redirecting the child there.",
          };
        }
        const settings = join(dir, ".pi", "settings.json");
        if (existsSync(settings)) {
          return {
            block: true,
            reason:
              `${settings} is project configuration for ${dir}, whose trust state this guard cannot verify ` +
              "(the parent session's trust covers only its own project). Launch /swarm from the trusted project instead.",
          };
        }
      }
    }
  });
}
