/** @jsxImportSource preact */
/**
 * The files of a message in the composer of a chat (`docs/attachments.md`): paste, drop and `+` → "Add files or
 * photos" make chips; each chip shows its state and can be taken away; the message goes when all are ready. The
 * rules (names, limits, when a message may go) are in `attachments-model.ts`; this does the reading, the shrinking
 * of an image and the upload, and tells the model what happened.
 */

import type { ChatFileView, UploadOptions } from "@kodel-ai/node-client";
import { CLAUDE_IMAGE_FIT } from "@kodel-ai/pipeline-core";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  type Chip,
  chipsAdd,
  chipsFromWaiting,
  chipsRemove,
  chipsUpdate,
  chipsUploaded,
  collectFiles,
  fitLimits,
  sendBlocked,
  type TransferLike,
} from "./attachments-model";
import type { PersonFile } from "./chat-model";
import { prepareImage } from "./image-fit";

/** What a chat needs of the node to carry files: the three calls of one session. */
export interface AttachOps {
  upload(file: Blob, name: string, opts: UploadOptions): Promise<ChatFileView>;
  list(): Promise<ChatFileView[]>;
  remove(id: string): Promise<unknown>;
  /** A picture the chat was given, from the node's original (kept 7 days after it was sent). */
  image?(id: string): Promise<Blob>;
}

const sizeText = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

export function useAttachments(ops: AttachOps | undefined, enabled: boolean, session: string) {
  const [chips, setChips] = useState<Chip[]>([]);
  const [notice, setNotice] = useState<string | undefined>();
  // The chips as the async work sees them: a chip taken away while its upload runs must be noticed at the end of it.
  const live = useRef<Chip[]>([]);
  live.current = chips;
  const set = (next: Chip[]) => {
    live.current = next;
    setChips(next);
  };
  const files = useRef(new Map<string, File>());
  const stops = useRef(new Map<string, AbortController>());

  // A window that was reloaded takes back what the node still holds for this session.
  useEffect(() => {
    set([]);
    setNotice(undefined);
    if (ops === undefined || !enabled) return;
    let gone = false;
    ops
      .list()
      .then((waiting) => {
        if (!gone && waiting.length > 0) set(chipsFromWaiting(waiting));
      })
      .catch(() => undefined);
    return () => {
      gone = true;
      for (const stop of stops.current.values()) stop.abort();
      stops.current.clear();
    };
  }, [session, enabled]);

  const upload = async (chip: Chip, file: File, prepared?: Blob): Promise<void> => {
    if (ops === undefined) return;
    const stop = new AbortController();
    stops.current.set(chip.key, stop);
    set(chipsUpdate(live.current, chip.key, { state: "uploading", progress: 0 }));
    try {
      const att = await ops.upload(prepared ?? file, chip.name, {
        signal: stop.signal,
        onProgress: (share) => {
          if (live.current.some((c) => c.key === chip.key)) {
            set(chipsUpdate(live.current, chip.key, { progress: share }));
          }
        },
      });
      const done = chipsUploaded(live.current, chip.key, att);
      set(done.chips);
      // The person took the chip away as the upload ended: the node holds a file nobody will send.
      if (done.orphan !== undefined) void ops.remove(done.orphan).catch(() => undefined);
    } catch (e) {
      if (stop.signal.aborted) return;
      set(
        chipsUpdate(live.current, chip.key, {
          state: "error",
          error: e instanceof Error ? e.message : String(e),
        }),
      );
    } finally {
      stops.current.delete(chip.key);
    }
  };

  const process = async (chip: Chip, file: File): Promise<void> => {
    files.current.set(chip.key, file);
    let prepared: Blob | undefined;
    if (chip.kind === "image") {
      try {
        const made = await prepareImage(file, fitLimits(CLAUDE_IMAGE_FIT));
        prepared = made.blob;
        if (live.current.some((c) => c.key === chip.key)) {
          set(
            chipsUpdate(live.current, chip.key, {
              ...(made.preview === undefined ? {} : { preview: made.preview }),
              size: made.blob.size,
            }),
          );
        }
      } catch {
        // an image that cannot be prepared is sent as it is
      }
    }
    if (!live.current.some((c) => c.key === chip.key)) return;
    await upload(chip, file, prepared);
  };

  const add = (list: File[], folders = 0) => {
    if (ops === undefined || !enabled) {
      if (list.length + folders > 0) setNotice("This session takes no attached files.");
      return;
    }
    const result = chipsAdd(
      live.current,
      list.map((f) => ({ name: f.name, size: f.size, mime: f.type })),
    );
    // Each added chip is the file at its place in `list`; a refused file has none.
    const refused = [...result.refused];
    if (folders > 0) refused.push("a folder cannot be attached");
    setNotice(refused.length === 0 ? undefined : refused.join(" · "));
    set(result.chips);
    for (const { chip, index } of result.added) {
      const file = list[index];
      if (file !== undefined) void process(chip, file);
    }
  };

  const remove = (key: string) => {
    stops.current.get(key)?.abort();
    const chip = live.current.find((c) => c.key === key);
    files.current.delete(key);
    set(chipsRemove(live.current, key));
    if (chip?.id !== undefined && ops !== undefined)
      void ops.remove(chip.id).catch(() => undefined);
  };

  const retry = (key: string) => {
    const chip = live.current.find((c) => c.key === key);
    const file = files.current.get(key);
    if (chip === undefined || file === undefined) {
      remove(key);
      return;
    }
    set(chipsUpdate(live.current, key, { state: "preparing", error: "" }));
    void process({ ...chip, state: "preparing" }, file);
  };

  /** After a send: the files are the agent's now. */
  const clear = (sent?: readonly string[]) => {
    // Only the chips that went with the message: one added while it was being sent belongs to the next.
    const left = sent === undefined ? [] : live.current.filter((c) => !sent.includes(c.key));
    for (const key of sent ?? [...files.current.keys()]) files.current.delete(key);
    set(left);
    setNotice(undefined);
  };

  return {
    chips,
    notice,
    setNotice,
    add,
    remove,
    retry,
    clear,
    blocked: sendBlocked(chips),
    /** The `onPaste` of the field: a file in the clipboard is attached; text pastes as it did. */
    onPaste: (e: ClipboardEvent) => {
      const found = collectFiles(e.clipboardData as TransferLike | null);
      if (found.files.length === 0 && found.folders === 0) return;
      // A range copied from a sheet or a page carries text and HTML besides its picture: the words are what the person
      // meant. A file copied in a file manager, or an image, carries no HTML: that is a file, whatever text goes with it.
      const data = e.clipboardData;
      if ((data?.getData("text/plain") ?? "") !== "" && (data?.getData("text/html") ?? "") !== "") {
        return;
      }
      e.preventDefault();
      add(
        found.files.map((f) => f.file),
        found.folders,
      );
    },
    onDrop: (e: DragEvent) => {
      const found = collectFiles(e.dataTransfer as TransferLike | null);
      if (found.files.length === 0 && found.folders === 0) return;
      e.preventDefault();
      add(
        found.files.map((f) => f.file),
        found.folders,
      );
    },
  };
}

export type Attachments = ReturnType<typeof useAttachments>;

/** The row of chips above the field. */
export function ChipRow(props: { attach: Attachments; pre: string }) {
  const { attach } = props;
  if (attach.chips.length === 0 && attach.notice === undefined) return null;
  return (
    <div class="ws-chips" id={`${props.pre}-chips`}>
      {attach.chips.map((c) => (
        <div key={c.key} class={`ws-fchip st-${c.state}`} data-state={c.state}>
          {c.preview !== undefined ? (
            <img class="ws-fchip-img" src={c.preview} alt="" />
          ) : (
            <span class="ws-fchip-ico" aria-hidden="true">
              {c.kind === "image" ? "▣" : "▤"}
            </span>
          )}
          <span class="ws-fchip-main">
            <span class="ws-fchip-name" title={c.name}>
              {c.name}
            </span>
            <span class="ws-fchip-meta">
              {c.state === "preparing"
                ? "Preparing…"
                : c.state === "uploading"
                  ? c.progress !== undefined && c.progress > 0
                    ? `Uploading ${Math.round(c.progress * 100)}%`
                    : "Uploading…"
                  : c.state === "error"
                    ? (c.error ?? "Failed")
                    : sizeText(c.size)}
            </span>
          </span>
          {c.state === "uploading" && c.progress !== undefined && c.progress > 0 ? (
            <span class="ws-fchip-bar" aria-hidden="true">
              <i style={{ width: `${Math.round(c.progress * 100)}%` }} />
            </span>
          ) : null}
          {c.state === "error" ? (
            <button type="button" class="ws-fchip-btn" onClick={() => attach.retry(c.key)}>
              Retry
            </button>
          ) : null}
          <button
            type="button"
            class="ws-fchip-x"
            aria-label={`Remove ${c.name}`}
            title={c.state === "uploading" ? "Cancel the upload" : "Remove"}
            onClick={() => attach.remove(c.key)}
          >
            ×
          </button>
        </div>
      ))}
      {attach.notice === undefined ? null : <p class="ws-bad ws-chips-note">{attach.notice}</p>}
    </div>
  );
}

/** The `+` of the composer: one entry, "Add files or photos", which opens the system's chooser. */
export function AttachButton(props: { attach: Attachments; pre: string; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const menu = useMemo(() => `${props.pre}-plus-menu`, [props.pre]);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("click", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <span class="ws-plus">
      <button
        type="button"
        id={`${props.pre}-plus`}
        class="ws-plus-btn"
        aria-label="Attach"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menu}
        title="Attach files"
        disabled={props.disabled}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
      >
        +
      </button>
      {open ? (
        <div class="ws-plus-menu" id={menu} role="menu">
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              input.current?.click();
            }}
          >
            Add files or photos
          </button>
        </div>
      ) : null}
      <input
        ref={input}
        type="file"
        multiple
        hidden
        id={`${props.pre}-file`}
        onChange={(e) => {
          const el = e.target as HTMLInputElement;
          props.attach.add(Array.from(el.files ?? []));
          el.value = "";
        }}
      />
    </span>
  );
}

// ── the files of a message that was sent ────────────────────────────────────

/** The pictures read this visit, by the chat's call and the file's id: a feed drawn again does not ask the node again. */
const pictures = new Map<string, Promise<string | undefined>>();
const PICTURES_KEPT = 200;

/** A data URL (the window's policy allows `data:` pictures, not `blob:`). */
const dataUrlOf = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

function usePicture(
  load: ((id: string) => Promise<Blob>) | undefined,
  scope: string,
  id: string,
): string | undefined | null {
  const [url, setUrl] = useState<string | undefined | null>(null);
  useEffect(() => {
    if (load === undefined) {
      setUrl(undefined);
      return;
    }
    const key = `${scope}:${id}`;
    let found = pictures.get(key);
    if (found === undefined) {
      // a picture that could not be read is asked again when the message is drawn anew, not on every render
      found = load(id)
        .then(dataUrlOf)
        .catch(() => {
          pictures.delete(key);
          return undefined;
        });
      if (pictures.size >= PICTURES_KEPT) pictures.delete(pictures.keys().next().value as string);
      pictures.set(key, found);
    }
    let live = true;
    void found.then((value) => {
      if (live) setUrl(value);
    });
    return () => {
      live = false;
    };
  }, [load, scope, id]);
  return url;
}

/** A picture at full size over the window: a click anywhere, Escape or the cross closes it. */
function Viewer(props: { url: string; name: string; onClose: () => void }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [props.onClose]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it, from the listener above
    // biome-ignore lint/a11y/noStaticElementInteractions: a click anywhere closes the picture
    <div
      class="ws-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={props.name}
      onClick={props.onClose}
    >
      <button type="button" class="ws-viewer-x" aria-label="Close" onClick={props.onClose}>
        ×
      </button>
      <img class="ws-viewer-img" src={props.url} alt={props.name} />
      <div class="ws-viewer-name">{props.name}</div>
    </div>
  );
}

function SentPicture(props: {
  file: PersonFile;
  load: ((id: string) => Promise<Blob>) | undefined;
  scope: string;
  onOpen: (url: string, name: string) => void;
}) {
  const url = usePicture(props.load, props.scope, props.file.id);
  if (url === null) return <span class="ws-sent-img ws-sent-wait" title={props.file.name} />;
  if (url === undefined) return <SentName file={props.file} gone />;
  return (
    <button
      type="button"
      class="ws-sent-img"
      title={props.file.name}
      aria-label={`Open ${props.file.name}`}
      onClick={() => props.onOpen(url, props.file.name)}
    >
      <img src={url} alt={props.file.name} />
    </button>
  );
}

function SentName(props: { file: PersonFile; gone?: boolean }) {
  return (
    <span
      class="ws-fchip ws-sent-file"
      title={props.gone === true ? `${props.file.name}: no longer kept` : props.file.name}
    >
      <span class="ws-fchip-ico" aria-hidden="true">
        {props.file.kind === "image" ? "▧" : "▤"}
      </span>
      <span class="ws-fchip-name">{props.file.name}</span>
    </span>
  );
}

/**
 * The files of a message the person sent: a picture as a thumbnail that opens at full size, any other file (and a
 * picture the node no longer keeps) by its name.
 */
export function SentFiles(props: {
  files: readonly PersonFile[];
  load: ((id: string) => Promise<Blob>) | undefined;
  /** Whose chat this is: the cache of pictures is kept apart per chat. */
  scope: string;
}) {
  const [open, setOpen] = useState<{ url: string; name: string } | undefined>(undefined);
  return (
    <div class="ws-sent">
      {props.files.map((file) =>
        file.kind === "image" ? (
          <SentPicture
            key={file.id}
            file={file}
            load={props.load}
            scope={props.scope}
            onOpen={(url, name) => setOpen({ url, name })}
          />
        ) : (
          <SentName key={file.id} file={file} />
        ),
      )}
      {open === undefined ? null : (
        <Viewer url={open.url} name={open.name} onClose={() => setOpen(undefined)} />
      )}
    </div>
  );
}
