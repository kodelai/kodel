/**
 * What `@kodel-ai/plugin-api` needs of the plugins' pure code (plugin api 2): reading a manifest, the options' schema
 * and the permissions' patterns. Its own subpath, so the node's copy of that package carries no more than this (none of
 * the trust records and their schemas).
 */
export {
  MANIFEST_FILE,
  type PluginManifest,
  parseManifest,
} from "./manifest";
export { readPluginPermissions } from "./manifest-v2";
export {
  checkOptionsSchema,
  type ObjectSchema,
  validateOptions,
} from "./options-schema";
export {
  checkPermission,
  matchPath,
  type PermissionRequest,
  type PluginPermissions,
} from "./patterns";
