/**
 * Approvals of a change of a pipeline by groups of roles (F2, `docs/pipelines.md`, "Stages and owners"). A change
 * names the groups that must approve it (`changeRights`); each approval is of one group, made by a person who holds a
 * role of it, and is bound to the text it approved (`base_hash`, `change_hash`): a new version of the proposal, or a
 * pipeline that changed under it, starts the count again. A person who holds every role (a node) approves every
 * group at once. Pure: the host keeps the approvals and says who holds which roles.
 */

import type { ActorRoles } from "./roles";
import type { DecidedVia } from "./run";
import type { ChangeRights, RoleGroup } from "./stages";

/** The group a host's own right to administer the project approves (`ChangeRights.admin`). */
export const ADMIN_GROUP = "admin";

/** One group's approval of one version of a change. */
export interface GroupApproval {
  /** The key of the group (`RoleGroup.key`), or `admin`. */
  group: string;
  /** The role the person approved in; absent where they hold every role, or for `admin`. */
  role?: string;
  /** Who approved, as the host knows them (`Decider`). */
  via?: DecidedVia;
  by?: string;
  at: number;
  /** The pipeline the change was made against (absent for a new pipeline) and the text approved. */
  base_hash?: string;
  change_hash: string;
}

/** The version of a change an approval is for. */
export interface ChangeVersion {
  base_hash?: string;
  change_hash: string;
}

const sameVersion = (a: GroupApproval, v: ChangeVersion) =>
  a.change_hash === v.change_hash && a.base_hash === v.base_hash;

/**
 * The groups of `rights` that still wait for an approval of `version`; `admin` when the host's right is needed and
 * not given yet. A group with no roles named waits like any other: the host's policy says who approves it.
 */
export function pendingGroups(
  rights: ChangeRights,
  approvals: readonly GroupApproval[],
  version: ChangeVersion,
): { groups: RoleGroup[]; admin: boolean } {
  const done = new Set(approvals.filter((a) => sameVersion(a, version)).map((a) => a.group));
  return {
    groups: rights.groups.filter((g) => !done.has(g.key)),
    admin: rights.admin && !done.has(ADMIN_GROUP),
  };
}

/**
 * The approvals a person gives with one Accept: one for each pending group they hold a role of (any role of a group
 * with no roles named), and `admin` when the host says they have that right. `all` approves every group.
 */
export function approvalsOf(
  rights: ChangeRights,
  approvals: readonly GroupApproval[],
  version: ChangeVersion,
  person: { roles: ActorRoles; admin: boolean; via?: DecidedVia; by?: string; at: number },
): GroupApproval[] {
  const pending = pendingGroups(rights, approvals, version);
  const stamp = {
    ...(person.via === undefined ? {} : { via: person.via }),
    ...(person.by === undefined ? {} : { by: person.by }),
    at: person.at,
    ...(version.base_hash === undefined ? {} : { base_hash: version.base_hash }),
    change_hash: version.change_hash,
  };
  const out: GroupApproval[] = [];
  for (const group of pending.groups) {
    if (person.roles === "all" || group.roles.length === 0) {
      out.push({ group: group.key, ...stamp });
      continue;
    }
    const held = new Set(person.roles);
    const role = group.roles.find((r) => held.has(r));
    if (role !== undefined) out.push({ group: group.key, role, ...stamp });
  }
  if (pending.admin && (person.admin || person.roles === "all")) {
    out.push({ group: ADMIN_GROUP, ...stamp });
  }
  return out;
}

/** Whether every group of `rights` approved `version`. */
export function fullyApproved(
  rights: ChangeRights,
  approvals: readonly GroupApproval[],
  version: ChangeVersion,
): boolean {
  const pending = pendingGroups(rights, approvals, version);
  return pending.groups.length === 0 && !pending.admin;
}
