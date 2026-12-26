/** @jsxImportSource preact */
/**
 * The field a person writes to an agent in, one for every place that has one: the start of a session, a session of a
 * manager or a worker, the run's feed. What it holds and what a send does stay with the place (its draft, its call);
 * the box, its height, the keys and the send button are the same everywhere.
 */
import type { SkillView } from "@kodel-ai/node-client";
import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { DictationButton, DictationWave, useDictation } from "./dictation";
import { PLAIN_TEXT, SEND_KEYS, sendOnEnter, useAutoGrow } from "./prompt";
import {
  type SkillMenuGroup,
  type SkillMenuRow,
  skillMenu,
  skillMenuRows,
} from "./skill-menu-model";

export function PromptBox(props: {
  /** The id of the field; the send button's is `sendId`. */
  id: string;
  sendId: string;
  value: string;
  onInput: (text: string) => void;
  onSend: () => void;
  canSend: boolean;
  placeholder: string;
  /** What the field is, for a screen reader. */
  label: string;
  /** What the send button does, for a screen reader. */
  sendLabel?: string;
  /** More classes of the box (`m-manager`, `tf-cbox gate`). */
  boxClass?: string;
  rows?: number;
  maxLength?: number;
  disabled?: boolean;
  /** The words under the field, left of the button. */
  hint?: ComponentChildren;
  hintId?: string;
  /** What stands in the box above the field (the tasks picked for a manager). */
  above?: ComponentChildren;
  /** The field itself, for a place that focuses it. */
  field?: RefObject<HTMLTextAreaElement>;
  /** More buttons before Send: the voice's microphone. */
  tools?: ComponentChildren;
  /** What the message goes with, at the left of the bar under the field: a manager's engine, model and effort. */
  options?: ComponentChildren;
  /** First on the bar under the field, before `options`: the button that attaches files. */
  lead?: ComponentChildren;
  /** A paste into the field (files from the clipboard). */
  onPaste?: (event: ClipboardEvent) => void;
  /** The send button's tooltip when it is not the keys (why it cannot send now). */
  sendTitle?: string;
  /** Whose field this is, when the box is reused for another one (a manager, a worker): a dictation ends with it. */
  scope?: string;
  /** The skills `/` offers (`docs/skills.md`): a pick puts `/<name> ` in the field, and the send calls it. */
  skills?: readonly SkillView[];
}) {
  const own = useRef<HTMLTextAreaElement>(null);
  const field = props.field ?? own;
  useAutoGrow(field, props.value);
  // Dictation: the text goes into this field. Send pressed while it records ends the recording and sends the field
  // once the text is in it: the send is the person's press, made with the draft the place now holds.
  const dictation = useDictation(field, props.value, props.onInput, props.scope);
  const recording = dictation.recording;
  const [sendAfter, setSendAfter] = useState(false);
  const send = () => {
    // The text of a recording is still with the node: a send now would go without it.
    if (dictation.working) return;
    if (recording) {
      void dictation.end().then((put) => {
        if (put) setSendAfter(true);
        else if (props.canSend) props.onSend();
      });
      return;
    }
    if (props.canSend) props.onSend();
  };
  // The `/` menu: open while the field is `/` and a word; Esc closes it until the text changes.
  const [closedAt, setClosedAt] = useState<string | undefined>(undefined);
  const [pick, setPick] = useState(0);
  // The groups opened past their first rows; forgotten when the menu closes.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const groups =
    props.skills === undefined || closedAt === props.value
      ? []
      : skillMenu(props.value, props.skills, opened);
  const rows = skillMenuRows(groups);
  const at = Math.min(pick, Math.max(rows.length - 1, 0));
  // A new text is a new menu: the pick goes back to its top, and the groups close once the menu does.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the text is the trigger
  useEffect(() => {
    setPick(0);
    if (!props.value.startsWith("/") || /\s/.test(props.value)) setOpened(new Set());
  }, [props.value]);
  const menuBox = useRef<HTMLDivElement>(null);
  // The arrows move the pick past what the menu shows: it scrolls to keep the pick in sight.
  useEffect(() => {
    menuBox.current?.querySelector(".ws-skillopt.on")?.scrollIntoView({ block: "nearest" });
  }, [at, rows.length]);
  const choose = (row: SkillMenuRow) => {
    if (row.kind === "more") {
      setOpened(new Set([...opened, row.group]));
      field.current?.focus();
      return;
    }
    props.onInput(`/${row.skill.agent_name} `);
    setPick(0);
    setOpened(new Set());
    field.current?.focus();
  };
  const keys = sendOnEnter(send);
  const onKeyDown = (e: KeyboardEvent) => {
    if (rows.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setPick((at + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        const row = rows[at];
        if (row !== undefined) choose(row);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setClosedAt(props.value);
        return;
      }
    }
    keys(e);
  };
  // The text was put in through `onInput`: this render's `onSend` is the one that sees it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `sendAfter` is the trigger; `onSend` is read as it is now
  useEffect(() => {
    if (!sendAfter) return;
    setSendAfter(false);
    if (props.canSend) props.onSend();
  }, [sendAfter]);
  return (
    <div
      class={`ws-cbox${props.boxClass ? ` ${props.boxClass}` : ""}${recording ? " dict-rec" : ""}`}
    >
      {recording ? null : props.above}
      {rows.length > 0 && !recording ? (
        <div class="ws-skillpick">
          <div
            class="ws-skillmenu"
            id={`${props.id}-skills`}
            role="listbox"
            aria-label="Skills"
            ref={menuBox}
          >
            {groups.map((g) => (
              <div key={g.key} class="ws-skillgroup">
                <div class="ws-skillhead" aria-hidden="true">
                  {g.label}
                </div>
                {g.skills.map((skill) => {
                  const i = rows.findIndex((r) => r.kind === "skill" && r.skill === skill);
                  return (
                    <button
                      key={skill.ref}
                      type="button"
                      role="option"
                      aria-selected={i === at}
                      class={`ws-skillopt${i === at ? " on" : ""}`}
                      data-skill={skill.agent_name}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setPick(i)}
                      onClick={() => choose({ kind: "skill", skill })}
                    >
                      <span class="ws-skillname">/{skill.agent_name}</span>
                    </button>
                  );
                })}
                {g.more > 0
                  ? (() => {
                      const i = rows.findIndex((r) => r.kind === "more" && r.group === g.key);
                      return (
                        <button
                          type="button"
                          role="option"
                          aria-selected={i === at}
                          class={`ws-skillopt ws-skillmore${i === at ? " on" : ""}`}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setPick(i)}
                          onClick={() => choose({ kind: "more", group: g.key, count: g.more })}
                        >
                          +{g.more} more
                        </button>
                      );
                    })()
                  : null}
              </div>
            ))}
          </div>
          <SkillDetail row={rows[at]} groups={groups} />
        </div>
      ) : null}
      <textarea
        ref={field}
        id={props.id}
        rows={props.rows ?? 2}
        {...(props.maxLength === undefined ? {} : { maxLength: props.maxLength })}
        value={props.value}
        disabled={props.disabled}
        placeholder={props.placeholder}
        aria-label={props.label}
        {...PLAIN_TEXT}
        onInput={(e) => props.onInput((e.target as HTMLTextAreaElement).value)}
        onKeyDown={onKeyDown}
        {...(rows.length > 0
          ? { "aria-controls": `${props.id}-skills`, "aria-expanded": true }
          : {})}
        {...(props.onPaste === undefined ? {} : { onPaste: props.onPaste })}
      />
      <div class="ws-cbar">
        {recording ? (
          <>
            <button
              key="dict-cancel"
              type="button"
              id={`${props.id}-dictate-cancel`}
              class="ws-dict-cancel"
              aria-label="Cancel dictation"
              title="Cancel dictation"
              onClick={dictation.cancel}
            >
              ×
            </button>
            <DictationWave key="dict-wave" dictation={dictation} />
          </>
        ) : (
          <>
            {props.lead}
            {props.options}
            {props.hint === undefined ? (
              <span class="ws-sp" />
            ) : (
              <span class="ws-hint" {...(props.hintId === undefined ? {} : { id: props.hintId })}>
                {props.hint}
              </span>
            )}
            {props.tools}
          </>
        )}
        <DictationButton
          key="dict"
          id={`${props.id}-dictate`}
          dictation={dictation}
          {...(props.disabled === undefined ? {} : { disabled: props.disabled })}
        />
        <button
          key="send"
          type="button"
          id={props.sendId}
          class="ws-send"
          aria-label={recording ? "Send now" : (props.sendLabel ?? "Send")}
          title={recording ? "Stop dictation and send" : (props.sendTitle ?? SEND_KEYS)}
          disabled={dictation.working || (!props.canSend && !recording)}
          onClick={send}
        >
          ↑
        </button>
      </div>
    </div>
  );
}

/** The picked row of the `/` menu in full, beside the list: the list shows names only. */
function SkillDetail(props: { row: SkillMenuRow | undefined; groups: readonly SkillMenuGroup[] }) {
  const row = props.row;
  if (row === undefined) return null;
  if (row.kind === "more") {
    const group = props.groups.find((g) => g.key === row.group);
    return (
      <div class="ws-skilldetail" aria-live="polite">
        <div class="ws-skilldetail-more">
          {row.count} more in {group?.label ?? row.group}
        </div>
      </div>
    );
  }
  const skill = row.skill;
  const source =
    skill.source === "plugin"
      ? `Plugin ${skill.plugin ?? ""}`.trim()
      : skill.source === "project"
        ? "Project"
        : skill.source === "node"
          ? "Node"
          : "Kodel";
  return (
    <div class="ws-skilldetail" aria-live="polite">
      <div class="ws-skilldetail-name">
        /{skill.agent_name}
        {skill.args === undefined ? null : <span class="ws-skillargs"> {skill.args}</span>}
      </div>
      {skill.title === undefined ? null : <div class="ws-skilldetail-title">{skill.title}</div>}
      <div class="ws-skilldetail-desc">{skill.description}</div>
      <div class="ws-skilldetail-meta">
        <span>{source}</span>
        <span>{skill.roles.join(", ")}</span>
        {skill.explicit === true ? <span>/ only</span> : null}
      </div>
    </div>
  );
}
