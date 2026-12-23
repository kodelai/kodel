/** @jsxImportSource preact */
/**
 * The field a person writes to an agent in, one for every place that has one: the start of a session, a session of a
 * manager or a worker, the run's feed. What it holds and what a send does stay with the place (its draft, its call);
 * the box, its height, the keys and the send button are the same everywhere.
 */
import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { DictationButton, DictationWave, useDictation } from "./dictation";
import { PLAIN_TEXT, SEND_KEYS, sendOnEnter, useAutoGrow } from "./prompt";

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
        onKeyDown={sendOnEnter(send)}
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
