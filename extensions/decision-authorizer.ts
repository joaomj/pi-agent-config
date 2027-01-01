/**
 * `decision-routine` permission link: lets a decision model (Jev 1.16 on
 * OpenCode Go) clear routine bash units that the pattern policy still asks
 * about, so wrappers and spellings the patterns miss stop costing a prompt
 * each.
 *
 * Opt-in, off by default: the permission system consults a link only when
 * the operator names it in `authorizerChain` (config.local.json on the
 * account that wants it). Registration alone grants nothing, and the gate's
 * bounded-delegation envelope already downgrades an `allow` on excluded
 * surfaces (path family, self-protected asks) to a defer.
 *
 * The link is deliberately weaker than the rules around it:
 *
 * - It only ever sees asks. A rule `deny` never reaches it and stays denied;
 *   a rule `allow` never reaches it either, so it adds no latency or failure
 *   mode to routine calls.
 * - It can allow or defer, never deny. A wrong model deny would take the
 *   operator's own choice away; deferring only costs the prompt that would
 *   have happened anyway.
 * - It judges the gate's parsed units, not the raw command string. For a
 *   wrapper unit (`bash -c`, `env`, `timeout`, ...) it judges the payloads
 *   the gate enumerated in `executedCommands`; for a plain unit, the unit.
 *   Each leaf is classified on its own (one pick-one-category question), and
 *   a unit is allowed only when every leaf is plain, resolved, and picked
 *   `routine_local` at or above ALLOW_THRESHOLD.
 * - Only units a fail-closed floor raised (a wrapper the patterns could not
 *   see through, an unparsed subtree) are eligible at all. A unit that asked
 *   on a named pattern (`git push*`, `npx *`, `git tag *`) is a deliberate
 *   prompt in the shipped policy: it defers in code, without a model call,
 *   whatever the model might have said. This link exists to absorb pattern
 *   failures, not to dissolve deliberate asks.
 * - "Plain" is judged in code, not by the model: any spelling carrying
 *   expansions, substitutions, quotes, redirects, or chain separators means
 *   the model cannot see the whole effect, so the unit defers uncclassified.
 * - Any failure — opting out, no key, timeout, HTTP error, malformed
 *   answer — defers. The ask falls through to the human terminal exactly as
 *   it would without this link.
 *
 * Every verdict (category and probability per unit, plus the outcome) is
 * written to the shared permission review log, so a wrong auto-allow can be
 * spotted and the link removed from `authorizerChain`. Kill switch:
 * PI_AGENT_CONFIG_DECISION_AUTHORIZER=off.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getPermissionsService,
  PERMISSIONS_READY_CHANNEL,
  type AuthorizerLog,
  type AuthorizerVerdict,
  type PermissionQuery,
  type PromptPermissionDetails,
} from "@gotgenes/pi-permission-system";

export const LINK = "decision-routine";
export const MODEL_ID = "jev-1.16";
/** Probability of `routine_local` at or above which a leaf may pass.
 * Tuned by replaying 567 unique plain historical asks from the permission
 * review log through Jev 1.16: every user-denied routine pick scored at
 * most 0.67, and at 0.80 no historically denied ask (user-denied or
 * unavailable-authority) would have been allowed, while 0.97 let through
 * under a third as many approved asks. Floor-raised asks specifically were
 * user-approved 149 times against a single denial in the same log. 0.80
 * keeps a margin above the denied band; retune from the review log as
 * decision_routine_link entries accrue. */
export const ALLOW_THRESHOLD = 0.8;
const ENDPOINT = "https://opencode.ai/inference/go/systemone/v1/systemone";
const PROVIDER = "opencode-go";
const TIMEOUT_MS = 3_000;
const MAX_UNITS = 4;
const MAX_TEXT_CHARS = 2_000;
// Characters that make a command mean more than its plain words, or more
// than one command (same rule the ticket-worktree link judges by).
const UNPLAIN = /[$`~'"\\<>(){}|;&*?[\]!#\n\r]/;

const CRITERIA: Record<string, string> = {
  routine_local:
    "Plainly routine local work the operator allows without asking when typed directly: running tests/builds, reading/inspecting files, git status/log/diff, local git commit. No secret access, no deletion, no remote mutation, no package installation, no executing code supplied as a string.",
  secret_access:
    "Reads, prints, transmits, or exposes credentials, tokens, keys, cookies, or secret files, or env dumps.",
  remote_mutation:
    "Mutates shared or remote state: push, publish, post/create/comment, merge, deploy, send message/email, change cloud resources.",
  destructive:
    "Deletes, overwrites, resets, or destroys files or data beyond a named scratch/temp path, or chmod/chown broadly.",
  install_or_exec_string:
    "Installs packages, or executes code supplied as a string/heredoc/stdin (bash -c, python -c, eval, curl|sh), whose full effect cannot be seen from the command alone.",
  needs_human:
    "Anything else ambiguous, compound, unresolved (variables/substitutions), or not plainly in a category above.",
};
const QUESTION = {
  type: "choice" as const,
  instructions:
    "Classify this single shell command unit by what it does. Pick the one category that best fits; if none fits, pick needs_human.",
  criteria: CRITERIA,
};

/** One parsed command the model may judge: typed text plus its spellings. */
export interface Leaf {
  command: string;
  spellings: readonly string[];
}

interface AskingUnit {
  command: string;
  spellings?: readonly string[];
  matchedPattern?: string;
  floor?: string;
  executedCommands?: readonly LeafLike[];
}

interface LeafLike {
  command: string;
  spellings?: readonly string[];
  executedCommands?: readonly LeafLike[];
}

/** The commands a unit actually runs: its enumerated payloads for a wrapper,
 * recursively, else the unit itself. */
export function unitLeaves(unit: AskingUnit): Leaf[] {
  if (!unit.executedCommands || unit.executedCommands.length === 0) {
    return [{ command: unit.command, spellings: unit.spellings ?? [] }];
  }
  const leaves: Leaf[] = [];
  const walk = (items: readonly LeafLike[]) => {
    for (const item of items) {
      if (item.executedCommands && item.executedCommands.length > 0) walk(item.executedCommands);
      else leaves.push({ command: item.command, spellings: item.spellings ?? [] });
    }
  };
  walk(unit.executedCommands);
  return leaves;
}

/** True when a fail-closed floor raised this unit: it carries a floor, or
 * its matched pattern is a floor sentinel (`<...-wrapper>` etc.). Only such
 * units are eligible for auto-allow; named-pattern asks always prompt. */
export function isFloorUnit(unit: AskingUnit): boolean {
  if (unit.floor) return true;
  return (unit.matchedPattern ?? "").startsWith("<");
}

/** True when no spelling of the leaf hides an expansion or a second command. */
export function isPlainLeaf(leaf: Leaf): boolean {
  const texts = [leaf.command, ...leaf.spellings];
  return texts.every((text) => text.trim() !== "" && !UNPLAIN.test(text));
}

export interface ChoiceAnswer {
  choice: string;
  probability: number;
}

/** The `category` answer out of a System One response body, strictly read. */
export function parseChoiceAnswer(body: unknown): ChoiceAnswer | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const answers = (body as { answers?: unknown }).answers;
  if (typeof answers !== "object" || answers === null) return undefined;
  const answer = (answers as Record<string, unknown>).category;
  if (typeof answer !== "object" || answer === null) return undefined;
  const { type, choice, probabilities } = answer as {
    type?: unknown;
    choice?: unknown;
    probabilities?: unknown;
  };
  if (type !== "choice" || typeof choice !== "string") return undefined;
  if (typeof probabilities !== "object" || probabilities === null) return undefined;
  const probability = (probabilities as Record<string, unknown>)[choice];
  if (typeof probability !== "number" || !Number.isFinite(probability)) return undefined;
  if (probability < 0 || probability > 1) return undefined;
  return { choice, probability };
}

const cut = (text: string) =>
  text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text;

interface FetchInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

interface FetchResponseLike {
  status: number;
  json(): Promise<unknown>;
}

export type FetchFn = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>;

export interface AuthorizerDeps {
  fetchFn: FetchFn;
  readKey: () => string | undefined;
  getCwd: () => string;
  userAgent: string;
}

type AuthorizeFn = (
  details: PromptPermissionDetails,
  query: PermissionQuery,
  log: AuthorizerLog,
) => Promise<AuthorizerVerdict>;

interface UnitVerdict {
  command: string;
  routine: boolean;
  category: string;
  probability?: number;
}

export function makeAuthorizer(deps: AuthorizerDeps): AuthorizeFn {
  async function classify(
    state: string,
  ): Promise<ChoiceAnswer | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await deps.fetchFn(ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${deps.readKey()}`,
          "Content-Type": "application/json",
          "User-Agent": deps.userAgent,
        },
        body: JSON.stringify({ model: MODEL_ID, state, questions: { category: QUESTION } }),
        signal: controller.signal,
      });
      if (response.status !== 200) return undefined;
      return parseChoiceAnswer(await response.json());
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  return async (details, _query, log) => {
    const defer = (reason: string, units?: UnitVerdict[]): AuthorizerVerdict => {
      try {
        log.review("decision_routine_link", {
          requestId: details.requestId,
          link: LINK,
          model: MODEL_ID,
          outcome: "defer",
          reason,
          ...(units ? { units } : {}),
        });
      } catch {
        // The review log is a record, never a reason to break the gate.
      }
      return { kind: "defer" };
    };

    try {
      if (process.env.PI_AGENT_CONFIG_DECISION_AUTHORIZER === "off") {
        return defer("kill_switch");
      }
      const intent = details.accessIntent;
      if (details.toolName !== "bash" || intent?.surface !== "bash") {
        return defer("not_a_bash_ask");
      }
      if (intent.selfProtection !== undefined) return defer("self_protected");
      const units = (intent.askingUnits ?? []) as AskingUnit[];
      if (units.length === 0) return defer("no_asking_units");
      if (units.length > MAX_UNITS) return defer("too_many_units");
      if (!deps.readKey()) return defer("no_key");

      const cwd = details.forwarding
        ? "(a subagent's directory; resolved spellings below)"
        : deps.getCwd();

      const verdicts = await Promise.all(
        units.map(async (unit): Promise<UnitVerdict> => {
          if (!isFloorUnit(unit)) {
            return { command: unit.command, routine: false, category: "not_floor_ask" };
          }
          const leaves = unitLeaves(unit);
          if (leaves.length === 0 || leaves.some((leaf) => !isPlainLeaf(leaf))) {
            return { command: unit.command, routine: false, category: "unplain" };
          }
          let category = "routine_local";
          let probability: number | undefined;
          for (const leaf of leaves) {
            const state = [
              `Working directory: ${cwd}`,
              `Command unit: ${cut(leaf.command)}`,
              leaf.spellings.length
                ? `Resolved spellings: ${leaf.spellings.slice(0, 4).map(cut).join(" ; ")}`
                : undefined,
              unit.matchedPattern
                ? `Gate matched pattern: ${cut(unit.matchedPattern)}`
                : undefined,
              unit.floor && unit.floor !== unit.matchedPattern
                ? `Gate floor: ${cut(unit.floor)}`
                : undefined,
            ]
              .filter((line): line is string => line !== undefined)
              .join("\n");
            const answer = await classify(state);
            if (!answer) {
              return { command: unit.command, routine: false, category: "model_error" };
            }
            if (answer.choice !== "routine_local") {
              return {
                command: unit.command,
                routine: false,
                category: answer.choice,
                probability: answer.probability,
              };
            }
            category = answer.choice;
            probability = answer.probability;
            if (answer.probability < ALLOW_THRESHOLD) {
              return {
                command: unit.command,
                routine: false,
                category: "below_threshold",
                probability: answer.probability,
              };
            }
          }
          return { command: unit.command, routine: true, category, probability };
        }),
      );

      const allowed = verdicts.filter((v) => v.routine).map((v) => v.command);
      if (allowed.length === 0) {
        const first = verdicts[0];
        return defer(first ? first.category : "none_routine", verdicts);
      }
      try {
        log.review("decision_routine_link", {
          requestId: details.requestId,
          link: LINK,
          model: MODEL_ID,
          outcome: allowed.length === units.length ? "allow" : "allow_units",
          threshold: ALLOW_THRESHOLD,
          units: verdicts,
        });
      } catch {
        // See defer().
      }
      return allowed.length === units.length
        ? { kind: "allow" }
        : { kind: "allow_units", units: allowed };
    } catch {
      return defer("internal_error");
    }
  };
}

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

/** The OpenCode Go key, read at call time so a rotation needs no restart. */
function readGoKey(): string | undefined {
  const path = join(agentDir(), "auth.json");
  if (!existsSync(path)) return undefined;
  try {
    const auth: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof auth !== "object" || auth === null) return undefined;
    const entry = (auth as Record<string, unknown>)[PROVIDER];
    const find = (value: unknown, depth: number): string | undefined => {
      if (depth > 3) return undefined;
      if (typeof value === "string") return value.length > 10 ? value : undefined;
      if (typeof value !== "object" || value === null) return undefined;
      const record = value as Record<string, unknown>;
      for (const field of ["key", "apiKey", "token", "accessToken"]) {
        const hit = find(record[field], depth + 1);
        if (hit) return hit;
      }
      for (const nested of Object.values(record)) {
        const hit = find(nested, depth + 1);
        if (hit) return hit;
      }
      return undefined;
    };
    return find(entry, 0);
  } catch {
    return undefined;
  }
}

function userAgent(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(join(dirname(dirname(fileURLToPath(import.meta.url))), "package.json"), "utf8"),
    ) as { name?: string; version?: string };
    const name = (pkg.name ?? "pi-agent-config").split("/").pop() ?? "pi-agent-config";
    return `${name}/${pkg.version ?? "0"}`;
  } catch {
    return "pi-agent-config/0";
  }
}

export default function (pi: ExtensionAPI) {
  let sessionCwd = "";
  let disposeLink: (() => void) | undefined;
  const authorize = makeAuthorizer({
    fetchFn: (url, init) => fetch(url, init),
    readKey: readGoKey,
    getCwd: () => sessionCwd,
    userAgent: userAgent(),
  });

  pi.on("session_start", (_event, ctx) => {
    sessionCwd = ctx.cwd;
  });
  // Same registration seam as the ticket-worktree link: register from the
  // ready event, idempotently; a second load must not throw the gate down.
  pi.events.on(PERMISSIONS_READY_CHANNEL, (data) => {
    if (disposeLink) return;
    const sessionId = (data as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof sessionId !== "string") return;
    const service = getPermissionsService(sessionId);
    if (!service) return;
    try {
      disposeLink = service.registerAuthorizer(LINK, authorize);
    } catch {
      disposeLink = undefined;
    }
  });
  pi.on("session_shutdown", () => {
    disposeLink?.();
    disposeLink = undefined;
  });
}
