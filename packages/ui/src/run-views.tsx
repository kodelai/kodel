/** @jsxImportSource preact */
/**
 * The sections plugins add to a run (`ui.views`, plugin api part 10). The window draws them with its own blocks
 * (today `pull_request`: the pull requests of the run, their state, review and CI, with links to the host); a plugin's
 * own HTML in a sandboxed frame comes with part 10. The run's window shows them in its panel and names each pull
 * request in the head of its feed; the old run screen keeps its section. One read serves every screen of a run
 * (`run-views-store.ts`), again while the run goes and after it while a pull request is open.
 */
import type { NodeClient, RunPluginView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { LiveScreen } from "./live-screen";
import { screenPath } from "./live-screen-model";
import { type PullRequestRow, prChips, type SectionView, sectionOf } from "./run-views-model";
import { RunViewsFeed, runViewsFeed, type ViewsState } from "./run-views-store";

const feeds = new WeakMap<NodeClient, Map<string, RunViewsFeed>>();

/**
 * The run's sections as the node gives them, read again at the pace of `RunViewsFeed`. `live` is `undefined` while
 * the run itself is not loaded yet: nothing is read until it is known, so opening the run reads once, not twice.
 */
export function useRunViews(
  runId: string,
  project: string | undefined,
  live: boolean | undefined,
): ViewsState {
  const api = useClient();
  const feed = runViewsFeed(
    feeds,
    api,
    `${project ?? ""}:${runId}`,
    () =>
      new RunViewsFeed(
        () => api.runViews(runId, project),
        undefined,
        () => typeof document !== "undefined" && document.hidden,
      ),
  );
  const [state, setState] = useState<ViewsState>(feed.state);
  const known = live !== undefined;
  useEffect(() => (live === undefined ? undefined : feed.subscribe(setState, live)), [feed, known]);
  useEffect(() => {
    if (live !== undefined) feed.setLive(live);
  }, [feed, live]);
  return state;
}

/** The old run screen's sections (`#/run/<id>`): kept as they were, now read at the same pace. */
export function RunPluginSections(props: {
  runId: string;
  project?: string | undefined;
  /** The run goes or waits at a gate: its sections are read again now and then (CI goes on meanwhile). */
  live: boolean;
}) {
  const { views, error } = useRunViews(props.runId, props.project, props.live);
  if (error !== undefined && views === undefined) {
    return <div class="warn-line">The sections of the run's plugins can't be read: {error}</div>;
  }
  const shown = (views ?? []).filter((v) => v.block === "pull_request");
  if (shown.length === 0) return null;
  return (
    <>
      {shown.map((v) => (
        <PluginSection key={`${v.plugin}:${v.id}`} section={sectionOf(v)} />
      ))}
    </>
  );
}

/**
 * The pull requests of a run in its panel: one section per plugin view, between its steps and its changes, each pull
 * request with its title, `repo #n`, its state, review and CI, and the checks that failed.
 */
export function RunPanelViews(props: {
  views: RunPluginView[] | undefined;
  error?: string;
  /** The run, for the screens of its agent (`live_screen`), and what giving the screen back answers. */
  screen?: {
    project: string;
    runId: string;
    onGiveBack?: (note: string, asked: string | null) => Promise<void>;
  };
}) {
  const { error, screen } = props;
  const all = props.views;
  const screens = (all ?? []).filter((v) => v.block === "live_screen");
  const views = all?.filter((v) => v.block !== "live_screen");
  const live =
    screen === undefined
      ? null
      : screens.map((v) => (
          <section
            class="tf-sec tf-ls"
            key={`${v.plugin}:${v.id}`}
            data-view={`${v.plugin}:${v.id}`}
          >
            <h3 title={v.plugin}>{v.title}</h3>
            <LiveScreen
              path={screenPath({ project: screen.project, run: screen.runId }, v.plugin)}
              title={v.title}
              {...(screen.onGiveBack === undefined ? {} : { onGiveBack: screen.onGiveBack })}
            />
          </section>
        ));
  if (views === undefined || views.length === 0) {
    if (live !== null && live.length > 0) return <>{live}</>;
    return error === undefined ? null : (
      <section class="tf-sec tf-pv">
        <h3>Pull requests</h3>
        <p class="tf-pv-warn">The plugins' sections of this run can't be read: {error}</p>
      </section>
    );
  }
  return (
    <>
      {live}
      {views.map((v) => {
        const s = sectionOf(v);
        return (
          <section class="tf-sec tf-pv" key={s.key} data-view={s.key}>
            <h3 title={s.by}>{s.title}</h3>
            {s.rows.length === 0 ? <p class="ws-faint tf-small">{s.empty}</p> : null}
            {s.rows.map((r) => (
              <PullRequestItem key={r.key} row={r} />
            ))}
          </section>
        );
      })}
    </>
  );
}

/** The run's pull requests in the head of its feed: `#12 Open`, the whole line on hover, a press opens it. */
export function PullRequestChips(props: { views: RunPluginView[] | undefined }) {
  const chips = prChips(props.views);
  if (chips.length === 0) return null;
  return (
    <span class="tf-prs">
      {chips.map((c) =>
        c.url ? (
          <a
            key={c.key}
            class={`tf-pr t-${c.tone}`}
            data-pr={c.key}
            href={c.url}
            target="_blank"
            rel="noopener noreferrer"
            title={c.title}
          >
            <span class="pv-dot" aria-hidden="true" />
            {c.label} {c.word}
          </a>
        ) : (
          <span key={c.key} class={`tf-pr t-${c.tone}`} data-pr={c.key} title={c.title}>
            <span class="pv-dot" aria-hidden="true" />
            {c.label} {c.word}
          </span>
        ),
      )}
    </span>
  );
}

function PluginSection(props: { section: SectionView }) {
  const s = props.section;
  return (
    <section class="pv-section" data-view={s.key}>
      <div class="sub-head">
        {s.title}
        <span>{s.by}</span>
      </div>
      {s.rows.length === 0 ? <p class="pad muted">{s.empty}</p> : null}
      {s.rows.map((r) => (
        <PullRequestItem key={r.key} row={r} />
      ))}
    </section>
  );
}

export function PullRequestItem(props: { row: PullRequestRow }) {
  const r = props.row;
  return (
    <div class="pv-pr" data-pr={r.key}>
      <div class="pv-pr-head">
        {r.url ? (
          <a class="pv-pr-title" href={r.url} target="_blank" rel="noopener noreferrer">
            {r.title}
          </a>
        ) : (
          <span class="pv-pr-title">{r.title}</span>
        )}
        <span class="pv-pr-label">{r.label}</span>
      </div>
      <div class="pv-badges">
        {r.badges.map((b) => (
          <span key={b.word} class={`pv-badge t-${b.tone}`} data-badge={b.word}>
            <span class="pv-dot" aria-hidden="true" />
            {b.word}
          </span>
        ))}
      </div>
      {r.failing.length > 0 ? (
        <ul class="pv-failing">
          {r.failing.map((c) => (
            <li key={c.name} data-check={c.name}>
              {c.url ? (
                <a href={c.url} target="_blank" rel="noopener noreferrer">
                  {c.name}
                </a>
              ) : (
                <span>{c.name}</span>
              )}
              {c.required ? null : <span class="pv-required">optional</span>}
            </li>
          ))}
        </ul>
      ) : null}
      {r.review ? (
        <p class="pv-review" data-review={r.key}>
          {r.review.text}
          {r.review.url ? (
            <>
              {" · "}
              <a href={r.review.url} target="_blank" rel="noopener noreferrer">
                Open the review
              </a>
            </>
          ) : null}
        </p>
      ) : null}
      {r.note ? <p class="pv-note">{r.note}</p> : null}
    </div>
  );
}
