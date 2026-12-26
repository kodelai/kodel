/** @jsxImportSource preact */
/**
 * A file an automation's start left, in the centre: read here when it is a text, a picture or a video, else saved. It
 * is asked for in pieces: an answer of a node through the desktop app has a limit, a file has none.
 */
import type { ArtifactView, NodeClient } from "@kodel-ai/node-client";
import { isTextKind } from "@kodel-ai/pipeline-core/automations";
import { useEffect, useState } from "preact/hooks";
import { dataUrlOf, FileShown, type Opened, saveInPage, sizeText } from "./attachments";
import { Seg } from "./automation-form";
import { messageOf, useStart } from "./automation-parts";
import { isPage, isShown, KIND_WORDS } from "./automations-model";
import { useClient, usePlatform } from "./context";
import { HtmlPreview } from "./html-preview";
import { Icon } from "./icons";
import { Markdown } from "./md";
import type { NodeData } from "./node-data";
import { Picker } from "./picker";

const PIECE = 8 * 1024 * 1024;
/** A longer text shows its beginning and its end. */
const TEXT_WHOLE = 1024 * 1024;
const TEXT_END = 256 * 1024;
/** A longer page is shown as code only. */
const PAGE_WHOLE = 20 * 1024 * 1024;
/** A longer picture or video is not read before the person asks for it. */
const MEDIA_WHOLE = 200 * 1024 * 1024;

export interface FileOf {
  automation: string;
  start: string;
  file: Pick<ArtifactView, "id" | "name" | "mime">;
  version: number;
  bytes: number;
}

async function readFile(
  api: NodeClient,
  of: FileOf,
  onProgress?: (share: number) => void,
  gone?: () => boolean,
): Promise<Blob> {
  const parts: Blob[] = [];
  for (let offset = 0; offset < of.bytes; offset += PIECE) {
    if (gone?.() === true) break;
    parts.push(
      await api.artifactPiece(of.automation, of.start, of.file.id, {
        version: of.version,
        offset,
        bytes: PIECE,
      }),
    );
    onProgress?.(Math.min(1, (offset + PIECE) / of.bytes));
  }
  const blob = new Blob(parts, { type: of.file.mime });
  // A replaced binary keeps one version: a piece short is a file that changed under the read.
  if (blob.size !== of.bytes && gone?.() !== true) throw new Error("The file changed: try again");
  return blob;
}

/** Saves a file, with how far it is. */
export function useSaveArtifact(): {
  save: (of: FileOf) => Promise<void>;
  saving: string | undefined;
  share: number;
  error: string | undefined;
} {
  const api = useClient();
  const platform = usePlatform();
  const [saving, setSaving] = useState<string | undefined>();
  const [share, setShare] = useState(0);
  const [error, setError] = useState<string | undefined>();
  return {
    saving,
    share,
    error,
    save: async (of) => {
      setSaving(of.file.id);
      setShare(0);
      setError(undefined);
      try {
        const blob = await readFile(api, of, setShare);
        await (platform.saveFile ?? saveInPage)(of.file.name, blob);
      } catch (e) {
        setError(`${of.file.name}: ${messageOf(e)}`);
      } finally {
        setSaving(undefined);
      }
    },
  };
}

export const savingWords = (share: number): string =>
  share > 0 && share < 1 ? `${Math.round(share * 100)}%` : "Saving…";

type Shown =
  | { kind: "text"; text: string }
  | { kind: "page"; html: string }
  | { kind: "ends"; head: string; tail: string; left: number }
  | { kind: "media"; opened: Opened };

/** The piece of a text at one of its ends, without the character or line cut in half. */
async function endOf(blob: Blob, end: "head" | "tail"): Promise<string> {
  const text = new TextDecoder().decode(await blob.arrayBuffer());
  const at = end === "head" ? text.lastIndexOf("\n") : text.indexOf("\n");
  if (at < 0) return text;
  return end === "head" ? text.slice(0, at) : text.slice(at + 1);
}

export function ArtifactScreen(props: {
  automation: string;
  start: string;
  artifact: string;
  data: NodeData;
}) {
  const api = useClient();
  const { automation, start } = props;
  const read = useStart(props.data, automation, start);
  const file = read.value?.artifacts.find((a) => a.id === props.artifact);
  const [picked, setPicked] = useState<number | undefined>();
  const [shown, setShown] = useState<Shown | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [copied, setCopied] = useState(false);
  const [asCode, setAsCode] = useState(false);
  const frames = usePlatform().pluginFrames === true;
  const saver = useSaveArtifact();
  const record = file?.versions.find((v) => v.version === (picked ?? file.version));
  const kind = file?.kind;
  const key = record === undefined ? "" : `${props.artifact}@${record.version}`;
  const pages =
    frames &&
    file !== undefined &&
    record !== undefined &&
    isPage(file) &&
    record.bytes <= PAGE_WHOLE;
  const page = pages && !asCode;
  const of: FileOf | undefined =
    file === undefined || record === undefined
      ? undefined
      : { automation, start, file, version: record.version, bytes: record.bytes };
  useEffect(() => {
    setShown(undefined);
    setError(undefined);
    if (of === undefined || kind === undefined || !isShown(kind)) return;
    let gone = false;
    let url: string | undefined;
    const load = async (): Promise<Shown | undefined> => {
      if (page) return { kind: "page", html: await (await readFile(api, of)).text() };
      if (isTextKind(kind)) {
        if (of.bytes <= TEXT_WHOLE) {
          return { kind: "text", text: await (await readFile(api, of)).text() };
        }
        const piece = (offset: number) =>
          api.artifactPiece(automation, start, of.file.id, {
            version: of.version,
            offset,
            bytes: TEXT_END,
          });
        const [head, tail] = await Promise.all([piece(0), piece(of.bytes - TEXT_END)]);
        return {
          kind: "ends",
          head: await endOf(head, "head"),
          tail: await endOf(tail, "tail"),
          left: of.bytes - 2 * TEXT_END,
        };
      }
      if (of.bytes > MEDIA_WHOLE) return undefined;
      const blob = await readFile(api, of, undefined, () => gone);
      const named = { id: of.file.id, name: of.file.name };
      if (kind === "image") {
        return { kind: "media", opened: { kind: "image", ...named, url: await dataUrlOf(blob) } };
      }
      url = URL.createObjectURL(blob);
      return { kind: "media", opened: { kind: "video", ...named, url, bytes: blob } };
    };
    load().then(
      (value) => {
        if (gone) {
          if (url !== undefined) URL.revokeObjectURL(url);
        } else setShown(value ?? { kind: "text", text: "" });
      },
      (e: unknown) => {
        if (!gone) setError(messageOf(e));
      },
    );
    return () => {
      gone = true;
      if (url !== undefined) URL.revokeObjectURL(url);
    };
  }, [key, kind, page]);

  const text = shown?.kind === "text" ? shown.text : undefined;
  const big = of !== undefined && kind !== undefined && !isTextKind(kind) && of.bytes > MEDIA_WHOLE;
  return (
    <div class="ws-view au-art" id="ws-artifact" data-artifact={props.artifact}>
      <header class="ws-head">
        <a class="au-back" href="#/automations" aria-label="Back to automations">
          <Icon name="back" size={17} />
        </a>
        <h1 title={file?.name}>{file?.name ?? "File"}</h1>
        {file && record ? (
          <span class="ws-faint au-nowrap">
            {KIND_WORDS[file.kind]} · {sizeText(record.bytes)}
          </span>
        ) : null}
        {file && record && file.versions.length > 1 ? (
          <Picker
            id="ws-artifact-version"
            label="Version"
            value={String(record.version)}
            options={[...file.versions]
              .sort((a, b) => b.version - a.version)
              .map((v) => ({
                value: String(v.version),
                label: `Version ${v.version}${v.version === file.version ? ", latest" : ""}`,
              }))}
            onChange={(v) => setPicked(Number(v) === file.version ? undefined : Number(v))}
          />
        ) : null}
        <span class="ws-sp" />
        {pages ? (
          <Seg
            label="Show as"
            value={asCode ? "code" : "page"}
            options={[
              ["page", "Preview"],
              ["code", "Code"],
            ]}
            onChange={(to) => setAsCode(to === "code")}
          />
        ) : null}
        {text === undefined || big ? null : (
          <button
            type="button"
            class="ws-btn"
            id="ws-artifact-copy"
            onClick={() =>
              void navigator.clipboard.writeText(text).then(
                () => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1_500);
                },
                (e: unknown) => props.data.notify(messageOf(e), false),
              )
            }
          >
            {copied ? "Copied" : "Copy"}
          </button>
        )}
        {of === undefined ? null : (
          <button
            type="button"
            class="ws-btn"
            id="ws-artifact-save"
            disabled={saver.saving !== undefined}
            onClick={() => void saver.save(of)}
          >
            {saver.saving === undefined ? "Download" : savingWords(saver.share)}
          </button>
        )}
      </header>
      {shown?.kind === "page" && of !== undefined ? (
        <HtmlPreview key={key} html={shown.html} name={of.file.name} />
      ) : null}
      <div class="au-artbody" hidden={shown?.kind === "page"}>
        <div class={`au-artcol${kind === "markdown" ? " text" : ""}`}>
          {(saver.error ?? error ?? (read.value === undefined ? read.error : undefined)) ? (
            <p class="ws-bad">{saver.error ?? error ?? read.error}</p>
          ) : null}
          {read.value !== undefined && file === undefined ? (
            <p class="ws-faint">This start has no such file.</p>
          ) : null}
          {file !== undefined && (!isShown(file.kind) || big) ? (
            <p class="ws-faint">The window does not show this file. Download it to open it.</p>
          ) : shown === undefined && error === undefined && read.error === undefined ? (
            <p class="ws-faint">Loading…</p>
          ) : shown?.kind === "text" ? (
            kind === "markdown" ? (
              <Markdown text={shown.text} />
            ) : (
              // biome-ignore lint/a11y/noNoninteractiveTabindex: a long line is scrolled with the keyboard too
              <pre class="au-code" tabIndex={0}>
                {shown.text}
              </pre>
            )
          ) : shown?.kind === "ends" ? (
            <>
              {/* biome-ignore lint/a11y/noNoninteractiveTabindex: as above */}
              <pre class="au-code" tabIndex={0}>
                {shown.head}
              </pre>
              <p class="au-cut">{sizeText(shown.left)} not shown. Download has the whole file.</p>
              {/* biome-ignore lint/a11y/noNoninteractiveTabindex: as above */}
              <pre class="au-code" tabIndex={0}>
                {shown.tail}
              </pre>
            </>
          ) : shown?.kind === "media" ? (
            <FileShown opened={shown.opened} />
          ) : null}
        </div>
      </div>
    </div>
  );
}
