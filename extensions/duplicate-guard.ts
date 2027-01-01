/**
 * Stops Pi when this package is configured more than once.
 *
 * `pi install` replaces an entry of the same kind, so a newer git tag takes the
 * place of an older one. A git source and a local path are different kinds, and
 * a second entry then loads a second copy. Pi refuses every tool the second copy
 * registers and does not start, and its error names the tools, not the cause.
 * This guard names the two sources and the command that removes one.
 *
 * The same trap comes from an older separate package that registers a tool
 * this package now bundles: `pi-subagents` (and separate
 * `@pi-plugins/subagent` or `pi-lean-sub` entries) register `subagent`,
 * which the bundled subagent extension also registers. `pi update
 * --extensions` does not remove the separate entry, so an upgraded machine
 * fails to start naming only the tool. This guard names that entry and
 * its removal command too, and only while this package actually bundles
 * a subagent extension.
 *
 * The same trap in quieter form: a separate `@gotgenes/pi-permission-system`
 * entry alongside the bundled copy gates every tool call twice (two prompts,
 * two review-log rows) with no startup failure. This guard names that entry
 * and its removal command too, and only while this package bundles the gate.
 *
 * It reads the settings files itself: `pi.getSettings()` is not available while
 * extensions load, and a thrown error ends startup with a readable message. A
 * project entry with `autoload: false` is a filtering delta over the personal
 * entry, not a second load, so it is skipped.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const OWN_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const OWN_MANIFEST = JSON.parse(readFileSync(join(OWN_DIR, "package.json"), "utf8")) as {
  name: string;
  pi?: { extensions?: string[] };
};
const OWN_NAME = OWN_MANIFEST.name;
/** Separate packages that register the `subagent` tool this package bundles. */
const SUBAGENT_CONFLICTS = new Set(["pi-subagents", "@pi-plugins/subagent", "pi-lean-sub"]);
/** Separate packages that run the permission gate this package bundles. */
const PERMISSION_CONFLICTS = new Set(["@gotgenes/pi-permission-system"]);
/** Bundled extension paths that provide the permission gate. */
const BUNDLED_PERMISSION_PROVIDERS = ["@gotgenes/pi-permission-system"];
const BUNDLES_PERMISSION = (OWN_MANIFEST.pi?.extensions ?? []).some((p) =>
  BUNDLED_PERMISSION_PROVIDERS.some((provider) => p.includes(provider)),
);
/** Bundled extensions that register `subagent` (either generation this package shipped). */
const BUNDLED_SUBAGENT_PROVIDERS = ["@pi-plugins/subagent", "pi-lean-sub"];
const BUNDLES_SUBAGENT = (OWN_MANIFEST.pi?.extensions ?? []).some((p) =>
  BUNDLED_SUBAGENT_PROVIDERS.some((provider) => p.includes(provider)),
);

type Entry = string | { source: string; autoload?: boolean };

/**
 * The directory a configured source resolves to, or undefined for another form.
 * `base` is the scope's storage root: the agent dir for user settings, and
 * `<cwd>/.pi` for project settings. Pi resolves npm and git packages under
 * that root (`<base>/npm/node_modules/<name>`, `<base>/git/<repo>`) and local
 * paths from it (`pi install -l ./vendor-pkg` in a project stores
 * `"../vendor-pkg"`, relative to `<cwd>/.pi`).
 */
function sourceDir(source: string, base: string): string | undefined {
  if (source.startsWith("npm:")) {
    const spec = source.slice("npm:".length);
    const name = spec.startsWith("@") ? spec.split("@").slice(0, 2).join("@") : spec.split("@")[0];
    return name ? join(base, "npm", "node_modules", name) : undefined;
  }
  if (source.startsWith("git:")) {
    const repo = source.slice("git:".length).replace(/@[^/]*$/, "").replace(/\.git$/, "");
    return join(base, "git", repo);
  }
  return isAbsolute(source) ? source : resolve(base, source);
}

function packageName(dir: string): string | undefined {
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest)) return undefined;
  try {
    return JSON.parse(readFileSync(manifest, "utf8")).name;
  } catch {
    return undefined;
  }
}

function copiesIn(
  settingsPath: string,
  base: string,
  local: boolean,
  names: Set<string>,
): Map<string, { source: string; local: boolean; dir: string }> {
  const copies = new Map<string, { source: string; local: boolean; dir: string }>();
  if (!existsSync(settingsPath)) return copies;
  let packages: Entry[];
  try {
    packages = JSON.parse(readFileSync(settingsPath, "utf8")).packages ?? [];
  } catch {
    return copies;
  }
  for (const entry of packages) {
    if (typeof entry !== "string" && entry.autoload === false) continue;
    const source = typeof entry === "string" ? entry : entry.source;
    const dir = sourceDir(source, base);
    const name = dir ? packageName(dir) : undefined;
    // Key by scope plus directory, so the same package in user and project
    // settings stays two entries (each with its own removal command).
    if (dir && dir !== OWN_DIR && name && names.has(name))
      copies.set(`${local ? "project" : "user"}:${dir}`, { source, local, dir });
  }
  return copies;
}

function entriesNamed(names: Set<string>): Map<string, { source: string; local: boolean; dir: string }> {
  return new Map([
    ...copiesIn(join(AGENT_DIR, "settings.json"), AGENT_DIR, false, names),
    ...copiesIn(join(process.cwd(), ".pi", "settings.json"), join(process.cwd(), ".pi"), true, names),
  ]);
}

const copies = entriesNamed(new Set([OWN_NAME]));
const subagentConflicts = BUNDLES_SUBAGENT ? entriesNamed(SUBAGENT_CONFLICTS) : new Map<string, never>();
const permissionConflicts = BUNDLES_PERMISSION ? entriesNamed(PERMISSION_CONFLICTS) : new Map<string, never>();

/** POSIX single-quoting, so a copied command survives paths with spaces or quotes. */
function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function removalLines(entries: Map<string, { source: string; local: boolean; dir: string }>): string {
  return [...entries.values()]
    .map(({ source, local }) => `  pi remove ${local ? "-l " : ""}${quote(source)}`)
    .join("\n");
}

if (copies.size > 0) {
  const others = [...copies.values()].map(({ source, dir }) => `  ${source} -> ${dir}`).join("\n");
  throw new Error(
    `${OWN_NAME} is configured more than once, so Pi loads two copies and refuses their tools:\n` +
      `  this copy -> ${OWN_DIR}\n${others}\n` +
      `Keep one entry, and remove the other (to keep the entry named this copy, remove the other):\n${removalLines(copies)}`,
  );
}

if (subagentConflicts.size > 0) {
  const others = [...subagentConflicts.values()].map(({ source, dir }) => `  ${source} -> ${dir}`).join("\n");
  throw new Error(
    `A separate package also registers the "subagent" tool this package bundles, so Pi refuses to start:\n${others}\n` +
      `Remove the separate entry (this package already ships its subagent):\n${removalLines(subagentConflicts)}`,
  );
}

if (permissionConflicts.size > 0) {
  const others = [...permissionConflicts.values()].map(({ source, dir }) => `  ${source} -> ${dir}`).join("\n");
  throw new Error(
    `A separate package also runs the permission gate this package bundles, so every tool call is gated twice:\n${others}\n` +
      `Remove the separate entry (this package already ships its permission gate):\n${removalLines(permissionConflicts)}`,
  );
}

export default function () {}
