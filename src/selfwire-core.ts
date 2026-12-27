// EXTRACT-CANDIDATE(selfwire-core): identical copy in agent-variants and
// subagent-explorer. Change one, copy to both, run
// `node scripts/shared-copies-check.mjs --update`, copy the manifest too.
// Each repository's CI fails when a copy's bytes differ from the manifest.
//
// Self-wiring for a plugin's TUI on v1 hosts.
//
// OpenCode loads server plugins from the `plugin` array in opencode.json
// layers but TUI plugins only from tui.json layers. When a plugin is
// registered standalone (opencode.json) without a matching tui.json entry,
// its TUI command never loads. ensureTuiRegistration() mirrors the server
// registration into the tui file AT THE SAME CONFIG LEVEL (global -> global,
// project -> project):
//
// - identity matching: any checkout counts (a repo folder named like the
//   plugin, or the npm package with or without a version), not only the
//   running instance's directory
// - the tui entry must MATCH the server registration; local checkouts win
//   over npm installs when both are registered
// - stale mirrors (tui entries at levels without a server registration) are
//   removed; duplicates are deduped
// - only the `plugin` list of a file is ever replaced; a file that does not
//   parse is refused and left as it is
//
// v2 hosts never run this: they auto-discover ./tui from server-declared
// plugins. The layer lists come from config-layers.ts and the file editing
// from jsonc-edit.ts.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { existingLayers, globalConfigDir, opencodeConfigLayers, tuiConfigLayers } from "./config-layers.js"
import { applySet, parseJsoncObject } from "./jsonc-edit.js"

/** The folder to wire for, as the host reports it; anything missing means only the folder-independent layers are scanned. */
export type SelfwireInput = { directory?: string; worktree?: string; env?: NodeJS.ProcessEnv }

/** How a plugin is recognised in a `plugin` list, and where it keeps its own files. */
export type PluginIdentity = {
  /** The npm package, without version. */
  npm: string
  /** Folder names a local checkout of the plugin may have. */
  folders: string[]
  /** The plugin's folder under the global config dir, where self-wire backups go. */
  stateFolder: string
  /** Suffix of the temp file used for atomic writes. */
  tempSuffix: string
}

/** Config Studio: it provides the TUI for the plugins it embeds, so they stand down when it is registered. */
export const CONFIG_STUDIO: PluginIdentity = {
  npm: "@mirrowel/opencode-config-studio",
  folders: ["opencode-config-studio"],
  stateFolder: "opencode-config-studio",
  tempSuffix: ".cs-tmp",
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
}

function specPathSegments(spec: string): string | undefined {
  if (!spec.startsWith("file:")) return undefined
  try {
    let url = spec
    if (!url.startsWith("file:///") && url.startsWith("file://")) url = `file:///${url.slice("file://".length)}`
    return normalizePath(new URL(url).pathname)
  } catch {
    return undefined
  }
}

function isLocalSpec(spec: string): boolean {
  return spec.startsWith("file:") || /^([a-zA-Z]:[\\/]|\/)/.test(spec)
}

/** True for the plugin's npm spec (with or without version) or a local checkout of it. */
export function isPluginSpec(identity: PluginIdentity, spec: unknown): spec is string {
  if (typeof spec !== "string" || spec.length === 0) return false
  if (spec === identity.npm || spec.startsWith(`${identity.npm}@`)) return true
  const path = specPathSegments(spec)
  if (!path) return false
  if (identity.folders.some((folder) => path.endsWith(`/${folder}`))) return true
  // Cache/wrapper layouts: <base>/<npm>@<tag>[/node_modules/...]
  return path.includes(`/${identity.npm}`) || path.includes(`/node_modules/${identity.npm}`)
}

function specStrings(data: Record<string, unknown>): string[] {
  const result: string[] = []
  for (const key of ["plugin", "plugins"] as const) {
    const array = data[key]
    if (!Array.isArray(array)) continue
    for (const entry of array) {
      const spec =
        typeof entry === "string"
          ? entry
          : Array.isArray(entry) && typeof entry[0] === "string"
            ? (entry[0] as string)
            : entry && typeof entry === "object" && typeof (entry as { package?: unknown }).package === "string"
              ? (entry as { package: string }).package
              : undefined
      if (spec !== undefined) result.push(spec)
    }
  }
  return result
}

/** The file as an object; {} when missing. `broken` tells a parse error apart from absence. */
function readJsonc(path: string): { data: Record<string, unknown>; broken: boolean } {
  if (!existsSync(path)) return { data: {}, broken: false }
  const data = parseJsoncObject(readFileSync(path, "utf8"))
  return data ? { data, broken: false } : { data: {}, broken: true }
}

function sameDir(a: string, b: string): boolean {
  return normalizePath(a) === normalizePath(b)
}

/** The folder a config file's level lives in (a `.opencode` folder counts as its parent). */
function levelDirOf(configPath: string): string {
  let dir = dirname(configPath)
  if (basename(dir) === ".opencode") dir = dirname(dir)
  return dir
}

/** Every opencode.json layer OpenCode loads for this folder, the files that exist. */
function opencodeLayerPaths(input: SelfwireInput): string[] {
  return existingLayers(opencodeConfigLayers({ directory: input.directory ?? "", worktree: input.worktree, env: input.env }, "v1")).map((layer) => layer.path)
}

/** Every tui.json / tui.jsonc layer OpenCode loads for this folder, the files that exist. */
function tuiLayerPaths(input: SelfwireInput): string[] {
  return existingLayers(tuiConfigLayers({ directory: input.directory ?? "", worktree: input.worktree, env: input.env })).map((layer) => layer.path)
}

/** The file a level's TUI mirror goes to: the tui file already there, else tui.json. */
function tuiFileAt(level: string): string {
  return [join(level, "tui.json"), join(level, "tui.jsonc")].find((candidate) => existsSync(candidate)) ?? join(level, "tui.json")
}

function preferLocal(specs: string[]): string[] {
  const local = specs.filter(isLocalSpec)
  const npm = specs.filter((spec) => !local.includes(spec))
  return [...local, ...npm]
}

export type WireResult =
  | { status: "skipped-studio" }
  | { status: "already-wired"; spec: string }
  | { status: "wired"; spec: string; target: string }
  | { status: "corrected"; spec: string; target: string }
  | { status: "not-registered" }
  | { status: "failed"; error: string }

/** The self-wire of one plugin: its spec matcher, the studio matcher, and ensureTuiRegistration(). */
export type Selfwire = {
  identity: PluginIdentity
  isOwnSpec: (spec: unknown) => spec is string
  isStudioSpec: (spec: unknown) => spec is string
  ensureTuiRegistration: (input?: SelfwireInput) => WireResult
}

/**
 * Mirrors the plugin's standalone server registration into the tui file of
 * the same config level. No-op when Config Studio is registered anywhere -
 * it embeds the plugin and provides its UI itself.
 */
export function createSelfwire(identity: PluginIdentity): Selfwire {
  const isOwnSpec = (spec: unknown): spec is string => isPluginSpec(identity, spec)
  const isStudioSpec = (spec: unknown): spec is string => isPluginSpec(CONFIG_STUDIO, spec)

  const ensureTuiRegistration = (input: SelfwireInput = {}): WireResult => {
    try {
      const opencodeLayers = opencodeLayerPaths(input)
      const tuiLayers = tuiLayerPaths(input)

      // Config Studio present anywhere (server or tui layers) -> stand down.
      for (const layer of [...opencodeLayers, ...tuiLayers]) {
        if (specStrings(readJsonc(layer).data).some(isStudioSpec)) {
          return { status: "skipped-studio" }
        }
      }

      const registrations = opencodeLayers
        .map((path) => ({
          path,
          level: levelDirOf(path),
          specs: specStrings(readJsonc(path).data).filter(isOwnSpec),
        }))
        .filter((layer) => layer.specs.length > 0)
      if (registrations.length === 0) return { status: "not-registered" }

      const preferAt = (layers: typeof registrations): string | undefined => {
        const ordered = [...layers].sort((a, b) => {
          const aLocal = a.specs.some(isLocalSpec)
          const bLocal = b.specs.some(isLocalSpec)
          if (aLocal !== bLocal) return aLocal ? -1 : 1
          return 0
        })
        const first = ordered[0]
        return first ? preferLocal(first.specs)[0] : undefined
      }
      const wanted = preferAt(registrations)
      if (!wanted) return { status: "not-registered" }
      const globalDir = globalConfigDir("v1", input.env)
      const wantedLevel = registrations.find((layer) => layer.specs.includes(wanted))?.level ?? globalDir
      const target = tuiFileAt(wantedLevel)

      const stateDir = join(globalDir, identity.stateFolder)
      let wired = false
      let corrected = false

      const atomicWrite = (path: string, content: string): boolean => {
        try {
          const backupDir = join(stateDir, "selfwire-backups")
          mkdirSync(backupDir, { recursive: true })
          if (existsSync(path)) {
            const backup = join(backupDir, `${basename(path)}.${Date.now()}.bak`)
            writeFileSync(backup, readFileSync(path, "utf8"), "utf8")
          }
          const temp = `${path}${identity.tempSuffix}`
          writeFileSync(temp, content, "utf8")
          renameSync(temp, path)
          return true
        } catch {
          return false
        }
      }

      const seen = new Set<string>()
      const writePluginList = (tuiPath: string, plugin: unknown[]): boolean => {
        const before = existsSync(tuiPath) ? readFileSync(tuiPath, "utf8") : ""
        const after = applySet(before, ["plugin"], plugin)
        if (after === before) return true
        return atomicWrite(tuiPath, after.endsWith("\n") ? after : `${after}\n`)
      }
      const ownIndices = (tuiPath: string): number[] => {
        const data = readJsonc(tuiPath).data
        const plugin = data["plugin"]
        if (!Array.isArray(plugin)) return []
        const indices: number[] = []
        plugin.forEach((entry, index) => {
          const spec = typeof entry === "string" ? entry : Array.isArray(entry) && typeof entry[0] === "string" ? (entry[0] as string) : undefined
          if (spec !== undefined && isOwnSpec(spec)) indices.push(index)
        })
        return indices
      }
      const fixTuiFile = (tuiPath: string, level: string) => {
        if (seen.has(tuiPath)) return
        seen.add(tuiPath)
        const { data, broken } = readJsonc(tuiPath)
        if (broken) throw new Error(`${tuiPath} has JSONC parse errors and was left alone`)
        const plugin = data["plugin"]
        if (!Array.isArray(plugin)) return
        const indices = ownIndices(tuiPath)
        if (indices.length === 0) return
        const levelLayers = registrations.filter((layer) => sameDir(layer.level, level))
        const next = [...plugin]
        if (levelLayers.length === 0) {
          // Stale mirror: no server registration at this level.
          for (const index of [...indices].sort((a, b) => b - a)) next.splice(index, 1)
          corrected = true
        } else {
          const wantedHere = preferAt(levelLayers) ?? wanted
          const keepIndex = indices[0]!
          const entry = next[keepIndex]
          const spec = typeof entry === "string" ? entry : Array.isArray(entry) && typeof entry[0] === "string" ? (entry[0] as string) : undefined
          if (spec === wantedHere && indices.length === 1) return
          if (indices.length > 1) {
            for (const index of [...indices].slice(1).sort((a, b) => b - a)) next.splice(index, 1)
          }
          if (Array.isArray(entry)) entry[0] = wantedHere
          else next[keepIndex] = wantedHere
          corrected = true
        }
        if (!writePluginList(tuiPath, next)) {
          throw new Error(`failed to write ${tuiPath}`)
        }
      }

      for (const layer of tuiLayers) fixTuiFile(layer, levelDirOf(layer))

      // Ensure the registration level carries its mirror (independent of the
      // correction pass above - an empty plugin array still needs the entry).
      const targetIndices = existsSync(target) ? ownIndices(target) : []
      if (targetIndices.length === 0) {
        const { data, broken } = readJsonc(target)
        if (broken) return { status: "failed", error: `${target} has JSONC parse errors and was left alone` }
        const plugin = Array.isArray(data["plugin"]) ? [...(data["plugin"] as unknown[])] : []
        plugin.push(wanted)
        if (!writePluginList(target, plugin)) {
          return { status: "failed", error: `failed to write ${target}` }
        }
        wired = true
      }

      if (wired) return { status: "wired", spec: wanted, target }
      if (corrected) return { status: "corrected", spec: wanted, target }
      return { status: "already-wired", spec: wanted }
    } catch (error) {
      return { status: "failed", error: error instanceof Error ? error.message : String(error) }
    }
  }

  return { identity, isOwnSpec, isStudioSpec, ensureTuiRegistration }
}
