/**
 * Names an unnamed session after its first prompt: `<folder>: <first line>`.
 *
 * Session lists that show only file names, such as pi-courier's `/sessions`
 * on the phone, then show which project and task a session is about. The
 * name is set once, from the first prompt the user sends; a session that
 * already has a name, from `/name` or `--name`, keeps it. Messages that other
 * extensions send are not prompts and are skipped.
 */

import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_PROMPT_CHARS = 60;

export function sessionNameFor(cwd: string, prompt: string): string | undefined {
  const line = prompt.split("\n").find((l) => l.trim() !== "")?.replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  const text = line.length > MAX_PROMPT_CHARS ? `${line.slice(0, MAX_PROMPT_CHARS - 1).trimEnd()}…` : line;
  return `${basename(cwd) || cwd}: ${text}`;
}

export default function (pi: ExtensionAPI) {
  pi.on("input", async (event, ctx) => {
    if (event.source === "extension" || pi.getSessionName()) return { action: "continue" };
    const name = sessionNameFor(ctx.cwd, event.text);
    if (name) pi.setSessionName(name);
    return { action: "continue" };
  });
}
