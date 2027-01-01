/**
 * Keeps the permission policy current with the package on every account.
 *
 * The bundled `@gotgenes/pi-permission-system` reads `config.json` (and
 * `config.local.json`) in its directory, so this extension writes that file
 * at startup: the policy this package ships, with the account's own rules
 * from `config.local.json` merged over it. An account rule replaces the
 * shipped rule of the same pattern in place, and a new pattern is appended,
 * so it wins over the shipped catch-alls (the last matching pattern wins).
 * Settings outside `permission` merge the same way.
 *
 * `config.json` stays editable. When it differs from the last file this
 * extension wrote, the differences move into `config.local.json` first, and
 * the old file is kept as `config.json.bak`. That also adopts an account
 * that set up its policy by hand. A shipped rule that the account deleted
 * comes back; to turn one off, give its pattern another action in
 * `config.local.json`.
 *
 * An unstamped `config.json` on an account that passed through the former
 * home gate is not a hand edit: it is the leftover of the standalone add-on
 * the home gate replaced, and adopting its differences would resurrect rules
 * that migration dropped. There the home gate's `local.json` is the
 * account's current rules, adopted once instead (see below).
 *
 * It writes only when the result changes, so a second start changes nothing.
 */

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Policy = Record<string, unknown> & { permission?: Record<string, unknown> };

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const POLICY_DIR = join(AGENT_DIR, "extensions", "pi-permission-system");
// The former home-gate directory, adopted once on migration.
const OLD_POLICY_DIR = join(AGENT_DIR, "extensions", "permission-gate");
const CONFIG = join(POLICY_DIR, "config.json");
const LOCAL = join(POLICY_DIR, "config.local.json");
const STAMP = join(POLICY_DIR, ".config.json.sha256");
const ADOPTED_HOME_GATE = join(POLICY_DIR, ".home-gate-adopted");
const SHIPPED = join(dirname(dirname(fileURLToPath(import.meta.url))), "permissions", "pi-permission-system.json");

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const render = (policy: Policy) => `${JSON.stringify(policy, null, 2)}\n`;

function read(path: string): Policy | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`pi-agent-config: ${path} is not valid JSON; fix or remove it. ${(error as Error).message}`);
  }
}

/** The settings and rules of `policy` that `base` lacks or sets differently. */
function difference(policy: Policy, base: Policy): Policy {
  const result: Policy = {};
  for (const [key, value] of Object.entries(policy)) {
    if (key === "permission" && isMap(value) && isMap(base.permission)) {
      const surfaces: Record<string, unknown> = {};
      for (const [surface, rules] of Object.entries(value)) {
        const shipped = base.permission[surface];
        if (isMap(rules) && isMap(shipped)) {
          const changed = Object.entries(rules).filter(([pattern, action]) => !same(action, shipped[pattern]));
          if (changed.length > 0) surfaces[surface] = Object.fromEntries(changed);
        } else if (!same(rules, shipped)) {
          surfaces[surface] = rules;
        }
      }
      if (Object.keys(surfaces).length > 0) result.permission = surfaces;
    } else if (!same(value, base[key])) {
      result[key] = value;
    }
  }
  return result;
}

/** `base` with `overlay` merged over it, one level into each `permission` surface. */
function merge(base: Policy, overlay: Policy): Policy {
  const result: Policy = { ...base, ...overlay };
  if (isMap(base.permission) && isMap(overlay.permission)) {
    const surfaces: Record<string, unknown> = { ...base.permission };
    for (const [surface, rules] of Object.entries(overlay.permission)) {
      const shipped = surfaces[surface];
      surfaces[surface] = isMap(rules) && isMap(shipped) ? { ...shipped, ...rules } : rules;
    }
    result.permission = surfaces;
  }
  return result;
}

export default function () {
  const shipped = read(SHIPPED);
  if (!shipped) throw new Error(`pi-agent-config: the shipped policy ${SHIPPED} is missing; reinstall the package.`);
  let local = read(LOCAL) ?? {};
  // Adopt the former gate's overrides once. Its shipped rules are replaced
  // by ours, so only the account's own local.json carries over (as
  // config.local.json), minus the rule that made every commit prompt:
  // commits are allowed by the shipped policy and must never ask. An account
  // that passed through the home gate (its config.json or local.json is
  // there) holds its current rules in that local.json; anything left in
  // this directory from the standalone add-on before it is superseded, so
  // the adopted rules replace a stale config.local.json rather than being
  // skipped because one exists. The marker keeps adoption to one start, so
  // a rule later deleted from config.local.json stays deleted.
  const oldLocal = read(join(OLD_POLICY_DIR, "local.json"));
  const hadHomeGate = oldLocal !== undefined || existsSync(join(OLD_POLICY_DIR, "config.json"));
  if (!existsSync(ADOPTED_HOME_GATE)) {
    if (hadHomeGate) {
      local = oldLocal ?? {};
      const bash = local.permission && isMap(local.permission) && isMap(local.permission.bash) ? local.permission.bash : undefined;
      if (bash?.["git commit*"] === "ask") delete bash["git commit*"];
      mkdirSync(POLICY_DIR, { recursive: true });
      writeFileSync(LOCAL, render(local));
    }
    mkdirSync(POLICY_DIR, { recursive: true });
    writeFileSync(ADOPTED_HOME_GATE, "1\n");
  }

  const current = existsSync(CONFIG) ? readFileSync(CONFIG, "utf8") : undefined;
  const stamp = existsSync(STAMP) ? readFileSync(STAMP, "utf8").trim() : undefined;
  if (current !== undefined && sha256(current) !== stamp) {
    // Only a stamped file can be a hand edit of ours, or a hand-made policy
    // on an account that never had the home gate. An unstamped file on a
    // home-gate account is the stale add-on leftover described above: keep
    // it as .bak, but do not merge its rules into config.local.json.
    if (stamp !== undefined || !hadHomeGate) {
      const edits = difference(read(CONFIG)!, merge(shipped, local));
      if (Object.keys(edits).length > 0) {
        local = merge(local, edits);
        writeFileSync(LOCAL, render(local));
      }
    }
    copyFileSync(CONFIG, `${CONFIG}.bak`);
  }

  const next = render(merge(shipped, local));
  if (next !== current) {
    mkdirSync(POLICY_DIR, { recursive: true });
    writeFileSync(CONFIG, next);
  }
  if (stamp !== sha256(next)) writeFileSync(STAMP, `${sha256(next)}\n`);
}
