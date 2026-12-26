/** @jsxImportSource preact */
/**
 * `ui://kodel/settings-proposal` (TASK-9W9E): settings a manager proposed, as a card the person acts in. Every line
 * comes from the node's catalog: what it is now, what is proposed, when it takes effect and what it opens. The
 * person changes a value, leaves a line out, types a credential the agent never sees, and accepts or discards it;
 * the node applies it and tells the manager. The same body is the section Proposals of the node's settings.
 */
import {
  ApiError,
  type ProposalRowView,
  type ProposalView,
  type SettingValue,
} from "@kodel-ai/node-client";
import type { CardSnapshot } from "@kodel-ai/pipeline-core/cards";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { CardVia } from "./card-gate";
import {
  acceptBody,
  acceptProblem,
  appliedCount,
  backToProposed,
  type CardDraft,
  change,
  deviceChanges,
  EMPTY_DRAFT,
  isDropped,
  isEdited,
  isNeeded,
  outcomeWords,
  rowValue,
  rowWidens,
  toggleDropped,
  typeCredential,
} from "./card-settings-model";
import type { CardProps } from "./cards";
import { useClient } from "./context";
import { readDeviceSetting, writeDeviceSetting } from "./device-settings";
import type { NodeData } from "./node-data";
import { choiceCaveat, SettingControl, settingValueText } from "./setting-control";
import { InfoTip } from "./settings-frame";
import { usage } from "./usage";
import { UsageProposalNote } from "./usage-ui";
import { nodeSettingsHash, settingsHash } from "./workspace-model";

const EFFECT: Record<ProposalRowView["effect"], string> = {
  now: "now",
  next_run: "next run",
  next_agent: "next agent",
  node_restart: "after a restart",
};
const SCOPE: Record<ProposalView["scope"], string> = {
  node: "Node",
  project: "Project",
  app: "This app",
};

/** A proposal about usage data is the person's consent: the card says what they agree to. */
const isUsageProposal = (view: ProposalView): boolean =>
  view.groups.some((g) =>
    g.rows.some((r) => r.setting === "node.telemetry.runs" || r.setting === USAGE_APP),
  );
const USAGE_APP = "app.telemetry.activity";

/** The desktop app has one answer with its own node, so of the two lines the node's is the one shown and applied. */
const isDouble = (view: ProposalView, setting: string): boolean =>
  setting === USAGE_APP &&
  usage.view?.single === true &&
  view.groups.some((g) => g.rows.some((r) => r.setting === "node.telemetry.runs"));

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The card in a manager's conversation. */
export function SettingsProposalCard(props: CardProps) {
  const snap = props.show.snapshot as CardSnapshot<"show_settings_proposal">;
  const via = useContext(CardVia);
  return (
    <SettingsProposalBody
      view={snap as unknown as ProposalView}
      data={props.data}
      changes={props.data.settingsTick}
      {...(via === undefined ? {} : { via })}
    />
  );
}

/** A proposal of settings, live: read again from the node, decided here. */
export function SettingsProposalBody(props: {
  view: ProposalView;
  data: Pick<NodeData, "notify">;
  via?: string;
  onDecided?: () => void;
  /**
   * What the node's events change (the inbox): read again on each change while it waits, so a proposal replaced or
   * decided elsewhere stops offering its buttons here.
   */
  changes?: unknown;
}) {
  const api = useClient();
  const [view, setView] = useState<ProposalView>(props.view);
  const [draft, setDraft] = useState<CardDraft>(EMPTY_DRAFT);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  // What this device's own settings are: the node does not know them.
  const withDevice = (v: ProposalView): ProposalView => ({
    ...v,
    groups: v.groups.map((g) => ({
      ...g,
      rows: g.rows
        .filter((r) => !isDouble(v, r.setting))
        .map((r) => (r.device ? { ...r, was: readDeviceSetting(r.setting) } : r)),
    })),
  });
  // A decision made here since a read began makes that read stale: its answer may be from before the decision.
  const decisions = useRef(0);
  const reread = async () => {
    const at = decisions.current;
    try {
      const read = await api.settingsProposal(props.view.id);
      if (decisions.current === at) setView(withDevice(read));
    } catch {
      // the card keeps what it was shown with
    }
  };
  useEffect(() => {
    setView(withDevice(props.view));
    void reread();
  }, [props.view.id]);
  useEffect(() => {
    if (props.changes !== undefined && view.state === "waits" && !busy) void reread();
  }, [props.changes]);

  const waits = view.state === "waits";
  // Said above the lines, whatever the title says: the rows that let agents do more.
  const widening = view.groups.flatMap((g) =>
    g.rows.filter((r) => (waits ? rowWidens(r, draft) : r.widens)).map((r) => r.label),
  );
  const problem = waits ? acceptProblem(view, draft) : undefined;
  const count = appliedCount(view, draft);

  const accept = async () => {
    decisions.current += 1;
    setBusy(true);
    setError(undefined);
    try {
      const answer = await api.acceptSettingsProposal(view.id, acceptBody(view, draft, props.via));
      for (const d of deviceChanges(view, draft)) writeDeviceSetting(d.setting, d.value);
      if (isUsageProposal(view)) void usage.refresh();
      if (answer.proposal !== undefined) setView(withDevice(answer.proposal));
      setDraft(EMPTY_DRAFT);
      props.onDecided?.();
    } catch (e) {
      if (e instanceof ApiError && e.code === "settings_changed") {
        setError(
          "Some of these settings changed since the card was shown; it shows them as they are now. Check it and accept again.",
        );
        await reread();
      } else {
        setError(messageOf(e));
        props.data.notify(messageOf(e), false);
      }
    } finally {
      setBusy(false);
    }
  };
  const discard = async () => {
    decisions.current += 1;
    setBusy(true);
    try {
      const answer = await api.discardSettingsProposal(view.id, props.via);
      if (answer.proposal !== undefined) setView(withDevice(answer.proposal));
      props.onDecided?.();
    } catch (e) {
      props.data.notify(messageOf(e), false);
    } finally {
      setBusy(false);
    }
  };

  const sectionHref = (scope: ProposalView["scope"], owner: string, section: string) =>
    scope === "project" ? settingsHash(owner, section) : nodeSettingsHash(section);

  return (
    <section
      class={`uc uc-setcard ${waits ? "waiting" : "decided"}`}
      data-ui="ui://kodel/settings-proposal"
      data-proposal={view.id}
      data-state={view.state}
    >
      <div class="uc-gate">
        <div class="uc-gtop">
          <span class={`tf-st ${waits ? "waiting" : view.state === "applied" ? "approved" : ""}`}>
            {waits ? "!" : view.state === "applied" ? "✓" : "·"}
          </span>
          <span>{waits ? "Settings proposed" : "Settings"}</span>
          <span>· by {view.by === "mcp" ? "an MCP client" : "the manager"}</span>
          {waits ? null : (
            <span>
              ·{" "}
              <span class={`uc-done ${view.state === "applied" ? "approved" : ""}`}>
                {outcomeWords(view)}
              </span>
            </span>
          )}
          <span class="uc-ref">{view.id}</span>
        </div>
        <div class="uc-gtitle">
          <span title="In the words of whoever proposed it: the lines below are what changes">
            {view.title}
          </span>
        </div>
        {waits && widening.length > 0 ? (
          <div class="uc-warn uc-setnote">Widens what agents may do: {widening.join(", ")}.</div>
        ) : null}
        <div class="uc-setgroups">
          {view.groups.map((group) => {
            const rows = group.rows.filter((row) =>
              !waits ? !row.required : isNeeded(row, view, draft),
            );
            if (rows.length === 0) return null;
            return (
              <div class="uc-setgroup" key={`${group.scope}:${group.owner}:${group.section}`}>
                <div class="uc-setgh">
                  <span class="uc-scope">{SCOPE[group.scope]}</span>
                  {group.owner === "" ? null : <b>{group.owner}</b>}
                  <span>· {group.section_label}</span>
                  <a class="uc-open" href={sectionHref(group.scope, group.owner, group.section)}>
                    Open in Settings ↗
                  </a>
                </div>
                {rows.map((row) =>
                  waits ? (
                    <WaitingRow
                      key={row.setting}
                      row={row}
                      href={(section) => sectionHref(group.scope, group.owner, section)}
                      draft={draft}
                      busy={busy}
                      onDraft={setDraft}
                    />
                  ) : (
                    <DecidedRow key={row.setting} row={row} />
                  ),
                )}
              </div>
            );
          })}
        </div>
        {waits && isUsageProposal(view) ? <UsageProposalNote /> : null}
        {waits ? (
          <div class="uc-acts">
            <button type="button" class="ws-btn" disabled={busy} onClick={() => void discard()}>
              Discard
            </button>
            <span class="ws-sp" />
            <button
              type="button"
              class="ws-btn primary"
              disabled={busy || problem !== undefined}
              title={problem ?? ""}
              onClick={() => void accept()}
            >
              {busy ? "Applying…" : `Accept ${count} change${count === 1 ? "" : "s"}`}
            </button>
          </div>
        ) : null}
        {error !== undefined ? <div class="uc-warn uc-setnote">{error}</div> : null}
        {waits ? (
          <div class="uc-note">
            Nothing changes until you accept. Change any value or leave a line out first.
          </div>
        ) : null}
      </div>
    </section>
  );
}

function WaitingRow(props: {
  row: ProposalRowView;
  /** The address of a section of the settings of the row's project, or of the node. */
  href(section: string): string;
  draft: CardDraft;
  busy: boolean;
  onDraft(next: CardDraft): void;
}) {
  const { row, draft } = props;
  const dropped = isDropped(row, draft);
  const edited = isEdited(row, draft);
  const was =
    row.kind === "stored"
      ? row.was_stored
        ? "set"
        : "not set"
      : settingValueText(row.control, row.was);
  const value = rowValue(row, draft);
  return (
    <div
      class={`uc-setrow${edited ? " edited" : ""}${dropped ? " dropped" : ""}`}
      data-setting={row.setting}
    >
      <div class="uc-setname">
        {row.label}
        <InfoTip tip={row.help} />
      </div>
      {row.kind === "plate" ? (
        <div class="uc-plate">
          {row.control.kind === "plate" && row.control.note !== undefined
            ? row.control.note
            : "You make it yourself; the agent does not see it."}
          <a
            class="ws-btn"
            href={props.href(row.control.kind === "plate" ? row.control.opens : "mcp")}
          >
            {row.control.kind === "plate" ? row.control.label : "Open"}
          </a>
        </div>
      ) : dropped ? (
        <div class="uc-setval">
          <span class="uc-was">
            {was} →{" "}
            {row.kind === "stored"
              ? row.action === "set"
                ? "set"
                : "removed"
              : settingValueText(row.control, row.to)}
          </span>
        </div>
      ) : (
        <div class="uc-setval">
          <span class="uc-was">{row.required ? was : <s>{was}</s>}</span>
          <span class="uc-arrow">→</span>
          {row.kind === "stored" ? (
            row.action === "set" ? (
              <div class="uc-secret">
                <input
                  class="ws-ap-input"
                  type="password"
                  autocomplete="off"
                  aria-label={row.label}
                  value={draft.credentials[row.setting] ?? ""}
                  disabled={props.busy}
                  onInput={(e) =>
                    props.onDraft(
                      typeCredential(draft, row.setting, (e.target as HTMLInputElement).value),
                    )
                  }
                />
                <small>
                  Goes straight to the node. The agent does not see it, and it is kept nowhere but
                  its store.
                </small>
              </div>
            ) : (
              <span>removed</span>
            )
          ) : (
            <SettingControl
              id={`uc-set-${row.setting}`}
              label={row.label}
              control={row.control}
              value={value}
              {...(row.optional ? { optional: true } : {})}
              disabled={props.busy}
              onChange={(next: SettingValue) => props.onDraft(change(draft, row.setting, next))}
            />
          )}
          <span class="uc-when">{EFFECT[row.effect]}</span>
        </div>
      )}
      {row.kind === "plate" || row.required ? (
        <span />
      ) : (
        <button
          type="button"
          class="uc-drop"
          title={dropped ? "Put it back" : "Leave this one out"}
          aria-label={dropped ? `Put back ${row.label}` : `Leave out ${row.label}`}
          disabled={props.busy}
          onClick={() => props.onDraft(toggleDropped(draft, row.setting))}
        >
          {dropped ? "↺" : "×"}
        </button>
      )}
      {edited && !dropped ? (
        <div class="uc-proposed">
          Proposed: {settingValueText(row.control, row.to)}
          <button type="button" onClick={() => props.onDraft(backToProposed(draft, row.setting))}>
            Back to proposed
          </button>
        </div>
      ) : row.required && !dropped ? (
        <div class="uc-proposed">Needed for this change</div>
      ) : null}
      {row.hint !== undefined && !dropped ? (
        <div class={`uc-hint${row.hint.ok ? "" : " bad"}`}>
          {row.hint.ok ? "✓ " : ""}
          {row.hint.text}
        </div>
      ) : null}
      {row.warning !== undefined && !dropped && (row.widens !== true || rowWidens(row, draft)) ? (
        <div class="uc-warn">{row.warning}</div>
      ) : null}
      {row.kind !== "plate" && !dropped && choiceCaveat(row.control, value) !== undefined ? (
        <div class="uc-warn" data-caveat>
          {choiceCaveat(row.control, value)}
        </div>
      ) : null}
    </div>
  );
}

function DecidedRow(props: { row: ProposalRowView }) {
  const { row } = props;
  const result = row.result ?? {};
  const to =
    row.kind === "stored"
      ? result.stored === undefined
        ? "—"
        : result.stored
      : settingValueText(row.control, result.to ?? row.to);
  return (
    <div
      class={`uc-setrow${result.edited ? " edited" : ""}${result.dropped ? " dropped" : ""}`}
      data-setting={row.setting}
    >
      <div class="uc-setname">{row.label}</div>
      <div class="uc-setval">
        {row.kind === "plate" ? (
          <span class="uc-was">a button to a screen</span>
        ) : result.dropped ? (
          <span>left out</span>
        ) : (
          <>
            {row.kind === "stored" ? null : (
              <span class="uc-was">{settingValueText(row.control, row.was)} →</span>
            )}
            <b>{to}</b>
          </>
        )}
      </div>
      <span />
      {result.edited ? (
        <div class="uc-proposed">Proposed: {settingValueText(row.control, row.to)}</div>
      ) : null}
    </div>
  );
}
