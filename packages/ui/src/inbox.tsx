/** @jsxImportSource preact */
/**
 * The Inbox, the workspace's home: what waits for the person now, in every project (gates, questions, failed runs,
 * proposals, tasks to approve, agents that stopped), by project. A row opens in place into its gate, run or task, as
 * in the inbox card. No queue and no backlog: those are on the board of a project. Under the list, the composer of a
 * manager session about every project.
 */
import type { ManagerRef } from "@kodel-ai/node-client";
import { useMemo, useState } from "preact/hooks";
import { InboxRow, type Opened } from "./card-lists";
import { type DecidedHere, inboxRowMark } from "./cards-model";
import {
  Composer,
  type ManagerStart,
  PluginBanners,
  type StartFiles,
  useManagerChoice,
} from "./home";
import { inboxProjectsOf, inboxRowsOf } from "./inbox-model";
import type { NodeData } from "./node-data";
import { isServed } from "./projects";
import { VOICE_NEW, VoicePanel } from "./voice";

const NO_REFS: readonly ManagerRef[] = [];

export function InboxScreen(props: {
  data: NodeData;
  onStartManager: (
    text: string,
    refs: readonly ManagerRef[],
    choice: ManagerStart,
    files?: StartFiles,
  ) => void;
}) {
  const { data } = props;
  const rows = useMemo(() => inboxRowsOf(data.inbox), [data.inbox]);
  const projects = inboxProjectsOf(
    rows,
    data.projects.map((p) => p.id),
  );
  const [only, setOnly] = useState<string | undefined>();
  const shownProject =
    only !== undefined && projects.some((p) => p.project === only) ? only : undefined;
  const shown = shownProject === undefined ? rows : rows.filter((r) => r.project === shownProject);
  const groups = useMemo(() => {
    const by = new Map<string, typeof shown>();
    for (const r of shown) by.set(r.project, [...(by.get(r.project) ?? []), r]);
    return projects
      .filter((p) => by.has(p.project))
      .map((p) => ({ ...p, rows: by.get(p.project) ?? [] }));
  }, [shown, projects]);
  const [here, setHere] = useState<ReadonlyMap<string, DecidedHere>>(new Map());
  const [opened, setOpened] = useState<Opened>();
  const decided = (key: string) => (h: DecidedHere) => setHere((old) => new Map(old).set(key, h));
  const [engines, choice, setChoice] = useManagerChoice(data.managers !== null);
  const served = data.projects.filter(isServed).map((p) => p.id);
  return (
    <div class="ws-view ws-home ws-inbox" id="ws-inbox-view">
      <header class="ws-head" data-tauri-drag-region>
        <h1>Inbox</h1>
        <span class="ws-faint">
          {rows.length === 0 ? "nothing waits" : `${rows.length} waiting · oldest first`}
        </span>
        <span class="ws-sp" />
        {projects.length > 1 ? (
          <fieldset class="ws-chips" aria-label="Projects of the inbox">
            <button
              type="button"
              class="ws-chip"
              id="ws-inbox-all"
              aria-pressed={shownProject === undefined}
              onClick={() => setOnly(undefined)}
            >
              All {rows.length}
            </button>
            {projects.map((p) => (
              <button
                key={p.project}
                type="button"
                class="ws-chip"
                data-project={p.project}
                aria-pressed={shownProject === p.project}
                onClick={() => setOnly(shownProject === p.project ? undefined : p.project)}
              >
                {p.project} {p.count}
              </button>
            ))}
          </fieldset>
        ) : null}
      </header>
      <div class="ws-homebody">
        <PluginBanners projects={served} />
        {rows.length === 0 ? (
          <div class="ws-inbox-empty" id="ws-inbox-empty">
            <p>Nothing waits for you.</p>
            <p class="ws-faint">
              What works is in Work on the left; the queue and the backlog are on the{" "}
              <a href="#/board">board</a>.
            </p>
          </div>
        ) : (
          <section class="uc uc-list uc-inbox ws-inbox-list" id="ws-inbox-list">
            {groups.map((g) => (
              <div class="uc-group" key={g.project} data-project={g.project}>
                {projects.length > 1 ? (
                  <div class="uc-ghead">
                    <b>{g.project}</b>
                    <span class="uc-count">{g.count}</span>
                  </div>
                ) : null}
                {g.rows.map((r) => (
                  <InboxRow
                    key={r.key}
                    r={r}
                    data={data}
                    mark={inboxRowMark(r.project, r.row, data.inbox, here.get(r.key))}
                    opened={opened?.key === r.key ? opened : undefined}
                    onOpen={(start) =>
                      setOpened((o) =>
                        o?.key === r.key && start === undefined
                          ? undefined
                          : { key: r.key, ...(start === undefined ? {} : { start }) },
                      )
                    }
                    onDecided={decided(r.key)}
                  />
                ))}
              </div>
            ))}
          </section>
        )}
      </div>
      <VoicePanel manager={VOICE_NEW} />
      <Composer
        data={data}
        mode="manager"
        setMode={() => undefined}
        refs={NO_REFS}
        onUnpick={() => undefined}
        engines={engines}
        choice={choice}
        setChoice={setChoice}
        onStartManager={props.onStartManager}
        onWorkerOpened={() => undefined}
      />
    </div>
  );
}
