/**
 * Self-wiring for the subagent-explorer TUI (v1 hosts only).
 *
 * The logic is the shared selfwire-core.ts (an identical copy in every plugin
 * that has a TUI); this file only names the plugin. See that file for the
 * rules. When Config Studio is registered anywhere (it can embed
 * subagent-explorer and provides the Tools menu entry), selfwiring is
 * skipped entirely so the two never fight over the TUI slot. v2 hosts never
 * run this module: they auto-discover ./tui from server-declared plugins.
 */

import { createSelfwire } from "./selfwire-core.js"

const selfwire = createSelfwire({
  npm: "@mirrowel/opencode-subagent-explorer",
  folders: ["opencode-subagent-explorer", "subagent-explorer"],
  stateFolder: "subagent-explorer",
  tempSuffix: ".se-tmp",
})

export const isSubagentExplorerSpec = selfwire.isOwnSpec
export const isConfigStudioSpec = selfwire.isStudioSpec
export const ensureTuiRegistration = selfwire.ensureTuiRegistration
export type WireResult = ReturnType<typeof selfwire.ensureTuiRegistration>
