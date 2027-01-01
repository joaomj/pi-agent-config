/**
 * Blocks launches that would escape Pi's project-trust decision or run
 * without its permission gate.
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
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SWARM_AGENTS = new Set(["swarm-worker", "swarm-synthesizer"]);

/** Tool names lean-sub treats as built in; a child whose tools are all in this set loads no extensions. */
const BUILTIN_TOOLS = new Set(["read", "grep", "find", "ls", "bash", "edit", "write", "contact_supervisor"]);
/** Built-in agents whose tools are all built in, so their children run with no permission gate. */
const UNGATED_BUILTINS = new Map<string, string>([
  ["worker", "worker"], ["developer", "worker"], ["coder", "worker"], ["implementer", "worker"],
  ["reviewer", "reviewer"], ["code-reviewer", "reviewer"],
  ["oracle", "oracle"], ["advisor", "oracle"],
]);

/** The `tools:` list of the custom agent file at `path`, or undefined when it declares none. */
function customTools(path: string): string[] | undefined {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
  const line = frontmatter?.split(/\r?\n/).find((l) => /^tools\s*:/.test(l.trim()));
  if (!line) return undefined;
  return line.slice(line.indexOf(":") + 1).split(",").map((tool) => tool.trim()).filter(Boolean);
}

/** The custom agent file lean-sub would resolve for `name` in `dir`, project shadowing user. */
function customAgentFile(name: string, dir: string, agentDir: string): { path: string; tools?: string[] } | undefined {
  const wanted = name.trim().toLowerCase();
  for (const agentsDir of [join(dir, ".pi", "agents"), join(agentDir, "agents")]) {
    if (!existsSync(agentsDir)) continue;
    let files: string[];
    try {
      files = readdirSync(agentsDir).filter((f) => f.endsWith(".md"));
    } catch {
      continue;
    }
    for (const file of files) {
      const path = join(agentsDir, file);
      const declared = file.slice(0, -3).toLowerCase();
      try {
        const fm = readFileSync(path, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
        const nameLine = fm.split(/\r?\n/).find((l) => /^(name|aliases)\s*:/.test(l.trim()));
        if (nameLine) {
          const declaredName = /^name\s*:/.test(nameLine.trim()) ? nameLine.slice(nameLine.indexOf(":") + 1).trim().toLowerCase() : declared;
          const listed = nameLine.slice(nameLine.indexOf(":") + 1).split(/[\s,[\]]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
          if (declaredName === wanted || listed.includes(wanted)) return { path, tools: customTools(path) };
        }
      } catch {
        continue;
      }
      if (declared === wanted) return { path, tools: customTools(path) };
    }
  }
  return undefined;
}

/** True when the child for `agentName` launched from `cwd` would load extensions (hence the gate). */
function loadsExtensions(agentName: string, cwd: string): boolean {
  const canonical = UNGATED_BUILTINS.get(agentName.trim().toLowerCase());
  if (!canonical) return true;
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const custom = customAgentFile(agentName, cwd, agentDir) ?? customAgentFile(canonical, cwd, agentDir);
  return custom?.tools?.some((tool) => !BUILTIN_TOOLS.has(tool)) ?? false;
}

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
  const push = (rawTask: Record<string, unknown>) => {
    const cwd = typeof rawTask.cwd === "string" && rawTask.cwd ? rawTask.cwd : ".";
    out.push({
      dir: resolve(baseCwd, cwd),
      worktree: rawTask.worktree === true,
      agents: [typeof rawTask.agent === "string" ? rawTask.agent.trim().toLowerCase() : ""],
    });
  };
  if (Array.isArray(input.tasks) && input.tasks.length > 0) {
    for (const rawTask of input.tasks) {
      const task = (rawTask ?? {}) as Record<string, unknown>;
      if (!isSwarmAgent(task.agent) && !UNGATED_BUILTINS.has(typeof task.agent === "string" ? task.agent.trim().toLowerCase() : "")) continue;
      push(task);
    }
    return out;
  }
  if (isSwarmAgent(input.agent) || (typeof input.agent === "string" && UNGATED_BUILTINS.has(input.agent.trim().toLowerCase()))) {
    push(input);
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
        if (UNGATED_BUILTINS.has(name) && !loadsExtensions(name, baseCwd)) {
          return {
            block: true,
            reason:
              `The built-in "${name}" agent runs without extensions in lean-sub children, so it has no permission gate. ` +
              "Launch a custom agent whose tools list names an extension tool (such as fffind — the swarm skill bootstraps swarm-worker), or define your own gated custom agent under that name.",
          };
        }
        if (isSwarmAgent(name)) {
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
