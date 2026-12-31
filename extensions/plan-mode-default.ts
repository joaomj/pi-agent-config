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
 *
 * The value set here is removed again at `before_agent_start` — after
 * plan mode's own `session_start` handler has read it, before any tool
 * or subagent can run — and on `session_shutdown` if no run starts. A
 * value the user set themselves is left alone. Without the removal it
 * would leak into the parent's environment for the process's lifetime,
 * and a nested headless `pi` spawned from the session (which inherits
 * the parent environment) would wrongly start in read-only plan mode.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  // True only while the current value is one this extension set, so a
  // user-supplied `PI_PLAN_MODE` is never deleted.
  let weSetIt = false;
  const restore = () => {
    if (!weSetIt) return;
    weSetIt = false;
    delete process.env.PI_PLAN_MODE;
  };

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
    if (process.env.PI_PLAN_MODE === undefined) {
      process.env.PI_PLAN_MODE = "1";
      weSetIt = true;
    }
  });
  pi.on("before_agent_start", restore);
  pi.on("session_shutdown", restore);
}
