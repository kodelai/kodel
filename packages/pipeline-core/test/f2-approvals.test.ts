import { describe, expect, test } from "bun:test";
import {
  ADMIN_GROUP,
  approvalsOf,
  type ChangeRights,
  fullyApproved,
  type GroupApproval,
  pendingGroups,
} from "../src";

const rights: ChangeRights = {
  stages: ["plan", "dev"],
  structure: false,
  admin: false,
  groups: [
    { key: "stage:plan", roles: ["analyst"] },
    { key: "stage:dev", roles: ["developer", "lead"] },
  ],
};
const v1 = { base_hash: "b1", change_hash: "c1" };

describe("F2: a change is approved group by group", () => {
  test("f2_3_each_person_approves_the_groups_they_hold", () => {
    const analyst = approvalsOf(rights, [], v1, { roles: ["analyst"], admin: false, at: 1 });
    expect(analyst.map((a) => [a.group, a.role])).toEqual([["stage:plan", "analyst"]]);
    expect(fullyApproved(rights, analyst, v1)).toBe(false);
    expect(pendingGroups(rights, analyst, v1).groups.map((g) => g.key)).toEqual(["stage:dev"]);
    const lead = approvalsOf(rights, analyst, v1, { roles: ["lead"], admin: false, at: 2 });
    expect(lead.map((a) => [a.group, a.role])).toEqual([["stage:dev", "lead"]]);
    expect(fullyApproved(rights, [...analyst, ...lead], v1)).toBe(true);
  });

  test("f2_3_node_accept_approves_every_group_at_once", () => {
    const all = approvalsOf({ ...rights, admin: true }, [], v1, {
      roles: "all",
      admin: false,
      via: "cli",
      at: 1,
    });
    expect(all.map((a) => a.group)).toEqual(["stage:plan", "stage:dev", ADMIN_GROUP]);
    expect(all.every((a) => a.role === undefined && a.via === "cli")).toBe(true);
    expect(fullyApproved({ ...rights, admin: true }, all, v1)).toBe(true);
  });

  test("f2_3_approvals_of_another_version_do_not_count", () => {
    const old: GroupApproval[] = approvalsOf(rights, [], v1, { roles: "all", admin: false, at: 1 });
    expect(fullyApproved(rights, old, { base_hash: "b1", change_hash: "c2" })).toBe(false);
    expect(fullyApproved(rights, old, { base_hash: "b2", change_hash: "c1" })).toBe(false);
  });

  test("f2_3_admin_needs_the_hosts_right", () => {
    const admin = { ...rights, groups: [], admin: true };
    expect(approvalsOf(admin, [], v1, { roles: ["lead"], admin: false, at: 1 })).toEqual([]);
    expect(
      approvalsOf(admin, [], v1, { roles: ["lead"], admin: true, at: 1 }).map((a) => a.group),
    ).toEqual([ADMIN_GROUP]);
  });

  test("f2_3_unowned_group_is_approved_by_anyone", () => {
    const open = { ...rights, groups: [{ key: "stage:main", roles: [] }] };
    expect(
      approvalsOf(open, [], v1, { roles: ["qa"], admin: false, at: 1 }).map((a) => a.group),
    ).toEqual(["stage:main"]);
  });
});
