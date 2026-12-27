/**
 * Core subagent-session data layer. Pure tree/classification logic plus
 * fail-soft client seams. Every client call is attached to its namespace
 * object (v2-gen class methods throw when detached), feature-detected,
 * timeout-bounded, and envelope-unwrapping ({data} vs raw) so one code path
 * serves the v1 and v2 hosts and the studio embed alike.
 */
  import { readFileSync } from "node:fs"
  import { existingLayers, mergeLayers, pluginFileLayers, type HostGeneration, type LayerContext } from "./config-layers.js"
  import { parseJsoncObject } from "./jsonc-edit.js"
  
  export type SessionLite = {
  id: string
  parentID?: string
  title?: string
  agent?: string
  directory?: string
  created?: number
  updated?: number
}

export type SessionTreeNode = {
  session: SessionLite
  depth: number
  children: SessionTreeNode[]
}

export type CleanupPlan = {
  /** Idle sessions, ordered leaf-first so children die before parents. */
  deletable: SessionLite[]
  /** Sessions spared because they are running right now. */
  sparedActive: SessionLite[]
}

const CALL_TIMEOUT_MS = 5000

/** OpenCode's built-in agent ids (v1): anything else that is not in the
 * user's config was registered at runtime (plugins) and is treated as
 * hidden/background for display purposes. */
export const BUILTIN_AGENTS = new Set(["build", "plan"])

export function withTimeout<T>(fn: () => Promise<T>, ms = CALL_TIMEOUT_MS): Promise<T | undefined> {
  return Promise.race([Promise.resolve().then(fn).catch(() => undefined), new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms))])
}

function unwrap<T>(value: T | { data?: T } | undefined): T | undefined {
  if (value && typeof value === "object" && "data" in (value as Record<string, unknown>)) return (value as { data?: T }).data
  return value as T | undefined
}

function toMillis(value: unknown): number | undefined {
  if (typeof value === "number") return value
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  return undefined
}

export function normalizeSession(raw: unknown): SessionLite | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const record = raw as Record<string, any>
  const id = typeof record.id === "string" ? record.id : undefined
  if (!id) return undefined
  const agentRaw = record.agent
  const agent =
    typeof agentRaw === "string"
      ? agentRaw
      : typeof agentRaw?.id === "string"
        ? agentRaw.id
        : typeof agentRaw?.agentID === "string"
          ? agentRaw.agentID
          : undefined
  const time = record.time && typeof record.time === "object" ? record.time : {}
  return {
    id,
    parentID: typeof record.parentID === "string" ? record.parentID : undefined,
    title: typeof record.title === "string" && record.title !== "" ? record.title : undefined,
    agent,
    directory: typeof record.directory === "string" ? record.directory : undefined,
    created: toMillis(time.created ?? record.time_created),
    updated: toMillis(time.updated ?? record.time_updated),
  }
}

/** Lists sessions for a directory. Tries the v2 client's flat params first,
 * then the v1 `{query}` shape; unwraps both envelope styles. Fail-soft.
 *
 * EXPLICIT LARGE LIMIT: OpenCode's Session.list defaults to a 100-row page
 * (ordered by time_updated DESC, session.ts `limit ?? 100`) - a plain call
 * silently hides older sessions, which truncated large trees (100+ subagents
 * showed ~85) and made cleanups miss everything past the first page. The
 * server imposes no max on limit (NonNegativeInt), and its `start` cursor
 * filters to NEWER sessions (gte), so downward paging is impossible by
 * design - one large bounded page is the honest shape. */
const SESSION_LIST_LIMIT = 5000

export async function fetchSessions(client: unknown, directory: string): Promise<SessionLite[] | undefined> {
  const namespace = (client as { session?: Record<string, any> } | undefined)?.session
  if (!namespace?.list) return undefined
  const calls: (() => Promise<unknown>)[] = [
    () => namespace.list({ directory, limit: SESSION_LIST_LIMIT }),
    () => namespace.list({ query: { directory, limit: SESSION_LIST_LIMIT } }),
  ]
  for (const call of calls) {
    const result = unwrap(await withTimeout(call, 8000))
    if (Array.isArray(result)) return result.map(normalizeSession).filter((s): s is SessionLite => !!s)
  }
  return undefined
}

/** Running session ids via `session.active()` with the `session.status()`
 * fallback (busy/retry = running). `undefined` when neither exists or both
 * fail — callers must treat that as "unknown", never "idle". */
/**
 * Running session ids via `session.active()` with the `session.status()`
 * fallback (busy/retry/unknown-type = running). Mirrors the Config Studio
 * reload coordinator's proven probing: PRESENCE in the active map means
 * running (values may be falsy and must not be filtered), the status map
 * keys carry `.type` (not `.status`), and all calls stay attached to the
 * namespace object (SDK methods dereference `this`). `undefined` when
 * neither exists or both fail - callers must treat that as "unknown",
 * never "idle".
 */
export async function fetchActiveSessionIDs(client: unknown): Promise<Set<string> | undefined> {
  const namespace = (client as { session?: Record<string, any> } | undefined)?.session
  if (!namespace) return undefined
  if (typeof namespace.active === "function") {
    const result = await withTimeout(() => namespace.active())
    const data = result && typeof result === "object" ? (result as { data?: unknown }).data : undefined
    if (data && typeof data === "object" && !Array.isArray(data)) {
      return new Set(Object.keys(data as Record<string, unknown>))
    }
  }
  if (typeof namespace.status === "function") {
    const result = await withTimeout(() => namespace.status())
    const data = result && typeof result === "object" ? (result as { data?: unknown }).data : undefined
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const ids = new Set<string>()
      for (const [id, value] of Object.entries(data as Record<string, any>)) {
        const type = value && typeof value === "object" ? (value.type ?? value.status) : value
        if (type === undefined || type === "busy" || type === "retry") ids.add(id)
      }
      return ids
    }
  }
  return undefined
}

/** Minimal agent-variants sidecar view: which parents exist and which have
 * the base disabled, plus the full alias set (variant name -> parent) used
 * to validate parsed annotations. Absent files / parse errors -> empty
 * (fail-soft). */
export type AvSidecar = {
  parents: Map<string, { disableBase: boolean }>
  aliases: Map<string, string>
}

type AvAgentEntry = { disable_base?: boolean; disable?: boolean; variants?: Record<string, { name?: string; disable?: boolean }> }

/** The blocks agent-variants replaces whole when a higher layer sets them (its own merge rule). */
const AV_WHOLE_KEYS: ReadonlySet<string> = new Set(["options", "propagate", "inherit", "match", "routing", "taskValidation", "ui"])

/** Reads agent-variants' sidecar the way agent-variants reads it: every file OpenCode loads config from for this folder, the global file first and the project's own files on top. */
export function loadAvSidecar(ctx: LayerContext, host: HostGeneration = "v1"): AvSidecar {
  const parents = new Map<string, { disableBase: boolean }>()
  const aliases = new Map<string, string>()
  try {
    const layers = existingLayers(pluginFileLayers("agent-variants.jsonc", ctx, host))
    const raws = layers.map((layer) => parseJsoncObject(readFileSync(layer.path, "utf8"))).filter((raw): raw is Record<string, unknown> => raw !== undefined)
    if (raws.length === 0) return { parents, aliases }
    const json = mergeLayers<{ agents?: Record<string, AvAgentEntry> }>(raws, { wholeKeys: AV_WHOLE_KEYS })
    for (const [parent, entry] of Object.entries(json.agents ?? {})) {
      if (!entry || typeof entry !== "object") continue
      parents.set(parent, { disableBase: entry.disable_base === true && entry.disable !== true })
      // Alias = the variant's custom name when set, else parent-key (mirrors
      // AV's variantName) - the validation set for annotation parsing.
      for (const [key, variant] of Object.entries(entry.variants ?? {})) {
        if (!variant || typeof variant !== "object" || variant.disable === true) continue
        const alias = typeof variant.name === "string" && variant.name !== "" ? variant.name : `${parent}-${key}`
        aliases.set(alias, parent)
      }
    }
  } catch {
    // Not our file to complain about - AV may simply not be installed.
  }
  return { parents, aliases }
}

/** One annotation token in any historical form: legacy "(@x variant)",
 * terse "(@x)", switch "(@x ← y)". Mirrors AV's parseVariantAnnotation. */
const ANNOTATION_TOKEN = /\(@\s*([^()@←]*?)\s*(?:\s+variant)?\s*(?:\s*←\s*([^()@←]*?))?\s*\)/g

/** OpenCode's own task-title suffix " (@agent subagent)" (task.ts appends it
 * on agent-switch resumes, always AFTER our note) matches the terse form
 * grammatically - excluded explicitly or it would override the true alias
 * under last-wins. */
const NATIVE_TITLE_SUFFIX = /^[^\s]+ subagent$/

/** Reads the last VALID variant annotation from a text. Native suffixes are
 * never evidence. */
export function parseVariantAnnotation(text: string | undefined): { alias: string; switchedFrom?: string } | undefined {
  if (typeof text !== "string") return undefined
  let last: { alias: string; switchedFrom?: string } | undefined
  for (const match of text.matchAll(ANNOTATION_TOKEN)) {
    const alias = (match[1] ?? "").trim()
    if (alias === "" || NATIVE_TITLE_SUFFIX.test(alias)) continue
    const switchedFrom = (match[2] ?? "").trim()
    last = switchedFrom === "" ? { alias } : { alias, switchedFrom }
  }
  return last
}

/** Title-annotation fallback for children beyond the attribution walk's
 * depth: AV writes the annotation into the child's session title at call
 * time and it survives forever, so it attributes what the windowed walk
 * cannot reach. Validated against the sidecar's alias set - an unknown
 * token never attributes. */
export function variantFromTitle(title: string | undefined, sidecar: AvSidecar): { alias: string; parent: string } | undefined {
  const alias = parseVariantAnnotation(title)?.alias
  if (alias === undefined || sidecar.aliases.size === 0) return undefined
  const parent = sidecar.aliases.get(alias)
  return parent !== undefined ? { alias, parent } : undefined
}

/** child session id -> the AV variant that created it (from the parent's
 * task-part metadata). Paged backward through the parent's history via the
 * `before` message cursor (up to ATTRIBUTION_PAGES pages), so large trees
 * attribute most children instead of only the newest ~15 tasks; very deep
 * history simply stays unattributed (the row then shows the parent agent,
 * never a hidden badge - see explorerRows). */
export type VariantAttribution = Map<string, { alias: string; parent: string }>

const ATTRIBUTION_PAGE_SIZE = 100
const ATTRIBUTION_PAGES = 5

export async function fetchVariantAttribution(
  client: unknown,
  parentSessionID: string | undefined,
  directory: string | undefined,
  avParents: Set<string>,
): Promise<VariantAttribution> {
  const map: VariantAttribution = new Map()
  if (avParents.size === 0 || !parentSessionID) return map
  const namespace = (client as { session?: Record<string, any> } | undefined)?.session
  if (!namespace || typeof namespace.messages !== "function") return map
  const fetchPage = (before?: string): Promise<unknown> => {
    const query: Record<string, unknown> = { directory, limit: ATTRIBUTION_PAGE_SIZE }
    if (before) query.before = before
    // Try the flat (v2-gen) shape first, then the legacy {path, query} wrapper.
    const flat = namespace.messages!({ sessionID: parentSessionID, ...query })
    return flat instanceof Promise ? flat : namespace.messages!({ path: { id: parentSessionID }, query })
  }
  const asList = (value: unknown): Array<{ parts?: Array<Record<string, any>> }> | undefined => {
    if (Array.isArray(value)) return value as Array<{ parts?: Array<Record<string, any>> }>
    if (value && typeof value === "object") {
      const unwrapped = (value as { data?: unknown }).data
      if (Array.isArray(unwrapped)) return unwrapped as Array<{ parts?: Array<Record<string, any>> }>
    }
    return undefined
  }
  let before: string | undefined
  const seenCursors = new Set<string>()
  for (let page = 0; page < ATTRIBUTION_PAGES; page++) {
    const messages = await withTimeout(() => fetchPage(before), 8000)
    const list = asList(messages)
    if (!list || list.length === 0) break
    for (const message of list) {
      for (const part of message.parts ?? []) {
        if (part?.type !== "tool" || part.tool !== "task") continue
        const metadata = part.state?.metadata as Record<string, any> | undefined
        const child = metadata?.sessionId
        const variantMeta = metadata?.agentVariants as Record<string, unknown> | undefined
        // Two alias sources: the after-hook metadata stamp (terminal
        // completed parts) and the before-hook description annotation -
        // aborted/error parts never receive the metadata stamp, but the
        // annotation persists. The shared parser excludes OpenCode's native
        // "(@agent subagent)" suffix, which would otherwise win last-wins.
        const description: unknown = part.state?.input?.description
        const descriptionAlias = parseVariantAnnotation(typeof description === "string" ? description : undefined)?.alias
        const alias = (typeof variantMeta?.alias === "string" ? variantMeta.alias : undefined) ?? (descriptionAlias !== "" ? descriptionAlias : undefined)
        const routedAgent = variantMeta?.routedAgent
        if (typeof child === "string" && typeof alias === "string" && !map.has(child)) {
          map.set(child, {
            alias,
            parent: typeof routedAgent === "string" ? routedAgent : alias.replace(/-[a-z0-9-]+$/, ""),
          })
        }
      }
    }
    if (list.length < ATTRIBUTION_PAGE_SIZE) break
    const last = list[list.length - 1] as { id?: string; info?: { id?: string } }
    const next = last?.info?.id ?? last?.id
    if (!next || seenCursors.has(next)) break
    seenCursors.add(next)
    before = next
  }
  return map
}

/** Builds the recursive subagent tree for `rootID`. Unknown-parent sessions
 * are ignored (not part of this session's tree). Guarded against cycles. */
export function buildSessionTree(sessions: SessionLite[], rootID: string): SessionTreeNode[] {
  const byParent = new Map<string, SessionLite[]>()
  for (const session of sessions) {
    if (!session.parentID) continue
    const list = byParent.get(session.parentID) ?? []
    list.push(session)
    byParent.set(session.parentID, list)
  }
  const createdOf = (session: SessionLite) => session.created ?? 0
  const sortSiblings = (list: SessionLite[]) => [...list].sort((a, b) => createdOf(a) - createdOf(b))
  const visited = new Set<string>([rootID])
  const build = (list: SessionLite[], depth: number): SessionTreeNode[] =>
    sortSiblings(list).map((session) => {
      if (visited.has(session.id)) return { session, depth, children: [] }
      visited.add(session.id)
      const children = build(byParent.get(session.id) ?? [], depth + 1)
      return { session, depth, children }
    })
  return build(byParent.get(rootID) ?? [], 0)
}

/** Flattens a tree depth-first, parents before their children. */
export function collectSubtree(nodes: SessionTreeNode[]): SessionLite[] {
  const out: SessionLite[] = []
  const walk = (list: SessionTreeNode[]) => {
    for (const node of list) {
      out.push(node.session)
      walk(node.children)
    }
  }
  walk(nodes)
  return out
}

/** Splits a tree into deletable (idle) and spared (running) sessions.
 * Deletable order is leaf-first: children are removed before the parents
 * they hang off, so no cascade can leave dangling rows. */
export function cleanupTargets(nodes: SessionTreeNode[], activeIDs: Set<string> | undefined): CleanupPlan {
  const deletable: SessionLite[] = []
  const sparedActive: SessionLite[] = []
  const walk = (list: SessionTreeNode[]) => {
    for (const node of list) {
      walk(node.children)
      if (activeIDs?.has(node.session.id)) sparedActive.push(node.session)
      else deletable.push(node.session)
    }
  }
  walk(nodes)
  return { deletable, sparedActive }
}

/** The current session: the router's session id when the host provides one,
 * else the most recently updated session in the directory. */
export function currentSessionID(explicit: string | undefined, sessions: SessionLite[]): string | undefined {
  if (explicit) return explicit
  let newest: SessionLite | undefined
  for (const session of sessions) {
    const stamp = session.updated ?? session.created ?? 0
    const newestStamp = newest?.updated ?? newest?.created ?? 0
    if (!newest || stamp > newestStamp) newest = session
  }
  return newest?.id
}

/** Hidden/background classification: config agents flagged hidden, plus
 * runtime-registered agents OpenCode does not expose in the config. */
export function hiddenAgentIDs(config: unknown): Set<string> {
  const agents = (config as { agent?: Record<string, any> } | undefined)?.agent
  const hidden = new Set<string>()
  if (!agents || typeof agents !== "object") return hidden
  for (const [id, entry] of Object.entries(agents)) {
    if (entry && typeof entry === "object" && (entry as Record<string, unknown>).hidden === true) hidden.add(id)
  }
  return hidden
}

/** All agent ids the host knows about (config-declared). Anything absent
 * from this set and from the built-ins was registered at runtime. */
export function configAgentIDs(config: unknown): Set<string> {
  const agents = (config as { agent?: Record<string, any> } | undefined)?.agent
  if (!agents || typeof agents !== "object") return new Set<string>()
  return new Set(Object.keys(agents))
}

/** A session counts as hidden/background when its agent is flagged hidden
 * in the config, or the agent was registered at runtime (not config-known,
 * not built-in, not an agent-variants clone). */
export function isHiddenAgent(agent: string | undefined, hidden: Set<string>, configAgents: Set<string>): boolean {
  if (!agent) return false
  if (hidden.has(agent)) return true
  return !configAgents.has(agent) && !BUILTIN_AGENTS.has(agent) && !agent.startsWith("av:")
}

/** Badge decision for explorer rows: variant children and children of
 * AV-managed parents never carry the hidden badge - a hidden AV parent is
 * agent-variants' base-disable ("must use a variant"), not a background
 * agent, and the decision must not depend on attribution windows. Only
 * genuinely hidden non-AV agents (plugin background agents, hidden custom
 * agents without variants) keep the badge. */
export function rowHidden(
  variant: unknown,
  agent: string | undefined,
  avParents: { has: (id: string) => boolean },
  hidden: Set<string>,
  configAgents: Set<string>,
): boolean {
  if (variant) return false
  if (agent && avParents.has(agent)) return false
  return isHiddenAgent(agent, hidden, configAgents)
}

/** Deletes one session through whichever delete method the host client
 * exposes (`session.delete`, `session.remove`). Returns false when no
 * method exists or the call failed. An `{error}` envelope without `data`
 * (the runtime's non-throwing failure shape) counts as a failure, not a
 * success - the server's remove handler swallows internal errors and can
 * still answer, so callers verify after batch deletes. */
export async function deleteSession(client: unknown, sessionID: string): Promise<boolean> {
  const namespace = (client as { session?: Record<string, any> } | undefined)?.session
  if (!namespace) return false
  const isErrorEnvelope = (value: unknown): boolean =>
    !!value && typeof value === "object" && "error" in (value as Record<string, unknown>) && !("data" in (value as Record<string, unknown>))
  const shapes: (() => Promise<unknown>)[] = []
  if (typeof namespace.delete === "function") {
    shapes.push(() => namespace.delete({ sessionID }), () => namespace.delete({ path: { sessionID } }), () => namespace.delete({ path: { id: sessionID } }), () => namespace.delete({ id: sessionID }))
  }
  if (typeof namespace.remove === "function") {
    shapes.push(() => namespace.remove({ sessionID }), () => namespace.remove({ path: { sessionID } }))
  }
  for (const call of shapes) {
    const result = await withTimeout(call)
    if (result === undefined) continue
    if (isErrorEnvelope(result)) continue
    return true
  }
  return false
}

export type SessionDetails = {
  messageCount: number
  model?: string
  firstPrompt?: string
}

/** Cheap detail read for the [i] view: last assistant model + first user
 * prompt, from a bounded tail of the session's messages. */
export async function fetchSessionDetails(client: unknown, sessionID: string): Promise<SessionDetails | undefined> {
  const namespace = (client as { session?: Record<string, any> } | undefined)?.session
  if (!namespace?.messages) return undefined
  const calls: (() => Promise<unknown>)[] = [
    () => namespace.messages({ sessionID, limit: 50 }),
    () => namespace.messages({ path: { id: sessionID }, query: { limit: 50 } }),
  ]
  for (const call of calls) {
    const result = unwrap(await withTimeout(call, 4000))
    const messages = Array.isArray(result) ? result : undefined
    if (!messages) continue
    let model: string | undefined
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const info = (messages[i] as any)?.info ?? messages[i]
      const modelRef = info?.model
      if (modelRef?.providerID && modelRef?.modelID) {
        model = `${modelRef.providerID}/${modelRef.modelID}${modelRef.variantID ? ` @${modelRef.variantID}` : ""}`
        break
      }
    }
    let firstPrompt: string | undefined
    for (const message of messages) {
      const info = (message as any)?.info ?? message
      if (info?.role !== "user") continue
      const text = firstTextOf((message as any).parts)
      if (text) {
        firstPrompt = text.length > 400 ? `${text.slice(0, 400)}…` : text
        break
      }
    }
    return { messageCount: messages.length, model, firstPrompt }
  }
  return undefined
}

function firstTextOf(parts: unknown): string | undefined {
  if (!Array.isArray(parts)) return undefined
  for (const part of parts) {
    const text = (part as any)?.text ?? (part as any)?.part?.text
    if (typeof text === "string" && text.trim() !== "") return text.trim()
  }
  return undefined
}

export function formatAge(timestamp: number | undefined, now = Date.now()): string {
  if (!timestamp) return "—"
  const delta = Math.max(0, now - timestamp)
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}

/** Groups sessions for the session picker: every session in the directory
 * that has children is a potential explorer root. */
export function parentCandidates(sessions: SessionLite[]): SessionLite[] {
  const parents = new Set<string>()
  for (const session of sessions) {
    if (session.parentID) parents.add(session.parentID)
  }
  return sessions
    .filter((session) => parents.has(session.id))
    .sort((a, b) => (b.updated ?? b.created ?? 0) - (a.updated ?? a.created ?? 0))
}
