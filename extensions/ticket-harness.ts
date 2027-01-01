/**
 * Holds an approved ticket contract and keeps the agent from settling while
 * the contract's done check fails.
 *
 * The ticket skill writes the approved contract to `ticket-contract.md`
 * (in the worktree's Git path) at Gate A, with a `Key:`/`Worktree:`/`Base:`/
 * `Done:` header over the contract text. This extension loads that file
 * itself, so no tool call is needed to activate a contract. From then on:
 *
 * - the contract stays in the system prompt, so compaction cannot drop it;
 * - before the agent settles, the done command runs in the worktree, the
 *   worktree must have no uncommitted changes to tracked files, and no line
 *   the branch adds since its base may name a tracker key such as PROJ-123.
 *   When any of these fails, the agent gets the output and continues, at most
 *   MAX_CONTINUATIONS times per operator message.
 *
 * The done command runs here only when the permission policy, or the
 * `ticket-worktree` link below, allows it without a prompt, because a command
 * run here does not pass the permission gate. Otherwise the agent is told
 * to run it with `bash`.
 *
 * While a contract holds, the run works without the operator:
 *
 * - `ask_user` is blocked; the agent picks, says why in the commit, and lists
 *   the pick at the next gate.
 * - Each run, from the operator's message, has a time budget (25 min, or
 *   PI_TICKET_BUDGET_MINUTES). Every tool result shows the minutes used; once
 *   the budget is spent, tool calls are blocked and the run ends with a
 *   catch-up instead of a done-check continuation.
 * - A bash command that failed with the same output LOOP_LIMIT times in a row
 *   is blocked from running again unchanged.
 * - The `ticket-worktree` permission link allows the routine commands in
 *   ROUTINE when this session runs in the contract's worktree, and for `rm`
 *   and `chmod` only when every path resolves inside it. It judges the whole
 *   bash command, so a chain (`cd / && rm x`) or a command it cannot read
 *   plainly (expansions, quotes, redirects) still asks.
 *
 * A resumed session reloads the contract from the file, and it ends when
 * the worktree is removed after the PR opens.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  getPermissionsService,
  PERMISSIONS_READY_CHANNEL,
  type PromptPermissionDetails,
} from "@gotgenes/pi-permission-system";

const CONTRACT_FILE = "ticket-contract.md";
const SECTION = "ticket_contract";
const MAX_CONTINUATIONS = 2;
const DONE_TIMEOUT_MS = 300_000;
const OUTPUT_TAIL = 3000;
const MAX_KEY_HITS = 20;
// Tracker keys such as PROJ-123. A slug key from a ticket without an id would
// match ordinary code, so it is not checked.
const TRACKER_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
const BUDGET_VARIABLE = "PI_TICKET_BUDGET_MINUTES";
const DEFAULT_BUDGET_MINUTES = 25;
const LOOP_LIMIT = 3;
const LINK = "ticket-worktree";
// Commands the link allows in the ticket's worktree: local, and undone with
// Git or by deleting the worktree. `rm` and `chmod` take paths, which must
// stay inside the worktree.
const ROUTINE = /^(git\s+commit|npm\s+(install|i|ci)|npx)(\s|$)/;
const PATH_COMMANDS = new Set(["rm", "chmod"]);
// Characters that make a command mean more than its plain words, or more
// than one command.
const UNPLAIN = /[$`~'"\\<>(){}|;&*?[\]!#\n\r]/;

interface Contract {
  key: string;
  worktree: string;
  base: string;
  done: string;
  text: string;
}

function readBudgetMinutes(): { minutes: number; error?: string } {
  const raw = process.env[BUDGET_VARIABLE];
  if (raw === undefined || raw === "") return { minutes: DEFAULT_BUDGET_MINUTES };
  const minutes = Number(raw);
  if (Number.isFinite(minutes) && minutes > 0) return { minutes };
  return {
    minutes: DEFAULT_BUDGET_MINUTES,
    error: `ticket-harness: ${BUDGET_VARIABLE} is "${raw}", not a positive number of minutes. Using ${DEFAULT_BUDGET_MINUTES}. Set it to a value such as 25, or unset it.`,
  };
}

export default function (pi: ExtensionAPI) {
  const budget = readBudgetMinutes();
  let contract: Contract | undefined;
  let continuations = 0;
  // The budget runs from the operator's message, or from the contract when it came later.
  let runStartedAt = Date.now();
  let recordedAt = 0;
  // The last failure of each bash command in this run, and how often it repeated.
  let failures = new Map<string, { output: string; count: number }>();
  let sessionCwd = "";
  let disposeLink: (() => void) | undefined;
  // The permission system shows the link only the units still asking.
  // The contract section this run's prompt started with.
  let promptSection: string | undefined;

  const section = () =>
    contract && existsSync(contract.worktree)
      ? `Approved contract for ${contract.key}. Do not relax its done check.\n\n${contract.text}`
      : undefined;

  const active = () => (contract && existsSync(contract.worktree) ? contract : undefined);
  const minutesUsed = () => (Date.now() - Math.max(runStartedAt, recordedAt)) / 60_000;
  const budgetSpent = () => minutesUsed() >= budget.minutes;

  pi.on("session_start", async (_event, ctx) => {
    contract = (await loadFromFile(ctx)) ?? undefined;
    if (contract) recordedAt = Date.now();
    sessionCwd = ctx.cwd;
    if (budget.error) ctx.ui.notify(budget.error, "warning");
  });
  // The permission system's authorizer chain consults this link only when
  // the policy names it (`authorizerChain`), ahead of the prompt. Register
  // from its ready event; a repeat emission is a no-op.
  pi.events.on(PERMISSIONS_READY_CHANNEL, (data) => {
    if (disposeLink) return;
    const sessionId = (data as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof sessionId !== "string") return;
    const service = getPermissionsService(sessionId);
    if (service) disposeLink = service.registerAuthorizer(LINK, authorize);
  });
  pi.on("session_tree", async (_event, ctx) => {
    contract = (await loadFromFile(ctx)) ?? undefined;
    if (contract) recordedAt = Date.now();
  });
  pi.on("session_shutdown", () => {
    disposeLink?.();
    disposeLink = undefined;
  });

  function permissionsService(ctx: ExtensionContext) {
    const sessionId = ctx.sessionManager?.getSessionId?.();
    return sessionId ? getPermissionsService(sessionId) : undefined;
  }

  async function authorize(details: PromptPermissionDetails) {
    const current = active();
    if (!current || details.toolName !== "bash" || !sameDirectory(sessionCwd, current.worktree)) {
      return { kind: "defer" as const };
    }
    const whole = details.command ?? "";
    // A `cd` anywhere in the chain moves where its relative paths land, so
    // the link's worktree check cannot judge the units after it.
    if (/(^|[;&|\n]\s*)cd(\s|$)/.test(whole)) return { kind: "defer" as const };
    const asking = details.accessIntent?.askingUnits;
    // Judge every spelling of a unit, not only its typed text: a preceding
    // `cd` shows up in the resolved spellings (`cd /elsewhere && rm scratch`
    // carries an absolute spelling outside the worktree), while the typed
    // text alone looks routine.
    const units = asking
      ? asking.map((unit) => ({ command: unit.command, spellings: unit.spellings ?? [] }))
      : whole
        ? [{ command: whole, spellings: [] }]
        : [];
    if (units.length === 0) return { kind: "defer" as const };
    const routineUnits = units.filter((unit) =>
      [unit.command, ...unit.spellings].every((text) => isRoutine(text, current.worktree)),
    );
    const routine = routineUnits.map((unit) => unit.command);
    if (routine.length === 0) return { kind: "defer" as const };
    return routine.length === units.length
      ? { kind: "allow" as const }
      : { kind: "allow_units" as const, units: routine };
  }

  /** True when the policy, or the link for this session, runs `command` in the worktree without a prompt. */
  async function allowedWithoutPrompt(ctx: ExtensionContext, command: string, worktree: string): Promise<boolean> {
    try {
      const check = permissionsService(ctx)?.checkPermission("bash", command);
      if (check?.state === "allow") return true;
      // The shipped policy denies every `rm`/`rmdir` outright, but the link
      // is the authority for removals inside the worktree (the former
      // gate's rm verdict made those ask-level here). A deny from any
      // other rule still wins.
      const askLike =
        check?.state === "ask" ||
        (check?.state === "deny" && (check.matchedPattern === "rm *" || check.matchedPattern === "rmdir *"));
      return (
        askLike &&
        disposeLink !== undefined &&
        sameDirectory(sessionCwd, worktree) &&
        isRoutine(command, worktree)
      );
    } catch {
      return false;
    }
  }

  /** The contract in the file the ticket skill writes, when this session's repo has one. */
  async function loadFromFile(ctx: ExtensionContext): Promise<Contract | undefined> {
    const located = await pi.exec(
      "git",
      ["-C", ctx.cwd, "rev-parse", "--path-format=absolute", "--git-path", CONTRACT_FILE],
      { timeout: 10_000 },
    );
    if (located.code !== 0) return undefined;
    const path = located.stdout.trim();
    if (!path || !existsSync(path)) return undefined;
    const parsed = parseContractFile(readFileSync(path, "utf8"));
    if (!parsed) {
      ctx.ui.notify(`ticket-harness: ${path} is not a readable contract file (Key/Worktree/Base/Done header, then ---); ignoring it.`, "warning");
      return undefined;
    }
    const problems = await validateContract(parsed);
    if (problems.length) {
      ctx.ui.notify(`ticket-harness: contract in ${path} is invalid: ${problems.join("; ")}. Ignoring it.`, "warning");
      return undefined;
    }
    return parsed;
  }

  async function validateContract(params: Contract): Promise<string[]> {
    const problems: string[] = [];
    if (!isAbsolute(params.worktree) || !existsSync(params.worktree)) problems.push(`worktree ${params.worktree} is not an existing absolute path`);
    if (!params.done.trim()) problems.push("done is empty");
    else if (isAbsolute(params.worktree) && existsSync(params.worktree)) {
      const base = await pi.exec("git", ["-C", params.worktree, "rev-parse", "--verify", `${params.base}^{commit}`], { timeout: 30_000 });
      if (base.code !== 0) problems.push(`base ${params.base} is not a commit in ${params.worktree}`);
    }
    return problems;
  }

  pi.on("before_agent_start", async (event) => {
    if (event.messageType === "user") {
      continuations = 0;
      runStartedAt = Date.now();
      failures = new Map();
    }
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

  pi.on("tool_call", async (event) => {
    const current = active();
    if (!current) return;
    if (budgetSpent()) {
      return {
        block: true,
        reason:
          `The ${budget.minutes} min budget for ${current.key} is spent. Make no more tool calls: reply with a catch-up ` +
          "of what is done, what is left, and what you would do next.",
      };
    }
    if (event.toolName === "ask_user") {
      return {
        block: true,
        reason:
          `Ticket ${current.key} runs without the operator. Pick the option you would recommend, give the reason in ` +
          "the commit message, and list the pick at the next gate.",
      };
    }
    const command = (event.input as { command?: unknown }).command;
    if (event.toolName === "bash" && typeof command === "string" && (failures.get(command)?.count ?? 0) >= LOOP_LIMIT) {
      return {
        block: true,
        reason:
          `This command failed the same way ${LOOP_LIMIT} times in a row. Change the approach, or stop and report ` +
          "the blocker in one line.",
      };
    }
  });

  pi.on("tool_result", async (event) => {
    const current = active();
    if (!current) return;
    const command = (event.input as { command?: unknown }).command;
    if (event.toolName === "bash" && typeof command === "string") {
      if (event.isError) {
        const output = fingerprint(event.content);
        const last = failures.get(command);
        failures.set(command, { output, count: last?.output === output ? last.count + 1 : 1 });
      } else {
        failures.delete(command);
      }
    }
    const used = `[${current.key}: ${Math.floor(minutesUsed())} of ${budget.minutes} min used]`;
    return { content: [...event.content, { type: "text", text: used }], structuredContent: event.structuredContent };
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    // A removed worktree means the PR is open or the ticket was dropped.
    const current = active();
    if (!current || continuations >= MAX_CONTINUATIONS || budgetSpent()) return;
    const { worktree, base, done, key } = current;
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

    if (await allowedWithoutPrompt(ctx, done, worktree)) {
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

/** Parse a contract file: `Key:`/`Worktree:`/`Base:`/`Done:` lines, `---`, then the contract text. */
function parseContractFile(content: string): Contract | undefined {
  const cut = content.indexOf("\n---");
  if (cut < 0) return undefined;
  const header = content.slice(0, cut);
  const text = content.slice(cut + 4).trim();
  const field = (name: string) => header.match(new RegExp(`^${name}:\\s*(.+)$`, "m"))?.[1]?.trim() ?? "";
  const contract: Contract = { key: field("Key"), worktree: field("Worktree"), base: field("Base"), done: field("Done"), text };
  return contract.key && contract.worktree && contract.base && contract.done && text ? contract : undefined;
}

/**
 * True when `command`, run in `worktree`, is one plain ROUTINE command, or an
 * `rm` or `chmod` whose every path is inside `worktree`.
 */
function isRoutine(command: string, worktree: string): boolean {
  const text = command.trim();
  if (UNPLAIN.test(text)) return false;
  // `npm install` is routine only as a local install: flags that target a
  // global or external prefix (`-g`, `--global`, `--prefix`, `-C`,
  // `--location=global`) mutate directories outside the worktree.
  if (/^npm\s+(?:install|i|ci)(?:\s|$)/.test(text)) {
    const words = text.split(/\s+/);
    for (let w = 0; w < words.length; w++) {
      const word = words[w];
      if (/^-[A-Za-z]*g/.test(word) && !word.startsWith("--")) return false;
      if (/^--global(?:=|$)/.test(word) || word.startsWith("--prefix")) return false;
      if (/^-[A-Za-z]*C/.test(word) && !word.startsWith("--")) return false;
      if (word === "--location=global" || (word === "--location" && words[w + 1] === "global")) return false;
      if (/^-[A-Za-z]*L=global$/.test(word)) return false;
      if ((word === "-L" || /^-[A-Za-z]*L$/.test(word)) && words[w + 1] === "global") return false;
    }
  }
  if (ROUTINE.test(text)) return true;
  const [name, ...args] = text.split(/\s+/);
  if (!PATH_COMMANDS.has(name)) return false;
  // Words that start with a dash are options until `--`; every word after it is a path.
  // Long options are not routine: `--reference=...` would otherwise masquerade as
  // chmod's mode operand and smuggle its target past the check below.
  const operands: string[] = [];
  let options = true;
  for (const arg of args) {
    if (options && arg === "--") options = false;
    else if (options && arg.startsWith("--")) return false;
    else if (options && name === "chmod" && /^-[A-Za-z]*[LH]/.test(arg)) return false;
    else if (!options || !arg.startsWith("-")) operands.push(arg);
  }
  // A trailing slash (or `/.`) dereferences a symlink operand: `rm -rf link/`
  // deletes the target's contents, not the link, so such operands are never routine.
  if (operands.some((path) => /\/\.?$/.test(path))) return false;
  // A `..` segment can step out through a symlink (`link/../target`); resolving
  // it lexically first would hide the escape, so such paths are never routine.
  if (operands.some((path) => path.split("/").includes(".."))) return false;
  // chmod's first operand is the mode.
  if (name === "chmod" && !/^(?:[0-7]{3,4}|[augo]*[=+-][rwxXstugo]*)$/.test(operands[0] ?? "")) return false;
  const paths = operands.slice(name === "chmod" ? 1 : 0);
  return paths.length > 0 && paths.every((path) => inside(resolve(worktree, path), worktree, name === "chmod"));
}

/**
 * True when `path` is below `root`. Symlinks are resolved in its parent, and
 * in `path` itself when `follow` is set, as chmod follows a final link and rm
 * removes the link.
 */
function inside(path: string, root: string, follow: boolean): boolean {
  try {
    const top = realpathSync(root);
    const real = follow && existsSync(path) ? realpathSync(path) : resolve(realpathSync(dirname(path)), basename(path));
    return real.startsWith(top + sep);
  } catch {
    return false;
  }
}

/** A short digest of a tool result's text, to tell one failure from another. */
function fingerprint(content: readonly { type: string; text?: string }[]): string {
  const text = content.map((part) => (part.type === "text" ? part.text ?? "" : "")).join("\n");
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** True when both paths exist and name the same directory. */
function sameDirectory(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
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
