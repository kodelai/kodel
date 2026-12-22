/**
 * The pure parts of plugins (TASK-PC62, docs/plans/plugin_design.md): the manifest, the JSON
 * Schema subset of options, the pattern grammar of permissions, the protocol messages and the trust record. Exposed as the
 * `@kodel-ai/pipeline-core/plugins` subpath; it imports no `node:` module.
 */

export type * from "./api";
export * from "./auth-records";
export * from "./dynamic-tools";
export * from "./grants";
export * from "./installed";
export * from "./manifest";
export * from "./manifest-v2";
export * from "./migrate";
export * from "./net";
export * from "./options-schema";
export * from "./patterns";
export * from "./places";
export * from "./policies";
export * from "./protocol";
export * from "./roles";
export * from "./run-access";
export * from "./runtime";
export * from "./step-notes";
export * from "./steps";
export * from "./trust";
export * from "./versions";
export * from "./views";
