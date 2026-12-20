/**
 * What a person reads for a check (TASK-S8RK): its kind and what it looks at ("Command: node --test"), not its id in
 * the run (`implement/command#2`). The names come from the step cards the run's feed already carries; a check the
 * feed does not know keeps its id.
 */
import type { RunStep } from "@kodel-ai/run-feed";
import { createContext } from "preact";
import { useContext } from "preact/hooks";

/** The most of what a check looks at that its name shows. */
const WHAT = 60;

function short(text: string): string {
  const line = (text.split("\n").find((l) => l.trim() !== "") ?? "").trim();
  return line.length > WHAT ? `${line.slice(0, WHAT - 1)}…` : line;
}

/** Every check of the run's steps by its id, named for a person: the latest attempt's card wins. */
export function checkTitlesOf(steps: readonly RunStep[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const step of steps) {
    for (const c of step.checks ?? []) {
      const what = c.what === undefined ? "" : short(c.what);
      out.set(c.id, what === "" ? c.label : `${c.label}: ${what}`);
    }
  }
  return out;
}

export const CheckTitles = createContext<ReadonlyMap<string, string>>(new Map());

/** A check's name for a person, by its id; the fallback where the run's feed does not know it. */
export function useCheckTitle(): (id: string | undefined, fallback: string) => string {
  const titles = useContext(CheckTitles);
  return (id, fallback) => (id === undefined ? fallback : (titles.get(id) ?? fallback));
}

/** A text that names checks by their ids (`<step>/<kind>#<n>`), with each id a person's name instead. */
export function withCheckTitles(text: string, titles: ReadonlyMap<string, string>): string {
  return text.replace(/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+/g, (id) => titles.get(id) ?? id);
}
