/** @jsxImportSource preact */
/**
 * Feedback to the kodel developers (`docs/feedback.md`): the panel with the person's requests, the dialog of one, the
 * form of a new one and the drafts agents left, and the card of a draft in a manager's conversation. An agent never
 * sends: Send is the person's, here or in the card.
 */
import type {
  FeedbackDialogView,
  FeedbackDraftView,
  FeedbackListView,
  FeedbackMessageView,
} from "@kodel-ai/node-client";
import type { CardSnapshot } from "@kodel-ai/pipeline-core/cards";
import type { ComponentChildren } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { collectFiles, type TransferLike } from "./attachments-model";
import { whenText } from "./board-model";
import type { CardProps } from "./cards";
import { ClientContext, useClient, usePlatform } from "./context";
import {
  addFeedbackFiles,
  FEEDBACK_ACCEPT,
  FEEDBACK_TYPE_WORDS,
  type FeedbackKind,
  feedbackCount,
  PRIVACY_URL,
  statusWords,
} from "./feedback-model";
import { sizeWords } from "./where-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const when = (iso: string) => whenText(Date.parse(iso));

type View =
  | { at: "list" }
  | { at: "request"; id: string }
  | { at: "form"; draft?: FeedbackDraftView };

/** Files whose upload failed after their text had gone, and the message they belong to. */
interface Unsent {
  files: File[];
  message?: string;
  reason: string;
}

/** What was typed and picked for one target and not sent: a new request, a draft, or the reply to a request. */
interface Held {
  text: string;
  files: File[];
  type: FeedbackKind;
}
const NOTHING: Held = { text: "", files: [], type: "bug" };

/** Opens the panel (`workspace.tsx` listens), at a draft's form when one is given. */
export const FEEDBACK_WINDOW_EVENT = "kodel:feedback-window";
let wanted: View | undefined;
export function openFeedback(draft?: FeedbackDraftView) {
  wanted = draft === undefined ? { at: "list" } : { at: "form", draft };
  window.dispatchEvent(new CustomEvent(FEEDBACK_WINDOW_EVENT));
}

/** Something was sent, read or discarded: the count, the list and the cards read again. */
const CHANGED_EVENT = "kodel:feedback-changed";
const changed = () => window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
function useChanged(read: () => void, key: unknown) {
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    const onChanged = () => latest.current();
    onChanged();
    window.addEventListener(CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CHANGED_EVENT, onChanged);
  }, [key]);
}

/** The button at the foot of the left column; none on a node that sends no feedback. `on`: read again when it changes. */
export function FeedbackButton(props: { on: string }) {
  // The left column is drawn before there is a client.
  const api = useContext(ClientContext);
  const [count, setCount] = useState<number | undefined>(undefined);
  useChanged(
    () => {
      if (api === undefined) setCount(undefined);
      else
        api
          .feedback()
          .then((list) => setCount(feedbackCount(list)))
          .catch(() => setCount(undefined));
    },
    `${api === undefined}|${props.on}`,
  );
  if (count === undefined) return null;
  return (
    <button
      type="button"
      class="ws-navlink fb-open"
      id="ws-feedback"
      onClick={() => openFeedback()}
    >
      <span class="ws-lbl">Feedback</span>
      {count > 0 ? <span class="ws-count">{count}</span> : null}
    </button>
  );
}

function Badge(props: { status: string }) {
  const words = statusWords(props.status);
  return <span class={`fb-badge t-${words.tone}`}>{words.text}</span>;
}

/** What goes with a message besides its text, and where that is written down. */
function SentInfo(props: { sends: string[] }) {
  return (
    <span class="fb-info">
      <button type="button" class="ws-info" aria-label="What is sent" aria-describedby="fb-sent">
        i
      </button>
      <span class="fb-tip" id="fb-sent" role="tooltip">
        {props.sends.length > 0 ? `Sent with it: ${props.sends.join(" · ")}. ` : ""}
        Leave out personal data, secrets and private code.{" "}
        <a href={PRIVACY_URL} target="_blank" rel="noreferrer">
          Privacy policy
        </a>
      </span>
    </span>
  );
}

function FileChip(props: { name: string; size: number; onRemove?: () => void }) {
  return (
    <span class="ws-fchip">
      <span class="ws-fchip-ico" aria-hidden="true">
        {/\.(png|jpe?g|webp|gif)$/i.test(props.name) ? "▣" : "▤"}
      </span>
      <span class="ws-fchip-main">
        <span class="ws-fchip-name" title={props.name}>
          {props.name}
        </span>
        <span class="ws-fchip-meta">{sizeWords(props.size)}</span>
      </span>
      {props.onRemove ? (
        <button
          type="button"
          class="ws-fchip-btn"
          aria-label={`Remove ${props.name}`}
          onClick={props.onRemove}
        >
          ×
        </button>
      ) : null}
    </span>
  );
}

/**
 * A text with files and Send: the form's and the reply's. Files are attached with the button, from the clipboard or
 * by dropping them on it; they go out after the text, so a file that fails never costs the person their words.
 */
function Compose(props: {
  label: string;
  placeholder: string;
  rows: number;
  held: Held;
  onHeld: (change: Partial<Held>) => void;
  /** A message is on its way: nothing is changed or sent until it ends. */
  busy: boolean;
  sends: string[];
  onSend: () => Promise<void>;
  children?: ComponentChildren;
}) {
  const platform = usePlatform();
  const { busy } = props;
  const { files, text } = props.held;
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [over, setOver] = useState(false);
  const pick = useRef<HTMLInputElement>(null);
  const takes = platform.fileUpload !== false;
  const add = (picked: File[]) => {
    const next = addFeedbackFiles(files, picked);
    props.onHeld({ files: next.files });
    setProblem(next.problem);
  };
  const take = (e: Event, from: DataTransfer | null) => {
    const found = collectFiles(from as TransferLike | null).files.map((f) => f.file);
    if (!takes || busy || found.length === 0) return;
    e.preventDefault();
    add(found);
  };
  const send = async () => {
    setProblem(undefined);
    try {
      await props.onSend();
    } catch (e) {
      setProblem(messageOf(e));
    }
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a place to drop files; Attach does the same with the keyboard
    <div
      class={`fb-compose${over ? " over" : ""}`}
      onDragOver={(e) => {
        if (!takes) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        take(e, e.dataTransfer);
      }}
    >
      {props.children}
      <label class="fb-field">
        <span>{props.label}</span>
        <textarea
          class="ws-ap-input"
          rows={props.rows}
          maxLength={8000}
          placeholder={props.placeholder}
          value={text}
          disabled={busy}
          onInput={(e) => props.onHeld({ text: e.currentTarget.value })}
          onPaste={(e) => take(e, e.clipboardData)}
        />
      </label>
      {files.length > 0 ? (
        <div class="ws-chips">
          {files.map((f, i) => (
            <FileChip
              key={`${i}-${f.name}`}
              name={f.name}
              size={f.size}
              {...(busy
                ? {}
                : { onRemove: () => props.onHeld({ files: files.filter((x) => x !== f) }) })}
            />
          ))}
        </div>
      ) : null}
      {problem ? (
        <div class="fb-problem" role="alert">
          {problem}
        </div>
      ) : null}
      <div class="fb-acts">
        {takes ? (
          <>
            <button
              type="button"
              class="ws-btn"
              disabled={busy}
              onClick={() => pick.current?.click()}
            >
              Attach
            </button>
            <input
              ref={pick}
              type="file"
              multiple
              hidden
              accept={FEEDBACK_ACCEPT}
              onChange={(e) => {
                add([...(e.currentTarget.files ?? [])]);
                e.currentTarget.value = "";
              }}
            />
          </>
        ) : null}
        <span class="ws-sp" />
        <SentInfo sends={props.sends} />
        <button
          type="button"
          class="ws-btn primary"
          disabled={busy || text.trim() === ""}
          title={text.trim() === "" ? "Write a message first" : undefined}
          onClick={() => void send()}
        >
          {busy ? "Sending…" : "Send"}
        </button>
      </div>
    </div>
  );
}

/** Uploads the files of a message one by one; those that failed, with the last reason. */
async function sendFiles(
  api: ReturnType<typeof useClient>,
  id: string,
  files: File[],
  message?: string,
): Promise<Unsent | undefined> {
  const failed: File[] = [];
  let reason = "";
  for (const f of files) {
    try {
      await api.attachFeedback(id, f, f.name, message);
    } catch (e) {
      failed.push(f);
      reason = messageOf(e);
    }
  }
  if (failed.length === 0) return undefined;
  return { files: failed, reason, ...(message === undefined ? {} : { message }) };
}

function Head(props: {
  onBack?: () => void;
  busy?: boolean;
  title: string;
  children?: ComponentChildren;
}) {
  return (
    <div class="fb-head">
      {props.onBack ? (
        <button type="button" class="ws-btn" disabled={props.busy === true} onClick={props.onBack}>
          ‹ Requests
        </button>
      ) : null}
      <strong title={props.title}>{props.title}</strong>
      <span class="ws-sp" />
      {props.children}
    </div>
  );
}

export function FeedbackPanel() {
  const api = useClient();
  const [view, setView] = useState<View>(() => wanted ?? { at: "list" });
  const [list, setList] = useState<FeedbackListView | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  /** What was typed and not sent stays while the panel is open, whatever is looked at meanwhile. */
  const [held, setHeld] = useState<Record<string, Held>>({});
  const [unsent, setUnsent] = useState<Record<string, Unsent[]>>({});
  const [sending, setSending] = useState(false);
  const heldFor = (key: string, draft?: FeedbackDraftView): Held =>
    held[key] ??
    (draft === undefined ? NOTHING : { text: draft.message, files: [], type: draft.type });
  const hold = (key: string, next: Held | undefined) =>
    setHeld(({ [key]: _was, ...rest }) => (next === undefined ? rest : { ...rest, [key]: next }));
  useEffect(() => {
    const onOpen = () => {
      if (wanted !== undefined && !sending) setView(wanted);
      wanted = undefined;
    };
    wanted = undefined;
    window.addEventListener(FEEDBACK_WINDOW_EVENT, onOpen);
    return () => window.removeEventListener(FEEDBACK_WINDOW_EVENT, onOpen);
  });
  const read = (look: boolean) =>
    api.feedback(look).then(
      (l) => {
        // Only a look says whether kodel.ai was reached.
        setList((was) => (look ? l : { ...l, reached: was?.reached ?? true }));
        setProblem(undefined);
      },
      (e) => setProblem(messageOf(e)),
    );
  // What the node knows at once, then with the news of kodel.ai.
  useEffect(() => {
    void read(true).then(changed);
  }, []);
  useChanged(() => void read(false), "panel");

  /** Sends files of a message; those that fail wait for "Try again" with what else waits for the request. */
  const upload = async (id: string, files: File[], message?: string) => {
    const failed = await sendFiles(api, id, files, message);
    if (failed !== undefined) setUnsent((all) => ({ ...all, [id]: [...(all[id] ?? []), failed] }));
  };
  const whileSending = async (what: () => Promise<void>) => {
    setSending(true);
    try {
      await what();
    } finally {
      setSending(false);
    }
  };

  if (view.at === "request") {
    const { id } = view;
    const mine = heldFor(id);
    return (
      <Request
        key={id}
        id={id}
        held={mine}
        onHeld={(change) => hold(id, { ...mine, ...change })}
        unsent={unsent[id] ?? []}
        sending={sending}
        onReply={() =>
          whileSending(async () => {
            const message = await api.replyFeedback(id, mine.text);
            hold(id, undefined);
            await upload(id, mine.files, message);
          })
        }
        onRetry={() =>
          whileSending(async () => {
            const again = unsent[id] ?? [];
            setUnsent(({ [id]: _was, ...rest }) => rest);
            for (const u of again) await upload(id, u.files, u.message);
          })
        }
        onBack={() => setView({ at: "list" })}
      />
    );
  }
  if (view.at === "form") {
    const { draft } = view;
    const key = draft?.id ?? "new";
    const mine = heldFor(key, draft);
    const send = () =>
      whileSending(async () => {
        const request = await api.sendFeedback({
          type: mine.type,
          message: mine.text,
          ...(draft === undefined ? {} : { draft: draft.id }),
        });
        hold(key, undefined);
        await upload(request.id, mine.files);
        setView({ at: "request", id: request.id });
        changed();
      });
    return (
      <div class="fb">
        <Head
          title={draft === undefined ? "New request" : "Draft"}
          busy={sending}
          onBack={() => setView({ at: "list" })}
        />
        <div class="fb-body fb-pad">
          <Compose
            key={key}
            label="Message"
            placeholder="What happened, what you expected, how to repeat it"
            rows={9}
            held={mine}
            onHeld={(change) => hold(key, { ...mine, ...change })}
            busy={sending}
            sends={list?.sends ?? []}
            onSend={send}
          >
            <div class="fb-field">
              <span id="fb-type">Type</span>
              <fieldset class="ws-seg" aria-labelledby="fb-type" disabled={sending}>
                {(Object.keys(FEEDBACK_TYPE_WORDS) as FeedbackKind[]).map((k) => (
                  <button
                    type="button"
                    key={k}
                    aria-pressed={mine.type === k}
                    onClick={() => hold(key, { ...mine, type: k })}
                  >
                    {FEEDBACK_TYPE_WORDS[k]}
                  </button>
                ))}
              </fieldset>
            </div>
          </Compose>
        </div>
      </div>
    );
  }
  const nothing = list !== undefined && list.drafts.length + list.requests.length === 0;
  const fresh = () => setView({ at: "form" });
  return (
    <div class="fb">
      <Head title="My requests">
        {nothing ? null : (
          <button type="button" class="ws-btn primary" onClick={fresh}>
            New request
          </button>
        )}
      </Head>
      {problem ? (
        <div class="fb-problem fb-note" role="alert">
          {problem}
        </div>
      ) : list?.reached === false ? (
        <div class="fb-note" role="status">
          Could not reach kodel.ai. New replies may be missing.
        </div>
      ) : null}
      <div class="fb-body">
        {nothing ? (
          <div class="fb-empty">
            <p>Report a bug or share an idea. The kodel developers answer here.</p>
            <button type="button" class="ws-btn primary" onClick={fresh}>
              New request
            </button>
          </div>
        ) : null}
        {list?.drafts.map((d) => (
          <Draft
            key={d.id}
            draft={d}
            sends={list.sends}
            onEdit={() => setView({ at: "form", draft: d })}
          />
        ))}
        {list?.requests.map((r) => (
          <button
            type="button"
            key={r.id}
            class={`fb-row${r.unread > 0 ? " new" : ""}`}
            onClick={() => setView({ at: "request", id: r.id })}
          >
            <span class="fb-title">{r.title}</span>
            <Badge status={r.status} />
            <span class="fb-meta">
              {FEEDBACK_TYPE_WORDS[r.type]} · {when(r.sent_at)}
              {r.unread > 0 ? <b> · New reply</b> : null}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

const BY_WORDS = { manager: "Manager", worker: "Worker" } as const;

/** Send and Discard of an agent's draft, wherever it is shown. */
function useDraft(id: string, words: { type: FeedbackKind; message: string }) {
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const act = (what: () => Promise<unknown>) => async (): Promise<boolean> => {
    setBusy(true);
    setProblem(undefined);
    try {
      await what();
      changed();
      return true;
    } catch (e) {
      setProblem(messageOf(e));
      // It may have been decided in another window.
      changed();
      return false;
    } finally {
      setBusy(false);
    }
  };
  return {
    busy,
    problem,
    send: act(() => api.sendFeedback({ type: words.type, message: words.message, draft: id })),
    discard: act(() => api.discardFeedbackDraft(id)),
  };
}

function DraftActs(props: {
  draft: ReturnType<typeof useDraft>;
  sends: string[];
  onEdit: () => void;
  onSent?: () => void;
  onDiscarded?: () => void;
}) {
  const { draft } = props;
  return (
    <>
      {draft.problem ? (
        <div class="fb-problem" role="alert">
          {draft.problem}
        </div>
      ) : null}
      <div class="fb-acts">
        <button
          type="button"
          class="ws-btn"
          disabled={draft.busy}
          onClick={() => void draft.discard().then((ok) => ok && props.onDiscarded?.())}
        >
          Discard
        </button>
        <span class="ws-sp" />
        <button type="button" class="ws-btn" disabled={draft.busy} onClick={props.onEdit}>
          Edit
        </button>
        <SentInfo sends={props.sends} />
        <button
          type="button"
          class="ws-btn primary"
          disabled={draft.busy}
          onClick={() => void draft.send().then((ok) => ok && props.onSent?.())}
        >
          {draft.busy ? "Sending…" : "Send"}
        </button>
      </div>
    </>
  );
}

function Draft(props: { draft: FeedbackDraftView; sends: string[]; onEdit: () => void }) {
  const { draft: d } = props;
  return (
    <div class="fb-draft" data-draft={d.id}>
      <div class="fb-meta">
        <span>
          {FEEDBACK_TYPE_WORDS[d.type]} · {BY_WORDS[d.by.role]}
          {d.by.run ? ` · run ${d.by.run}` : ""} · {when(d.created_at)}
        </span>
        <span class="ws-sp" />
        <span class="fb-badge t-wait">Draft</span>
      </div>
      <div class="fb-words">{d.message}</div>
      <DraftActs draft={useDraft(d.id, d)} sends={props.sends} onEdit={props.onEdit} />
    </div>
  );
}

function Message(props: { message: FeedbackMessageView }) {
  const { message: m } = props;
  return (
    <div class={`fb-msg ${m.author}`}>
      <div class="fb-meta">
        <b>{m.author === "user" ? "You" : "Kodel developer"}</b> {when(m.created_at)}
      </div>
      <div class="fb-words">{m.text}</div>
      {m.files.length > 0 ? (
        <div class="ws-chips">
          {m.files.map((f) => (
            <FileChip key={f.id} name={f.name} size={f.size} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Request(props: {
  id: string;
  held: Held;
  onHeld: (change: Partial<Held>) => void;
  unsent: Unsent[];
  sending: boolean;
  onReply: () => Promise<void>;
  onRetry: () => Promise<void>;
  onBack: () => void;
}) {
  const api = useClient();
  const [dialog, setDialog] = useState<FeedbackDialogView | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [asking, setAsking] = useState(false);
  const [removing, setBusy] = useState(false);
  const busy = removing || props.sending;
  const read = () =>
    api.feedbackDialog(props.id).then(
      (d) => {
        setDialog(d);
        setProblem(undefined);
        changed();
      },
      (e) => setProblem(messageOf(e)),
    );
  useEffect(() => {
    void read();
  }, []);
  const remove = async () => {
    setBusy(true);
    try {
      await api.deleteFeedback(props.id);
      props.onBack();
      changed();
    } catch (e) {
      setProblem(messageOf(e));
      setBusy(false);
      setAsking(false);
    }
  };
  return (
    <div class="fb">
      <Head title={dialog?.title ?? "Request"} busy={busy} onBack={props.onBack}>
        {dialog ? <Badge status={dialog.status} /> : null}
        <button type="button" class="ws-btn" disabled={busy} onClick={() => setAsking(true)}>
          Delete
        </button>
      </Head>
      {asking ? (
        <div class="fb-note fb-ask" role="alertdialog" aria-label="Delete this request?">
          <span>Delete it with its replies and files, here and at kodel.ai?</span>
          <span class="ws-sp" />
          <button type="button" class="ws-btn" disabled={busy} onClick={() => setAsking(false)}>
            Cancel
          </button>
          <button type="button" class="ws-btn danger" disabled={busy} onClick={() => void remove()}>
            Delete
          </button>
        </div>
      ) : null}
      {problem ? (
        <div class="fb-problem fb-note fb-ask" role="alert">
          <span>{problem}</span>
          <span class="ws-sp" />
          <button type="button" class="ws-btn" onClick={() => void read()}>
            Try again
          </button>
        </div>
      ) : null}
      {props.unsent.length > 0 ? (
        <div class="fb-problem fb-note fb-ask" role="alert">
          <span>
            Not sent: {props.unsent.flatMap((u) => u.files.map((f) => f.name)).join(", ")}.{" "}
            {props.unsent.at(-1)?.reason}
          </span>
          <span class="ws-sp" />
          <button
            type="button"
            class="ws-btn"
            disabled={busy}
            onClick={() => void props.onRetry().then(read)}
          >
            Try again
          </button>
        </div>
      ) : null}
      <div class="fb-body fb-pad" aria-busy={dialog === undefined && problem === undefined}>
        {dialog?.messages.map((m, i) => (
          <Message key={`${i}-${m.created_at}`} message={m} />
        ))}
      </div>
      {dialog ? (
        <div class="fb-reply">
          <Compose
            label="Reply"
            placeholder=""
            rows={3}
            held={props.held}
            onHeld={props.onHeld}
            busy={busy}
            sends={[]}
            onSend={async () => {
              await props.onReply();
              await read();
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

/** `ui://kodel/feedback-draft`: feedback the manager drafted, in its conversation. */
export function FeedbackDraftCard(props: CardProps) {
  const api = useClient();
  const snap = props.show.snapshot as CardSnapshot<"show_feedback_draft">;
  /** Whether it still waits: unknown while asked, and when the node cannot say. */
  const [waits, setWaits] = useState<boolean | undefined>(undefined);
  const [outcome, setOutcome] = useState<"Sent" | "Discarded" | undefined>(undefined);
  const draft = useDraft(snap.id, snap);
  const [sends, setSends] = useState<string[]>([]);
  useChanged(() => {
    api.feedback().then(
      (l) => {
        setSends(l.sends);
        setWaits(l.drafts.some((d) => d.id === snap.id));
      },
      () => setWaits(undefined),
    );
  }, snap.id);
  return (
    <section
      class={`uc fb-card ${waits === false ? "decided" : "waiting"}`}
      data-ui={props.show.uri}
      data-draft={snap.id}
    >
      <div class="uc-gate">
        <div class="uc-gtop">
          <span>Feedback draft</span>
          <b>{FEEDBACK_TYPE_WORDS[snap.type]}</b>
          {waits === false ? <span class="uc-done">{outcome ?? "Sent or discarded"}</span> : null}
        </div>
        <div class="uc-words uc-pwords">{snap.message}</div>
        {waits === false ? (
          <div class="uc-acts">
            <span class="ws-sp" />
            <button type="button" class="ws-btn" onClick={() => openFeedback()}>
              Open Feedback
            </button>
          </div>
        ) : (
          <DraftActs
            draft={draft}
            sends={sends}
            onEdit={() =>
              openFeedback({
                id: snap.id,
                type: snap.type,
                message: snap.message,
                by: { role: snap.by },
                created_at: snap.created_at,
              })
            }
            onSent={() => setOutcome("Sent")}
            onDiscarded={() => setOutcome("Discarded")}
          />
        )}
      </div>
    </section>
  );
}
