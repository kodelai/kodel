/**
 * What a call of a plugin set while it went (`ctx.facts.set`, `ctx.step.status`, `ctx.run.status`; TASK-RDET part 4),
 * turned into the run's events by the one that made the call: it knows the step, the attempt and the plugin's link
 * permissions. A text that is no narrow rich text, a key that is no fact's or a value that is no JSON of 16 KB is
 * dropped and said in the plugin's log; the call goes on.
 */
import { checkRich, type LinkPolicy, type RunEvent } from "@kodel-ai/pipeline-core";
import type { PluginManifest } from "@kodel-ai/pipeline-core/plugins";
import type { PluginNotice } from "./process";

const FACT_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const FACT_BYTES = 16 * 1024;

/** The link policy of a plugin's texts: its granted `permissions.links` and the options they name. */
export const linkPolicyOf = (
  manifest: PluginManifest,
  options: Readonly<Record<string, unknown>> | undefined,
): LinkPolicy => ({
  plugin: manifest.id,
  ...(manifest.permissions?.links === undefined ? {} : { links: manifest.permissions.links }),
  ...(options === undefined ? {} : { options }),
});

/** The event of a notice of a call on `node`/`attempt`, or undefined when it is dropped (`log` says why). */
export function noticeEvent(
  notice: PluginNotice,
  c: {
    node: string;
    attempt: number;
    plugin: string;
    from: "tool" | "check" | "hook" | "sidecar";
    call?: string;
    policy: LinkPolicy;
    log?: (line: string) => void;
  },
): RunEvent | undefined {
  if (notice.kind === "status") {
    const checked = checkRich(notice.text, c.policy);
    if (checked.invalid !== undefined) {
      c.log?.(`kodel: ${c.plugin}'s ${notice.of} status is passed over: ${checked.invalid}`);
      return undefined;
    }
    if (checked.dropped.length > 0)
      c.log?.(`kodel: ${c.plugin}'s ${notice.of} status: taken out ${checked.dropped.join("; ")}`);
    if (checked.rich === undefined) return undefined;
    return {
      type: "plugin_status",
      node: c.node,
      attempt: c.attempt,
      plugin: c.plugin,
      of: notice.of,
      status: checked.rich,
    };
  }
  const key = notice.key;
  if (typeof key !== "string" || !FACT_KEY.test(key) || key === "set") {
    c.log?.(`kodel: ${c.plugin}: facts.set(${JSON.stringify(key)}): not a key of a fact`);
    return undefined;
  }
  let text: string | undefined;
  try {
    text = JSON.stringify(notice.value);
  } catch {
    text = undefined;
  }
  if (text === undefined || new TextEncoder().encode(text).length > FACT_BYTES) {
    c.log?.(`kodel: ${c.plugin}: facts.set("${key}"): the value is not JSON of at most 16 KB`);
    return undefined;
  }
  return {
    type: "plugin_facts",
    node: c.node,
    attempt: c.attempt,
    plugin: c.plugin,
    set: { [key]: notice.value },
    from: c.from,
    ...(c.call === undefined ? {} : { call: c.call }),
  };
}

/** A check's `facts` as facts of the step, when they are facts by key; undefined otherwise (an old blob). */
export function checkFactsEvent(
  facts: unknown,
  c: { node: string; attempt: number; plugin: string; call: string },
): RunEvent | undefined {
  if (typeof facts !== "object" || facts === null || Array.isArray(facts)) return undefined;
  const set: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(facts)) {
    if (!FACT_KEY.test(k) || k === "set") return undefined;
    set[k] = v;
  }
  if (Object.keys(set).length === 0 || Object.keys(set).length > 16) return undefined;
  return {
    type: "plugin_facts",
    node: c.node,
    attempt: c.attempt,
    plugin: c.plugin,
    set,
    from: "check",
    call: c.call,
  };
}
