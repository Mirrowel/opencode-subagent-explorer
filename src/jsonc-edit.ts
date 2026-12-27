// EXTRACT-CANDIDATE(jsonc-edit): identical copy in agent-variants,
// opencode-config-studio and subagent-explorer. Change one, copy to all, run
// `node scripts/shared-copies-check.mjs --update`, copy the manifest too.
// Each repository's CI fails when a copy's bytes differ from the manifest.
//
// The JSONC edit engine: reads and edits JSONC files surgically through
// jsonc-parser, the library OpenCode itself uses to patch its global config,
// so comments, formatting, key order and trailing commas elsewhere in a file
// survive every edit. It replaces whole-file rewrites that read a file into
// an object and wrote the object back: on a file that did not parse, such a
// rewrite wrote an almost empty document over the user's file.
//
// Every mutation goes through editConfigFile(): parse-check, apply, verify,
// atomic write (temp file + rename), read-back. A file with parse errors is
// refused, never rewritten.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import * as jsonc from "jsonc-parser"

export type JSONPath = (string | number)[]

export type EditOp =
  | { op: "set"; path: JSONPath; value: unknown }
  | { op: "delete"; path: JSONPath }

export interface FileEditResult {
  ok: boolean
  filePath: string
  before: string
  after: string
  error?: string
  backupId?: string
}

export interface ParseReport {
  data: unknown
  errors: string[]
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (isPlainObject(value)) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** Parses JSONC (comments and trailing commas allowed). `errors` is empty on success. */
export function parseJsonc(text: string): ParseReport {
  const errors: jsonc.ParseError[] = []
  const data = jsonc.parse(text, errors, { allowTrailingComma: true, disallowComments: false })
  return { data, errors: errors.map((error) => `offset ${error.offset}: ${describeParseError(error.error)}`) }
}

/** A parsed file as an object; undefined when the text has errors or is not an object. */
export function parseJsoncObject(text: string): Record<string, unknown> | undefined {
  const report = parseJsonc(text)
  return report.errors.length === 0 && isPlainObject(report.data) ? report.data : undefined
}

function describeParseError(code: number): string {
  switch (code) {
    case jsonc.ParseErrorCode.InvalidSymbol:
      return "invalid symbol"
    case jsonc.ParseErrorCode.InvalidNumberFormat:
      return "invalid number format"
    case jsonc.ParseErrorCode.PropertyNameExpected:
      return "property name expected"
    case jsonc.ParseErrorCode.ValueExpected:
      return "value expected"
    case jsonc.ParseErrorCode.ColonExpected:
      return "colon expected"
    case jsonc.ParseErrorCode.CommaExpected:
      return "comma expected"
    case jsonc.ParseErrorCode.CloseBraceExpected:
      return "closing brace expected"
    case jsonc.ParseErrorCode.CloseBracketExpected:
      return "closing bracket expected"
    case jsonc.ParseErrorCode.EndOfFileExpected:
      return "end of file expected"
    case jsonc.ParseErrorCode.InvalidCommentToken:
      return "invalid comment"
    case jsonc.ParseErrorCode.UnexpectedEndOfComment:
      return "unexpected end of comment"
    case jsonc.ParseErrorCode.UnexpectedEndOfString:
      return "unexpected end of string"
    case jsonc.ParseErrorCode.UnexpectedEndOfNumber:
      return "unexpected end of number"
    case jsonc.ParseErrorCode.InvalidUnicode:
      return "invalid unicode escape"
    case jsonc.ParseErrorCode.InvalidEscapeCharacter:
      return "invalid escape character"
    case jsonc.ParseErrorCode.InvalidCharacter:
      return "invalid character in string"
    default:
      return `parse error ${code}`
  }
}

export function isBlank(text: string): boolean {
  return text.trim().length === 0
}

export function hasParseErrors(text: string): boolean {
  return parseJsonc(text).errors.length > 0
}

/** The syntax tree node at a path; undefined when the text does not parse or the path is absent. */
export function getNodeAtPath(text: string, path: JSONPath): jsonc.Node | undefined {
  const tree = jsonc.parseTree(text, undefined, { allowTrailingComma: true, disallowComments: false })
  if (!tree) return undefined
  return jsonc.findNodeAtLocation(tree, path)
}

/** The value at a path, read from the text without parsing the whole document into an object. */
export function getValueAtPath(text: string, path: JSONPath): unknown {
  const node = getNodeAtPath(text, path)
  if (!node) return undefined
  return jsonc.getNodeValue(node)
}

/** The file's indentation, so an inserted value matches its neighbours. */
export function detectFormatting(text: string): jsonc.FormattingOptions {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0 && !line.trim().startsWith("//") && !line.trim().startsWith("/*"))
  for (const line of lines) {
    const indent = /^([ \t]+)/.exec(line)
    if (!indent) continue
    if (indent[1].includes("\t")) return { insertSpaces: false, tabSize: 4 }
    return { insertSpaces: true, tabSize: Math.min(8, Math.max(1, indent[1].length)) }
  }
  return { insertSpaces: true, tabSize: 2 }
}

// ---------------------------------------------------------------------------
// Applying edits
// ---------------------------------------------------------------------------

export function applySet(text: string, path: JSONPath, value: unknown): string {
  const edits = jsonc.modify(text, path, value, { formattingOptions: detectFormatting(text) })
  return jsonc.applyEdits(text, edits)
}

export function applyDelete(text: string, path: JSONPath): string {
  const last = path[path.length - 1]
  if (typeof last === "number") {
    const fixed = deleteArrayElementText(text, path)
    if (fixed !== undefined) return fixed
  }
  const edits = jsonc.modify(text, path, undefined, { formattingOptions: detectFormatting(text) })
  return jsonc.applyEdits(text, edits)
}

/**
 * jsonc-parser 3.3.1 corrupts the text when removing the LAST element of an
 * array in compact (single-line) documents. Array-index deletions are
 * therefore computed from the parse tree: last child removes its preceding
 * separator, other children remove themselves plus their trailing comma.
 * Only the removed range is touched - the container never reflows.
 */
function deleteArrayElementText(text: string, path: JSONPath): string | undefined {
  const tree = jsonc.parseTree(text, undefined, { allowTrailingComma: true, disallowComments: false })
  if (!tree) return undefined
  const parent = jsonc.findNodeAtLocation(tree, path.slice(0, -1))
  const index = path[path.length - 1]
  const children = parent?.children
  if (!parent || parent.type !== "array" || !children || typeof index !== "number" || index < 0 || index >= children.length) {
    return undefined
  }
  const node = children[index]
  if (!node || node.offset < 0) return undefined
  const nodeEnd = node.offset + node.length
  if (index === children.length - 1) {
    const previous = index > 0 ? children[index - 1] : undefined
    const start = previous ? previous.offset + previous.length : parent.offset + 1
    return text.slice(0, start) + text.slice(nodeEnd)
  }
  const next = children[index + 1]
  if (!next) return undefined
  return text.slice(0, node.offset) + text.slice(next.offset)
}

// ---------------------------------------------------------------------------
// Data-side application (staged overlays)
// ---------------------------------------------------------------------------

/** Reads a JSON path from parsed data. */
export function getAtPath(data: unknown, path: JSONPath): unknown {
  let current: unknown = data
  for (const segment of path) {
    if (typeof segment === "number") {
      if (!Array.isArray(current)) return undefined
      current = current[segment]
      continue
    }
    if (!isPlainObject(current)) return undefined
    current = current[segment]
  }
  return current
}

function setAtPath(root: Record<string, unknown>, path: JSONPath, value: unknown): boolean {
  let current: Record<string, unknown> = root
  for (const segment of path.slice(0, -1)) {
    if (typeof segment === "number") return false
    const next = current[segment]
    if (isPlainObject(next)) {
      current = next
      continue
    }
    if (next === undefined || next === null) {
      const created: Record<string, unknown> = {}
      current[segment] = created
      current = created
      continue
    }
    return false
  }
  const last = path[path.length - 1]
  // The value itself, not a copy: the caller may hold a reference to fill it.
  if (typeof last !== "number") current[last] = value
  return true
}

/** Applies edit ops to parsed data the way the text engine would, returning a new tree. */
export function applyOpsToData<T>(data: T, ops: EditOp[]): T {
  const root = deepClone(data) as Record<string, unknown> | unknown
  if (!isPlainObject(root)) return root as T
  for (const op of ops) {
    if (op.path.length === 0) continue
    const last = op.path[op.path.length - 1]
    if (!last && last !== 0) continue
    if (typeof last === "number") {
      const containerPath = op.path.slice(0, -1)
      let container = getAtPath(root, containerPath)
      if (container === undefined && op.op === "set") {
        const fresh: unknown[] = []
        if (!setAtPath(root, containerPath, fresh)) continue
        container = fresh
      }
      if (!Array.isArray(container)) continue
      if (op.op === "set") container[last] = deepClone(op.value)
      else container.splice(last, 1)
      continue
    }
    if (op.op === "set") {
      if (!setAtPath(root, op.path, deepClone(op.value))) continue
      continue
    }
    const container = getAtPath(root, op.path.slice(0, -1))
    if (isPlainObject(container)) delete container[last]
  }
  return root as T
}

// ---------------------------------------------------------------------------
// Atomic writes
// ---------------------------------------------------------------------------

export function writeTextAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, content, "utf8")
  try {
    renameSync(tmp, filePath)
  } catch (error) {
    // Windows rename can fail across some setups; fall back to copy + delete.
    try {
      copyFileSync(tmp, filePath)
      rmSync(tmp, { force: true })
    } catch {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // best effort
      }
      throw error
    }
  }
}

/** Keeps a copy of the file as it was; the id is reported back in the result. */
export type BackupHook = (filePath: string, before: string, reason: string) => string | undefined

/** The simple hook most callers want: one rolling copy next to the file. */
export function rollingBackup(suffix: string): BackupHook {
  return (filePath, before) => {
    const backup = `${filePath}${suffix}`
    mkdirSync(dirname(backup), { recursive: true })
    writeFileSync(backup, before, "utf8")
    return backup
  }
}

// ---------------------------------------------------------------------------
// The guarded edit entry point
// ---------------------------------------------------------------------------

export interface EditConfigOptions {
  reason: string
  /** Called with the file's previous content before the write; omit for no backup. */
  backup?: BackupHook
}

/**
 * Applies ops to a JSONC file: refuses a file with parse errors, applies the
 * edits, verifies the result parses and equals the ops replayed on the data,
 * backs up, writes atomically and reads back. `ok` is false with `error`
 * set whenever anything was refused; the file is then left untouched.
 */
export function editConfigFile(filePath: string, ops: EditOp[], options: EditConfigOptions): FileEditResult {
  const before = existsSync(filePath) ? readFileSync(filePath, "utf8") : ""

  if (!isBlank(before)) {
    const report = parseJsonc(before)
    if (report.errors.length > 0) {
      return { ok: false, filePath, before, after: before, error: `file has JSONC parse errors (${report.errors[0]})` }
    }
  }

  let after = before
  try {
    for (const op of ops) {
      after = op.op === "set" ? applySet(after, op.path, op.value) : applyDelete(after, op.path)
    }
  } catch (error) {
    return { ok: false, filePath, before, after: before, error: `edit failed: ${error instanceof Error ? error.message : String(error)}` }
  }

  if (after === before) {
    return { ok: false, filePath, before, after, error: "no changes were produced" }
  }

  const verify = parseJsonc(after)
  if (verify.errors.length > 0) {
    return { ok: false, filePath, before, after: before, error: `edit would introduce JSONC parse errors (${verify.errors[0]})` }
  }

  // Replay the ops on the parsed original: per-pointer checks cannot express
  // array deletions, where later indices shift.
  const beforeData = isBlank(before) ? {} : parseJsonc(before).data
  const expected = applyOpsToData(beforeData, ops)
  if (JSON.stringify(expected) !== JSON.stringify(verify.data)) {
    return { ok: false, filePath, before, after: before, error: "edits did not land as expected" }
  }

  let backupId: string | undefined
  if (options.backup && !isBlank(before)) {
    try {
      backupId = options.backup(filePath, before, options.reason)
    } catch {
      // A backup problem must not block the edit.
    }
  }

  try {
    writeTextAtomic(filePath, after)
  } catch (error) {
    return { ok: false, filePath, before, after: before, error: `write failed: ${error instanceof Error ? error.message : String(error)}`, backupId }
  }

  const reread = existsSync(filePath) ? readFileSync(filePath, "utf8") : ""
  if (reread !== after) {
    return { ok: false, filePath, before, after: reread, error: "file changed while it was being written", backupId }
  }

  return { ok: true, filePath, before, after, backupId }
}

export function formatPath(path: JSONPath): string {
  return path
    .map((segment, index) => (typeof segment === "number" ? `[${segment}]` : index === 0 ? String(segment) : `.${segment}`))
    .join("")
}
