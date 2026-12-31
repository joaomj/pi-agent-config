/**
 * The package's own permission gate: allow, ask, or deny every tool call
 * before it runs, from the shipped policy plus this account's overrides.
 *
 * Replaces the former third-party permission add-on, deliberately smaller:
 *
 * - The shipped policy (`permissions/permission-gate.json`, merged over the
 *   account's `local.json` by `permission-policy.ts` into `config.json`)
 *   decides by last matching pattern per surface. The default is **allow**:
 *   a surface or command no rule matches runs without a prompt. The shipped
 *   bash rules therefore list only the exceptions: denies for destructive
 *   or credential-exposing actions, asks for actions others can see (push,
 *   merge, PR and issue writes, cloud changes) and for installs (package
 *   managers, a shell fed from stdin such as `curl ... | sh`), and narrow
 *   allow exceptions last, so e.g. commits are silent while `git add -A`
 *   is denied and `chmod +x` is allowed but other `chmod` is denied.
 * - Bash commands are read with a real shell parser (`unbash`, the same
 *   approach pi-guard uses): every command the shell would run — in
 *   chains, pipelines, substitutions, loops and conditionals — is a unit,
 *   sliced from the source by its position. Mid-word redirections such
 *   as `2>&1` are the parser's business, not a splitter's. Only when the
 *   parser rejects the command does the older hand splitter (top-level
 *   `&&`, `||`, `;`, `|`, `|&`, background `&`; a redirection's `&` is not
 *   a separator) take over. Each unit is judged on its own, after stripping leading
 *   assignments and wrappers (`env`, `exec`, `nohup`, `time`, `timeout`,
 *   `nice`, `stdbuf`, token-based so `/usr/bin/env` and `env -S` judge the
 *   underlying command, and unknown wrapper options ask) and CLI global
 *   options (`git -C <dir> push`, `kubectl -n <ns> delete`, `gh -R o/r pr create`).
 *   Command substitutions (including process substitutions) are judged
 *   too, as is the payload of `bash -c <payload>`: the payload is judged
 *   as its own command instead of inheriting the shell's blanket allow.
 *   Units that hand a command to another program without the gate seeing
 *   it as a unit — `find -exec`, awk `system(`, sed's `e` command, `xargs`,
 *   `setsid`, `flock`, `watch`, `git -c alias` invocations — ask rather
 *   than inherit a blanket allow, and `eval` payloads are judged too. Path arguments (including
 *   redirect targets) are judged against the `path` rules, resolving
 *   relative paths against the working directory, so a credential file
 *   named anywhere in a command is denied whatever the command is.
 * - An "ask" prompts once for the whole call: `y` yes once, `s` yes for
 *   the suggested patterns for this session, `a` yolo (allow every ask
 *   for this session — destructive and credential rules still deny,
 *   because a deny is decided before any grant is consulted), `n` no,
 *   `r` no with a reason
 *   (the reason is returned to the agent so it can change approach).
 *   One press commits; there is no double-press confirmation. Without a
 *   UI an "ask" is denied with a reason saying so. Session answers are
 *   memory only: nothing is written to the policy files, and everything
 *   is forgotten when the session ends: pressing `s` applies the
 *   suggested patterns as shown, with no editing step. The prompt shows
 *   every unit of the call with its verdict, not only the asking ones.
 * - Other extensions can allow asking units without a prompt through
 *   `registerAuthorizer` on the service this extension publishes at
 *   `Symbol.for("@joaomj/pi-agent-config:permission-gate")` (the ticket
 *   harness's worktree link is the current user). Details carry the
 *   normalized unit, the original command, and whether a `cd` preceded
 *   the unit, so a link never has to guess about chains.
 *
 * Prompts and their answers are appended to a review log under the gate's
 * directory (`logs/pi-permission-gate-review.jsonl`), in the shape the
 * session-mining tool already reads.
 *
 * `checkPermission(surface, value)` is published for the ticket harness's
 * done-command check and for `scripts/check-permission-policy.sh`.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { parse as parseShell } from "unbash";

export const GATE_KEY = Symbol.for("@joaomj/pi-agent-config:permission-gate");

type Action = "allow" | "ask" | "deny";
type Rule = Action | { action: Action; reason?: string };
type Rules = Record<string, Rule>;
type Policy = { permission?: Record<string, Rule | Rules> };

export interface GateCheck {
  state: Action;
  matchedPattern?: string;
  reason?: string;
}

export interface AuthorizerDetails {
  toolName: string;
  surface: string;
  /** The normalized unit being judged. */
  command: string;
  unit: string;
  /** The full command as issued. */
  originalCommand: string;
  toolCallId: string;
  forwarding: boolean;
  /** True when an earlier unit in this command was a `cd`. */
  hasPrecedingCd: boolean;
}

type Authorizer = (details: AuthorizerDetails) => Promise<{ kind: "allow" } | { kind: "defer" }> | { kind: "allow" } | { kind: "defer" };

export interface GateService {
  checkPermission: (surface: string, value: string) => GateCheck;
  registerAuthorizer: (name: string, fn: Authorizer) => () => void;
}

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const PATTERN_CACHE = new Map<string, RegExp>();

function glob(pattern: string): RegExp {
  let re = PATTERN_CACHE.get(pattern);
  if (!re) {
    const body = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    re = new RegExp(`^${body}$`, "s");
    PATTERN_CACHE.set(pattern, re);
  }
  return re;
}

function readPolicyFile(path: string): Policy | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Policy;
  } catch (error) {
    throw new Error(`permission-gate: ${path} is not valid JSON; fix or remove it. ${(error as Error).message}`);
  }
}

function loadPolicy(): Policy {
  const generated = readPolicyFile(join(AGENT_DIR, "extensions", "permission-gate", "config.json"));
  if (generated) return generated;
  const shipped = readPolicyFile(join(dirname(dirname(fileURLToPath(import.meta.url))), "permissions", "permission-gate.json"));
  if (!shipped) throw new Error("permission-gate: the shipped policy is missing; reinstall the package.");
  const local = readPolicyFile(join(AGENT_DIR, "extensions", "permission-gate", "local.json"));
  if (!local?.permission || !shipped.permission) return shipped;
  const permission: Record<string, Rule | Rules> = { ...shipped.permission };
  for (const [surface, rules] of Object.entries(local.permission)) {
    const base = permission[surface];
    permission[surface] = rules && typeof rules === "object" && base && typeof base === "object"
      ? { ...base, ...rules }
      : rules;
  }
  return { permission };
}

function ruleState(rule: Rule, pattern: string): GateCheck {
  return typeof rule === "string"
    ? { state: rule, matchedPattern: pattern }
    : { state: rule.action, matchedPattern: pattern, reason: rule.reason };
}

/** Last matching pattern in a rule map wins; no match is the default: allow. */
function matchMap(rules: Rules | undefined, values: string[]): GateCheck {
  let found: GateCheck | undefined;
  for (const [pattern, rule] of Object.entries(rules ?? {})) {
    if (values.some((value) => glob(pattern).test(value))) found = ruleState(rule, pattern);
  }
  return found ?? { state: "allow", matchedPattern: "*" };
}

/** A surface entry as a rule map, unless it is one bare rule for the whole surface. */
function asMap(entry: Rule | Rules | undefined): Rules | undefined {
  if (!entry || typeof entry === "string") return undefined;
  if ("action" in entry && typeof entry.action === "string") return undefined;
  return entry as Rules;
}

function matchSurface(policy: Policy, surface: string, value: string): GateCheck {
  const perm = policy.permission ?? {};
  const entry = perm[surface];
  if (typeof entry === "string") return ruleState(entry, "*");
  const map = asMap(entry);
  if (map) {
    // MCP tool names arrive prefixed by server (`mcp__slack__send_message`);
    // the rules name both the full string and the bare tool (`get*`).
    const values = surface === "mcp"
      ? [...new Set([value, value.split("__").pop() ?? value, value.replace(/^mcp__[^_]+__/, "")])]
      : [value];
    return matchMap(map, values);
  }
  if (entry) return ruleState(entry as Rule, "*");
  const star = perm["*"];
  if (typeof star === "string") return ruleState(star, "*");
  const starMap = asMap(star);
  if (starMap) return matchMap(starMap, [value]);
  if (star) return ruleState(star as Rule, "*");
  return { state: "allow", matchedPattern: "*" };
}

/** Expand a leading `~/` or `~` for path matching, keeping the raw form too. */
function pathVariants(value: string): string[] {
  const trimmed = value.trim().replace(/^["']|["']$/g, "");
  const expanded = trimmed === "~" ? homedir() : trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(2)) : trimmed;
  const variants = expanded === trimmed ? [trimmed] : [trimmed, expanded];
  // A bare relative path (`.ssh/config`) names a file under the working
  // directory; resolve it so it is judged like the absolute path it is.
  if (trimmed && !trimmed.startsWith("/") && !trimmed.startsWith("~") && !trimmed.includes("://")
    && !/[*$?]/.test(trimmed)) variants.push(resolve(process.cwd(), trimmed));
  return [...new Set(variants)];
}

function checkPath(policy: Policy, value: string): GateCheck {
  const entry = policy.permission?.path;
  if (typeof entry === "string") return ruleState(entry, "*");
  const map = asMap(entry);
  if (!map) return entry ? ruleState(entry as Rule, "*") : { state: "allow" };
  return matchMap(map, pathVariants(value));
}

/** Split on top-level shell separators, respecting quotes and nesting. */
function splitTopLevel(command: string): string[] {
  const units: string[] = [];
  let current = "", quote: string | undefined, depth = 0;
  const flush = () => { if (current.trim()) units.push(current.trim()); current = ""; };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote && command[i - 1] !== "\\") quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0) {
      if (ch === "\n" || ch === ";") { flush(); continue; }
      if (ch === "&" && command[i + 1] === "&") { flush(); i++; continue; }
      if (ch === "|" && (command[i + 1] === "|" || command[i + 1] === "&")) { flush(); i++; continue; }
      // `&` in a redirection (`2>&1`, `>&2`, `&>file`, `&>>file`) is not a
      // separator: splitting there judged the target fd (`1`) as a command
      // of its own, which no session pattern could ever cover, so every
      // later command asked again however the user answered.
      if (ch === "&" && command[i - 1] !== ">" && command[i - 1] !== "<" && command[i + 1] !== ">") { flush(); continue; }
      if (ch === "|") { flush(); continue; }
    }
    current += ch;
  }
  flush();
  return units;
}

/** The delimiter of an unquoted `<<WORD` on this line, if any. */
function heredocDelimiter(line: string): string | undefined {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== "\\") quote = undefined;
      continue;
    }
    if (ch === "\\") { i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch !== "<" || line[i + 1] !== "<" || line[i + 2] === "<") continue;
    let j = i + 2;
    if (line[j] === "-") j++;
    while (line[j] === " " || line[j] === "\t") j++;
    if (line[j] === "'" || line[j] === '"') j++;
    const match = line.slice(j).match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (match) return match[0];
    i = j;
  }
  return undefined;
}

/** Drop here-doc bodies: the first line stays, the body cannot be mistaken for commands. */
function stripHeredocs(command: string): { text: string; unterminated: boolean } {
  const lines = command.split("\n");
  const out: string[] = [];
  let delimiter: string | undefined;
  for (const line of lines) {
    if (delimiter) {
      if (line.trim() === delimiter) delimiter = undefined;
      continue;
    }
    const found = heredocDelimiter(line);
    if (found) delimiter = found;
    out.push(line);
  }
  return { text: out.join("\n"), unterminated: delimiter !== undefined };
}

/** Index of the `)` matching the `(` at `open`, respecting quotes; -1 if none. */
function matchingParen(text: string, open: number): number {
  let depth = 0, quote: string | undefined;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== "\\") quote = undefined;
      continue;
    }
    if (ch === "\\") { i++; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return -1;
}

/**
 * Inner commands of `$(...)`, `<(...)`, `>(...)`, and backticks, judged
 * beside the outer unit. A balanced-parenthesis scan (not a regex, which
 * cannot bound nesting) extracts substitutions at any depth, recursively;
 * inside arithmetic expansion `$((...))` only the substitutions are
 * extracted, not the arithmetic text itself.
 */
function substitutionUnits(command: string): string[] {
  const out: string[] = [];
  const scan = (text: string): void => {
    let quote: string | undefined;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote === "'") { if (ch === "'") quote = undefined; continue; }
      if (ch === "\\" && quote !== "'") { i++; continue; }
      if (!quote && ch === "`") {
        const close = text.indexOf("`", i + 1);
        if (close < 0) return;
        const inner = text.slice(i + 1, close);
        out.push(inner); scan(inner); i = close; continue;
      }
      if (!quote && (ch === "'" || ch === '"')) { quote = ch; continue; }
      if (quote === '"' && ch === '"') { quote = undefined; continue; }
      if (quote === "`") continue;
      const isSub = ch === "$" ? text[i + 1] === "(" : !quote && (ch === "<" || ch === ">") && text[i + 1] === "(";
      if (!isSub) continue;
      if (ch === "$" && text[i + 2] === "(") { // $(( arithmetic expansion
        // Arithmetic itself runs no command, but substitutions inside it
        // do execute: scan the interior for them without judging the
        // arithmetic text itself as a command.
        const innerClose = matchingParen(text, i + 2);
        const outer = matchingParen(text, i + 1);
        if (innerClose < 0 || outer < 0) return;
        scan(text.slice(i + 3, innerClose));
        i = outer;
        continue;
      }
      const close = matchingParen(text, i + 1);
      if (close < 0) return;
      const inner = text.slice(i + 2, close);
      out.push(inner); scan(inner); i = close;
    }
  };
  scan(command);
  return out;
}

/** Tokenize respecting single/double quotes; quote characters are dropped. */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let current = "", quote: string | undefined, escaped = false;
  const flush = () => { if (current !== "") { tokens.push(current); current = ""; } };
  for (const ch of text) {
    if (escaped) { current += ch; escaped = false; continue; }
    if (ch === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) { if (ch === quote) quote = undefined; else current += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (/\s/.test(ch)) { flush(); continue; }
    current += ch;
  }
  flush();
  return tokens;
}

const GIT_ARG_OPTIONS = new Set(["-C", "-c", "--config-env", "--git-dir", "--namespace", "--super-prefix", "--work-tree", "--exec-path", "--html-path", "--man-path", "--info-path"]);

/** Drop one pair of parentheses wrapping the whole unit, if present. */
function unwrapParens(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith("(") && matchingParen(trimmed, 0) === trimmed.length - 1 ? trimmed.slice(1, -1).trim() : trimmed;
}

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ENV_ARG_LONG = new Set(["--chdir", "--unset", "--file", "--argv0"]);
const ENV_BOOL_LONG = new Set([
  "--ignore-environment", "--null", "--debug", "--list-signal-handling",
  "--ignore-signal", "--default-signal", "--block-signal",
]);
const TIMEOUT_BOOL_LONG = new Set(["--foreground", "--preserve-status", "--verbose", "--help", "--version"]);
const TIMEOUT_ARG_LONG = new Set(["--signal", "--kill-after"]);

interface StrippedUnit {
  /** Remaining argv after leading assignments and transparent wrappers. */
  tokens: string[];
  /** A wrapper carried an option we could not parse: caller must fail closed to ask. */
  wrapperUnknown: boolean;
}

/**
 * Strip leading `NAME=VALUE` assignments and transparent command wrappers
 * (`env`, `timeout`, `nice`, `nohup`, `exec`, `command`, `time`, `stdbuf`),
 * returning the real command's tokens. Runs on tokens (with executable
 * basenames matched, so `/usr/bin/env` strips too) and uses explicit
 * boolean-vs-operand option tables: an unknown option sets `wrapperUnknown`
 * so the unit asks rather than returning an unmatched string that inherits
 * allow. `env -S`/`--split-string` words are spliced back into `env`'s own
 * argument stream and parsing continues there, exactly as real `env` does
 * (`env -S "-i" gh auth token` strips `-i` and judges `gh auth token`).
 * An `env` invocation left with no command returns `["env"]` so the secret-
 * printing deny rule fires (except `env --help`/`--version`).
 */
function stripWrappers(raw: string): StrippedUnit {
  let tokens = tokenize(unwrapParens(raw));
  for (;;) {
    if (tokens.length === 0) return { tokens: [], wrapperUnknown: false };
    if (ENV_ASSIGN.test(tokens[0])) {
      if (tokens.length === 1) return { tokens, wrapperUnknown: false };
      tokens = tokens.slice(1);
      continue;
    }
    const head = basename(tokens[0]);
    const rest = tokens.slice(1);
    if (head === "env") {
      const args = [...rest];
      let j = 0, splices = 0, helpFlag: string | undefined, sawEnd = false;
      while (j < args.length) {
        const t = args[j];
        if (sawEnd || !t.startsWith("-") || t === "-") {
          if (ENV_ASSIGN.test(t)) { j++; continue; }
          break;
        }
        if (t === "--") { sawEnd = true; j++; continue; }
        if (t.startsWith("--")) {
          const eq = t.indexOf("=");
          const name = eq >= 0 ? t.slice(0, eq) : t;
          const attached = eq >= 0 ? t.slice(eq + 1) : undefined;
          if (name === "--split-string") {
            if (splices++ > 16) return { tokens: ["env", ...args], wrapperUnknown: true };
            const value = attached !== undefined ? attached : args[j + 1];
            if (value === undefined) return { tokens: ["env", ...args], wrapperUnknown: true };
            args.splice(j, attached !== undefined ? 1 : 2, ...tokenize(value));
            continue; // re-examine args[j]: split words enter env's own argv stream
          }
          if (ENV_ARG_LONG.has(name)) {
            if (attached !== undefined) j++;
            else if (args[j + 1] !== undefined) j += 2;
            else return { tokens: ["env", ...args], wrapperUnknown: true };
            continue;
          }
          if (name === "--help" || name === "--version") { helpFlag = name; j++; continue; }
          if (ENV_BOOL_LONG.has(name)) { j++; continue; }
          return { tokens: ["env", ...args], wrapperUnknown: true };
        }
        // Short cluster: bools i0vhV; value-taking uCfaS (attached or next arg).
        let consumedNext = false, spliced = false, bad = false;
        for (let k = 1; k < t.length; k++) {
          const ch = t[k];
          if ("i0vhV".includes(ch)) continue;
          if ("uCfaS".includes(ch)) {
            const attached = t.slice(k + 1);
            if (attached) {
              if (ch === "S") {
                if (splices++ > 16) return { tokens: ["env", ...args], wrapperUnknown: true };
                args.splice(j, 1, ...tokenize(attached));
                spliced = true;
              }
            } else {
              const value = args[j + 1];
              if (value === undefined) { bad = true; break; }
              if (ch === "S") {
                if (splices++ > 16) return { tokens: ["env", ...args], wrapperUnknown: true };
                args.splice(j, 2, ...tokenize(value));
                spliced = true;
              } else consumedNext = true;
            }
            break; // operand consumed rest of token or next arg
          }
          bad = true;
          break;
        }
        if (bad) return { tokens: ["env", ...args], wrapperUnknown: true };
        if (spliced) continue;
        j += consumedNext ? 2 : 1;
      }
      const command = args.slice(j);
      if (command.length === 0) return { tokens: helpFlag ? ["env", helpFlag] : ["env"], wrapperUnknown: false };
      tokens = command;
      continue;
    }
    if (head === "timeout") {
      let j = 0, endOfOpts = false, helpFlag: string | undefined;
      while (j < rest.length) {
        const t = rest[j];
        if (t === "--" && !endOfOpts) { endOfOpts = true; j++; continue; }
        if (endOfOpts || !t.startsWith("-") || t === "-") break;
        if (t.startsWith("--")) {
          const name = t.split("=")[0];
          if (TIMEOUT_BOOL_LONG.has(name)) { if (name === "--help" || name === "--version") helpFlag = name; j++; continue; }
          if (TIMEOUT_ARG_LONG.has(name)) {
            if (t.includes("=")) j++;
            else if (rest[j + 1] !== undefined) j += 2;
            else return { tokens: ["timeout", ...rest], wrapperUnknown: true };
            continue;
          }
          return { tokens: ["timeout", ...rest], wrapperUnknown: true };
        }
        let consumedNext = false, bad = false;
        for (let k = 1; k < t.length; k++) {
          const ch = t[k];
          if ("fpvhV".includes(ch)) { if (ch === "h") helpFlag = "-h"; continue; }
          if (ch === "k" || ch === "s") { if (k === t.length - 1) consumedNext = true; break; }
          bad = true; break;
        }
        if (bad || (consumedNext && rest[j + 1] === undefined)) return { tokens: ["timeout", ...rest], wrapperUnknown: true };
        j += consumedNext ? 2 : 1;
      }
      // Skip the DURATION operand; what follows is the command.
      if (rest[j] === undefined) return { tokens: helpFlag ? ["timeout", helpFlag] : ["timeout"], wrapperUnknown: false };
      const command = rest.slice(j + 1);
      if (command.length === 0) return { tokens: ["timeout"], wrapperUnknown: true }; // `timeout 5` alone runs nothing, but no command judged
      tokens = command;
      continue;
    }
    if (head === "nice") {
      let j = 0, endOfOpts = false;
      while (j < rest.length) {
        const t = rest[j];
        if (t === "--" && !endOfOpts) { endOfOpts = true; j++; continue; }
        if (endOfOpts || !t.startsWith("-") || t === "-") break;
        if (t === "-n" || t === "--adjustment") {
          if (rest[j + 1] === undefined) return { tokens: ["nice", ...rest], wrapperUnknown: true };
          j += 2; continue;
        }
        if (/^-n\S+$/.test(t) || /^-\d+$/.test(t) || t.startsWith("--adjustment=")) { j++; continue; }
        if (t === "--help" || t === "-h" || t === "--version" || t === "-V") { j++; continue; }
        return { tokens: ["nice", ...rest], wrapperUnknown: true };
      }
      if (rest.length === j) return { tokens: ["nice"], wrapperUnknown: false };
      tokens = rest.slice(j);
      continue;
    }
    if (head === "exec" || head === "nohup" || head === "command" || head === "time" || head === "stdbuf") {
      let j = 0, endOfOpts = false;
      const boolFlags: Record<string, string[]> = {
        exec: ["-c", "-l"], nohup: ["--help", "--version"], command: ["-p", "-v", "-V"], time: ["-p", "--help"], stdbuf: ["--help", "--version"],
      };
      const argFlags: Record<string, string[]> = {
        exec: ["-a"], nohup: [], command: [], time: ["-o", "--output"], stdbuf: ["-i", "--input", "-o", "--output", "-e", "--error"],
      };
      const bools = new Set(boolFlags[head]), argOpts = new Set(argFlags[head]);
      while (j < rest.length) {
        const t = rest[j];
        if (t === "--" && !endOfOpts) { endOfOpts = true; j++; continue; }
        if (endOfOpts || !t.startsWith("-") || t === "-") break;
        if (t.startsWith("--")) {
          const name = t.split("=")[0];
          if (bools.has(name)) { j++; continue; }
          if (argOpts.has(name)) {
            if (t.includes("=")) j++;
            else if (rest[j + 1] !== undefined) j += 2;
            else return { tokens: [head, ...rest], wrapperUnknown: true };
            continue;
          }
          return { tokens: [head, ...rest], wrapperUnknown: true };
        }
        // Short clusters: exec `-cl`, exec `-a NAME` / `-aNAME`.
        let consumedNext = false, bad = false;
        for (let k = 1; k < t.length; k++) {
          const ch = `-${t[k]}`;
          if (bools.has(ch)) continue;
          if (argOpts.has(ch)) {
            if (k < t.length - 1) break; // attached operand
            consumedNext = true; break;
          }
          bad = true; break;
        }
        if (bad || (consumedNext && rest[j + 1] === undefined)) return { tokens: [head, ...rest], wrapperUnknown: true };
        j += consumedNext ? 2 : 1;
      }
      if (rest.length === j) return { tokens: [head], wrapperUnknown: false };
      tokens = rest.slice(j);
      continue;
    }
    return { tokens, wrapperUnknown: false };
  }
}

/** Global options per CLI whose subcommand rules sit right after the executable: operand-taking vs boolean. */
interface CliGlobals { args: Set<string>; bools: Set<string> }
const CLI_GLOBALS: Record<string, CliGlobals> = {
  git: {
    args: GIT_ARG_OPTIONS,
    bools: new Set(["-p", "--paginate", "--no-pager", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-optional-locks", "-h", "--help", "--version"]),
  },
  kubectl: {
    args: new Set(["-n", "--namespace", "--context", "--cluster", "--user", "--server", "-s", "--kubeconfig", "--as", "--as-group", "--as-uid", "--token", "--certificate-authority", "--client-certificate", "--client-key", "--log-level", "--tls-server-name", "--cache-dir", "--password", "--username", "--proxy-url", "--request-timeout", "--v"]),
    bools: new Set(["-h", "--help", "--insecure-skip-tls-verify", "--alsologtostderr", "--logtostderr"]),
  },
  helm: {
    args: new Set(["-n", "--namespace", "--kubeconfig", "--kube-context", "--kube-ca-file", "--kube-token", "--kube-as-user", "--kube-as-groups", "--kube-api-server", "--burst-limit", "--qps", "--registry-config", "--repository-cache", "--repository-config", "--history-max", "--log-level"]),
    bools: new Set(["-h", "--help", "--debug"]),
  },
  gh: {
    args: new Set(["-R", "--repo", "--hostname"]),
    bools: new Set(["-h", "--help", "--version"]),
  },
  terraform: {
    args: new Set(["-chdir"]),
    bools: new Set(["-help", "--help", "-version", "--version"]),
  },
  aws: {
    args: new Set(["--profile", "--endpoint-url", "--region", "--output", "--cli-connect-timeout", "--cli-read-timeout", "--ca-bundle", "--query", "--user-agent"]),
    bools: new Set(["--help", "--no-paginate", "--no-sign-request", "--no-verify-ssl", "--debug", "--cli-input-json", "--no-cli-pager"]),
  },
};

/**
 * Index of the subcommand token after leading global options, or -1 when an
 * unrecognized option could be hiding its operand in `tokens[i + 1]` and the
 * subcommand cannot be located confidently. An `--opt=value` token is
 * self-contained and never blocks the scan.
 */
function cliSubcommandIndex(tokens: string[], spec: CliGlobals): number {
  let i = 1;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === "--") return i + 1;
    if (!token.startsWith("-") || token === "-") return i;
    if (token.includes("=")) { i++; continue; }
    if (token.startsWith("--")) {
      if (spec.args.has(token)) { i += 2; continue; }
      if (spec.bools.has(token)) { i++; continue; }
      return -1;
    }
    if (spec.args.has(token)) { i += 2; continue; }
    if (spec.bools.has(token)) { i++; continue; }
    // Attached short operand (`-nprod`, `-Rowner/repo`, `-chdir=dir` handled above).
    if (token.length > 2 && [...spec.args].some((option) => option.length === 2 && token.startsWith(option))) { i++; continue; }
    // Boolean short cluster (`-h` style singles combined).
    const body = token.slice(1);
    if (body.length > 1 && [...body].every((ch) => spec.bools.has(`-${ch}`))) { i++; continue; }
    return -1;
  }
  return i;
}

interface NormalizedUnit {
  /** Command with wrappers and CLI global options removed, for rule matching. */
  text: string;
  /** Wrapper-stripped argv with basenamed executable, for shell/executor checks. */
  tokens: string[];
  /** Unrecognized wrapper or global option: fail closed to ask. */
  failClosed: boolean;
}

/** Normalize one unit: wrappers and CLI global options removed, fail-closed flag kept. */
function normalizeUnit(raw: string): NormalizedUnit {
  const stripped = stripWrappers(raw);
  const tokens = [...stripped.tokens];
  if (tokens.length === 0) return { text: "", tokens, failClosed: stripped.wrapperUnknown };
  // An absolute or pathed executable judges as its basename.
  if (tokens[0].includes("/")) tokens[0] = basename(tokens[0]);
  const spec = CLI_GLOBALS[tokens[0]];
  if (spec) {
    const index = cliSubcommandIndex(tokens, spec);
    if (index < 0) return { text: tokens.join(" "), tokens, failClosed: true };
    const out = [tokens[0], ...tokens.slice(index)];
    // `aws s3` accepts AWS global options between the service and its operation
    // (`aws s3 --region us-east-1 rm ...`); drop them so `aws s3 rm*` matches.
    if (out[0] === "aws" && out[1] === "s3") {
      const awsSpec = CLI_GLOBALS.aws;
      let k = 2, unknown = false;
      while (k < out.length) {
        const t = out[k];
        if (t === "--") { k++; break; }
        if (!t.startsWith("-") || t === "-") break;
        if (t.includes("=")) { k++; continue; }
        if (awsSpec.args.has(t)) { k += 2; continue; }
        if (awsSpec.bools.has(t)) { k++; continue; }
        unknown = true; break;
      }
      if (unknown) return { text: out.join(" "), tokens, failClosed: true };
      return { text: [out[0], out[1], ...out.slice(k)].join(" "), tokens, failClosed: stripped.wrapperUnknown };
    }
    return { text: out.join(" "), tokens, failClosed: stripped.wrapperUnknown };
  }
  return { text: tokens.join(" "), tokens, failClosed: stripped.wrapperUnknown };
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);

/**
 * How a shell unit takes its code: a `-c` payload to judge as its own
 * command, stdin (`-s`, nothing to judge), or a script file / nothing
 * (the unit itself is judged).
 */
const SHELL_LONG_ARG = new Set(["--rcfile", "--init-file"]);
const SHELL_LONG_FLAG = new Set(["--login", "--noprofile", "--norc", "--posix", "--restricted", "--verbose", "--help", "--version", "--interactive", "--privileged", "--debug", "--debugger", "--noediting", "--pretty-print", "--dump-pools", "--dump-po-strings", "--dump-strings"]);
// Bash's documented short options; anything else fails closed to a prompt.
const SHELL_SHORT_FLAGS = new Set("abcdefhiklmnoprstuvxBCDEHOPT".split(""));

function shellCode(tokens: string[]): { kind: "command"; payload: string } | { kind: "stdin" } | undefined {
  if (!SHELLS.has(tokens[0])) return undefined;
  // Options are parsed as the shell parses them: clusters of single-letter
  // flags (`-cls` is `-c -l -s`, never a payload in the same token), `-o`/`-O`
  // taking the rest of their token or the next argument, and only the first
  // non-option argument being the `-c` program (later ones set $0/$@).
  let sawC = false, sawS = false;
  const afterOptions = (index: number) =>
    sawC ? (tokens[index] ? { kind: "command" as const, payload: tokens[index] } : { kind: "stdin" as const })
    : sawS ? { kind: "stdin" as const } : undefined;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--") return afterOptions(i + 1);
    if ((!token.startsWith("-") && !token.startsWith("+")) || token === "-" || token === "+") return afterOptions(i);
    if (token.startsWith("--")) {
      const name = token.split("=")[0];
      if (SHELL_LONG_ARG.has(name)) { if (!token.includes("=")) i++; continue; }
      if (SHELL_LONG_FLAG.has(name)) continue;
      // An unknown long option may take an argument the scan cannot skip
      // safely; fail closed (ask) rather than stop at that argument.
      return { kind: "stdin" };
    }
    const sign = token[0], body = token.slice(1);
    for (let j = 0; j < body.length; j++) {
      const flag = body[j];
      if (!SHELL_SHORT_FLAGS.has(flag)) return { kind: "stdin" }; // unrecognized option: fail closed
      if (flag === "o" || flag === "O") { if (j === body.length - 1) i++; break; }
      if (sign !== "-") continue;
      if (flag === "c") sawC = true;
      else if (flag === "s") sawS = true;
    }
  }
  return afterOptions(tokens.length);
}

/** Whether a sed unit executes a command (`e` command, the `e` substitution flag, or a `-f` script file the gate cannot see). */
function sedExecutes(tokens: string[], normalized: string): boolean {
  if (tokens.some((t) => t === "-f" || t === "--file" || t.startsWith("--file=") || (/^-f/.test(t) && t.length > 2))) return true;
  // Substitution with the `e` flag, any delimiter (`s|...|...|e`, `s/a/b/eg`):
  // checked on the whole unit because tokenizing splits a replacement that
  // contains spaces.
  if (/s([^A-Za-z0-9\\ ])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[a-z]*e[a-z]*(?=[\s;]|$)/.test(normalized)) return true;
  const scripts: string[] = [];
  let sawPositional = false;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "-e" || token === "--expression") { if (tokens[i + 1]) scripts.push(tokens[i + 1]); i++; continue; }
    if (token.startsWith("-e") && token.length > 2) { scripts.push(token.slice(2)); continue; }
    if (token.startsWith("-")) continue;
    if (!sawPositional) { scripts.push(token); sawPositional = true; }
  }
  return scripts.some((script) => /(?:^|[;{}0-9,$])\s*e(?:\s|$|;)/.test(script));
}

/** Whether an awk unit runs a command (`system(`, any pipe to/from a command expression, or a `-f` script file). */
function awkExecutes(tokens: string[], normalized: string): boolean {
  if (tokens.some((t) => t === "-f" || t === "--file" || t.startsWith("--file=") || (/^-f/.test(t) && t.length > 2))) return true;
  // A single `|` in an awk program pipes to or from a command whose target
  // may be any expression (a literal, a variable, a call), so fail closed
  // on any pipe outside a string literal instead of judging the target.
  const outsideStrings = normalized.replace(/"([^"\\]|\\.)*"/g, '""');
  return /system\s*\(/.test(normalized)
    || /\|&/.test(outsideStrings)
    || /(?<![|])\|(?![|&])/.test(outsideStrings);
}

/**
 * A unit that hands a command to another program so the gate never sees
 * it as a unit of its own: `find -exec`, awk `system(`, sed executing.
 * Such a unit must not inherit a blanket allow.
 */
function executorAsk(tokens: string[], normalized: string): string | undefined {
  const [head] = tokens;
  if (head === "find" && tokens.some((t) => ["-exec", "-execdir", "-ok", "-okdir"].includes(t)))
    return "find *-exec*";
  if (["awk", "gawk", "mawk", "nawk"].includes(head) && awkExecutes(tokens, normalized))
    return "awk*system(*";
  if (head === "sed" && sedExecutes(tokens, normalized))
    return "sed*e*";
  // `xargs`, `setsid`, `flock` and `watch` run a command built from their
  // arguments/input, which the gate never sees as a unit of its own.
  if (head === "xargs" || head === "setsid" || head === "flock" || head === "watch")
    return `${head}*`;
  // `git -c alias.<sub>=... <sub>` runs the configured alias instead of the
  // named subcommand: a `!` value is shell code, any other value renames
  // the subcommand the normalizer sees. Normalization drops `-c`, so ask here.
  if (head === "git") {
    const configs: string[] = [];
    let i = 1;
    while (i < tokens.length && tokens[i].startsWith("-") && tokens[i] !== "--") {
      const token = tokens[i];
      if (token === "-c" || token === "--config-env") { if (tokens[i + 1]) configs.push(tokens[i + 1]); i += 2; continue; }
      if (token.startsWith("-c") && token.length > 2) { configs.push(token.slice(2)); i++; continue; }
      if (token.startsWith("--config-env=")) { configs.push(token.slice("--config-env=".length)); i++; continue; }
      i += GIT_ARG_OPTIONS.has(token) && !token.includes("=") ? 2 : 1;
    }
    if (tokens[i] === "--") i++;
    const subcommand = tokens[i];
    for (const config of configs) {
      const eq = config.indexOf("=");
      if (eq < 0) continue;
      const key = config.slice(0, eq), value = config.slice(eq + 1);
      if (/^alias\./i.test(key) && (value.trimStart().startsWith("!") || key.slice("alias.".length) === subcommand))
        return "git -c alias*";
    }
  }
  return undefined;
}

/** Path arguments inside a unit (including redirect targets) that the path rules judge. */
function pathChecks(policy: Policy, unit: string): GateCheck[] {
  const out: GateCheck[] = [];
  for (const token of tokenize(unit)) {
    const candidate = token.replace(/^[<>]+/, "").replace(/[;|&]+$/, "");
    if (!candidate || candidate.startsWith("-") || candidate.includes("://")) continue;
    const pathy = candidate.includes("/") || candidate.startsWith("~") || /\.(env|pem|key|p12|pfx|ppk|p8|jks|keystore|npmrc|pypirc|netrc|authinfo)$/.test(candidate) || candidate.includes("id_rsa") || candidate.includes("id_ed25519") || candidate.includes("auth.json");
    if (!pathy) continue;
    const check = checkPath(policy, candidate);
    if (check.state !== "allow") out.push(check);
  }
  return out;
}

interface BashUnit {
  raw: string;
  normalized: string;
  check: GateCheck;
  hasPrecedingCd: boolean;
}

/**
 * Every `Command` node of the `unbash` parse, sliced from the source by
 * position, in the order the walk meets them (source order for chains,
 * outer before the commands nested in its words), plus the words and
 * redirect targets that live outside `Command` nodes (loop word lists,
 * `case` operands/patterns, `[[ ... ]]` operands, and redirects on
 * compound statements such as `{ ...; } < file`). Returns undefined when
 * the parser rejects the command or finds no `Command` node, and the caller
 * falls back to the hand splitter. The parser leaves word expansions opaque
 * (a word is text with a position), so commands inside `$(...)`,
 * `<(...)` and here-doc bodies never appear as nodes; the caller adds
 * those from the substitution scanner.
 */
function astCommandUnits(command: string): { units: string[]; extraWords: string[] } | undefined {
  let ast: unknown;
  try {
    ast = parseShell(command);
  } catch {
    return undefined;
  }
  if (!ast || typeof ast !== "object") return undefined;
  if (Array.isArray((ast as { errors?: unknown }).errors) && (ast as { errors: unknown[] }).errors.length > 0) return undefined;
  const out: string[] = [];
  const extraWords: string[] = [];
  const seenRanges = new Set<string>();
  const seenWords = new Set<string>();
  const seenObjects = new Set<object>();
  const addWord = (w: unknown) => {
    if (!w || typeof w !== "object") return;
    const text = (w as { text?: unknown }).text;
    if (typeof text === "string" && text && !seenWords.has(text)) {
      seenWords.add(text);
      extraWords.push(text);
    }
  };
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object" || seenObjects.has(node)) return;
    seenObjects.add(node);
    const rec = node as {
      type?: string; pos?: number; end?: number;
      wordlist?: unknown; word?: unknown; pattern?: unknown;
      operand?: unknown; left?: unknown; right?: unknown; redirects?: unknown;
    };
    if (rec.type === "Command" && typeof rec.pos === "number" && typeof rec.end === "number" && rec.end > rec.pos) {
      const key = `${rec.pos}:${rec.end}`;
      if (!seenRanges.has(key)) {
        seenRanges.add(key);
        const slice = command.slice(rec.pos, rec.end).trim();
        if (slice) out.push(slice);
      }
    } else if (rec.type && rec.type !== "Command") {
      // Words outside `Command` slices never reach the per-unit checks below.
      if (rec.type === "For" || rec.type === "Select") {
        if (Array.isArray(rec.wordlist)) rec.wordlist.forEach(addWord);
      } else if (rec.type === "Case") {
        addWord(rec.word);
      } else if (rec.type === "CaseItem") {
        if (Array.isArray(rec.pattern)) rec.pattern.forEach(addWord);
      } else if (rec.type === "TestUnary") {
        addWord(rec.operand);
      } else if (rec.type === "TestBinary") {
        addWord(rec.left);
        addWord(rec.right);
      }
    }
    // Redirects on a `Statement` or other non-`Command` node sit outside
    // every inner `Command` slice; here-doc delimiters (`<< WORD`) are not paths.
    if (rec.type !== "Command" && Array.isArray(rec.redirects)) {
      for (const redirect of rec.redirects) {
        if (!redirect || typeof redirect !== "object") continue;
        const r = redirect as { operator?: unknown; target?: unknown };
        if (r.operator !== "<<" && r.operator !== "<<-") addWord(r.target);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") walk(value);
    }
  };
  walk(ast);
  return out.length > 0 ? { units: out, extraWords } : undefined;
}

/**
 * Judge an `rm`/`rmdir` unit by its targets: `allow` when every target is
 * under `/tmp` or has a `worktree` path segment (throwaway locations),
 * `deny` when any target is elsewhere — a glob rule cannot say that, since
 * its `*` would also cover a real path named beside a scratch one. Targets
 * with a shell expansion are never safe: the expanded path is unknowable.
 * Returns undefined for a delete with no targets, leaving the rule match.
 */
function deleteCheck(tokens: string[]): GateCheck | undefined {
  const head = tokens[0];
  if (head !== "rm" && head !== "rmdir") return undefined;
  const targets: string[] = [];
  let flagsDone = false;
  for (const token of tokens.slice(1)) {
    if (!flagsDone && token === "--") { flagsDone = true; continue; }
    if (!flagsDone && token.startsWith("-") && token !== "-") continue;
    targets.push(token.replace(/^["']|["']$/g, ""));
  }
  if (targets.length === 0) return undefined;
  const safe = (target: string) => {
    // Braces expand (`/{worktree,etc}` names two targets, one outside every
    // safe prefix); `$`/backticks expand to an unknowable path.
    if (target.includes("$") || target.includes("`") || target.includes("{") || target.includes("}")) return false;
    const segments = target.split("/");
    // A `..` climbing out of a named segment (`/tmp/../etc`) leaves the
    // prefix it appears to be under; leading `../` steps stay relative.
    if (segments.some((segment, i) => segment === ".." && segments.slice(0, i).some((part) => part !== "" && part !== "." && part !== ".."))) return false;
    return target === "/tmp" || target.startsWith("/tmp/") || segments.some((segment) => segment.includes("worktree"));
  };
  return targets.every(safe) ? { state: "allow" } : { state: "deny", matchedPattern: `${head} *` };
}

function bashUnits(policy: Policy, command: string): { units: BashUnit[]; overall: GateCheck; askUnits: BashUnit[] } {
  const heredoc = stripHeredocs(command);
  const ast = astCommandUnits(command);
  const astRaws = ast?.units;
  // With a clean parse the AST slices are the units (chains, pipelines
  // and control-flow bodies included); substitutions are not AST nodes,
  // so the scanner adds the commands hidden inside them (and inside
  // here-doc bodies). Without a clean parse, the hand splitter judges.
  const raws = astRaws
    ? [...astRaws, ...substitutionUnits(command)]
    : [...splitTopLevel(heredoc.text), ...substitutionUnits(command)];
  const bashMap = asMap(policy.permission?.bash);
  let seenCd = false;
  const units: BashUnit[] = [];
  const seenNormalized = new Set<string>();
  for (let rawIndex = 0; rawIndex < raws.length; rawIndex++) {
    const raw = raws[rawIndex];
    const { text: normalized, tokens: rawTokens, failClosed } = normalizeUnit(raw);
    if (!normalized) continue;
    // Scanner-found substitutions are appended after the AST units; only
    // those supplements dedupe, so a command legitimately repeated in
    // the source (`make; cd x; make`) is still judged at each place.
    if (astRaws && rawIndex >= astRaws.length && seenNormalized.has(normalized)) continue;
    seenNormalized.add(normalized);
    const isCd = normalized === "cd" || normalized.startsWith("cd ");
    const unit: BashUnit = {
      raw: raw.trim(),
      normalized,
      check: matchMap(bashMap, [normalized]),
      hasPrecedingCd: seenCd && !isCd,
    };
    if (isCd) seenCd = true;
    // A shell's `-c` payload is judged as its own command; a `-s` shell
    // reads unauditable code from stdin, and a unit that executes through
    // another program (`find -exec`, awk `system(`, sed `e`) cannot be
    // judged from the outer unit — none of them keeps a blanket allow.
    const tokens = tokenize(normalized);
    // Shell options are read from the unit as written, not the normalized
    // form: normalization drops the quotes that group a `-c` payload into
    // one argument, and only that first argument is the shell program.
    const shell = shellCode(rawTokens);
    // `eval` runs its joined arguments as shell code, like a shell's `-c` payload.
    const evalPayload = rawTokens[0] === "eval" && rawTokens.length > 1 ? rawTokens.slice(1).join(" ") : undefined;
    // Deletes are judged by target (see deleteCheck); an unknown wrapper
    // around one still fails closed to ask in the chain below. A delete
    // verdict only replaces the generic `rm *` rule (or a default allow):
    // a specific rule that matched — e.g. a personal `rm /tmp/*` deny — wins.
    const deletion = deleteCheck(tokens);
    if (deletion?.state === "deny" || (deletion && (unit.check.matchedPattern === `${tokens[0]} *` || unit.check.matchedPattern === "*")))
      unit.check = deletion;
    if (evalPayload !== undefined) {
      const payloadCheck = bashUnits(policy, evalPayload).overall;
      const rank = { allow: 0, ask: 1, deny: 2 } as const;
      if (rank[payloadCheck.state] > rank[unit.check.state]) unit.check = { ...payloadCheck };
    } else if (shell?.kind === "command") {
      // Strictest decision wins: an explicit outer deny/ask (e.g. an
      // account rule against `-c` shells) is never discarded for an
      // allowed payload, and an asking/denied payload never inherits
      // the shell's blanket allow.
      const payloadCheck = bashUnits(policy, shell.payload).overall;
      const rank = { allow: 0, ask: 1, deny: 2 } as const;
      if (rank[payloadCheck.state] > rank[unit.check.state]) unit.check = { ...payloadCheck };
    } else if (unit.check.state === "allow") {
      // Executor checks take the quote-aware tokens as written: the
      // normalized form loses the quoting that keeps a sed script with
      // spaces (`'1 e …'`) in one piece.
      const forcing = failClosed ? `${tokens[0]} -*` : shell?.kind === "stdin" ? `${tokens[0]} -s*` : executorAsk(rawTokens, normalized);
      if (forcing) unit.check = { state: "ask", matchedPattern: forcing, reason: `This command runs other commands the gate cannot judge (${normalized}); approval asks for them.` };
    }
    // A credential path named anywhere denies (or asks) regardless of the command.
    for (const pathCheck of pathChecks(policy, normalized)) {
      if (pathCheck.state === "deny") { unit.check = { ...pathCheck, reason: pathCheck.reason ?? `Path ${pathCheck.matchedPattern ?? ""} is denied.` }; break; }
      if (pathCheck.state === "ask" && unit.check.state === "allow") unit.check = pathCheck;
    }
    units.push(unit);
  }
  // Words and redirect targets that live outside `Command` slices are judged
  // for paths and specific (non-catch-all) bash rules, so a loop word list or
  // compound redirect cannot smuggle in a credential path or metadata address.
  // Only non-allow outcomes become units, so plain loop words (`x`, `y`) do
  // not each become an `ask` unit the session grant must cover.
  if (ast) {
    for (const rawWord of ast.extraWords) {
      const value = tokenize(rawWord).join(" ");
      if (!value) continue;
      let check: GateCheck = { state: "allow" };
      const bashMatch = matchMap(bashMap, [value]);
      if (bashMatch.matchedPattern !== "*" && bashMatch.state !== "allow") check = bashMatch;
      for (const pathCheck of pathChecks(policy, value)) {
        if (pathCheck.state === "deny") { check = { ...pathCheck, reason: pathCheck.reason ?? `Path ${pathCheck.matchedPattern ?? ""} is denied.` }; break; }
        if (pathCheck.state === "ask" && check.state === "allow") check = pathCheck;
      }
      if (check.state !== "allow") units.push({ raw: rawWord, normalized: value, check, hasPrecedingCd: seenCd });
    }
  }
  // An unterminated heredoc hides the tail of the command from the gate;
  // fail closed and ask rather than judge only the first line.
  if (heredoc.unterminated)
    units.push({ raw: command, normalized: command.trim().split("\n")[0], check: { state: "ask", matchedPattern: "*<<*", reason: "This command has a here-doc with no closing delimiter, so the gate cannot see the whole command." }, hasPrecedingCd: seenCd });
  const denied = units.find((u) => u.check.state === "deny");
  const askUnits = units.filter((u) => u.check.state === "ask");
  const overall: GateCheck = denied
    ? { state: "deny", matchedPattern: denied.check.matchedPattern, reason: denied.check.reason ?? `Denied by rule ${denied.check.matchedPattern ?? "*"}: ${denied.normalized}` }
    : askUnits.length
      ? { state: "ask", matchedPattern: askUnits[0].check.matchedPattern, reason: askUnits[0].check.reason }
      : { state: "allow", matchedPattern: units[0]?.check.matchedPattern };
  return { units, overall, askUnits };
}

/** The pattern a session approval for this unit grants. */
function suggestPattern(unit: BashUnit): string {
  const tokens = unit.normalized.split(/\s+/).filter(Boolean);
  const matched = unit.check.matchedPattern;
  // Only reuse the policy pattern when it also matches the unit as a
  // command: a path pattern (`~/.ssh/*`) judges a path argument, not the
  // unit, so a session grant of it could never cover a later command.
  if (matched && matched !== "*" && !matched.includes("-*") && glob(matched).test(unit.normalized)) return matched;
  const [head, sub] = tokens;
  if (!head) return "*";
  // A bare unit (`hostname`, `done`) grants only that exact invocation:
  // `<head>*` would also allow `git push` after bare `git` or `sudoedit`
  // after bare `sudo`. Redirected variants carry more tokens and fall
  // through to `<head> *` below.
  if (tokens.length === 1) return head;
  // Curated multi-word prefixes define the subcommand before the head
  // alone would (`docker compose up` grants `docker compose *`, not
  // every docker invocation); the trailing `*` form still matches the
  // bare prefix itself.
  for (const prefix of ["docker compose", "npm run", "git remote", "aws s3", "gcloud compute", "conda run"]) {
    if (unit.normalized === prefix) return `${prefix}*`;
    if (unit.normalized.startsWith(`${prefix} `)) return `${prefix} *`;
  }
  const twoWord = new Set(["git", "gh", "npm", "yarn", "pnpm", "cargo", "docker", "kubectl", "helm", "apt", "apt-get", "uv", "pip", "pip3", "brew", "make", "terraform", "gcloud", "az", "aws"]);
  if (twoWord.has(head) && sub && !sub.startsWith("-")) return `${head} ${sub}*`;
  if (head.includes(".")) return `*${head}*`;
  return `${head} *`;
}

type PromptAnswer = { kind: "yes" } | { kind: "session" } | { kind: "yolo" } | { kind: "deny"; reason?: string };

/** The interactive prompt: one press per choice in the TUI, a select elsewhere. */
async function promptUser(ctx: ExtensionContext, title: string, displayUnits: BashUnit[], patterns: string[]): Promise<PromptAnswer> {
  const options = [
    { value: "yes" as const, key: "y", label: "Yes, once" },
    { value: "session" as const, key: "s", label: `Yes, for this session: ${patterns.join(", ")}` },
    { value: "yolo" as const, key: "a", label: "Yolo: allow everything this session except destructive/credential actions" },
    { value: "deny" as const, key: "n", label: "No" },
    { value: "reason" as const, key: "r", label: "No, provide reason" },
  ];
  // Every unit with its verdict, so the chain reads as it runs: an asking
  // unit is the one to judge, allowed ones show why they are not asked about.
  // Long units (an ssh remote command can run to thousands of characters)
  // are capped here and wrapped to the terminal width at render time, so
  // no rendered line ever exceeds the width the TUI gave us — Pi throws
  // (and the session dies) on a line wider than the terminal.
  const detail = displayUnits.map((u) => `${u.check.state === "ask" ? "?" : "+"} $ ${u.normalized.slice(0, 240)}`).join("\n");
  const finishReason = async (): Promise<PromptAnswer> =>
    ({ kind: "deny", reason: (await ctx.ui.input("Reason for denying", "Tell the agent why"))?.trim() || undefined });

  if (ctx.mode !== "tui") {
    if (!ctx.hasUI) return { kind: "deny", reason: "This command needs approval, but no interactive prompt is available here; run it in an interactive session." };
    const picked = await ctx.ui.select(`${title}\n${detail}`, options.map((o) => o.label));
    const option = options.find((o) => o.label === picked);
    if (!option || option.value === "deny") return { kind: "deny" };
    return option.value === "reason" ? finishReason() : ({ kind: option.value } as PromptAnswer);
  }

  const custom = await ctx.ui.custom<PromptAnswer | undefined>((tui, theme, _kb, done) => {
    let selected = 0;
    let reasonInput: Input | undefined;
    const component = {
      render(width: number): string[] {
        if (reasonInput) return ["Reason for denying (Enter to send, Esc for No):", ...reasonInput.render(width)].flatMap((l) => wrapTextWithAnsi(l, width));
        const lines = [theme.fg("warning", title), ...detail.split("\n").map((l) => theme.fg("dim", l))];
        options.forEach((option, i) => {
          const marker = i === selected ? "▶" : " ";
          lines.push(`${marker} (${option.key}) ${option.label}`);
        });
        lines.push(theme.fg("dim", "y/s/a/n/r, arrows to move, Enter to choose — one press commits"));
        // wrapTextWithAnsi measures visible width (ANSI sequences and
        // wide characters included), unlike string length, and keeps
        // every pattern visible across the wrapped lines.
        return lines.flatMap((line) => wrapTextWithAnsi(line, width));
      },
      invalidate() { reasonInput?.invalidate(); },
      handleInput(data: string) {
        if (reasonInput) {
          if (matchesKey(data, "escape")) { reasonInput = undefined; tui.requestRender(); return; }
          if (matchesKey(data, "enter")) { done({ kind: "deny", reason: reasonInput.getValue().trim() || undefined }); return; }
          reasonInput.handleInput(data);
          tui.requestRender();
          return;
        }
        const byKey = options.find((o) => o.key === data.toLowerCase());
        const choose = (value: typeof options[number]["value"]) => {
          if (value === "reason") { reasonInput = new Input(); tui.requestRender(); return; }
          done(value === "deny" ? { kind: "deny" } : ({ kind: value } as PromptAnswer));
        };
        if (byKey) { choose(byKey.value); return; }
        if (matchesKey(data, "down") || data === "j") selected = Math.min(options.length - 1, selected + 1);
        else if (matchesKey(data, "up") || data === "k") selected = Math.max(0, selected - 1);
        else if (matchesKey(data, "enter")) { choose(options[selected].value); return; }
        else if (matchesKey(data, "escape")) { done({ kind: "deny" }); return; }
        else return;
        tui.requestRender();
      },
    };
    return component;
  });
  if (!custom) return { kind: "deny" };
  return custom;
}

export default function (pi: ExtensionAPI) {
  const policy = loadPolicy();
  const authorizers = new Map<string, Authorizer>();
  const sessionPatterns = new Set<string>();
  const sessionTools = new Set<string>();
  // Yolo (`a` at the prompt): every later ask in this session is allowed
  // without prompting. Denies are decided before grants, so destructive
  // and credential-exposing actions still block.
  let yolo = false;
  // `${surface}:${pattern}` grants from the prompt, checked by glob so a
  // grant covers matching values, not only the exact value first asked about.
  const sessionToolPatterns = new Set<string>();
  const sessionCovers = (surface: string, value: string, unit?: BashUnit) =>
    surface === "bash" && unit
      ? [...sessionPatterns].some((pattern) => glob(pattern).test(unit.normalized))
      : sessionTools.has(`${surface}:${value}`)
        || [...sessionToolPatterns].some((entry) => {
          const sep = entry.indexOf(":");
          return entry.slice(0, sep) === surface && glob(entry.slice(sep + 1)).test(value);
        });
  const reviewLog = join(AGENT_DIR, "extensions", "permission-gate", "logs", "pi-permission-gate-review.jsonl");
  const logReview = (row: Record<string, unknown>) => {
    try {
      mkdirSync(dirname(reviewLog), { recursive: true });
      appendFileSync(reviewLog, `${JSON.stringify({ timestamp: new Date().toISOString(), ...row })}\n`);
    } catch { /* the review log must never block or fail a tool call */ }
  };

  const service: GateService = {
    checkPermission(surface, value) {
      // Session grants are rules like any other: a check that would ask
      // is allowed when every asking unit is covered. A config deny
      // still wins — it is decided in bashUnits before grants are
      // consulted, and a deny overall is returned as-is.
      if (surface === "bash" || surface === "powershell") {
        const { overall, askUnits } = bashUnits(policy, value);
        if (overall.state === "ask" && (yolo || askUnits.every((u) => sessionCovers("bash", u.normalized, u))))
          return { state: "allow", matchedPattern: overall.matchedPattern };
        return overall;
      }
      if (surface === "path") return checkPath(policy, value);
      const check = matchSurface(policy, surface, value);
      if (check.state === "ask" && (yolo || sessionCovers(surface, value))) return { ...check, state: "allow" };
      return check;
    },
    registerAuthorizer(name, fn) {
      authorizers.set(name, fn);
      return () => { if (authorizers.get(name) === fn) authorizers.delete(name); };
    },
  };
  (globalThis as Record<symbol, unknown>)[GATE_KEY] = service;


  pi.on("tool_call", async (event, ctx) => {
    const tool = event.toolName;
    const input = event.input as Record<string, unknown>;
    // The gate's own plumbing and the agent's question tool are never gated;
    // codemode is gated through the nested calls it makes.
    if (["codemode", "ask_user", "job_output", "job_tasks", "job_kill", "codemode_kill"].includes(tool)) return;

    let answerTitle = `Allow ${tool}?`;
    let pending: () => Promise<{ block: true; reason: string } | undefined>;

    if (tool === "bash" || tool === "powershell") {
      const command = typeof input.command === "string" ? input.command : "";
      if (!command) return { block: true, reason: "permission-gate: bash call without a command." };
      const { overall, askUnits, units } = bashUnits(policy, command);
      if (overall.state === "allow") return;
      if (overall.state === "deny") return { block: true, reason: overall.reason ?? "Denied by the permission policy." };
      const patterns = askUnits.map(suggestPattern);
      answerTitle = "Allow this command?";
      pending = async () => {
        if (yolo || askUnits.every((u) => sessionCovers("bash", u.normalized, u))) return undefined;
        // Registered authorizers (e.g. the ticket worktree link) may allow
        // asking units without a prompt: every asking unit must be allowed.
        const byAuthorizer = await Promise.all(askUnits.map(async (unit) => {
          for (const fn of authorizers.values()) {
            const verdict = await fn({
              toolName: tool, surface: "bash", command: unit.normalized, unit: unit.normalized,
              originalCommand: command, toolCallId: event.toolCallId,
              forwarding: event.parentToolCallId !== undefined, hasPrecedingCd: unit.hasPrecedingCd,
            });
            if (verdict.kind === "allow") return true;
          }
          return false;
        }));
        if (byAuthorizer.every(Boolean)) return undefined;
        const requestId = randomUUID();
        logReview({ event: "permission_request.waiting", requestId, surface: "bash", toolName: tool, command, matchedPattern: overall.matchedPattern });
        const answer = await promptUser(ctx, answerTitle, units, patterns);
        if (answer.kind === "yes") { logReview({ event: "permission_request.approved", requestId, answer: "yes" }); return undefined; }
        if (answer.kind === "session") { patterns.forEach((p) => sessionPatterns.add(p)); logReview({ event: "permission_request.approved", requestId, answer: "session", sessionPatterns: patterns }); return undefined; }
        if (answer.kind === "yolo") { yolo = true; logReview({ event: "permission_request.approved", requestId, answer: "yolo" }); return undefined; }
        logReview({ event: "permission_request.denied", requestId, denialReason: answer.reason });
        return { block: true, reason: answer.reason?.startsWith("This command needs approval") ? answer.reason : answer.reason ? `The user denied this command: ${answer.reason}` : "The user denied this command." };
      };
      return pending();
    }

    // Non-bash tools: judge the path first (where there is one), then the tool surface.
    const surfaceByTool: Record<string, string> = {
      read: "read", ls: "ls", grep: "grep", find: "find", ffgrep: "grep", fffind: "find",
      write: "write", edit: "edit",
    };
    const surface = surfaceByTool[tool] ?? "mcp";
    const rawPath = typeof input.path === "string" ? input.path : undefined;
    const value = surface === "mcp" ? tool : (rawPath ?? tool);

    let check: GateCheck;
    if ((tool === "write" || tool === "edit") && rawPath) {
      const writeCheck = matchSurface(policy, "path_write", rawPath);
      const pathCheck = checkPath(policy, rawPath);
      check = pathCheck.state === "deny" ? pathCheck : writeCheck.state !== "ask" || writeCheck.matchedPattern !== "*" ? (writeCheck.state === "allow" && pathCheck.state === "ask" ? pathCheck : writeCheck) : pathCheck;
      // No path_write/path rule matched (both fell through to the default):
      // the tool surface itself decides, and the shipped policy allows it.
      if (check.state === "ask" && check.matchedPattern === "*") check = matchSurface(policy, surface, value);
    } else if (rawPath && surface !== "mcp") {
      const pathCheck = checkPath(policy, rawPath);
      check = pathCheck.state === "allow" ? matchSurface(policy, surface, value) : pathCheck;
    } else {
      check = matchSurface(policy, surface, value);
    }
    if (check.state === "allow") return;
    if (check.state === "deny") return { block: true, reason: check.reason ?? `Denied by the permission policy (rule ${check.matchedPattern ?? "*"}).` };

    pending = async () => {
      if (yolo || sessionCovers(surface, value)) return undefined;
      const fakeUnit: BashUnit = { raw: value, normalized: value, check, hasPrecedingCd: false };
      const requestId = randomUUID();
      logReview({ event: "permission_request.waiting", requestId, surface, toolName: tool, path: rawPath, target: value, matchedPattern: check.matchedPattern });
      const answer = await promptUser(ctx, `Allow ${tool}${rawPath ? ` (${rawPath})` : ""}?`, [fakeUnit], [value]);
      if (answer.kind === "yes") { logReview({ event: "permission_request.approved", requestId, answer: "yes" }); return undefined; }
      if (answer.kind === "session") { sessionTools.add(`${surface}:${value}`); sessionToolPatterns.add(`${surface}:${value}`); logReview({ event: "permission_request.approved", requestId, answer: "session", sessionTools: [`${surface}:${value}`] }); return undefined; }
      if (answer.kind === "yolo") { yolo = true; logReview({ event: "permission_request.approved", requestId, answer: "yolo" }); return undefined; }
      logReview({ event: "permission_request.denied", requestId, denialReason: answer.reason });
      return { block: true, reason: answer.reason?.startsWith("This command needs approval") ? answer.reason : answer.reason ? `The user denied this tool call: ${answer.reason}` : "The user denied this tool call." };
    };
    return pending();
  });
}

export function getPermissionGate(context: ExtensionContext): GateService | undefined {
  void context;
  return (globalThis as Record<symbol, unknown>)[GATE_KEY] as GateService | undefined;
}
