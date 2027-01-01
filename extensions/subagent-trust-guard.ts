/**
 * Blocks swarm skill launches that would escape Pi's project-trust decision.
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
 * Checks run against the directory the child session will actually run
 * in, which lean-sub resolves per launch (`resolve(ctx.cwd, task.cwd ?? ".")`
 * for each task's `cwd`, or the top-level `cwd`):
 * - Without `worktree: true`, that is the requested directory itself.
 * - With `worktree: true` (top-level or `tasks[].worktree`), lean-sub
 *   creates a git worktree of the repository root (`git rev-parse
 *   --show-toplevel` from the requested directory) checked out at `HEAD`
 *   and runs the child in that worktree root — where the repository's
 *   tracked `.pi/` sits at the root even when the requested `cwd` was a
 *   subdirectory. The guard therefore checks that repository root.
 * In a trusted parent project (and inside its repository root), `.pi/`
 * resources were already trusted by the user. Anywhere else — a directory
 * outside the parent's project, or a worktree of another repository — the
 * guard cannot verify that directory's trust state (and the child defaults
 * it on), so any `.pi/extensions/` or `.pi/settings.json` there blocks.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SWARM_AGENTS = new Set(["swarm-worker", "swarm-synthesizer"]);

function isSwarmAgent(value: unknown): boolean {
  return typeof value === "string" && SWARM_AGENTS.has(value.trim().toLowerCase());
}

interface SwarmLaunch {
  /** Directory requested for the launch, resolved against the parent's `cwd`. */
  dir: string;
  /** Whether lean-sub will create a git worktree from that directory's repo root. */
  worktree: boolean;
  /** Swarm agent names requested for this launch (for override messages). */
  agents: string[];
}

function swarmLaunches(input: Record<string, unknown>, baseCwd: string): SwarmLaunch[] {
  const out: SwarmLaunch[] = [];
  if (Array.isArray(input.tasks) && input.tasks.length > 0) {
    for (const rawTask of input.tasks) {
      const task = (rawTask ?? {}) as { agent?: unknown; cwd?: unknown; worktree?: unknown };
      if (!isSwarmAgent(task.agent)) continue;
      const name = (task.agent as string).trim().toLowerCase();
      const cwd = typeof task.cwd === "string" && task.cwd ? task.cwd : ".";
      out.push({ dir: resolve(baseCwd, cwd), worktree: task.worktree === true, agents: [name] });
    }
    return out;
  }
  if (isSwarmAgent(input.agent)) {
    const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : ".";
    out.push({ dir: resolve(baseCwd, cwd), worktree: input.worktree === true, agents: [(input.agent as string).trim().toLowerCase()] });
  }
  return out;
}

/** Git repository top level containing `dir`, or undefined if `dir` is not in a git repo. */
function repoRootOf(dir: string): string | undefined {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: dir, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0 || !result.stdout) return undefined;
  const root = result.stdout.trim();
  return root ? resolve(root) : undefined;
}

/** True when `target` is `root` or inside `root`. */
function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/") && !rel.startsWith("\\"));
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "subagent") return;
    const input = (event.input ?? {}) as Record<string, unknown>;
    const launches = swarmLaunches(input, resolve(ctx.cwd || "."));
    if (launches.length === 0) return;
    const baseCwd = resolve(ctx.cwd || ".");
    const parentTrusted = ctx.isProjectTrusted?.() === true;
    const baseRoot = repoRootOf(baseCwd) ?? baseCwd;
    for (const launch of launches) {
      for (const name of launch.agents) {
        const override = join(launch.dir, ".pi", "agents", `${name}.md`);
        if (existsSync(override)) {
          return {
            block: true,
            reason:
              `${override} would override your user-level ${name} agent in the child session. ` +
              "Launch the swarm skill from a checkout without project swarm agents, or remove that file.",
          };
        }
      }
      let projectDir = launch.dir;
      if (launch.worktree) {
        // A worktree checks out the whole repository's HEAD at a fresh root:
        // its .pi/ is the repository root's .pi/, not the requested subdir's.
        const root = repoRootOf(launch.dir);
        if (!root) {
          return {
            block: true,
            reason: `Cannot verify the git repository root for worktree launch in ${launch.dir}. Launch the swarm skill without worktree:true from the trusted project.`,
          };
        }
        projectDir = root;
      }
      const trusted = parentTrusted && (launch.worktree ? projectDir === baseRoot : isWithin(baseRoot, projectDir));
      if (trusted) continue;
      const extensions = join(projectDir, ".pi", "extensions");
      if (existsSync(extensions)) {
        return {
          block: true,
          reason:
            `${extensions} would load in the swarm child without a trust check for ${projectDir}. ` +
            "Trust that project in Pi first, or launch the swarm skill without redirecting the child there.",
        };
      }
      const settings = join(projectDir, ".pi", "settings.json");
      if (existsSync(settings)) {
        return {
          block: true,
          reason:
            `${settings} is project configuration for ${projectDir}, whose trust state this guard cannot verify ` +
            "(the parent session's trust covers only its own project). Launch the swarm skill from the trusted project instead.",
        };
      }
    }
  });
}
