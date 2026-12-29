/** What follows a gate the person approves, when it is their last word in the run (G-04). Pure. */
import type { PipelineSpec } from "./pipeline";
import { labelsOf, type Registry } from "./registry";

/**
 * The steps a run goes through after `gate` is approved and every step ends well, in order; undefined when one of them
 * is another decision of a person, so that this one is not the last. A failure on the way may still bring the person
 * back: that is not what the approval asks for.
 */
export function stepsAfterApproval(
  spec: PipelineSpec,
  gate: string,
  registry: Registry,
): { slug: string; kind: string }[] | undefined {
  const nodes = new Map(spec.nodes.map((n) => [n.slug, n]));
  const seen = new Set<string>([gate]);
  const out: { slug: string; kind: string }[] = [];
  const queue = [gate];
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    const node = nodes.get(at);
    if (node === undefined) continue;
    const success = labelsOf(registry, node)?.success ?? [];
    for (const edge of spec.edges) {
      if (edge.from !== at || !success.includes(edge.when) || seen.has(edge.to)) continue;
      const next = nodes.get(edge.to);
      if (next === undefined) continue;
      if (next.kind === "human") return undefined;
      seen.add(edge.to);
      out.push({ slug: next.slug, kind: next.kind });
      queue.push(edge.to);
    }
  }
  return out;
}
