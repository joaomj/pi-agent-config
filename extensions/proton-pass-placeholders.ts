/**
 * Lets the agent use a Proton Pass secret in a bash command without seeing it.
 *
 * The agent writes `{{pass://Vault/Item/field}}` where the value belongs:
 *
 *   curl -H 'Authorization: Bearer {{pass://Work/GitHub/token}}' https://api.github.com/user
 *
 * Before the command runs, each placeholder becomes a shell variable, and the
 * command is wrapped in `pass-cli run`. pass-cli fetches only the items named
 * in the placeholders, puts the values in the command's environment, and
 * replaces any value of 5 or more characters in the output with
 * `<concealed by Proton Pass>`. The value never enters the conversation, the
 * session file, or the disk, because only the reference is written anywhere.
 *
 * The agent cannot call `pass-cli` itself, apart from `pass-cli info`, so it
 * cannot list or read the vault. Which items it can reach at all is set by the
 * Proton Pass agent token's grants; grant single items, not vaults.
 *
 * Limits: a command the agent writes can still transform a value (for example
 * base64) before printing it, and a value shorter than 5 characters is not
 * concealed. This keeps secrets out of the agent's view in normal work; it is
 * not a wall against an agent set on leaking one.
 *
 * It must run after the permission check, which judges the command the agent
 * wrote, and before foreground-limit, which wraps the command again.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PLACEHOLDER = /\{\{\s*(pass:\/\/[^{}\n]+?)\s*\}\}/y;
const PLACEHOLDER_ANYWHERE = /\{\{\s*pass:\/\//;
const REASON_LIMIT = 300;
const ALLOWED_PASS_CLI = /^(info|--version|-V|--help|-h|help)\b/;
// `pass-cli` as a command word: at the start, after a separator or `$(`, after
// variable assignments and wrappers such as `sudo`, with or without a path.
const PASS_CLI_COMMAND =
  /(?:^|[;&|(\n`]|\$\()\s*(?:\w+=\S*\s+)*(?:(?:sudo|exec|command|env|nohup|time)\s+)*(?:\S*\/)?pass-cli(?:\s+(\S+)|\s*$|(?=[;&|)\n`]))/g;

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** Returns why the agent may not run this `pass-cli` call, or nothing. */
function directPassCli(command: string): string | undefined {
  for (const match of command.matchAll(PASS_CLI_COMMAND)) {
    if (!ALLOWED_PASS_CLI.test(match[1] ?? "")) {
      return (
        "Do not call pass-cli directly. Put {{pass://Vault/Item/field}} where the value " +
        "belongs in your command; the value is filled in when it runs and hidden in the output."
      );
    }
  }
  return undefined;
}

/**
 * Replaces each placeholder with a variable, quoted to match where it stands,
 * and returns the new command with the reference for each variable.
 */
export function substitute(command: string): { command: string; refs: string[] } | { error: string } {
  const refs: string[] = [];
  let out = "";
  let state: "none" | "single" | "double" = "none";
  for (let i = 0; i < command.length; ) {
    PLACEHOLDER.lastIndex = i;
    const match = PLACEHOLDER.exec(command);
    if (match) {
      const ref = match[1];
      if (ref.slice("pass://".length).split("/").filter(Boolean).length < 3) {
        return { error: `${ref} names no field. Use pass://Vault/Item/field, for example pass://Work/GitHub/token.` };
      }
      if (!refs.includes(ref)) refs.push(ref);
      const name = `PASS_SECRET_${refs.indexOf(ref) + 1}`;
      out += state === "single" ? `'"$${name}"'` : state === "double" ? `\${${name}}` : `"$${name}"`;
      i += match[0].length;
      continue;
    }
    const char = command[i];
    if (char === "\\" && state !== "single") {
      out += command.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (char === "'" && state !== "double") state = state === "single" ? "none" : "single";
    else if (char === '"' && state !== "single") state = state === "double" ? "none" : "double";
    out += char;
    i += 1;
  }
  return { command: out, refs };
}

/** Builds the command that runs `command` under `pass-cli run` with the references resolved. */
export function wrap(original: string, command: string, refs: string[]): string {
  const reason = `Pi agent: ${original.replace(/\s+/g, " ").trim()}`.slice(0, REASON_LIMIT);
  const variables = refs.map((ref, index) => `PASS_SECRET_${index + 1}=${quote(ref)}`).join(" ");
  return `PROTON_PASS_AGENT_REASON=${quote(reason)} ${variables} pass-cli run -- bash -c ${quote(command)}`;
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event) => {
    if (event.toolName !== "bash") return undefined;
    const input = event.input as { command?: unknown };
    if (typeof input.command !== "string") return undefined;
    const original = input.command;

    const refused = directPassCli(original);
    if (refused) return { block: true, reason: refused };
    if (!PLACEHOLDER_ANYWHERE.test(original)) return undefined;

    const result = substitute(original);
    if ("error" in result) return { block: true, reason: result.error };
    if (result.refs.length === 0) return undefined;
    input.command = wrap(original, result.command, result.refs);
    return undefined;
  });
}
