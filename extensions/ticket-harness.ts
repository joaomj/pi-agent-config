/**
 * Holds an approved ticket contract and keeps the agent from settling while
 * the contract's done check fails.
 *
 * The ticket skill calls `ticket_contract` once the operator approves the
 * contract at Gate A. From then on:
 *
 * - the contract stays in the system prompt, so compaction cannot drop it;
 * - before the agent settles, the done command runs in the worktree, the
 *   worktree must have no uncommitted changes to tracked files, and no line
 *   the branch adds since its base may name a tracker key such as PROJ-123.
 *   When any of these fails, the agent gets the output and continues, at most
 *   MAX_CONTINUATIONS times per operator message.
 *
 * The done command runs here only when the permission policy allows it
 * without a prompt, because a command run here does not pass the bash
 * permission gate. Otherwise the agent is told to run it with `bash`.
 *
 * The contract lives in the tool result details, so a resumed session gets it
 * back, and it ends when the worktree is removed after the PR opens.
 */

import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const TOOL = "ticket_contract";
const SECTION = "ticket_contract";
const MAX_CONTINUATIONS = 2;
const DONE_TIMEOUT_MS = 300_000;
const OUTPUT_TAIL = 3000;
const MAX_KEY_HITS = 20;
// Tracker keys such as PROJ-123. A slug key from a ticket without an id would
// match ordinary code, so it is not checked.
const TRACKER_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

interface Contract {
  key: string;
  worktree: string;
  base: string;
  done: string;
  text: string;
}

export default function (pi: ExtensionAPI) {
  let contract: Contract | undefined;
  let continuations = 0;
  // The contract section this run's prompt started with.
  let promptSection: string | undefined;

  const section = () =>
    contract && existsSync(contract.worktree)
      ? `Approved contract for ${contract.key}. Do not relax its done check.\n\n${contract.text}`
      : undefined;

  const restore = (ctx: ExtensionContext) => {
    contract = undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === TOOL) {
        contract = (entry.message.details as { contract?: Contract } | undefined)?.contract ?? contract;
      }
    }
  };
  pi.on("session_start", async (_event, ctx) => restore(ctx));
  pi.on("session_tree", async (_event, ctx) => restore(ctx));

  pi.registerTool({
    name: TOOL,
    label: "Ticket contract",
    description:
      "Record the ticket contract the operator approved at Gate A. Before you settle, the harness then runs the " +
      "done command in the worktree, checks that tracked files are committed, and checks that no line added since " +
      "the base names the ticket key. Calling it again replaces the contract.",
    promptSnippet: "Record the approved ticket contract so its done check runs before you settle",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", description: "Ticket key, as in the contract's Ticket line" },
        worktree: { type: "string", description: "Absolute path of the ticket's worktree" },
        base: { type: "string", description: "The ref the branch started from, such as origin/main" },
        done: { type: "string", description: "The contract's Done command, run with bash in the worktree" },
        text: { type: "string", description: "The approved contract text" },
      },
      required: ["key", "worktree", "base", "done", "text"],
      additionalProperties: false,
    } as any,
    async execute(_id, params: Contract) {
      const problems = [];
      if (!isAbsolute(params.worktree) || !existsSync(params.worktree)) problems.push(`worktree ${params.worktree} is not an existing absolute path`);
      if (!params.done.trim()) problems.push("done is empty");
      else if (isAbsolute(params.worktree) && existsSync(params.worktree)) {
        const base = await pi.exec("git", ["-C", params.worktree, "rev-parse", "--verify", `${params.base}^{commit}`], { timeout: 30_000 });
        if (base.code !== 0) problems.push(`base ${params.base} is not a commit in ${params.worktree}`);
      }
      if (problems.length > 0) throw new Error(`${TOOL}: ${problems.join("; ")}. Create the worktree first, then call ${TOOL} again.`);
      contract = { ...params };
      return {
        content: [{ type: "text", text: `Contract for ${params.key} recorded. Its done check runs in ${params.worktree} before you settle.` }],
        details: { contract },
      };
    },
  });

  pi.on("before_agent_start", async (event) => {
    if (event.messageType === "user") continuations = 0;
    const sections = event.systemPromptOptions.sections;
    promptSection = section();
    if (promptSection) sections[SECTION] = promptSection;
    else delete sections[SECTION];
  });

  // A contract recorded or replaced during the run reaches the prompt with the
  // next request, and again after a compaction, as a system message that
  // patches the section.
  pi.on("context", async (event) => {
    const current = section();
    if (!current || current === promptSection) return;
    return { messages: [...event.messages, { role: "system", content: "", sections: { [SECTION]: current }, timestamp: Date.now() }] };
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    // A removed worktree means the PR is open or the ticket was dropped.
    if (!contract || !existsSync(contract.worktree) || continuations >= MAX_CONTINUATIONS) return;
    const { worktree, base, done, key } = contract;
    const failures: string[] = [];

    const status = await pi.exec("git", ["-C", worktree, "status", "--porcelain", "--untracked-files=no"], { timeout: 30_000 });
    if (status.code !== 0) failures.push(`git status failed in ${worktree}:\n${status.stderr.trim()}`);
    else if (status.stdout.trim()) failures.push(`Tracked files have uncommitted changes:\n${status.stdout.trim()}`);

    if (TRACKER_KEY.test(key)) {
      const diff = await pi.exec("git", ["-C", worktree, "diff", "--unified=0", "--no-color", `${base}...HEAD`], { timeout: 30_000 });
      if (diff.code !== 0) failures.push(`git diff ${base}...HEAD failed in ${worktree}:\n${diff.stderr.trim()}`);
      else {
        const hits = addedLinesNaming(diff.stdout, key);
        if (hits.length > 0) {
          failures.push(
            `These added lines name the ticket key ${key}. Code and comments must not; commits and PRs may:\n` +
              hits.slice(0, MAX_KEY_HITS).join("\n"),
          );
        }
      }
    }

    if (await allowedWithoutPrompt(ctx, done)) {
      const run = await pi.exec("bash", ["-c", done], { cwd: worktree, timeout: DONE_TIMEOUT_MS });
      if (run.code !== 0) {
        const output = `${run.stdout}\n${run.stderr}`.trim().slice(-OUTPUT_TAIL);
        const why = run.killed ? `did not finish in ${DONE_TIMEOUT_MS / 1000} s` : `exited ${run.code}`;
        failures.push(`The done check \`${done}\` ${why}:\n${output}`);
      }
    } else {
      failures.push(`The harness cannot run the done check \`${done}\` without a permission prompt. Run it with bash in ${worktree} and report the result.`);
    }

    if (failures.length === 0) return;
    continuations++;
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: "ticket-harness",
          display: true,
          content:
            `Ticket ${key} is not done (check ${continuations} of ${MAX_CONTINUATIONS}).\n\n${failures.join("\n\n")}\n\n` +
            "Fix the cause and run the check again. If you stopped on purpose because only the operator can unblock you, " +
            "reply with the blocker in one line.",
        },
      ],
      continue: true,
    };
  });
}

/** `file: line` for each line `diff` adds that names `key` as a whole word. */
function addedLinesNaming(diff: string, key: string): string[] {
  const word = new RegExp(`(^|[^A-Za-z0-9_-])${key}(?![0-9])`);
  const hits: string[] = [];
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) file = line.replace(/^\+\+\+ (b\/)?/, "");
    else if (line.startsWith("+") && word.test(line.slice(1))) hits.push(`${file}: ${line.slice(1).trim()}`);
  }
  return hits;
}

/** True only when the permission policy would run `command` without asking. */
async function allowedWithoutPrompt(ctx: ExtensionContext, command: string): Promise<boolean> {
  try {
    const { getPermissionsService } = await import("@gotgenes/pi-permission-system");
    return getPermissionsService(ctx.sessionManager.getSessionId())?.checkPermission("bash", command).state === "allow";
  } catch {
    return false;
  }
}
