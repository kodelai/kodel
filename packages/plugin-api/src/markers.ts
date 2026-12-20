/**
 * The marks of values a plugin hands to Kodel. `Symbol.for`, so a copy of this package bundled into a plugin or a test
 * marks the same way as the node's own.
 */
export const AGENT_STEP: unique symbol = Symbol.for("kodel.plugin.agentStep");
export const TOOL_RESULT: unique symbol = Symbol.for("kodel.plugin.toolResult");
export const PLUGIN_ERROR: unique symbol = Symbol.for("kodel.plugin.error");
