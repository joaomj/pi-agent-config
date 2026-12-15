/**
 * Keeps any tool call from holding the session longer than one limit, 20 s by
 * default. After the limit the work continues in the background, and its
 * result arrives as a message that starts the next turn.
 *
 * - `bash`: pi-bg-bash moves a foreground command to the background after
 *   `PI_BG_BASH_PROMOTE_MS`, which it reads on every call; this extension sets
 *   it. pi-bg-bash never moves a call that sets `timeout` or a command that
 *   starts with `sleep`, so this extension moves a long `timeout` into the
 *   command (`deadline.mjs`, run by Node) and puts `:;` before `sleep`. The
 *   call keeps its deadline and still moves to the background.
 * - `codemode`: this extension registers the codemode tool itself, wrapped.
 *   Pi then skips its built-in copy and warns at every start while that copy
 *   is enabled, so this extension adds `-builtin:codemode` to the user's
 *   settings once. A script still running at the limit keeps running as task
 *   `cm-N`, and `codemode_kill` stops it.
 * - `subagent` (pi-subagents): a run is always async, so the call returns at
 *   once and pi-subagents reports the end.
 * - `bg_wait` (pi-subagents): a wait lasts at most the limit.
 *
 * In a subagent child (`PI_SUBAGENT_CHILD=1`) codemode is not backgrounded
 * and stays in the foreground: the child ends with its run, and a script still
 * running would be lost. Time spent waiting on a permission dialog is not limited; the call has
 * not started yet.
 *
 * pi-bg-bash writes its own 120 s default into the bash tool description, so
 * the codemode tool, which this extension registers, rewrites that sentence
 * with the real limit through its `prepareLoadout` hook. Pi runs that hook
 * when the active tools change, so after `/bgtimer` the description catches up
 * at the next change. A prompt rule states the limit for the other tools.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentToolResult,
  createCodemodeExtension,
  type ExtensionAPI,
  getAgentDir,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const VARIABLE = "PI_BG_BASH_PROMOTE_MS";
const DEFAULT_SECONDS = 20;
const RULE_START = "A tool call still running after";
const MESSAGE_TYPE = "background-codemode";
const BUILTIN_CODEMODE = "builtin:codemode";
const BG_BASH_SENTENCE =
  /A foreground command with no `timeout` still running after \d+ s \(unless it starts with `sleep`\) moves to the background on its own\./;

/**
 * Adds `-builtin:codemode` to the user's settings unless it is there, and
 * returns a notice for the user, or nothing when no change was needed. A
 * second run changes nothing.
 */
async function disableBuiltinCodemode(): Promise<{ level: "info" | "error"; text: string } | undefined> {
  const settings = SettingsManager.create(process.cwd(), getAgentDir(), { projectTrusted: false });
  const paths = settings.getGlobalSettings().extensions ?? [];
  if (paths.includes(`-${BUILTIN_CODEMODE}`)) return undefined;
  const fix = `add "-${BUILTIN_CODEMODE}" to "extensions" in ${join(getAgentDir(), "settings.json")}`;
  const failed = (errors: { error: Error }[]) => ({
    level: "error" as const,
    text:
      `foreground-limit could not turn off Pi's built-in codemode (${errors.map((e) => e.error.message).join("; ")}). ` +
      `Pi warns at every start until you ${fix}.`,
  });
  const loadErrors = settings.drainErrors();
  if (loadErrors.length > 0) return failed(loadErrors);
  // `+builtin:codemode` would load the built-in again, so this entry replaces any other one.
  settings.setExtensionPaths([...paths.filter((path) => path.replace(/^[+-]/, "") !== BUILTIN_CODEMODE), `-${BUILTIN_CODEMODE}`]);
  await settings.flush();
  const writeErrors = settings.drainErrors();
  if (writeErrors.length > 0) return failed(writeErrors);
  return {
    level: "info",
    text:
      "foreground-limit turned off Pi's built-in codemode in your settings; this package's codemode replaces it. " +
      "Restart Pi to clear the built-in:codemode warning.",
  };
}

function readStartupSeconds(): { seconds: number; error?: string } {
  const raw = process.env[VARIABLE];
  if (raw === undefined || raw === "") return { seconds: DEFAULT_SECONDS };
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) {
    return {
      seconds: DEFAULT_SECONDS,
      error:
        `foreground-limit: ${VARIABLE} is "${raw}", which is not a positive number of milliseconds. ` +
        `Using ${DEFAULT_SECONDS} s. Set it to a value such as 20000, or unset it.`,
    };
  }
  return { seconds: ms / 1000 };
}

const DEADLINE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "deadline.mjs");

function quote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** Wraps `command` so it stops after `timeout` seconds, as the `timeout` parameter would. */
export function withDeadline(command: string, timeout: number): string {
  return `${quote(process.execPath)} ${quote(DEADLINE_SCRIPT)} ${timeout} ${quote(command)}`;
}

/** `12.3s`, or `2m 5s` from a minute on. */
function formatRuntime(ms: number): string {
  const seconds = ms / 1000;
  return seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
}

export default function (pi: ExtensionAPI) {
  const startup = readStartupSeconds();
  let seconds = startup.seconds;
  let warned = false;
  process.env[VARIABLE] = String(Math.round(seconds * 1000));
  const inChild = process.env.PI_SUBAGENT_CHILD === "1";

  /** Background codemode scripts by task id; aborting one stops its script. */
  const tasks = new Map<string, AbortController>();
  let nextTask = 1;

  function report(id: string, startedAt: number, result: AgentToolResult<unknown> | Error) {
    const ran = formatRuntime(Date.now() - startedAt);
    const content =
      result instanceof Error
        ? [{ type: "text" as const, text: `Background task ${id} failed after ${ran}: ${result.message}` }]
        : [{ type: "text" as const, text: `Background task ${id} finished after ${ran}:` }, ...result.content];
    pi.sendMessage(
      { customType: MESSAGE_TYPE, content, display: true, details: { id } },
      { deliverAs: "steer", triggerTurn: true },
    );
  }

  /** `definition` with an `execute` that returns at the limit and lets the script finish as a task. */
  function backgrounding<T extends ToolDefinition<any, any>>(definition: T): T {
    return {
      ...definition,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const startedAt = Date.now();
        // The script gets its own signal, so Esc stops it only while the call is in the foreground.
        const controller = new AbortController();
        const forward = () => controller.abort(signal?.reason);
        if (signal?.aborted) forward();
        else signal?.addEventListener("abort", forward, { once: true });
        let moved = false;
        const run = definition.execute(
          toolCallId,
          params,
          controller.signal,
          (update) => (moved ? undefined : onUpdate?.(update)),
          ctx,
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<"limit">((resolve) => {
          timer = setTimeout(() => resolve("limit"), seconds * 1000);
        });
        try {
          const first = await Promise.race([run, limit]);
          if (first !== "limit") return first;
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener("abort", forward);
        }
        moved = true;
        const id = `cm-${nextTask++}`;
        tasks.set(id, controller);
        // `codemode_kill` removes its task first, so a killed script sends no message.
        const settle = (result: AgentToolResult<unknown> | Error) => {
          if (tasks.delete(id)) report(id, startedAt, result);
        };
        run.then(settle, (error) => settle(error instanceof Error ? error : new Error(String(error))));
        return {
          content: [
            {
              type: "text",
              text:
                `Script still running after ${seconds} s; moved to the background as task ${id}. ` +
                "Its result is reported automatically and starts your next turn: if nothing else is left, " +
                `end your turn now. \`codemode_kill\` with id ${id} stops it.`,
            },
          ],
          details: { calls: [] },
        };
      },
    };
  }

  const disabling = disableBuiltinCodemode().catch((error: unknown) => ({
    level: "error" as const,
    text: `foreground-limit could not turn off Pi's built-in codemode: ${error instanceof Error ? error.message : String(error)}`,
  }));
  let noticeShown = false;
  pi.on("session_start", async (_event, ctx) => {
    const notice = await disabling;
    if (notice && !noticeShown) ctx.ui.notify(notice.text, notice.level);
    noticeShown = true;
  });

  /** `definition` whose loadout also gives the bash tool description the real limit. */
  function describingLimit<T extends ToolDefinition<any, any>>(definition: T): T {
    return {
      ...definition,
      prepareLoadout(loadout) {
        const changes = definition.prepareLoadout?.(loadout);
        const bash = changes?.descriptions?.bash ?? loadout.declared.find((tool) => tool.name === "bash")?.description;
        if (!bash || !BG_BASH_SENTENCE.test(bash)) return changes;
        const sentence =
          `A foreground command still running after ${seconds} s moves to the background on its own, ` +
          "even with `timeout` or a leading `sleep`; the timeout still ends it.";
        return { ...changes, descriptions: { ...changes?.descriptions, bash: bash.replace(BG_BASH_SENTENCE, sentence) } };
      },
    };
  }

  // Run Pi's codemode extension against a `pi` whose registerTool wraps the tool.
  const wrapping = new Proxy(pi, {
    get(target, key) {
      if (key === "registerTool") {
        return (tool: ToolDefinition<any, any>) =>
          target.registerTool(
            tool.name !== "codemode" ? tool : inChild ? describingLimit(tool) : describingLimit(backgrounding(tool)),
          );
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  createCodemodeExtension()(wrapping);

  if (!inChild) {
    pi.registerTool({
      name: "codemode_kill",
      label: "Codemode kill",
      description: "Stop a codemode script that moved to the background, by its task id (cm-N).",
      parameters: Type.Object({ id: Type.String({ description: "Task id, such as cm-1" }) }),
      async execute(_toolCallId, { id }) {
        const task = tasks.get(id);
        if (!task) {
          const running = [...tasks.keys()].join(", ") || "none";
          throw new Error(`No background codemode task ${id} is running. Running: ${running}.`);
        }
        tasks.delete(id);
        task.abort(new Error(`stopped by codemode_kill`));
        return { content: [{ type: "text", text: `Stopped ${id}.` }], details: {} };
      },
    });

    pi.on("session_shutdown", () => {
      for (const task of tasks.values()) task.abort(new Error("session ended"));
      tasks.clear();
    });
  }

  pi.on("tool_call", (event) => {
    const input = event.input as Record<string, unknown>;
    if (event.toolName === "subagent" && input.action === undefined) {
      input.async = true;
      return;
    }
    if (event.toolName === "bg_wait" && input.nonBlocking !== true) {
      const limitMs = seconds * 1000;
      input.timeoutMs = Math.min(typeof input.timeoutMs === "number" ? input.timeoutMs : limitMs, limitMs);
      return;
    }
    if (event.toolName !== "bash" || !pi.getAllTools().some((tool) => tool.name === "bash_output")) return;
    // A background call already uses `timeout` as the task deadline.
    if (input.background || typeof input.command !== "string") return;
    if (typeof input.timeout === "number" && input.timeout > seconds) {
      input.command = withDeadline(input.command, input.timeout);
      delete input.timeout;
    } else if (/^\s*sleep(\s|$)/.test(input.command)) {
      input.command = `:; ${input.command}`;
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (startup.error && !warned) {
      warned = true;
      ctx.ui.notify(startup.error, "warning");
    }
    const options = event.systemPromptOptions;
    if (!options.selectedTools.includes("bash_output")) return;
    // A changed limit must replace the earlier rule, not sit next to it.
    options.promptGuidelines = options.promptGuidelines.filter((rule) => !rule.startsWith(RULE_START));
    options.promptGuidelines.push(
      `${RULE_START} ${seconds} s moves to the background: bash and codemode. \`subagent\` runs are always ` +
        `async, and \`bg_wait\` waits at most ${seconds} s. When a call returns a task id, end your turn if nothing ` +
        "else is left; the completion message starts the next one.",
    );
  });

  pi.registerCommand("bgtimer", {
    description: "Show or set the seconds before a tool call moves to the background",
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg.length > 0) {
        const next = Number(arg);
        if (!Number.isFinite(next) || next <= 0) {
          ctx.ui.notify("Usage: /bgtimer [seconds], for example /bgtimer 20", "warning");
          return;
        }
        seconds = next;
        process.env[VARIABLE] = String(Math.round(seconds * 1000));
      }
      ctx.ui.notify(
        `Tool calls move to the background after ${seconds} s (this session). ` +
          `Set ${VARIABLE} in milliseconds to change the startup value.`,
        "info",
      );
    },
  });
}
