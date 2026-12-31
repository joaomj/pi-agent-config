/**
 * Names an unnamed session `<folder>: <title>`, so session lists that show
 * only file names, such as pi-courier's `/sessions` on the phone, show what a
 * session is about.
 *
 * Until the title arrives the session stays unnamed, and Pi's default
 * applies: session lists show the first prompt. After the first run, the
 * session's own model writes a short title from that prompt and the start
 * of the reply, in the background. The title is set only if the session is
 * still unnamed when it arrives, so a `/name` set meanwhile wins. Exactly
 * one attempt is made, from the first prompt: if the call fails (or its
 * reply is cut off), the session stays unnamed, Pi's default keeps
 * showing, and no later turn retries the call.
 *
 * Titles are short by construction, not just by asking: at most 5 words
 * and 40 characters, enforced in `cleanTitle` whatever the model replies.
 *
 * A session that already has a name, from `/name`, `--name`, or an earlier
 * run, keeps it. Messages that other extensions send are not prompts and are
 * skipped. A lean-sub child session (transcript under
 * `<cwd>/.pi/subagents/sessions/`) is skipped entirely: its prompt arrives
 * with the default `interactive` source, naming it would only burn one
 * extra model call per child.
 */

import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_TITLE_WORDS = 5;
const MAX_TITLE_CHARS = 40;
const MAX_CONTEXT_CHARS = 2000;
const TITLE_TIMEOUT_MS = 30_000;

const TITLE_INSTRUCTION =
  "Write a short title for the coding session below.\n" +
  "Rules: 3 to 5 words, at most 40 characters; count them. Name the task or outcome, " +
  "not the person and not the request form (no \"I want\", \"please\", \"what is\"). " +
  "Use the language of the first prompt. Do not repeat the folder name; it is added separately. " +
  "No URLs, file paths, quotes, or trailing period.\n" +
  'Examples: "Camera decoding off main thread"; "Fix login redirect loop".\n' +
  "Reply with the title only.";

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * Shorten to at most `maxWords` words and `maxChars` characters, cutting at
 * a word boundary so a long title is never sliced in half. A single word
 * longer than `maxChars` is hard-cut; nothing else fits.
 */
function shorten(text: string, maxWords: number, maxChars: number): string {
  const words = text.split(" ").filter(Boolean).slice(0, maxWords);
  let out = words.join(" ");
  if (out.length > maxChars) {
    const boundary = out.lastIndexOf(" ", maxChars);
    out = boundary > 0 ? out.slice(0, boundary) : out.slice(0, maxChars);
  }
  return out.trim();
}

/**
 * Whether this session is a `pi-lean-sub` child: its transcript lives under
 * `<cwd>/.pi/subagents/sessions/`. A child prompt arrives with Pi's default
 * `interactive` source, so the source alone cannot tell it from a user
 * prompt — but naming a throwaway child session buys nothing and costs one
 * extra model call per child.
 */
function isChildSession(ctx: { sessionManager?: { getSessionFile?: () => string | undefined } }): boolean {
  try {
    const file = ctx.sessionManager?.getSessionFile?.();
    if (!file) return false;
    const parts = file.split(/[\\/]/);
    const i = parts.lastIndexOf(".pi");
    return i >= 0 && parts[i + 1] === "subagents" && parts[i + 2] === "sessions";
  } catch {
    return false;
  }
}

function folderOf(cwd: string): string {
  return basename(cwd) || cwd;
}

/**
 * The model's reply reduced to one title of at most MAX_TITLE_WORDS words
 * and MAX_TITLE_CHARS characters, or undefined if nothing usable is left.
 * A repeated `<folder>:` prefix is dropped, since the folder is added here.
 */
export function cleanTitle(reply: string, folder?: string): string | undefined {
  const line = reply.split("\n").find((l) => l.trim() !== "") ?? "";
  // Strip wrappers before and after the folder prefix: a model may wrap
  // the whole reply (`"<folder>: Title"`) or only the title after it
  // (`<folder>: "Title"`), and either way no orphan quote may survive.
  const unwrapped = (s: string) => s.replace(/^[\s"'`*#]+|[\s"'`*.]+$/g, "");
  let title = unwrapped(line.replace(/^\s*(title\s*:\s*)?/i, ""))
    .replace(/\s+/g, " ")
    .trim();
  if (folder && title.toLowerCase().startsWith(`${folder.toLowerCase()}:`)) {
    title = unwrapped(title.slice(folder.length + 1)).trim();
  }
  const short = shorten(title, MAX_TITLE_WORDS, MAX_TITLE_CHARS);
  return short || undefined;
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
  // The first prompt, while a model title may still name the session.
  // `attempted` is set when that prompt is captured, before any title call:
  // exactly one attempt per session, so a failed call is never retried on a
  // later turn and a slow call never races a second one. Later prompts
  // never replace the first prompt the title is written from.
  let pending: string | undefined;
  let attempted = false;

  pi.on("input", async (event, ctx) => {
    if (attempted || event.source === "extension" || pi.getSessionName() || isChildSession(ctx)) return { action: "continue" };
    attempted = true;
    pending = event.text;
    return { action: "continue" };
  });

  pi.on("agent_end", async (event, ctx) => {
    if (isChildSession(ctx)) { pending = undefined; return; }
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
      `Folder: ${folder}\n\nFirst prompt:\n${cut(job.trim(), MAX_CONTEXT_CHARS)}\n\n` +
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
          // 200, not the title's own length: on reasoning models the
          // thinking tokens share this cap, and `cleanTitle` enforces the
          // 5-word / 40-character limit on whatever comes back.
          { reasoning: "minimal", maxTokens: 200 },
        )
        .result();
      const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), TITLE_TIMEOUT_MS).unref());
      const result = await Promise.race([call, timeout]);
      // Only a complete reply names the session: an error, an abort, or a
      // "length" truncation (a cut-off title) leaves it unnamed.
      if (!result || result.stopReason !== "stop") return;
      const title = cleanTitle(textOf(result), folder);
      if (title && !pi.getSessionName()) pi.setSessionName(`${folder}: ${title}`);
    })().catch(() => {
      // A failed title leaves the session unnamed; Pi's default shows instead.
    });
  });
}
