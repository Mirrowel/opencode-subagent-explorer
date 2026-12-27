// EXTRACT-CANDIDATE(opencode-config-layers): identical copy in agent-variants,
// opencode-config-studio and subagent-explorer. Change one, copy to all, run
// `node scripts/shared-copies-check.mjs --update`, copy the manifest too.
//
// Runs after `npm run build` (imports dist/config-layers.js). The first block
// replays the tree tools/config-oracle.mjs (agent-variants repository) feeds
// to the installed opencode and asserts the values that binary returned on
// 2026-12-27 (1.19.6).
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, sep } from "node:path"
import { applyDelete, applyOpsToData, applySet, editConfigFile, getAtPath, parseJsonc, parseJsoncObject, rollingBackup, stableStringify as jsoncStable } from "../dist/jsonc-edit.js"
import {
  containsDir,
  deleteIn,
  diffLayers,
  existingLayers,
  getIn,
  globalConfigDir,
  isFsRoot,
  layerDefining,
  mergeLayers,
  mergeLikeV1,
  mergePluginLists,
  opencodeConfigLayers,
  pluginFileLayers,
  pluginIdentity,
  sameDir,
  setIn,
  stableStringify,
  tuiConfigLayers,
  walkUp,
  xdgConfigDir,
} from "../dist/config-layers.js"

let passed = 0
function ok(condition, message) {
  if (!condition) throw new Error(message)
  passed += 1
}
function eq(actual, expected, message) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${message}\n  actual:   ${a}\n  expected: ${e}`)
  passed += 1
}

const tmp = mkdtempSync(join(tmpdir(), "config-layers-"))
const rel = (file) => relative(tmp, file).split(sep).join("/")
const put = (file, data) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(data, null, 2))
}
const read = (file) => JSON.parse(readFileSync(file, "utf8"))
const labels = (list) => list.map((item) => rel(item.path))
const contents = (list) => list.map((item) => read(item.path))
const agent = (name, fields) => ({ [name]: fields })

// ---- the oracle tree --------------------------------------------------------
const xdg = join(tmp, "xdg")
const home = join(tmp, "home")
const cfgdir = join(tmp, "cfgdir")
const repo = join(tmp, "repo")
const web = join(tmp, "repo", "packages", "web")
const plainB = join(tmp, "plain", "a", "b")
const env = { XDG_CONFIG_HOME: xdg, OPENCODE_TEST_HOME: home }
const d = (config, key) => config.agent[key].description

put(join(xdg, "opencode", "opencode.json"), {
  agent: { ...agent("t5", { description: "global" }), ...agent("t7", { description: "global" }) },
  instructions: ["g.md"],
})
put(join(home, ".opencode", "opencode.json"), {
  agent: { ...agent("t6", { description: "home-dot" }), ...agent("t7", { description: "home-dot" }) },
})
put(join(cfgdir, "opencode.json"), {
  agent: { ...agent("t8", { description: "cfgdir" }), ...agent("t9", { description: "cfgdir" }) },
})
put(join(repo, "opencode.json"), {
  agent: {
    ...agent("t1", { description: "root-file" }),
    ...agent("t3", { description: "root-file" }),
    ...agent("t5", { description: "root-file" }),
    ...agent("t10", { description: "root" }),
    ...agent("t11", { options: { a: 1, b: 2 } }),
  },
  instructions: ["r.md"],
  disabled_providers: ["p-root"],
})
put(join(repo, ".opencode", "opencode.json"), {
  agent: { ...agent("t2", { description: "root-dot" }), ...agent("t3", { description: "root-dot" }), ...agent("t6", { description: "root-dot" }) },
})
put(join(web, "opencode.json"), {
  agent: {
    ...agent("t1", { description: "web-file" }),
    ...agent("t4", { description: "web-file" }),
    ...agent("t10", { model: "prov/model" }),
    ...agent("t11", { options: { b: 3 } }),
  },
  instructions: ["w.md"],
  disabled_providers: ["p-web"],
})
put(join(web, ".opencode", "opencode.json"), {
  agent: { ...agent("t2", { description: "web-dot" }), ...agent("t4", { description: "web-dot" }), ...agent("t8", { description: "web-dot" }) },
})
put(join(tmp, "plain", "opencode.json"), { agent: agent("t12", { description: "plain-root" }) })
put(join(plainB, "opencode.json"), { agent: agent("t12", { description: "plain-b" }) })

// ---- v1: OpenCode's own config, as the installed 1.19.6 merged it ------------
{
  const ctx = { directory: web, worktree: repo, env }
  const list = existingLayers(opencodeConfigLayers(ctx, "v1"))
  eq(
    labels(list),
    ["xdg/opencode/opencode.json", "repo/opencode.json", "repo/packages/web/opencode.json", "repo/packages/web/.opencode/opencode.json", "repo/.opencode/opencode.json", "home/.opencode/opencode.json"],
    "v1 load order: global, root files closer-wins, .opencode folders nearest first (so the farther one wins), then ~/.opencode",
  )
  const merged = mergeLikeV1(contents(list))
  eq(d(merged, "t1"), "web-file", "root-level project files: the closer file wins")
  eq(d(merged, "t2"), "root-dot", ".opencode folders: the farther one wins")
  eq(d(merged, "t3"), "root-dot", ".opencode beats the same folder's root-level file")
  eq(d(merged, "t4"), "web-dot", ".opencode in the sub-folder beats the sub-folder's root-level file")
  eq(d(merged, "t5"), "root-file", "a project beats the global folder")
  eq(d(merged, "t6"), "home-dot", "~/.opencode beats every project .opencode")
  eq(d(merged, "t7"), "home-dot", "~/.opencode beats the global folder")
  eq(merged.agent.t10, { description: "root", model: "prov/model" }, "fields of one record deep-merge across files")
  eq(merged.agent.t11, { options: { a: 1, b: 3 } }, "nested plain objects deep-merge")
  eq(merged.instructions, ["g.md", "r.md", "w.md"], "instructions concatenate")
  eq(merged.disabled_providers, ["p-web"], "every other list is replaced")

  const withDir = existingLayers(opencodeConfigLayers({ ...ctx, env: { ...env, OPENCODE_CONFIG_DIR: cfgdir } }, "v1"))
  const top = mergeLikeV1(contents(withDir))
  eq(rel(withDir.at(-1).path), "cfgdir/opencode.json", "OPENCODE_CONFIG_DIR is the last layer on v1")
  eq(d(top, "t8"), "cfgdir", "OPENCODE_CONFIG_DIR beats the project")
  eq(d(top, "t9"), "cfgdir", "OPENCODE_CONFIG_DIR beats the global folder")

  const nongit = mergeLikeV1(contents(existingLayers(opencodeConfigLayers({ directory: plainB, worktree: "/", env }, "v1"))))
  eq(d(nongit, "t12"), "plain-b", "non-git folder: the opened folder beats its ancestor")
  const nongitNoWorktree = mergeLikeV1(contents(existingLayers(opencodeConfigLayers({ directory: plainB, env }, "v1"))))
  eq(d(nongitNoWorktree, "t12"), "plain-b", "a missing worktree walks to the file system root like a \"/\" one")

  const atRoot = labels(existingLayers(opencodeConfigLayers({ directory: repo, worktree: repo, env }, "v1")))
  ok(!atRoot.some((label) => label.includes("packages/web")), "opened at the repo root, sub-folder files are not ancestors and do not load")
}

// ---- v1: a plugin's own file follows v2's order on both hosts ---------------
{
  for (const [file, data] of [
    [join(xdg, "opencode", "agent-variants.jsonc"), { agents: {} }],
    [join(web, "agent-variants.jsonc"), { agents: {} }],
    [join(web, ".opencode", "agent-variants.jsonc"), { agents: {} }],
    [join(repo, ".opencode", "agent-variants.jsonc"), { agents: {} }],
    [join(home, ".opencode", "agent-variants.jsonc"), { agents: {} }],
    [join(cfgdir, "agent-variants.jsonc"), { agents: {} }],
  ])
    put(file, data)
  const ctx = { directory: web, worktree: repo, env: { ...env, OPENCODE_CONFIG_DIR: cfgdir } }
  eq(
    labels(existingLayers(pluginFileLayers("agent-variants.jsonc", ctx, "v1"))),
    [
      "xdg/opencode/agent-variants.jsonc",
      "repo/packages/web/agent-variants.jsonc",
      "repo/.opencode/agent-variants.jsonc",
      "repo/packages/web/.opencode/agent-variants.jsonc",
      "home/.opencode/agent-variants.jsonc",
      "cfgdir/agent-variants.jsonc",
    ],
    "v1 host, plugin file: global, root files, .opencode folders closer-wins, ~/.opencode, OPENCODE_CONFIG_DIR",
  )
  const candidates = pluginFileLayers("agent-variants.jsonc", ctx, "v1")
  eq(
    candidates.map((item) => item.label),
    ["global/agent-variants.jsonc", "./agent-variants.jsonc", "packages/agent-variants.jsonc", "packages/web/agent-variants.jsonc", "./.opencode/agent-variants.jsonc", "packages/.opencode/agent-variants.jsonc", "packages/web/.opencode/agent-variants.jsonc", "~/.opencode/agent-variants.jsonc", "$OPENCODE_CONFIG_DIR/agent-variants.jsonc"],
    "every folder of the walk is a candidate, farthest first, labels relative to the walk's top",
  )
  eq(
    labels(existingLayers(pluginFileLayers("agent-variants.jsonc", { ...ctx, env: { ...env, OPENCODE_DISABLE_PROJECT_CONFIG: "1" } }, "v1"))),
    ["xdg/opencode/agent-variants.jsonc", "home/.opencode/agent-variants.jsonc"],
    "OPENCODE_DISABLE_PROJECT_CONFIG drops the project folders",
  )
  const v2 = existingLayers(pluginFileLayers("agent-variants.jsonc", ctx, "v2"))
  eq(
    labels(v2),
    ["cfgdir/agent-variants.jsonc", "repo/packages/web/agent-variants.jsonc", "repo/.opencode/agent-variants.jsonc", "repo/packages/web/.opencode/agent-variants.jsonc"],
    "v2 host: OPENCODE_CONFIG_DIR replaces the global folder, no ~/.opencode layer, same closer-wins order",
  )
  ok(!pluginFileLayers("x.json", ctx, "v2").some((item) => item.kind === "home"), "v2 has no home layer")
  const v2Count = pluginFileLayers("agent-variants.jsonc", { ...ctx, env }, "v2").length
  const v1Count = pluginFileLayers("agent-variants.jsonc", { ...ctx, env }, "v1").length
  ok(v2Count > v1Count - 2, "v2 walks past the git root to the file system root")
  eq(
    labels(pluginFileLayers("agent-variants.jsonc", { ...ctx, directory: undefined, env }, "v1")),
    ["xdg/opencode/agent-variants.jsonc", "home/.opencode/agent-variants.jsonc"],
    "without a directory only the folder-independent layers remain",
  )
}

// ---- v2: OpenCode's own config ----------------------------------------------
{
  const list = labels(opencodeConfigLayers({ directory: web, worktree: repo, env: { ...env, OPENCODE_CONFIG_DIR: cfgdir } }, "v2"))
  eq(list.slice(0, 2), ["cfgdir/opencode.json", "cfgdir/opencode.jsonc"], "v2: the global folder is OPENCODE_CONFIG_DIR when set")
  const v2RootFiles = labels(opencodeConfigLayers({ directory: web, env }, "v2")).filter((label) => label.startsWith("repo/") && !label.includes("/.opencode/"))
  eq(
    v2RootFiles,
    ["repo/opencode.json", "repo/opencode.jsonc", "repo/packages/opencode.json", "repo/packages/opencode.jsonc", "repo/packages/web/opencode.json", "repo/packages/web/opencode.jsonc"],
    "v2: xdg folder otherwise, then root-level files farthest first (the walk goes past the git root)",
  )
  const dots = labels(opencodeConfigLayers({ directory: web, worktree: repo, env }, "v2")).filter((label) => label.startsWith("repo/") && label.includes("/.opencode/"))
  eq(dots.slice(0, 2), ["repo/.opencode/opencode.json", "repo/.opencode/opencode.jsonc"], "v2: .opencode folders farthest first, so the closer one wins")
}

// ---- v1: terminal config ----------------------------------------------------
{
  for (const file of [
    join(xdg, "opencode", "tui.json"),
    join(web, "tui.jsonc"),
    join(web, ".opencode", "tui.json"),
    join(repo, ".opencode", "tui.jsonc"),
    join(home, ".opencode", "tui.json"),
    join(cfgdir, "tui.jsonc"),
    join(tmp, "tui.env.json"),
  ])
    put(file, {})
  const list = existingLayers(tuiConfigLayers({ directory: web, worktree: repo, env: { ...env, OPENCODE_CONFIG_DIR: cfgdir, OPENCODE_TUI_CONFIG: join(tmp, "tui.env.json") } }))
  eq(
    labels(list),
    ["xdg/opencode/tui.json", "tui.env.json", "repo/packages/web/tui.jsonc", "repo/packages/web/.opencode/tui.json", "repo/.opencode/tui.jsonc", "home/.opencode/tui.json", "cfgdir/tui.jsonc"],
    "terminal config: global, OPENCODE_TUI_CONFIG, root files closer-wins, .opencode folders nearest first, ~/.opencode, OPENCODE_CONFIG_DIR",
  )
  eq(
    labels(tuiConfigLayers({ directory: web, worktree: repo, globalDir: cfgdir, env })).filter((label) => label.startsWith("cfgdir/")),
    ["cfgdir/tui.json", "cfgdir/tui.jsonc"],
    "a global folder the host reports is where the terminal config's global layer is read",
  )
}

// ---- merge rules ------------------------------------------------------------
{
  const merged = mergeLayers([{ a: { x: 1, y: 2 }, list: [1], keep: "low" }, { a: { y: 3 }, list: [2], add: true }])
  eq(merged, { a: { x: 1, y: 3 }, list: [2], keep: "low", add: true }, "plain objects merge key by key, lists replace")
  eq(mergeLayers([{ a: { x: 1, y: 2 } }, { a: { y: 3 } }], { wholeKeys: new Set(["a"]) }), { a: { y: 3 } }, "a whole key takes the higher layer's object as is")
  eq(mergeLayers([{ list: [1, 2] }, { list: [2, 3] }], { concatKeys: new Set(["list"]) }), { list: [1, 2, 3] }, "a concat key concatenates without duplicates")
  eq(mergeLayers([{ a: 1 }, { a: null }]), { a: 1 }, "null means not set, it never deletes")
  eq(mergeLayers([{ a: { x: 1 } }, { a: [1] }]), { a: [1] }, "a list over an object replaces it")
  eq(mergeLayers([]), {}, "no layers merge to an empty object")
  const nested = mergeLayers([{ a: { b: { c: 1, d: 1 } } }, { a: { b: { c: 2 } } }], { wholeKeys: new Set(["b"]) })
  eq(nested, { a: { b: { c: 2 } } }, "a whole key applies at any depth")
  const source = { a: { x: 1 } }
  const out = mergeLayers([source, { a: { y: 2 } }])
  out.a.x = 9
  eq(source, { a: { x: 1 } }, "merging never aliases a layer's data")
  eq(mergeLikeV1([{ instructions: ["a", "b"] }, { instructions: ["b", "c"] }]), { instructions: ["a", "b", "c"] }, "v1: instructions concatenate and deduplicate")
  eq(mergeLikeV1([{ a: [1] }, { a: [2] }]), { a: [2] }, "v1: other lists replace")
}

// ---- plugin lists -----------------------------------------------------------
{
  eq(pluginIdentity("foo@1.2.3"), "foo", "package without version")
  eq(pluginIdentity("@scope/foo@latest"), "@scope/foo", "scoped package without version")
  eq(pluginIdentity(["file:///a/b.js", { x: 1 }]), "file:///a/b.js", "a file plugin is its own identity")
  eq(pluginIdentity({ package: "foo" }), "foo", "v2 entry form")
  eq(pluginIdentity(42), undefined, "unknown shapes have no identity")
  eq(mergePluginLists(["a@1", "b", ["c", { o: 1 }]], ["c", "a@2", "d"]), ["b", "c", "a@2", "d"], "union by identity, later entry wins, ordered by last appearance")
  eq(mergePluginLists(["a"], ["a"]), ["a"], "same plugin twice is one")
}

// ---- labels -----------------------------------------------------------------
{
  const rootLevel = (layers) => layers.filter((item) => item.kind === "project").map((item) => item.label)
  eq(
    rootLevel(pluginFileLayers("x.json", { directory: join(tmp, "plain", "a", "b"), worktree: "/", env }, "v1")).slice(-3),
    ["../../x.json", "../x.json", "./x.json"],
    "a walk to the drive root labels files relative to the opened folder",
  )
  const depth = walkUp(join(tmp, "plain", "a", "b")).length
  eq(
    rootLevel(pluginFileLayers("x.json", { directory: join(tmp, "plain", "a", "b"), worktree: "/", env }, "v1")).length,
    depth,
    "the opened folder and every ancestor up to the drive root are candidates",
  )
  eq(
    pluginFileLayers("x.json", { directory: web, worktree: repo, env }, "v1").map((item) => item.label).slice(1, 3),
    ["./x.json", "packages/x.json"],
    "a walk that stops at its top labels files relative to that top",
  )
  eq(
    rootLevel(pluginFileLayers("x.json", { directory: web, worktree: repo, env }, "v2")).slice(-4),
    ["../../../x.json", "../../x.json", "../x.json", "./x.json"],
    "v2 always walks to the drive root: labels relative to the opened folder, every ancestor listed",
  )
}

// ---- pointers and diffs -----------------------------------------------------
{
  const base = { a: { b: 1, c: [1, 2] }, d: "x" }
  const edited = { a: { b: 2, c: [1, 2, 3] }, e: { f: 1 } }
  const changes = diffLayers(base, edited)
  eq(
    changes.map((change) => [change.op, change.path.join("."), change.value]),
    [
      ["set", "a.b", 2],
      ["set", "a.c", [1, 2, 3]],
      ["set", "e", { f: 1 }],
      ["delete", "d", undefined],
    ],
    "a diff lists sets (lists as a whole) and deletes",
  )
  eq(diffLayers(base, JSON.parse(JSON.stringify(base))), [], "equal objects produce no changes")
  eq(getIn(edited, ["a", "c", 1]), 2, "getIn walks objects and lists")
  eq(getIn(edited, ["a", "zz", "q"]), undefined, "getIn past a missing key is undefined")
  const target = setIn({}, ["a", "b"], 1)
  eq(target, { a: { b: 1 } }, "setIn creates missing objects")
  eq(setIn({ a: { x: 1 } }, ["a", "y"], 2), { a: { x: 1, y: 2 } }, "setIn keeps siblings")
  eq(setIn({ a: [1] }, ["a", 1], 9), { a: [1, 9] }, "setIn extends a list at an index")
  const removed = { a: { b: 1 }, d: "x" }
  ok(deleteIn(removed, ["a", "b"]) === true && deleteIn(removed, ["a", "zz"]) === false, "deleteIn reports whether something was there")
  eq(removed, { a: {}, d: "x" }, "deleteIn removes only the addressed key")
  eq(layerDefining([{ a: { b: 1 } }, {}, { a: { c: 2 } }], ["a", "b"]), 0, "layerDefining names the highest layer that defines the path")
  eq(layerDefining([{ a: { b: 1 } }, {}, { a: { c: 2 } }], ["a"]), 2, "layerDefining at the parent key sees the higher layer")
  eq(layerDefining([{}, {}], ["a"]), -1, "layerDefining is -1 when nothing defines the path")
  eq(stableStringify({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}', "stableStringify sorts keys at every depth")
}

// ---- folders ----------------------------------------------------------------
{
  eq(walkUp(join(tmp, "plain", "a", "b"), join(tmp, "plain")).map(rel), ["plain/a/b", "plain/a", "plain"], "walkUp is nearest first and stops at the stop folder")
  const toRoot = walkUp(plainB)
  ok(isFsRoot(toRoot.at(-1)) && toRoot.length > 3, "without a usable stop walkUp ends at the file system root")
  eq(walkUp(plainB, "/").at(-1), toRoot.at(-1), "a \"/\" stop that is never met ends at the file system root too")
  ok(sameDir(web, join(tmp, "repo", "packages", "web") + sep), "sameDir ignores a trailing separator")
  ok(containsDir(repo, web) && !containsDir(web, repo) && !containsDir(undefined, web), "containsDir tests folder nesting")
  ok(globalConfigDir("v1", env) === xdgConfigDir(env) && rel(globalConfigDir("v1", env)) === "xdg/opencode", "v1 keeps the xdg folder as the global folder")
  eq(rel(globalConfigDir("v2", { ...env, OPENCODE_CONFIG_DIR: cfgdir })), "cfgdir", "v2 lets OPENCODE_CONFIG_DIR replace the global folder")
  const reportedDir = join(tmp, "reported", "opencode")
  eq(
    existingLayers(opencodeConfigLayers({ directory: web, worktree: repo, globalDir: reportedDir, env }, "v1")).filter((layer) => layer.kind === "global"),
    [],
    "a global folder the host reports replaces the derived one (nothing exists there in this tree)",
  )
  eq(
    pluginFileLayers("x.json", { directory: web, worktree: repo, globalDir: reportedDir, env }, "v1").slice(0, 1).map((layer) => rel(layer.path)),
    ["reported/opencode/x.json"],
    "plugin file layers follow the reported global folder too",
  )
  eq(rel(xdgConfigDir({ ...env, XDG_CONFIG_HOME: undefined })), rel(join(home, ".config", "opencode")), "without XDG_CONFIG_HOME the folder is <home>/.config/opencode")
}

// ---- JSONC engine ----------------------------------------------------------
{
  // Comments in front of keys, in the shapes people write by hand.
  const tricky = '{\n  // project agents\n  "agent": { "general": { "hidden": true } }\n}\n'
  eq(parseJsonc(tricky).errors, [], "a comment line before a key with a compact value parses")
  eq(parseJsonc(tricky).data, { agent: { general: { hidden: true } } }, "and reads as written")
  ok(parseJsonc('{ "agent": { "general": { hidden: true } } }').errors.length > 0, "an unquoted key is an error, as in JSON")
  const urls = '{\n  "url": "http://x/y", // not a comment\n  "note": "keep /* this */ and \\"quotes\\"",\n  "list": [1, 2,],\n}\n'
  eq(parseJsonc(urls).errors, [], "strings containing comment markers, escaped quotes and a trailing comma parse")
  eq(parseJsonc(urls).data, { url: "http://x/y", note: 'keep /* this */ and "quotes"', list: [1, 2] }, "comment markers inside strings stay part of the value")
  eq(parseJsonc("{ not json").errors.length > 0, true, "broken text reports errors")
  eq(parseJsoncObject("{ not json"), undefined, "parseJsoncObject refuses broken text")
  eq(parseJsoncObject("[1]"), undefined, "parseJsoncObject refuses a non-object")
  eq(parseJsonc("").data, undefined, "an empty file has no data")

  // Surgical edits keep everything that was not edited.
  const file = '{\n  // my agents\n  "agent": {\n    "general": { "hidden": true },\n    "plan": {}\n  },\n  "model": "prov/model"\n}\n'
  const set = applySet(file, ["agent", "general", "model"], "prov/glm")
  ok(set.includes("// my agents") && set.includes('"plan": {}') && set.includes('"model": "prov/model"'), "a set keeps comments, siblings and key order")
  eq(parseJsonc(set).data.agent.general, { hidden: true, model: "prov/glm" }, "the new value landed next to the old one")
  const removed = applyDelete(set, ["agent", "plan"])
  ok(!removed.includes('"plan"') && removed.includes('"general"'), "a delete removes only its key")
  const created = applySet("{\n  \"a\": 1\n}\n", ["b", "c"], 2)
  ok(created.includes('"c": 2') && parseJsonc(created).data.b.c === 2, `a set creates missing containers: ${JSON.stringify(created)}`)
  const fromEmpty = applySet("", ["plugin", 0], "pkg@1")
  eq(parseJsonc(fromEmpty).data, { plugin: ["pkg@1"] }, "a set on an empty file creates the whole document")
  const tabbed = applySet('{\n\t"a": {\n\t\t"b": 1\n\t}\n}\n', ["a", "c"], 2)
  ok(tabbed.includes("\n\t\t\"c\": 2"), `an inserted value follows the file's indentation: ${JSON.stringify(tabbed)}`)
  // jsonc-parser 3.3.1 corrupts a compact document when the last array element goes.
  eq(parseJsonc(applyDelete('{"list": ["a", "b"]}', ["list", 1])).data, { list: ["a"] }, "removing the last element of a compact array")
  eq(parseJsonc(applyDelete('{"list": ["a", "b", "c"]}', ["list", 1])).data, { list: ["a", "c"] }, "removing a middle element of a compact array")
  eq(parseJsonc(applyDelete('{"list": [\n  "a",\n  "b"\n]}', ["list", 1])).data, { list: ["a"] }, "removing the last element of a multi-line array")
  eq(jsoncStable({ b: [1, { d: 1, c: 2 }], a: 1 }), '{"a":1,"b":[1,{"c":2,"d":1}]}', "stableStringify sorts keys without locale rules")

  // Data-side replay equals what the text engine does.
  const data = { agent: { general: { hidden: true }, plan: {} }, list: ["a", "b", "c"] }
  const ops = [
    { op: "set", path: ["agent", "general", "model"], value: "prov/glm" },
    { op: "delete", path: ["agent", "plan"] },
    { op: "delete", path: ["list", 1] },
    { op: "set", path: ["new", "deep"], value: 1 },
  ]
  const replayed = applyOpsToData(data, ops)
  let text = JSON.stringify(data, null, 2)
  for (const op of ops) text = op.op === "set" ? applySet(text, op.path, op.value) : applyDelete(text, op.path)
  eq(replayed, parseJsonc(text).data, "applyOpsToData replays ops exactly like the text engine")
  eq(replayed, { agent: { general: { hidden: true, model: "prov/glm" } }, list: ["a", "c"], new: { deep: 1 } }, "with containers created and the array shifted")
  eq(getAtPath(replayed, ["list", 1]), "c", "getAtPath reads the shifted array")
  eq(applyOpsToData({ a: 1 }, [{ op: "set", path: [], value: 9 }]), { a: 1 }, "a root set is a no-op, as in the text engine")

  // The guarded entry point.
  const dir = mkdtempSync(join(tmpdir(), "jsonc-edit-"))
  try {
    const good = join(dir, "good.jsonc")
    writeFileSync(good, file)
    const backups = []
    const result = editConfigFile(good, [{ op: "set", path: ["agent", "general", "model"], value: "prov/glm" }], {
      reason: "test",
      backup: (path, before) => {
        backups.push([path, before])
        return "bak-1"
      },
    })
    ok(result.ok && result.backupId === "bak-1" && backups.length === 1 && backups[0][1] === file, `a successful edit backs up and reports: ${JSON.stringify(result)}`)
    ok(readFileSync(good, "utf8").includes("// my agents") && readFileSync(good, "utf8").includes('"prov/glm"'), "the file on disk keeps its comment and carries the edit")

    const same = editConfigFile(good, [{ op: "set", path: ["agent", "general", "model"], value: "prov/glm" }], { reason: "test" })
    ok(!same.ok && same.error === "no changes were produced", `setting the same value changes nothing: ${JSON.stringify(same)}`)

    const broken = join(dir, "broken.jsonc")
    writeFileSync(broken, '{ "a": 1, "b": }')
    const refused = editConfigFile(broken, [{ op: "set", path: ["c"], value: 1 }], { reason: "test" })
    ok(!refused.ok && refused.error.includes("JSONC parse errors"), `a file with errors is refused: ${JSON.stringify(refused)}`)
    eq(readFileSync(broken, "utf8"), '{ "a": 1, "b": }', "and left exactly as it was")

    const fresh = join(dir, "nested", "new.jsonc")
    const createdResult = editConfigFile(fresh, [{ op: "set", path: ["plugin", 0], value: "pkg@1" }], { reason: "test", backup: rollingBackup(".bak") })
    ok(createdResult.ok && createdResult.backupId === undefined, `a new file is created without a backup: ${JSON.stringify(createdResult)}`)
    eq(parseJsonc(readFileSync(fresh, "utf8")).data, { plugin: ["pkg@1"] }, "with the requested content")

    const rolled = editConfigFile(fresh, [{ op: "set", path: ["x"], value: 1 }], { reason: "test", backup: rollingBackup(".bak") })
    ok(rolled.ok && readFileSync(`${fresh}.bak`, "utf8") === createdResult.after, `rollingBackup copies the previous content next to the file: ${JSON.stringify(rolled)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

rmSync(tmp, { recursive: true, force: true })
console.log(`config-layers: ${passed} checks passed`)
