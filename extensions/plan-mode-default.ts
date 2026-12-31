/**
 * Starts new interactive sessions in plan mode, using the upstream switch.
 *
 * The bundled plan mode (`pi-plan-mode-lean`, wrapping
 * `@narumitw/pi-plan-mode`) enters read-only planning when `PI_PLAN_MODE`
 * is `1`/`true`/`yes`/`on` at session start. Setting it here — only when
 * the user has not set it themselves, and only in interactive modes —
 * makes every new session plan first: the agent explores, proposes a
 * plan, and edits start only after approval. Headless sessions (print
 * mode, including subagent children a parent session already approved)
 * are untouched, and an explicit `PI_PLAN_MODE=0` (or any other value)
 * is respected, which opts a session out of planning.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
    process.env.PI_PLAN_MODE ??= "1";
  });
}
