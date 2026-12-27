// EXTRACT-CANDIDATE(opencode-config-layers): identical copy in agent-variants,
// opencode-config-studio and subagent-explorer. Change one, copy to all, run
// `node scripts/shared-copies-check.mjs --update`, copy the manifest too.
// Each repository's CI fails when a copy's bytes differ from the manifest.
//
// Fails when a shared copy's bytes differ from scripts/shared-manifest.json.
// The manifest lists the copies THIS repository carries, with the sha256 of
// each (CRLF folded to LF, so a checkout's line-ending setting never breaks
// the comparison). The same file has the same hash in every repository; no
// repository reads another.
//
//   node scripts/shared-copies-check.mjs            check (what CI runs)
//   node scripts/shared-copies-check.mjs --update   re-record the listed files
//
// --update refreshes the hashes of the files the manifest lists and nothing
// else: a repository cannot widen or shrink its set by accident. To carry one
// more copy, add its line to the manifest here and in every other repository.
import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** Every file the repositories share. A repository carries the ones its manifest lists. */
export const SHARED_FILES = ["src/config-layers.ts", "src/jsonc-edit.ts", "src/selfwire-core.ts", "scripts/config-layers-tests.mjs", "scripts/shared-copies-check.mjs"]

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const manifestPath = join(root, "scripts", "shared-manifest.json")
const digest = (bytes) => createHash("sha256").update(bytes.toString("utf8").replace(/\r\n/g, "\n")).digest("hex")

const args = process.argv.slice(2)
const update = args.includes("--update")
if (args.filter((arg) => arg !== "--update").length > 0) {
  console.log("usage: node scripts/shared-copies-check.mjs [--update]")
  process.exit(2)
}
const recorded = JSON.parse(readFileSync(manifestPath, "utf8"))
const listed = SHARED_FILES.filter((file) => Object.hasOwn(recorded, file))
const unknown = Object.keys(recorded).filter((file) => !SHARED_FILES.includes(file))
const next = {}
let failed = false
for (const file of unknown) {
  console.log(`SHARED ${file}: listed in the manifest but not a shared file`)
  failed = true
}
for (const file of listed) {
  next[file] = recorded[file]
  if (!existsSync(join(root, file))) {
    console.log(`SHARED ${file}: listed in the manifest but missing from this repository`)
    failed = true
    continue
  }
  const actual = digest(readFileSync(join(root, file)))
  if (update) {
    next[file] = actual
    continue
  }
  if (recorded[file] !== actual) {
    console.log(`SHARED ${file}: differs from the manifest (recorded ${String(recorded[file]).slice(0, 12)}, on disk ${actual.slice(0, 12)})`)
    failed = true
  }
}

if (update) {
  writeFileSync(manifestPath, `${JSON.stringify(next, null, 2)}\n`)
  console.log(`shared-copies: manifest updated (${listed.length} files)`)
  process.exit(failed ? 1 : 0)
}
if (listed.length === 0) {
  console.log("SHARED scripts/shared-manifest.json lists no shared file")
  failed = true
}
if (failed) {
  console.log("A shared copy was edited alone. Copy the other repositories' copy over it, or change one and copy it to all of them, then record it with: node scripts/shared-copies-check.mjs --update")
  process.exit(1)
}
console.log(`shared-copies: ${listed.length} files match the manifest`)
