// EXTRACT-CANDIDATE(opencode-config-layers): identical copy in agent-variants,
// opencode-config-studio and subagent-explorer. Change one, copy to all, run
// `node scripts/shared-copies-check.mjs --update`, copy the manifest too. Each
// repository's CI fails when a copy's bytes differ from the manifest.
//
// Where OpenCode reads its config, and how layers combine. File lists follow the
// host's real load order (lowest priority first); the merge helpers carry the
// rules the hosts use. No dependencies, so the same bytes build in every plugin.
//
// Observed on the installed opencode 1.19.6 (tools/config-oracle.mjs in
// agent-variants, and replayed by scripts/config-layers-tests.mjs):
//   - root-level project files: the closer file wins, `.jsonc` beats `.json`
//   - `.opencode` folders: the FARTHER one wins, and beats the same folder's
//     root-level file
//   - `~/.opencode` beats every project `.opencode`; OPENCODE_CONFIG_DIR beats
//     everything; a project beats the global folder
//   - inside one record fields deep-merge; nested plain objects deep-merge
//   - `instructions` concatenate; every other list is replaced
//   - a non-git folder walks its ancestors up to the drive root
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, parse as parsePath, relative } from "node:path"

export type HostGeneration = "v1" | "v2"

export type LayerKind = "global" | "project" | "opencode-dir" | "home" | "config-dir" | "env"

export interface LayerContext {
  /** The folder the user opened (v1 Instance.directory, v2 Location.directory). */
  directory: string
  /** v1 Instance.worktree: the git root, or "/" outside a git repository. */
  worktree?: string
  /** The global config folder as the host reports it; replaces the derived one. */
  globalDir?: string
  env?: NodeJS.ProcessEnv
}

export interface FileLayer {
  path: string
  kind: LayerKind
  /** Short name for people: "global", "packages/web/.opencode", "~/.opencode". */
  label: string
}

export type Pointer = Array<string | number>

export interface MergeOptions {
  /** Keys whose object value the higher layer replaces whole instead of merging key by key. */
  wholeKeys?: ReadonlySet<string>
  /** Keys whose lists concatenate (deduplicated, first occurrence kept) instead of being replaced. */
  concatKeys?: ReadonlySet<string>
}

export interface LayerChange {
  op: "set" | "delete"
  path: Pointer
  value?: unknown
}

const win32 = process.platform === "win32"

/** The home folder OpenCode resolves: its test override, else the OS home. */
export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env["OPENCODE_TEST_HOME"] || homedir()
}

/** OpenCode's default global config folder: `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode` (on Windows too). */
export function xdgConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env["XDG_CONFIG_HOME"] ? join(env["XDG_CONFIG_HOME"], "opencode") : join(homeDir(env), ".config", "opencode")
}

/** The folder a host treats as THE global config folder: the one it reports when given, else `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode` on v1, and on v2 `OPENCODE_CONFIG_DIR` when set. */
export function globalConfigDir(host: HostGeneration, env: NodeJS.ProcessEnv = process.env, reported?: string): string {
  if (reported) return reported
  if (host === "v2" && env["OPENCODE_CONFIG_DIR"]) return env["OPENCODE_CONFIG_DIR"]
  return xdgConfigDir(env)
}

// Folders compare case-insensitively on Windows and separator-insensitively everywhere.
function folderKey(folder: string): string {
  const unified = folder.replace(/\\/g, "/")
  const stripped = unified.length > 1 && /^[A-Za-z]:\/$/.test(unified) ? unified : unified.replace(/\/+$/, "")
  return win32 ? stripped.toLowerCase() : stripped
}

export function sameDir(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && folderKey(a) === folderKey(b)
}

export function isFsRoot(folder: string): boolean {
  return sameDir(folder, parsePath(folder).root)
}

export function containsDir(parent: string | undefined, child: string | undefined): boolean {
  if (!parent || !child) return false
  const p = folderKey(parent)
  const c = folderKey(child)
  return c === p || c.startsWith(p.endsWith("/") ? p : p + "/")
}

/** Folders from `directory` up to `stop` inclusive, nearest first (OpenCode's own walk order). A stop that is never met, or none at all, ends at the file system root. Without a directory there is nothing to walk. */
export function walkUp(directory: string, stop?: string): string[] {
  const out: string[] = []
  if (typeof directory !== "string" || directory === "") return out
  const seen = new Set<string>()
  let current = directory
  for (let guard = 0; guard < 256; guard++) {
    const key = folderKey(current)
    if (seen.has(key)) break
    seen.add(key)
    out.push(current)
    if (stop !== undefined && folderKey(stop) === key) break
    if (isFsRoot(current)) break
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return out
}

function layer(kind: LayerKind, path: string, label: string): FileLayer {
  return { path, kind, label }
}

function placeLabel(folder: string, top: string): string {
  if (sameDir(folder, top)) return "."
  const rel = relative(top, folder)
  return rel === "" ? "." : rel.split("\\").join("/")
}

/**
 * Labels are relative to the walk's top. A walk that reached the drive root
 * (outside a git repository on v1, always on v2) has no top, so labels are
 * relative to the opened folder and its ancestors read `../x`.
 */
function labelTop(folders: string[]): string {
  const last = folders[folders.length - 1]
  return last && isFsRoot(last) ? folders[0]! : last!
}

/** `<folder>/<name>` for every folder, first folder first. */
function rootFileLayers(name: string, folders: string[], top: string): FileLayer[] {
  return folders.map((folder) => layer("project", join(folder, name), `${placeLabel(folder, top)}/${name}`))
}

/** `<folder>/.opencode/<name>` for every folder, first folder first. */
function dotFileLayers(name: string, folders: string[], top: string): FileLayer[] {
  return folders.map((folder) => layer("opencode-dir", join(folder, ".opencode", name), `${placeLabel(folder, top)}/.opencode/${name}`))
}

/** The project folders OpenCode walks for a host, nearest first. v1 stops at the git root, v2 at the file system root. */
function projectFolders(ctx: LayerContext, host: HostGeneration): string[] {
  return host === "v2" ? walkUp(ctx.directory) : walkUp(ctx.directory, ctx.worktree)
}

function projectDisabled(env: NodeJS.ProcessEnv): boolean {
  return !!env["OPENCODE_DISABLE_PROJECT_CONFIG"]
}

/** Same path listed twice counts once, at its highest position (a file opened as both global and project layer). */
function dedupeByPath(layers: FileLayer[]): FileLayer[] {
  const byPath = new Map<string, FileLayer>()
  for (const item of layers) byPath.set(folderKey(item.path), item)
  return [...byPath.values()]
}

/**
 * Every place a plugin reads its own file, lowest priority first: wherever
 * OpenCode reads its own config. The closer folder wins on both hosts (v2's
 * order); v1 also has `~/.opencode` and OPENCODE_CONFIG_DIR above the project.
 * OPENCODE_DISABLE_PROJECT_CONFIG drops the project folders, as it does for OpenCode.
 */
export function pluginFileLayers(fileName: string, ctx: LayerContext, host: HostGeneration): FileLayer[] {
  const env = ctx.env ?? process.env
  const out: FileLayer[] = [layer("global", join(globalConfigDir(host, env, ctx.globalDir), fileName), `global/${fileName}`)]
  if (!projectDisabled(env)) {
    const nearest = projectFolders(ctx, host)
    const farthest = [...nearest].reverse()
    const top = labelTop(nearest)
    if (top) {
      out.push(...rootFileLayers(fileName, farthest, top))
      out.push(...dotFileLayers(fileName, farthest, top))
    }
  }
  if (host === "v1") {
    out.push(layer("home", join(homeDir(env), ".opencode", fileName), `~/.opencode/${fileName}`))
    if (env["OPENCODE_CONFIG_DIR"]) out.push(layer("config-dir", join(env["OPENCODE_CONFIG_DIR"], fileName), `$OPENCODE_CONFIG_DIR/${fileName}`))
  }
  return dedupeByPath(out)
}

function filesIn(folder: string, names: string[], kind: LayerKind, label: (name: string) => string): FileLayer[] {
  return names.map((name) => layer(kind, join(folder, name), label(name)))
}

/**
 * OpenCode's own config files in the host's real load order, lowest priority
 * first, for tools that read or mirror that config. v1 follows its classic
 * loader exactly (`.opencode` folders nearest first, so the farther one wins);
 * v2 follows its discovery (every ancestor, the closer one wins).
 */
export function opencodeConfigLayers(ctx: LayerContext, host: HostGeneration): FileLayer[] {
  const env = ctx.env ?? process.env
  const out: FileLayer[] = []
  const globalNames = host === "v1" ? ["config.json", "opencode.json", "opencode.jsonc"] : ["opencode.json", "opencode.jsonc"]
  out.push(...filesIn(globalConfigDir(host, env, ctx.globalDir), globalNames, "global", (name) => `global/${name}`))
  if (host === "v1" && env["OPENCODE_CONFIG"]) out.push(layer("env", env["OPENCODE_CONFIG"], "$OPENCODE_CONFIG"))
  if (!projectDisabled(env)) {
    const nearest = projectFolders(ctx, host)
    const farthest = [...nearest].reverse()
    const top = labelTop(nearest)
    if (top) {
      for (const folder of farthest) {
        out.push(...filesIn(folder, ["opencode.json", "opencode.jsonc"], "project", (name) => `${placeLabel(folder, top)}/${name}`))
      }
      for (const folder of host === "v2" ? farthest : nearest) {
        out.push(...filesIn(join(folder, ".opencode"), ["opencode.json", "opencode.jsonc"], "opencode-dir", (name) => `${placeLabel(folder, top)}/.opencode/${name}`))
      }
    }
  }
  if (host === "v1") {
    out.push(...filesIn(join(homeDir(env), ".opencode"), ["opencode.json", "opencode.jsonc"], "home", (name) => `~/.opencode/${name}`))
    if (env["OPENCODE_CONFIG_DIR"]) {
      out.push(...filesIn(env["OPENCODE_CONFIG_DIR"], ["opencode.json", "opencode.jsonc"], "config-dir", (name) => `$OPENCODE_CONFIG_DIR/${name}`))
    }
  }
  return dedupeByPath(out)
}

/** v1's terminal config files (`tui.json`, `tui.jsonc`), lowest priority first: global, OPENCODE_TUI_CONFIG, project root files (to the file system root, closer wins), then `.opencode` folders nearest first, `~/.opencode` and OPENCODE_CONFIG_DIR. v2 has one global `cli.json` instead. */
export function tuiConfigLayers(ctx: LayerContext): FileLayer[] {
  const env = ctx.env ?? process.env
  const names = ["tui.json", "tui.jsonc"]
  const out: FileLayer[] = filesIn(globalConfigDir("v1", env, ctx.globalDir), names, "global", (name) => `global/${name}`)
  if (env["OPENCODE_TUI_CONFIG"]) out.push(layer("env", env["OPENCODE_TUI_CONFIG"], "$OPENCODE_TUI_CONFIG"))
  const folders = projectDisabled(env) ? [] : walkUp(ctx.directory)
  const farthest = [...folders].reverse()
  const top = labelTop(folders)
  if (top) {
    for (const folder of farthest) {
      out.push(...filesIn(folder, names, "project", (name) => `${placeLabel(folder, top)}/${name}`))
    }
    for (const folder of folders) {
      out.push(...filesIn(join(folder, ".opencode"), names, "opencode-dir", (name) => `${placeLabel(folder, top)}/.opencode/${name}`))
    }
  }
  out.push(...filesIn(join(homeDir(env), ".opencode"), names, "home", (name) => `~/.opencode/${name}`))
  if (env["OPENCODE_CONFIG_DIR"]) out.push(...filesIn(env["OPENCODE_CONFIG_DIR"], names, "config-dir", (name) => `$OPENCODE_CONFIG_DIR/${name}`))
  return dedupeByPath(out)
}

/** The layers whose file exists right now, in the same order. */
export function existingLayers(layers: FileLayer[]): FileLayer[] {
  return layers.filter((item) => existsSync(item.path))
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** JSON with object keys in sorted order, so equal values always print alike. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (!isPlainObject(value)) return JSON.stringify(value) ?? "null"
  const body = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")
  return `{${body}}`
}

function clone<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => clone(item)) as T
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = clone(item)
    return out as T
  }
  return value
}

/** The name a plugin list entry is known by when OpenCode deduplicates: the file URL, or the package without its version. */
export function pluginIdentity(spec: unknown): string | undefined {
  const value = Array.isArray(spec) ? spec[0] : isPlainObject(spec) ? spec["package"] : spec
  if (typeof value !== "string" || value === "") return undefined
  if (value.startsWith("file://")) return value
  const at = value.indexOf("@", value.startsWith("@") ? 1 : 0)
  return at > 0 ? value.slice(0, at) : value
}

/** Two plugin lists as one: each plugin once, the later entry winning, ordered by where it last appeared. */
export function mergePluginLists(previous: unknown[], next: unknown[]): unknown[] {
  const seen = new Set<string>()
  const kept: unknown[] = []
  for (const spec of [...previous, ...next].reverse()) {
    const identity = pluginIdentity(spec)
    if (identity !== undefined) {
      if (seen.has(identity)) continue
      seen.add(identity)
    }
    kept.push(spec)
  }
  return kept.reverse()
}

/** How two lists under one key combine. */
export function mergeArrayValues(key: string, previous: unknown[], next: unknown[], options: MergeOptions = {}): unknown[] {
  if (key === "plugin") return mergePluginLists(previous, next)
  if (!options.concatKeys?.has(key)) return next
  const out = [...previous]
  for (const item of next) if (!out.some((existing) => stableStringify(existing) === stableStringify(item))) out.push(item)
  return out
}

function overlay(target: unknown, source: unknown, key: string, options: MergeOptions): unknown {
  if (source === null || source === undefined) return target
  if (Array.isArray(target) && Array.isArray(source)) return mergeArrayValues(key, target, source, options)
  if (isPlainObject(target) && isPlainObject(source) && !options.wholeKeys?.has(key)) {
    const out: Record<string, unknown> = { ...target }
    for (const [name, value] of Object.entries(source)) {
      out[name] = name in target ? overlay(target[name], value, name, options) : clone(value)
    }
    return out
  }
  return clone(source)
}

/**
 * v2's overlay rule over layers given lowest priority first. Plain objects
 * merge key by key unless the key is in `wholeKeys`, then the higher layer's
 * object replaces the whole value. Lists follow `mergeArrayValues`; every other
 * value replaces. `null` means "not set", never "delete": removal is a disable
 * flag in the data, as it is in OpenCode v2.
 */
export function mergeLayers<T = unknown>(layers: readonly unknown[], options: MergeOptions = {}): T {
  let out: unknown = layers.length > 0 ? clone(layers[0]) : {}
  for (const value of layers.slice(1)) out = overlay(out, value, "", options)
  return out as T
}

/** v1's classic merge: plain objects deep-merge at any depth, `instructions` concatenate, plugin lists unite, every other value (lists included) is replaced. */
export function mergeLikeV1<T = unknown>(layers: readonly unknown[]): T {
  return mergeLayers<T>(layers, { concatKeys: new Set(["instructions"]) })
}

export function getIn(value: unknown, path: Pointer): unknown {
  let current = value
  for (const key of path) {
    if (current === null || current === undefined) return undefined
    current = (current as Record<string | number, unknown>)[key]
  }
  return current
}

type Container = Record<string | number, unknown> | unknown[]

function containerFor(existing: unknown): Container {
  return Array.isArray(existing) ? existing : isPlainObject(existing) ? existing : {}
}

/** Writes `value` at `path`, creating missing objects on the way. */
export function setIn(target: unknown, path: Pointer, value: unknown): unknown {
  if (path.length === 0) return value
  const root = containerFor(target)
  let node = root
  for (let index = 0; index < path.length - 1; index++) {
    const slot = node as Record<string | number, unknown>
    const key = path[index]
    if (slot[key] === null || slot[key] === undefined || typeof slot[key] !== "object") slot[key] = {}
    node = containerFor(slot[key])
  }
  const leaf = node as Record<string | number, unknown>
  leaf[path[path.length - 1]] = clone(value)
  return root
}

/** Removes `path`; returns whether something was there. */
export function deleteIn(target: unknown, path: Pointer): boolean {
  let node = target
  for (let index = 0; index < path.length - 1 && node !== null && node !== undefined; index++) node = (node as Record<string | number, unknown>)[path[index]]
  if (node === null || node === undefined || typeof node !== "object") return false
  const last = path[path.length - 1]
  if (!(last in (node as object))) return false
  delete (node as Record<string | number, unknown>)[last]
  return true
}

/** What turns `baseline` into `edited`: objects compared key by key, every other value (lists included) as a whole. */
export function diffLayers(baseline: unknown, edited: unknown): LayerChange[] {
  const out: LayerChange[] = []
  const walk = (before: unknown, after: unknown, path: Pointer): void => {
    if (isPlainObject(before) && isPlainObject(after)) {
      for (const key of Object.keys(after)) {
        if (!(key in before)) out.push({ op: "set", path: [...path, key], value: clone(after[key]) })
        else walk(before[key], after[key], [...path, key])
      }
      for (const key of Object.keys(before)) if (!(key in after)) out.push({ op: "delete", path: [...path, key] })
      return
    }
    if (stableStringify(before) !== stableStringify(after)) out.push({ op: "set", path: [...path], value: clone(after) })
  }
  walk(baseline, edited, [])
  return out
}

/** Index of the highest layer that defines `path`; -1 when none does. */
export function layerDefining(layers: readonly unknown[], path: Pointer): number {
  for (let index = layers.length - 1; index >= 0; index--) if (getIn(layers[index], path) !== undefined) return index
  return -1
}
