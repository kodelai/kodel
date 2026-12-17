/** @jsxImportSource preact */
/**
 * The sections plugins add to a run's card (`ui.views`, plugin api part 10). The window draws them with its own blocks
 * (today `pull_request`: the pull requests of the run, their state, review and CI, with links to the host); a plugin's
 * own HTML in a sandboxed frame comes with part 10. Read again while the run goes; the node keeps the host's answers
 * for half a minute, so this costs the code host little.
 */
import type { RunPluginView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { type PullRequestRow, type SectionView, sectionOf } from "./run-views-model";

/** How often a going run's sections are read again. */
const REFRESH_MS = 15_000;

export function RunPluginSections(props: {
  runId: string;
  project?: string | undefined;
  /** The run goes or waits at a gate: its sections are read again now and then (CI goes on meanwhile). */
  live: boolean;
}) {
  const api = useClient();
  const [views, setViews] = useState<RunPluginView[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  useEffect(() => {
    let gone = false;
    const load = () =>
      api
        .runViews(props.runId, props.project)
        .then((v) => {
          if (gone) return;
          setViews(v);
          setError(undefined);
        })
        .catch((e: unknown) => {
          if (!gone) setError(e instanceof Error ? e.message : String(e));
        });
    void load();
    const t = props.live ? setInterval(() => void load(), REFRESH_MS) : undefined;
    return () => {
      gone = true;
      if (t !== undefined) clearInterval(t);
    };
  }, [props.runId, props.project, props.live]);
  if (error !== undefined && views === undefined) {
    return <div class="warn-line">The sections of the run's plugins can't be read: {error}</div>;
  }
  if (views === undefined || views.length === 0) return null;
  return (
    <>
      {views.map((v) => (
        <PluginSection key={`${v.plugin}:${v.id}`} section={sectionOf(v)} />
      ))}
    </>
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

function PullRequestItem(props: { row: PullRequestRow }) {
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
      {r.note ? <p class="pv-note">{r.note}</p> : null}
    </div>
  );
}
