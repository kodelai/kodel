import {
  checkPermission as checkParsed,
  type ObjectSchema,
  type PermissionRequest,
  type PluginPermissions,
  readPluginPermissions,
} from "@kodel-ai/pipeline-core/plugins/author";

/** One decision of a check: what was asked, whether it is allowed, by which rule or why not. */
export interface PermissionDecision {
  kind: "network" | "read" | "write" | "exec" | "push" | "links";
  allowed: boolean;
  reason: string;
  rule?: string;
}

export interface PermissionCheckResult {
  /** Every asked permission is allowed. */
  allowed: boolean;
  reason: string;
  decisions: PermissionDecision[];
}

export interface PermissionCheckRequest {
  network?: string;
  read?: string | { path: string; repo?: string; ignored?: boolean };
  write?: string | { path: string; repo?: string };
  exec?: string | readonly string[] | { command: string | readonly string[]; repo?: string };
  push?: true | { workflows?: boolean };
  /** An https address a link would lead to (`permissions.links`). */
  links?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Check an action against a plugin's permissions with the code the node runs (section 7). `permissions` is the
 * manifest's `permissions` as written, or the whole manifest. `options` are the values `{ "option": … }` entries of
 * `network` read their host from. A `permissions` block the node would refuse throws, with every problem.
 */
export function checkPermission(
  permissions: unknown,
  request: PermissionCheckRequest,
  context: { options?: Record<string, unknown> } = {},
): PermissionCheckResult {
  let block: unknown = permissions;
  let schema: ObjectSchema | undefined;
  if (isRecord(permissions) && typeof permissions.id === "string") {
    block = permissions.permissions;
    if (isRecord(permissions.options)) schema = permissions.options as unknown as ObjectSchema;
  }
  if (schema === undefined) {
    // Without the manifest's schema, each option `network` names stands for a plain text field.
    const named = [
      ...(isRecord(block) && Array.isArray(block.network) ? block.network : []),
      ...(isRecord(block) && Array.isArray(block.links) ? block.links : []),
    ];
    const names = new Set(Object.keys(context.options ?? {}));
    for (const e of named) if (isRecord(e) && typeof e.option === "string") names.add(e.option);
    schema = {
      type: "object",
      properties: Object.fromEntries([...names].map((k) => [k, { type: "string" as const }])),
    };
  }
  let parsed: PluginPermissions | undefined;
  if (block !== undefined) {
    const read = readPluginPermissions(block, schema);
    if (read.issues.length > 0) {
      throw new Error(`the permissions are not valid: ${read.issues.join("; ")}`);
    }
    parsed = read.permissions;
  }
  return checkParsed(parsed, request as PermissionRequest, context);
}
