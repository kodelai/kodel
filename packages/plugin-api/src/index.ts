/**
 * `@kodel-ai/plugin-api`: what a Kodel plugin imports. On a node the import resolves to the node's own copy;
 * from npm the package is for the types and the tests (`@kodel-ai/plugin-api/testing`). No `node:` module here.
 */

export {
  ENV_ERROR_CODES,
  type EnvErrorCode,
  isEnvErrorCode,
  isPluginError,
  KODEL_ERROR_CODES,
  PluginError,
  type PluginErrorShape,
  pluginErrorCodeProblem,
} from "./errors";
export { escape, html } from "./html";
export { TOOL_ICONS } from "./icons";
export { AGENT_STEP, TOOL_RESULT } from "./markers";
export {
  checkPermission,
  type PermissionCheckRequest,
  type PermissionCheckResult,
  type PermissionDecision,
} from "./permissions";
export type {
  CheckParams,
  FromSchema,
  ManifestShape,
  OptionsOf,
  StepSettings,
  ToolInput,
} from "./schema-types";
export { agentStep, isAgentStep, isToolResult, toolResult } from "./step";
export type * from "./types";
