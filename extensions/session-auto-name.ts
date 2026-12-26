/**
 * Names an unnamed session `<folder>: <title>`, so session lists that show
 * only file names, such as pi-courier's `/sessions` on the phone, show what a
 * session is about.
 *
 * 1. The first prompt gives the name at once: its first line, cut to 60
 *    characters.
 * 2. After the first run, the session's own model writes a short title from
 *    that prompt and the start of the reply, in the background. The title
 *    replaces the name only if the name is still the one from step 1, so a
 *    `/name` set meanwhile wins. If the call fails, the name from step 1 stays.
 *
 * A session that already has a name, from `/name`, `--name`, or an earlier
 * run, keeps it. Messages that other extensions send are not prompts and are
 * skipped.
 */

import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_TITLE_CHARS = 60;
const MAX_CONTEXT_CHARS = 2000;
const TITLE_TIMEOUT_MS = 30_000;

const TITLE_INSTRUCTION =
  "Write a title of at most 6 words for the coding session below. Name the task, not the person. " +
  "Reply with the title only: no quotes, no trailing period.";

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function folderOf(cwd: string): string {
  return basename(cwd) || cwd;
}

/** `<folder>: <first non-empty line of the prompt>`, or undefined for an empty prompt. */
export function sessionNameFor(cwd: string, prompt: string): string | undefined {
  const line = prompt.split("\n").find((l) => l.trim() !== "")?.replace(/\s+/g, " ").trim();
  return line ? `${folderOf(cwd)}: ${cut(line, MAX_TITLE_CHARS)}` : undefined;
}

/** The model's reply reduced to one clean title line, or undefined if nothing usable is left. */
export function cleanTitle(reply: string): string | undefined {
  const line = reply.split("\n").find((l) => l.trim() !== "") ?? "";
  const title = line
    .replace(/^\s*(title\s*:\s*)?/i, "")
    .replace(/^[\s"'`*#]+|[\s"'`*.]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return title ? cut(title, MAX_TITLE_CHARS) : undefined;
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

export default function (pi: ExtensionAPI) {
  // The prompt and the name this extension set, while a model title may still replace it.
  let pending: { prompt: string; autoName: string } | undefined;

  pi.on("input", async (event, ctx) => {
    if (event.source === "extension" || pi.getSessionName()) return { action: "continue" };
    const name = sessionNameFor(ctx.cwd, event.text);
    if (name) {
      pi.setSessionName(name);
      pending = { prompt: event.text, autoName: name };
    }
    return { action: "continue" };
  });

  pi.on("agent_end", async (event, ctx) => {
    const job = pending;
    pending = undefined;
    const model = ctx.model;
    if (!job || !model) return;
    const reply = event.messages
      .filter((m) => (m as { role?: string }).role === "assistant")
      .map(textOf)
      .join("\n")
      .trim();
    const folder = folderOf(ctx.cwd);
    const session =
      `Folder: ${folder}\n\nFirst prompt:\n${cut(job.prompt.trim(), MAX_CONTEXT_CHARS)}\n\n` +
      `Start of the reply:\n${cut(reply, MAX_CONTEXT_CHARS)}`;

    // Not awaited: the title must never hold up the session.
    void (async () => {
      const call = ctx.modelRegistry
        .streamSimple(
          model,
          {
            systemPrompt: TITLE_INSTRUCTION,
            messages: [{ role: "user", content: [{ type: "text", text: session }], timestamp: Date.now() }],
          },
          { reasoning: "minimal", maxTokens: 200 },
        )
        .result();
      const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), TITLE_TIMEOUT_MS).unref());
      const result = await Promise.race([call, timeout]);
      if (!result || result.stopReason === "error" || result.stopReason === "aborted") return;
      const title = cleanTitle(textOf(result));
      if (title && pi.getSessionName() === job.autoName) pi.setSessionName(`${folder}: ${title}`);
    })().catch(() => {
      // A failed title keeps the name from the first prompt.
    });
  });
}
