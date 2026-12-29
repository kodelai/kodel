/** The last decision of a run in words: what an approval does, where the code is left, whether there is a pull request. */
import type { GateDetail } from "@kodel-ai/node-client";

const PULLS = new Set(["pr", "github.pr"]);

const files = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;

/** One line for the last Approve (G-04); undefined while another decision follows, or an older node says nothing. */
export function endsLine(
  detail: Pick<GateDetail, "ends" | "code" | "changes"> | undefined,
): string | undefined {
  const ends = detail?.ends;
  if (detail === undefined || ends === undefined) return undefined;
  const opens = ends.next.some((s) => PULLS.has(s.kind));
  const merges = ends.next.some((s) => s.kind === "merge");
  const others = ends.next.filter((s) => !PULLS.has(s.kind) && s.kind !== "merge");
  const pr = detail.code?.pr?.number ?? ends.pull_request?.number;
  const place = ends.branch === undefined ? "the project folder" : `branch ${ends.branch}`;
  const said: string[] = [];
  if (ends.next.length === 0) said.push("Finishes the run.");
  else if (others.length > 0) said.push(`Runs ${others.map((s) => s.slug).join(", ")}.`);
  const left = ends.uncommitted;
  if (left !== undefined && left > 0) {
    // A step that follows may still commit them.
    const verb = ends.next.length > 0 ? (left === 1 ? "is" : "are") : left === 1 ? "stays" : "stay";
    said.push(`${files(left)} ${verb} uncommitted in ${place}.`);
  } else if (detail.changes.kind === "none" && left !== undefined) said.push("No files changed.");
  else if (left === 0) said.push(`Changes are committed in ${place}.`);
  else said.push(`Changes stay in ${place}.`);
  if (merges)
    said.push(pr === undefined ? "Merges the pull request." : `Merges pull request #${pr}.`);
  else if (pr !== undefined) said.push(`Pull request #${pr} stays open.`);
  else if (opens) said.push("Opens a pull request.");
  else said.push("No pull request.");
  return said.join(" ");
}
