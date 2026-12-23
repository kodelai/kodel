/** @jsxImportSource preact */
/**
 * The places of plugins in a run (TASK-RDET part 3): the pages of a run's sections in its side panel and of a step's
 * card at the bottom of the card. A place drawn by a component of Kodel (`builtin`) is drawn where that component
 * lives (the pull requests: `run-views.tsx`); a page goes in a frame (`plugin-frame.tsx`).
 */
import type { RunPlaceView } from "@kodel-ai/pipeline-core/plugins";
import { useEffect, useState } from "preact/hooks";
import { useClient, usePlatform } from "./context";
import { PluginFrame } from "./plugin-frame";
import { kodelPlace } from "./rich-text-model";
import { panelWinId } from "./workspace-model";

/** Opens a plugin's panel in the workspace (the workspace listens). */
export const PLUGIN_PANEL_EVENT = "kodel:plugin-panel";
export interface PluginPanelDetail {
  project: string;
  id: string;
}

/**
 * Where a `kodel://` link of a plugin's page or text goes inside the window: a panel of that plugin opens in a panel;
 * the other places of the run come with the run's feed.
 */
export function goKodelLink(project: string, runId: string, plugin: string, href: string): void {
  const place = kodelPlace(href, plugin);
  if (place?.kind !== "panel") return;
  window.dispatchEvent(
    new CustomEvent<PluginPanelDetail>(PLUGIN_PANEL_EVENT, {
      detail: {
        project,
        id: panelWinId({ run: runId, plugin, name: place.name, args: place.args }),
      },
    }),
  );
}

/** A run's places, read once per run and kept half a minute: every step card of the run asks for them. */
const cache = new Map<string, { at: number; places: Promise<RunPlaceView[]> }>();

function usePlaces(project: string, runId: string): RunPlaceView[] {
  const api = useClient();
  const platform = usePlatform();
  const [places, setPlaces] = useState<RunPlaceView[]>([]);
  useEffect(() => {
    if (platform.pluginFrames !== true) return;
    const key = `${project}\u0000${runId}`;
    let hit = cache.get(key);
    if (hit === undefined || Date.now() - hit.at > 30_000) {
      hit = { at: Date.now(), places: api.runPlaces(runId, project).catch(() => []) };
      cache.set(key, hit);
    }
    let live = true;
    void hit.places.then((p) => {
      if (live) setPlaces(p);
    });
    return () => {
      live = false;
    };
  }, [api, project, runId, platform.pluginFrames]);
  return places;
}

/** The pages of a run's sections (`run_sections` with `html`). */
export function RunSections(props: {
  project: string;
  runId: string;
  onKodelLink?: (href: string) => void;
}) {
  const places = usePlaces(props.project, props.runId).filter(
    (p) => p.place === "run_sections" && p.page !== undefined,
  );
  if (places.length === 0) return null;
  return (
    <>
      {places.map((p) => (
        <section class="tf-sec" key={`${p.plugin}/${p.name}`}>
          <PluginFrame
            project={props.project}
            runId={props.runId}
            place={p}
            onKodelLink={
              props.onKodelLink ?? ((h) => goKodelLink(props.project, props.runId, p.plugin, h))
            }
          />
        </section>
      ))}
    </>
  );
}

/** The pages at the bottom of a step's card (`step_cards` with `html` of the plugin that owns the step). */
export function StepPlaces(props: {
  project: string;
  runId: string;
  step: string;
  onKodelLink?: (href: string) => void;
}) {
  const places = usePlaces(props.project, props.runId).filter(
    (p) => p.place === "step_cards" && p.step === props.step && p.page !== undefined,
  );
  if (places.length === 0) return null;
  return (
    <div class="pf-step">
      {places.map((p) => (
        <PluginFrame
          key={`${p.plugin}/${p.name}`}
          project={props.project}
          runId={props.runId}
          place={p}
          step={props.step}
          onKodelLink={
            props.onKodelLink ?? ((h) => goKodelLink(props.project, props.runId, p.plugin, h))
          }
        />
      ))}
    </div>
  );
}

/** A plugin's panel (`panels`): its page in the whole panel. */
export function PluginPanelView(props: {
  project: string;
  run: string;
  plugin: string;
  name: string;
  args: Record<string, string>;
}) {
  const api = useClient();
  const [title, setTitle] = useState<{ title: string; plugin: string } | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void api
      .placePage(props.run, props.plugin, "panels", props.name, props.project)
      .then((p) => live && setTitle({ title: p.title, plugin: p.plugin_title }))
      .catch(() => live && setTitle({ title: props.name, plugin: props.plugin }));
    return () => {
      live = false;
    };
  }, [api, props.run, props.plugin, props.name, props.project]);
  if (title === undefined) return null;
  return (
    <PluginFrame
      project={props.project}
      runId={props.run}
      place={{
        plugin: props.plugin,
        plugin_title: title.plugin,
        place: "panels",
        name: props.name,
        title: title.title,
      }}
      args={props.args}
      onKodelLink={(h) => goKodelLink(props.project, props.run, props.plugin, h)}
    />
  );
}
