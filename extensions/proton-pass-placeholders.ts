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
const ALLOWED_PASS_CLI = /^(?:info|--version|-V|--help|-h|help)$/;

// Splits a command into simple-command token lists at unquoted separators
// (`;`, `|`, `&`, newline, `$(`, backtick), keeping quotes with their word.
function segments(command: string): string[][] {
  const out: string[][] = [];
  let tokens: string[] = [];
  let token = "";
  let quote: "" | "'" | '"' = "";
  const flush = () => { if (token) { tokens.push(token); token = ""; } };
  const cut = () => { flush(); if (tokens.length) out.push(tokens); tokens = []; };
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote === '"' && char === "\\") { token += command.slice(i, i + 2); i++; continue; }
    if (quote) {
      token += char;
      if (char === quote) quote = "";
      continue;
    }
    // An unquoted `#` at a word start comments out the rest of the line.
    if (char === "#" && token === "") {
      const end = command.indexOf("\n", i);
      cut();
      i = end === -1 ? command.length : end;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; token += char; continue; }
    if (char === "\\") { token += command.slice(i, i + 2); i++; continue; }
    if (char === "$" && command[i + 1] === "(") { cut(); i++; continue; }
    if (";|&\n`(){}".includes(char)) { cut(); continue; }
    if (/\s/.test(char)) { flush(); continue; }
    token += char;
  }
  cut();
  return out;
}

// The word with its quotes removed, as the shell would pass it on.
function unquote(token: string): string {
  let out = "";
  let quote: "" | "'" | '"' = "";
  for (let i = 0; i < token.length; i++) {
    const char = token[i];
    if (quote === '"') {
      if (char === "\\") out += token[++i] ?? "";
      else if (char === '"') quote = "";
      else out += char;
    } else if (quote === "'") {
      if (char === "'") quote = "";
      else out += char;
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "\\") out += token[++i] ?? "";
    else out += char;
  }
  return out;
}

// Drops leading assignments and wrappers (`env -u NAME`, `timeout 5`, `sudo -u
// user`, ...) and returns the index of the command word, or -1 when the segment
// only names a command without running it (`command -v`).
function commandIndex(words: string[]): number {
  let i = 0;
  for (;;) {
    const word = words[i];
    if (word === undefined) return -1;
    if (["!", "then", "else", "elif", "do"].includes(word)) { i++; continue; }
    if (/^[A-Za-z_]\w*=/.test(word)) { i++; continue; }
    const baseOf = (w: string) => w.slice(w.lastIndexOf("/") + 1);
    if (baseOf(word) === "env") {
      i++;
      while (words[i] !== undefined && (words[i].startsWith("-") || /^[A-Za-z_]\w*=/.test(words[i]))) {
        const flag = words[i++];
        if (["-u", "--unset", "-S", "-C", "--chdir"].includes(flag)) i++;
      }
      continue;
    }
    if (baseOf(word) === "timeout") {
      i++;
      while (words[i] !== undefined && words[i].startsWith("-")) {
        const flag = words[i++];
        if (["-k", "--kill-after", "-s", "--signal"].includes(flag)) i++;
      }
      i++; // the duration operand
      continue;
    }
    if (baseOf(word) === "sudo") {
      i++;
      while (words[i] !== undefined && words[i].startsWith("-")) {
        const flag = words[i++];
        if (["-u", "-g", "-h", "-p", "-r", "-t", "-C"].includes(flag)) i++;
      }
      continue;
    }
    const wrapper = baseOf(word);
    if (wrapper === "command" || wrapper === "exec" || wrapper === "nohup" || wrapper === "time") {
      i++;
      while (words[i] !== undefined && words[i].startsWith("-")) {
        if (wrapper === "command" && (words[i] === "-v" || words[i] === "-V")) return -1;
        const flag = words[i++];
        if (wrapper === "exec" && flag === "-a") i++;
      }
      continue;
    }
    return i;
  }
}
const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** Returns why the agent may not run this `pass-cli` call, or nothing. */
function directPassCli(command: string): string | undefined {
  const refused = () =>
    "Do not call pass-cli directly. Put {{pass://Vault/Item/field}} where the value " +
    "belongs in your command; the value is filled in when it runs and hidden in the output.";
  for (const segment of segments(command)) {
    const words = segment.map(unquote);
    // `env -S <string>` and `--split-string=<string>` execute the string.
    for (let w = 0; w < words.length; w++) {
      if (words[w].endsWith("/env") || words[w] === "env") {
        for (let k = w + 1; k < words.length; k++) {
          if (words[k] === "-S" && words[k + 1] && directPassCli(words[k + 1])) return refused();
          if (words[k].startsWith("-S") && words[k].length > 2 && directPassCli(words[k].slice(2))) return refused();
          if (words[k] === "--split-string" && words[k + 1] && directPassCli(words[k + 1])) return refused();
          if (words[k].startsWith("--split-string=") && directPassCli(words[k].slice("--split-string=".length))) return refused();
        }
      }
    }
    const at = commandIndex(words);
    if (at === -1) continue;
    const name = words[at];
    // A shell `-c` (alone or in a flag cluster like `-lc`) runs the inner
    // command as its own segment.
    const shell = name.slice(name.lastIndexOf("/") + 1);
    if (shell === "eval" && directPassCli(words.slice(at + 1).join(" "))) return refused();
    if (["bash", "sh", "zsh"].includes(shell)) {
      for (let k = at + 1; k < words.length; k++) {
        if (words[k] === "<<<" && words[k + 1] && directPassCli(words[k + 1])) return refused();
        if (words[k].startsWith("<<<") && words[k].length > 3 && directPassCli(words[k].slice(3))) return refused();
      }
    }
    if (["bash", "sh", "zsh"].includes(shell)) {
      for (let k = at + 1; k < words.length; k++) {
        if (words[k] === "--") break;
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(words[k])) {
          let script = words[k + 1];
          if (script === "--") script = words[k + 2];
          if (script && directPassCli(script)) return refused();
          break;
        }
        // Options that take an argument of their own come before `-c`.
        if (["-o", "-O", "--rcfile", "--init-file"].includes(words[k]) || words[k].startsWith("--rcfile=") || words[k].startsWith("--init-file=")) {
          if (!words[k].includes("=")) k++;
          continue;
        }
        if (!words[k].startsWith("-")) break;
      }
      continue;
    }
    const base = name.slice(name.lastIndexOf("/") + 1);
    if (base === "pass-cli" && !ALLOWED_PASS_CLI.test(words[at + 1] ?? "")) return refused();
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
    // An unquoted `#` at a word start comments out the rest of the line;
    // quotes inside it must not change the quoting state.
    if (state === "none" && char === "#" && (i === 0 || /[\s;&|()]/.test(command[i - 1]))) {
      const end = command.indexOf("\n", i);
      const stop = end === -1 ? command.length : end;
      out += command.slice(i, stop);
      i = stop;
      continue;
    }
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
