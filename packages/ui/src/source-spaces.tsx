/** @jsxImportSource preact */
/**
 * The spaces or projects a source of a tracker holds (TASK-DRME, `docs/plugins.md`, "A tracker of several spaces"):
 * one tracker, its keys in several prefixes (ORION's MDA-12 and OSA-5, Jira's projects). The person ticks those this
 * source holds, at least one; the first ticked is the prefix of the tasks kodel makes there. A prefix another source
 * of the project has cannot be ticked: two sources would not tell whose a key is.
 */
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";

export interface SpaceOption {
  id: string;
  name: string;
}

/** The prefixes as they are saved: the first one is the source's `prefix`, the others its `prefixes`. */
export const prefixesOf = (chosen: readonly string[]): { prefix: string; prefixes: string[] } => ({
  prefix: chosen[0] as string,
  prefixes: chosen.slice(1),
});

/** Why the choice cannot be saved, or undefined. */
export function spacesProblem(
  chosen: readonly string[],
  taken: ReadonlyMap<string, string>,
): string | undefined {
  if (chosen.length === 0) return "Pick at least one space";
  const clash = chosen.find((p) => taken.has(p));
  if (clash !== undefined) return `${clash} is the prefix of ${taken.get(clash)}`;
  return undefined;
}

/** The options of a source's tracker, read once the card is open. */
export function useSpaceOptions(project: string, source: string | undefined) {
  const api = useClient();
  const [options, setOptions] = useState<SpaceOption[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (source === undefined) return;
    let gone = false;
    setOptions(undefined);
    setError(undefined);
    api.sourcePrefixOptions(project, source).then(
      (o) => !gone && setOptions(o),
      (e) => !gone && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      gone = true;
    };
  }, [project, source]);
  return { options, error };
}

export function SourceSpaces(props: {
  options: SpaceOption[] | undefined;
  error: string | undefined;
  chosen: string[];
  /** Prefixes of the project's other sources, by prefix: the source's name. */
  taken: ReadonlyMap<string, string>;
  onChange(chosen: string[]): void;
}) {
  const { options, chosen } = props;
  // A prefix saved before that the tracker no longer offers is still shown, so it can be taken away.
  const shown = [
    ...(options ?? []),
    ...chosen
      .filter((c) => !(options ?? []).some((o) => o.id === c))
      .map((c) => ({ id: c, name: c })),
  ];
  const problem = spacesProblem(chosen, props.taken);
  return (
    <section
      class="ws-src-block"
      id="ws-source-spaces"
      aria-labelledby="ws-source-spaces-h"
      data-spaces
    >
      <div class="ws-src-blockhead">
        <div>
          <h4 id="ws-source-spaces-h">Spaces</h4>
          <p class="ws-src-help">
            Which spaces of the tracker this source holds: their tasks are read, the others are not.
          </p>
        </div>
      </div>
      {props.error ? <p class="ws-bad">{props.error}</p> : null}
      {options === undefined && props.error === undefined ? (
        <p class="ws-faint">Reading the spaces…</p>
      ) : null}
      <div class="ws-src-spaces">
        {shown.map((o) => {
          const owner = props.taken.get(o.id);
          const on = chosen.includes(o.id);
          return (
            <label
              key={o.id}
              class="ws-src-space"
              data-space={o.id}
              title={owner ? `The prefix of ${owner}` : undefined}
            >
              <input
                type="checkbox"
                checked={on}
                disabled={owner !== undefined && !on}
                onChange={(e) => {
                  const tick = (e.target as HTMLInputElement).checked;
                  props.onChange(tick ? [...chosen, o.id] : chosen.filter((c) => c !== o.id));
                }}
              />
              <code>{o.id}</code> <span>{o.name !== o.id ? o.name : ""}</span>
              {owner !== undefined ? <span class="ws-faint"> · {owner}'s prefix</span> : null}
            </label>
          );
        })}
      </div>
      {problem !== undefined && options !== undefined ? <p class="ws-bad">{problem}</p> : null}
    </section>
  );
}
